use super::{Binding, Fact, Site, Value, looks_like_reference};
use crate::web_page::ScriptLanguage;
use oxc_allocator::Allocator;
use oxc_ast::{
    AstKind,
    ast::{CallExpression, Expression, ObjectExpression, ObjectProperty, ObjectPropertyKind},
};
use oxc_ast_visit::Visit;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::{GetSpan, SourceType, Span};
use regex::Regex;
use std::borrow::Cow;
use std::sync::{Arc, LazyLock};

// Some archived viewers have a single assignment with a missing opening quote.
static LEGACY_ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:(?:var|let|const)\s+)?([$a-zA-Z_][$\w]*)\s*=\s*([a-zA-Z0-9./?%_+#=-]+)['"]\s*;\s*$"#)
        .expect("constant legacy viewer syntax")
});

pub(super) fn scan(text: &str, language: ScriptLanguage) -> Vec<Fact> {
    if memchr::memchr2(b'\'', b'"', text.as_bytes()).is_none() {
        return Vec::new();
    }
    let arena = Allocator::default();
    let json = language == ScriptLanguage::Json;
    // Parse JSON as an expression while keeping Oxc's recovery and diagnostics.
    let wrapped;
    let source = if json {
        wrapped = format!("({text}\n)");
        wrapped.as_str()
    } else {
        text
    };
    let parsed = Parser::new(&arena, source, SourceType::unambiguous())
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            preserve_parens: false,
            enable_ident_hashes: false,
            ..ParseOptions::default()
        })
        .parse();
    if parsed.fatal_error {
        return if json {
            Vec::new()
        } else {
            legacy_assignment(text).into_iter().collect()
        };
    }
    // A recovered AST can contain a repaired spelling of an invalid literal.
    let mut errors: Vec<_> = parsed
        .diagnostics
        .iter()
        .flat_map(|error| error.labels.iter().map(|label| label.offset()))
        .collect();
    errors.sort_unstable();
    let mut collector = Collector {
        text: source,
        json,
        errors,
        facts: Vec::new(),
    };
    collector.visit_program(&parsed.program);
    collector.facts
}

fn legacy_assignment(text: &str) -> Option<Fact> {
    let (_, [name, value]) = LEGACY_ASSIGNMENT.captures(text)?.extract();
    (!value.starts_with("//")).then(|| Fact {
        at: 0,
        site: Site::Named(name.into(), Binding::Legacy),
        value: Value::Text(value.into()),
    })
}

struct Collector<'a> {
    text: &'a str,
    json: bool,
    errors: Vec<u32>,
    facts: Vec<Fact>,
}

impl Collector<'_> {
    fn valid(&self, span: Span) -> bool {
        let next = self.errors.partition_point(|&at| at < span.start);
        self.errors.get(next).is_none_or(|&at| at >= span.end)
    }

    fn string<'a>(&self, expression: &Expression<'a>) -> Option<Cow<'a, str>> {
        let Expression::StringLiteral(literal) = expression else {
            return None;
        };
        if !self.valid(literal.span) {
            return None;
        }
        if self.json {
            serde_json::from_str::<String>(literal.span.source_text(self.text))
                .ok()
                .map(Cow::Owned)
        } else {
            literal.value.as_str().map(Cow::Borrowed)
        }
    }

    fn push(&mut self, at: u32, site: Site, value: Value) {
        self.facts.push(Fact { at, site, value });
    }

    fn url(&mut self, expression: &Expression<'_>) {
        if let Some(value) = self.string(expression)
            && looks_like_reference(value.trim())
        {
            self.push(
                expression.span().start,
                Site::Url,
                Value::Text(value.into_owned()),
            );
        }
    }

    fn binding(&mut self, at: u32, key: &str, binding: Binding, expression: &Expression<'_>) {
        if let Some(value) = self.string(expression) {
            self.push(
                at,
                Site::Named(key.into(), binding),
                Value::Text(value.into_owned()),
            );
        }
    }

    fn field(&self, property: &ObjectProperty<'_>) -> Option<String> {
        if property.key.is_computed()
            || property.method
            || property.shorthand
            || !self.valid(property.span)
        {
            return None;
        }
        if self.json {
            serde_json::from_str(property.key.span().source_text(self.text)).ok()
        } else {
            property.key.literal_name()?.as_str().map(str::to_owned)
        }
    }

    fn call(&mut self, call: &CallExpression<'_>) {
        if call.arguments.is_empty() || !self.valid(call.span) {
            return;
        }
        let mut callee = None;
        for (number, arg) in call.arguments.iter().enumerate() {
            let Some(expression) = arg.as_expression() else {
                continue;
            };
            let span = expression.span();
            let value = match expression {
                Expression::ObjectExpression(object) => Some(Value::Object(object.span)),
                Expression::BinaryExpression(binary) if binary.operator.as_str() == "+" => {
                    Some(Value::Expression(span))
                }
                _ => self
                    .string(expression)
                    .map(|value| Value::Text(value.into_owned())),
            };
            if let Some(value) = value {
                let callee = callee.get_or_insert_with(|| {
                    let mut name = String::new();
                    qualified_name(&call.callee, &mut name);
                    Arc::from(name)
                });
                self.push(
                    span.start,
                    Site::Argument {
                        callee: Arc::clone(callee),
                        index: number,
                        call_start: call.span.start,
                    },
                    value,
                );
            }
        }
    }

    fn object(&mut self, object: &ObjectExpression<'_>) {
        for field in &object.properties {
            let ObjectPropertyKind::ObjectProperty(property) = field else {
                continue;
            };
            if let Some(key) = self.field(property) {
                let value = self
                    .string(&property.value)
                    .map_or(Value::Marker, |value| Value::Text(value.into_owned()));
                self.push(
                    property.span.start,
                    Site::Named(key, Binding::Property(object.span)),
                    value,
                );
            }
        }
    }
}

impl<'a> Visit<'a> for Collector<'_> {
    fn enter_node(&mut self, node: AstKind<'a>) {
        match node {
            AstKind::ObjectExpression(object) => self.object(object),
            AstKind::CallExpression(call) if !self.json => self.call(call),
            AstKind::ArrayExpression(array) => {
                for value in array
                    .elements
                    .iter()
                    .filter_map(|item| item.as_expression())
                {
                    self.url(value);
                }
            }
            AstKind::ExpressionStatement(statement) => self.url(&statement.expression),
            AstKind::VariableDeclarator(declaration) if !self.json => {
                if let (Some(name), Some(value)) =
                    (declaration.id.get_identifier_name(), &declaration.init)
                {
                    self.binding(
                        declaration.span.start,
                        name.as_str(),
                        Binding::Declaration,
                        value,
                    );
                }
            }
            AstKind::AssignmentExpression(assignment)
                if !self.json && assignment.operator.is_assign() =>
            {
                if let Some(name) = assignment.left.get_identifier_name() {
                    self.binding(
                        assignment.span.start,
                        name,
                        Binding::Assignment,
                        &assignment.right,
                    );
                } else {
                    self.url(&assignment.right);
                }
            }
            _ => {}
        }
    }
}

fn qualified_name(callee: &Expression<'_>, name: &mut String) {
    match callee {
        Expression::Identifier(identifier) => name.push_str(identifier.name.as_str()),
        Expression::StaticMemberExpression(member) => {
            qualified_name(&member.object, name);
            name.push('.');
            name.push_str(member.property.name.as_str());
        }
        _ => {}
    }
}
