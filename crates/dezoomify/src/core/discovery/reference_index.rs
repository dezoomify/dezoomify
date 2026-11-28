//! A response's decoded reference facts. The JavaScript syntax tree is discarded
//! after extraction; source spans are kept only for format-specific expressions.

use super::{DiscoveryResource, UrlPredicate};
use crate::model::HtmlDocument;
use crate::web_page::{ScriptLanguage, onload, reference_script};
use itertools::Either;
use oxc_span::Span;
use std::sync::Arc;

mod script;

#[derive(Clone, Copy, Debug)]
pub(crate) struct ReferenceSelector(ScriptSelector, UrlPredicate);

#[derive(Clone, Copy, Debug)]
pub(crate) enum ScriptSelector {
    Url,
    /// Attributes and literal values. First arguments require an explicit call name.
    ConfiguredUrl(Option<CallName>),
    Named(&'static str),
    Assignment(&'static str),
    Declaration(&'static str),
    CallArgument(&'static [CallName], usize),
    CallProperty(&'static [CallName], usize, &'static str),
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum CallName {
    Exact(&'static str),
    /// The name may appear alone or at the end of a qualified name.
    Suffix(&'static str),
}

impl CallName {
    fn matches(self, actual: &str) -> bool {
        let expected = match self {
            Self::Exact(name) | Self::Suffix(name) => name,
        };
        let (prefix, tail) = actual
            .as_bytes()
            .split_at(actual.len().saturating_sub(expected.len()));
        tail.eq_ignore_ascii_case(expected.as_bytes())
            && (prefix.is_empty() || matches!(self, Self::Suffix(_)) && prefix.ends_with(b"."))
    }
}

impl ScriptSelector {
    pub const fn matching(self, accept: UrlPredicate) -> ReferenceSelector {
        ReferenceSelector(self, accept)
    }

    pub const fn literal(self) -> ReferenceSelector {
        self.matching(|value| !value.is_empty())
    }
}

#[derive(Debug, Default)]
pub(super) struct ReferenceIndex(Vec<Source>);

#[derive(Debug)]
struct Source {
    origin: Origin,
    facts: Vec<Fact>,
    urls: Vec<usize>,
}

#[derive(Clone, Copy, Debug)]
enum Origin {
    Attributes,
    Inline(usize),
    Onload(usize),
    Raw,
}

impl Origin {
    fn text(self, resource: DiscoveryResource<'_>) -> Option<&str> {
        let mut elements = resource.select(HtmlDocument::VIEWER_ELEMENTS);
        match self {
            Self::Attributes => None,
            Self::Inline(index) => Some(&elements.nth(index)?.text),
            Self::Onload(index) => onload(elements.nth(index)?),
            Self::Raw => std::str::from_utf8(resource.bytes()).ok(),
        }
    }
}

#[derive(Debug)]
struct Fact {
    at: u32,
    site: Site,
    value: Value,
}

#[derive(Debug)]
enum Site {
    Url,
    Named(String, Binding),
    Argument {
        callee: Arc<str>,
        index: usize,
        call_start: u32,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Binding {
    Declaration,
    Assignment,
    Property(Span),
    Legacy,
}

#[derive(Debug)]
enum Value {
    Text(String),
    Object(Span),
    Expression(Span),
    Marker,
}

impl Fact {
    fn position(&self) -> u32 {
        match self.site {
            Site::Argument { call_start, .. } => call_start,
            _ => self.at,
        }
    }

    fn string(&self) -> Option<&str> {
        match &self.value {
            Value::Text(value) => Some(value),
            _ => None,
        }
    }

    fn is_url(&self) -> bool {
        match &self.site {
            Site::Url => true,
            Site::Named(_, Binding::Legacy) => false,
            _ => self
                .string()
                .is_some_and(|value| looks_like_reference(value.trim())),
        }
    }
}

impl Source {
    fn new(origin: Origin, mut facts: Vec<Fact>) -> Self {
        // Named calls are ordered by callee position; URL shapes by literal position.
        facts.sort_by_key(Fact::position);
        let mut urls: Vec<_> = facts
            .iter()
            .enumerate()
            .filter_map(|(index, fact)| fact.is_url().then_some(index))
            .collect();
        urls.sort_by_key(|&index| facts[index].at);
        Self {
            origin,
            facts,
            urls,
        }
    }

    fn field(&self, object: Span, name: &str) -> Option<&Fact> {
        let in_object = self
            .facts
            .partition_point(|fact| fact.position() <= object.start)
            ..self
                .facts
                .partition_point(|fact| fact.position() < object.end);
        self.facts.get(in_object)?.iter().rfind(|fact| {
            matches!(&fact.site, Site::Named(key, Binding::Property(span)) if key == name && *span == object)
        })
    }

    fn select(&self, selector: ScriptSelector) -> impl Iterator<Item = &Fact> {
        if matches!(
            selector,
            ScriptSelector::Url | ScriptSelector::ConfiguredUrl(_)
        ) {
            return Either::Left(self.urls.iter().map(|&i| &self.facts[i]).filter(
                move |fact| match (&fact.site, selector) {
                    (
                        Site::Argument {
                            callee, index: 0, ..
                        },
                        ScriptSelector::ConfiguredUrl(name),
                    ) => name.is_some_and(|name| name.matches(callee)),
                    _ => true,
                },
            ));
        }
        Either::Right(
            self.facts
                .iter()
                .filter_map(move |fact| match (&fact.site, selector) {
                    (Site::Named(key, binding), ScriptSelector::Named(name)) => {
                        (key == name && *binding != Binding::Legacy).then_some(fact)
                    }
                    (Site::Named(key, binding), ScriptSelector::Assignment(name)) => {
                        (key == name && !matches!(binding, Binding::Property(_))).then_some(fact)
                    }
                    (Site::Named(key, Binding::Declaration), ScriptSelector::Declaration(name)) => {
                        (key == name).then_some(fact)
                    }
                    (
                        Site::Argument { callee, index, .. },
                        ScriptSelector::CallArgument(names, n)
                        | ScriptSelector::CallProperty(names, n, _),
                    ) if *index == n && names.iter().any(|name| name.matches(callee)) => {
                        if let ScriptSelector::CallProperty(_, _, key) = selector {
                            let Value::Object(span) = fact.value else {
                                return None;
                            };
                            self.field(span, key)
                        } else {
                            Some(fact)
                        }
                    }
                    _ => None,
                }),
        )
    }
}

impl ReferenceIndex {
    pub fn build(resource: DiscoveryResource<'_>) -> Self {
        let mut index = Self::default();
        if resource.is_html() {
            for (n, element) in resource.select(HtmlDocument::VIEWER_ELEMENTS).enumerate() {
                if element.name != "base" {
                    let facts = element
                        .attributes
                        .values()
                        .map(|value| value.trim())
                        .filter(|value| looks_like_reference(value))
                        .map(|value| Fact {
                            at: 0,
                            site: Site::Url,
                            value: Value::Text(value.into()),
                        });
                    index.add(Origin::Attributes, facts.collect());
                }
                if let Some(language) = reference_script(element) {
                    index.add(Origin::Inline(n), script::scan(&element.text, language));
                }
            }
            for (n, element) in resource.select(HtmlDocument::VIEWER_ELEMENTS).enumerate() {
                if let Some(text) = onload(element) {
                    index.add(
                        Origin::Onload(n),
                        script::scan(text, ScriptLanguage::JavaScript),
                    );
                }
            }
        } else if let Ok(text) = std::str::from_utf8(resource.bytes()) {
            // A top-level JSON object is a block in JavaScript's program grammar.
            let contents = text.trim_start_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
            let json = contents
                .strip_prefix('{')
                .is_some_and(|fields| fields.trim_start().starts_with('"'));
            let language = if json {
                ScriptLanguage::Json
            } else {
                ScriptLanguage::JavaScript
            };
            index.add(Origin::Raw, script::scan(text, language));
        }
        index
    }

    fn add(&mut self, origin: Origin, facts: Vec<Fact>) {
        if !facts.is_empty() {
            self.0.push(Source::new(origin, facts));
        }
    }

    pub fn strings(
        &self,
        ReferenceSelector(selector, accept): ReferenceSelector,
    ) -> impl Iterator<Item = &str> {
        self.selected(selector).filter_map(move |(_, _, fact)| {
            if matches!(fact.site, Site::Named(_, Binding::Legacy)) {
                return None;
            }
            let value = fact.string()?.trim();
            accept(value).then_some(value)
        })
    }

    fn selected(&self, selector: ScriptSelector) -> impl Iterator<Item = (usize, &Source, &Fact)> {
        self.0
            .iter()
            .enumerate()
            .flat_map(move |(ordinal, source)| {
                source
                    .select(selector)
                    .map(move |fact| (ordinal, source, fact))
            })
    }

    pub fn select(&self, selector: ScriptSelector) -> impl Iterator<Item = ScriptValue<'_>> {
        self.selected(selector)
            .map(|(ordinal, source, fact)| ScriptValue {
                ordinal,
                source,
                fact,
            })
    }
}

fn looks_like_reference(value: &str) -> bool {
    let explicit_path = ["/", ".", "http:", "https:"]
        .iter()
        .any(|prefix| value.starts_with(prefix));
    let path = value.split(['?', '#']).next().unwrap_or_default();
    value.contains(['.', '/', '?'])
        && !value
            .bytes()
            .any(|byte| byte.is_ascii_control() || matches!(byte, b'<' | b'>'))
        && (explicit_path || !path.contains(['\'', '"', '`', '(', ')']))
}

pub(crate) struct ScriptValue<'a> {
    ordinal: usize,
    source: &'a Source,
    fact: &'a Fact,
}

impl<'a> ScriptValue<'a> {
    pub fn position(&self) -> (usize, u32) {
        (self.ordinal, self.fact.position())
    }

    pub fn string(&self) -> Option<&'a str> {
        self.fact.string()
    }

    pub fn same_object_string(&self, name: &str) -> Option<&'a str> {
        let Site::Named(_, Binding::Property(group)) = self.fact.site else {
            return None;
        };
        self.source.field(group, name)?.string()
    }

    /// Returns the script before the call and the source of the argument.
    pub fn expression(&self, resource: DiscoveryResource<'a>) -> Option<(&'a str, &'a str)> {
        let Value::Expression(span) = self.fact.value else {
            return None;
        };
        let source = self.source.origin.text(resource)?;
        Some((
            source.get(..self.fact.position() as usize)?,
            source.get(span.start as usize..span.end as usize)?,
        ))
    }

    pub fn earlier_declaration(&self, name: &str) -> Option<&'a str> {
        self.source
            .facts
            .iter()
            .take_while(|fact| fact.position() < self.fact.position())
            .find(|fact| {
                matches!(&fact.site,
                Site::Named(key, Binding::Declaration) if key == name)
            })?
            .string()
    }
}
