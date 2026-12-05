//! Pure discovery for Zoomify viewers, `ImageProperties.xml` pyramids, and
//! inline `OpenSeadragon` `zoomifytileservice` configurations (which carry
//! their own geometry, so no metadata fetch is needed).

use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};

use oxc_allocator::Allocator;
use oxc_ast::ast::Expression;
use oxc_parser::Parser;
use oxc_span::SourceType;
use serde::{Deserialize, Deserializer};
use url::Url;

use crate::json_utils::all_json;
use image_properties::{ImageProperties, ZoomLevelInfo};
use regex::Regex;

use crate::Vec2d;
use crate::core::discovery::{
    CallName::{Exact, Suffix},
    ScriptSelector, ScriptValue,
    Specificity::{High, Low, Medium},
    any, css, file_name, image_url, metadata, url_matches, viewer,
};
use crate::core::{
    CatalogPlan, DiscoveryError, DiscoveryResource, DiscoveryRoute, FormatSpec, ImagePlan,
    ParsedResource, Request, ResolvedLevel, resolve_relative,
};

mod image_properties;

const ROUTES: &[DiscoveryRoute] = &[
    metadata(file_name("*ImageProperties.xml")).decode(image_properties),
    image_url(is_tile_url).resolve_metadata(tile_metadata),
    metadata(css("imagefile[format=\"zoomify\" i]")).text_file("ImageProperties.xml"),
    viewer(any()).try_decode(inline_catalog),
    viewer(any().specificity(Medium)).try_decode(extract_image_properties_url),
    viewer(any().specificity(Low)).try_decode(extract_fluid_catalog),
    viewer(url_matches(is_unibe_page).specificity(High)).reference_file(
        ScriptSelector::Assignment("url").literal(),
        "ImageProperties.xml",
    ),
    viewer(css(".ete-openlayers-src")).text_file("ImageProperties.xml"),
    ngv::ROUTE,
    viewer(css("url").specificity(Low)).text_file("ImageProperties.xml"),
];

pub const SPEC: FormatSpec = FormatSpec::new("zoomify", ROUTES).with_display_name("Zoomify");

// Inline OpenSeadragon configurations carry geometry (`width`, `height`,
// `tilesUrl`, optional `tileSize`), e.g. geographicus.com. They are parsed
// as JavaScript objects via the shared brace-scan + `json5` helper (which
// tolerates unquoted keys, single quotes, and trailing commas), never with
// field regexes. Every field is optional so enclosing viewer objects parse
// but are filtered out by the marker below.
#[derive(Debug, Deserialize)]
struct RawInlineTileService {
    #[serde(rename = "type", default)]
    service_type: Option<String>,
    #[serde(default, deserialize_with = "optional_u32")]
    width: Option<u32>,
    #[serde(default, deserialize_with = "optional_u32")]
    height: Option<u32>,
    #[serde(default)]
    #[serde(rename = "tilesUrl")]
    tiles_url: Option<String>,
    #[serde(default, deserialize_with = "optional_u32")]
    #[serde(rename = "tileSize")]
    tile_size: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum NumberOrText {
    Number(u32),
    Text(String),
}

fn optional_u32<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<NumberOrText>::deserialize(deserializer).map(|value| {
        value.and_then(|value| match value {
            NumberOrText::Number(number) => Some(number),
            NumberOrText::Text(text) => text.trim().parse().ok(),
        })
    })
}

/// At most this many inline sources become catalog entries.
const MAX_INLINE_SERVICES: usize = 8;

static TILE_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|/)TileGroup\d+/\d+-\d+-\d+\.jpe?g(?:[?#].*)?$")
        .expect("constant Zoomify tile URL pattern")
});

fn is_tile_url(uri: &str) -> bool {
    TILE_URL_RE.is_match(uri)
        && crate::core::uri::parse_uri(uri).is_ok_and(|url| {
            TILE_URL_RE.is_match(url.path())
                || url
                    .query_pairs()
                    .any(|(key, value)| key == "filename" && TILE_URL_RE.is_match(&value))
        })
}

fn extract_image_properties_url(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    let image_path = extract_image_path(resource)?;
    if crate::zif::is_zif(&image_path) {
        return Some(crate::zif::follow(resource, &image_path));
    }
    Some(Ok(resource.follow_file(&image_path, "ImageProperties.xml")))
}

struct InlineService {
    width: u32,
    height: u32,
    tile_size: u32,
    tiles_url: String,
}

fn inline_tile_services(
    resource: crate::core::DiscoveryResource<'_>,
) -> impl Iterator<Item = InlineService> + '_ {
    let page_base_uri = crate::web_page::page_base(resource);
    crate::web_page::script_bodies(resource)
        .flat_map(|script| all_json::<RawInlineTileService>(script).collect::<Vec<_>>())
        .filter_map(move |raw| {
            if !raw
                .service_type
                .as_deref()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("zoomifytileservice"))
            {
                return None;
            }
            let (width, height) = (raw.width?, raw.height?);
            let tiles_url = raw.tiles_url?;
            if width == 0 || height == 0 || tiles_url.trim().is_empty() {
                return None;
            }
            let tile_size = raw.tile_size.unwrap_or(256);
            if tile_size == 0 {
                return None;
            }
            let tiles_url = resolve_relative(&page_base_uri, tiles_url.trim())
                .trim_end_matches('/')
                .to_owned();
            Some(InlineService {
                width,
                height,
                tile_size,
                tiles_url,
            })
        })
        .take(MAX_INLINE_SERVICES)
}

/// OpenSeadragon includes the smallest single-tile level and floors each halving.
fn openseadragon_levels(width: u32, height: u32, tile_size: u32) -> Vec<ZoomLevelInfo> {
    let tile_size = Vec2d::square(tile_size);
    let mut size = Vec2d {
        x: width,
        y: height,
    };
    let mut levels = Vec::new();
    loop {
        levels.push(ZoomLevelInfo {
            size,
            tile_size,
            tiles_before: 0,
        });
        if size.x <= tile_size.x && size.y <= tile_size.y {
            break;
        }
        size = Vec2d {
            x: (size.x / 2).max(1),
            y: (size.y / 2).max(1),
        };
    }
    levels.reverse();
    let mut tiles_before = 0_u64;
    for level in &mut levels {
        level.tiles_before = tiles_before;
        tiles_before = tiles_before.saturating_add(level.size.ceil_div(tile_size).area());
    }
    levels
}

pub(crate) fn viewer_descriptor_url(tile_prefix: &str) -> Option<String> {
    (tile_prefix.ends_with('/') && !tile_prefix.contains(['?', '#']))
        .then(|| format!("{tile_prefix}ImageProperties.xml"))
}

pub(crate) fn descriptor_choice_key(uri: &str) -> Cow<'_, str> {
    let Ok(mut url) = Url::parse(uri) else {
        return Cow::Borrowed(uri);
    };
    let Some(query) = url
        .query()
        .filter(|_| url.path().ends_with("/ImageProperties.xml"))
    else {
        return Cow::Borrowed(uri);
    };
    // Zoomify viewers append Unix milliseconds to defeat caching. Ignore plausible
    // millisecond timestamps only when comparing choices; the fetch URL stays intact.
    let remaining = query
        .split('&')
        .filter(|pair| {
            !pair.split_once('=').is_some_and(|(_, value)| {
                value.len() == 13
                    && value
                        .parse::<u64>()
                        .is_ok_and(|value| (1_000_000_000_000..4_102_444_800_000).contains(&value))
            })
        })
        .collect::<Vec<_>>()
        .join("&");
    if remaining == query {
        return Cow::Borrowed(uri);
    }
    url.set_query((!remaining.is_empty()).then_some(&remaining));
    Cow::Owned(url.into())
}

pub(crate) fn viewer_image(
    tile_prefix: &str,
    size: crate::model::Size,
    tile_size: u32,
    tile_count: u64,
) -> Result<ImagePlan, DiscoveryError> {
    if size.width == 0 || size.height == 0 || tile_size == 0 {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid Zoomify viewer dimensions".into(),
        ));
    }
    let levels = openseadragon_levels(size.width, size.height, tile_size);
    let count = levels.last().and_then(|full| {
        full.tiles_before
            .checked_add(full.size.ceil_div(full.tile_size).area())
    });
    if count != Some(tile_count) {
        return Err(DiscoveryError::InvalidMetadata(
            "Zoomify viewer tile count does not match its pyramid".into(),
        ));
    }
    plan_from_levels(tile_prefix, levels, false, Vec::new())
}

fn inline_catalog(
    resource: crate::core::DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    let mut services = inline_tile_services(resource).peekable();
    services.peek()?;
    Some(
        services
            .map(|service| {
                plan_from_levels(
                    &format!("{}/", service.tiles_url),
                    openseadragon_levels(service.width, service.height, service.tile_size),
                    false,
                    Vec::new(),
                )
                .map_err(|_| {
                    DiscoveryError::InvalidMetadata("invalid inline Zoomify geometry".into())
                })
            })
            .collect::<Result<Vec<_>, _>>()
            .map(|images| ParsedResource::Catalog(CatalogPlan::images(images))),
    )
}

fn extract_fluid_catalog(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    // Fluid Engage pages name an image collection; collection metadata comes
    // from the site-root XML broker.
    let access = resource
        .script_values(ScriptSelector::Assignment("accessnumber"))
        .filter_map(|value| value.string())
        .find(|value| !value.is_empty() && !value.contains(['&', ';', ' ', '\r', '\n', '\t']))?;
    let broker = format!(
        "{}/scripts/XMLBroker.new.php?Lang=2&contentType=IMAGES&contentID={access}",
        origin_of(resource.final_uri())
    );
    Some(Ok(ParsedResource::Follow(Request::new(broker))))
}

fn is_unibe_page(uri: &str) -> bool {
    Url::parse(uri).is_ok_and(|url| {
        url.host_str() == Some("biblio.unibe.ch") && url.path() == "/web-apps/maps/zoomify.php"
    })
}

/// Scheme + authority of a URI for site-root service URLs.
fn origin_of(uri: &str) -> String {
    Url::parse(uri)
        .ok()
        .filter(Url::has_host)
        .map_or_else(|| uri.to_owned(), |url| url.origin().ascii_serialization())
}

mod ngv;

fn extract_image_path(resource: DiscoveryResource<'_>) -> Option<Cow<'_, str>> {
    let named = resource
        .script_values(ScriptSelector::Assignment("zoomifyImagePath"))
        .find_map(|value| {
            let path = value.string()?.trim();
            (!path.is_empty()).then_some((value.position(), Cow::Borrowed(path)))
        });
    let tiles = resource
        .script_values(ScriptSelector::Named("tilesUrl"))
        .find_map(|value| {
            let path = value.string()?.trim();
            let kind = value.same_object_string("type")?;
            (!path.is_empty() && kind.eq_ignore_ascii_case("zoomifytileservice"))
                .then_some((value.position(), Cow::Borrowed(path)))
        });
    let call = resource
        .script_values(ScriptSelector::CallArgument(
            &[Exact("showImage"), Suffix("Z.showImage")],
            1,
        ))
        .find_map(|value| {
            let path = show_image_path(resource, &value)?;
            (!path.is_empty() && path.len() <= 8192).then_some((value.position(), path))
        });
    [named, tiles, call]
        .into_iter()
        .flatten()
        .min_by_key(|(position, _)| *position)
        .map(|(_, path)| path)
}

fn show_image_path<'a>(
    resource: DiscoveryResource<'a>,
    value: &ScriptValue<'a>,
) -> Option<Cow<'a, str>> {
    if let Some(path) = value.string() {
        return Some(path.trim().into());
    }
    // Only literal + variable + literal, with a unique earlier declaration.
    let (prior, expression) = value.expression(resource)?;
    if expression.len() > 8192 {
        return None;
    }
    let arena = Allocator::default();
    let expression = Parser::new(&arena, expression, SourceType::script())
        .parse_expression()
        .ok()?;
    let Expression::BinaryExpression(outer) = expression else {
        return None;
    };
    let Expression::BinaryExpression(inner) = &outer.left else {
        return None;
    };
    if outer.operator.as_str() != "+" || inner.operator.as_str() != "+" {
        return None;
    }
    let (
        Expression::StringLiteral(prefix),
        Expression::Identifier(name),
        Expression::StringLiteral(suffix),
    ) = (&inner.left, &inner.right, &outer.right)
    else {
        return None;
    };
    let name = name.name.as_str();
    let middle = value.earlier_declaration(name)?;
    if !unique_earlier_use(prior, name) {
        return None;
    }
    let parts = [prefix.value.as_str()?, middle, suffix.value.as_str()?];
    (parts.iter().map(|part| part.len()).sum::<usize>() <= 8192).then(|| parts.concat().into())
}

fn unique_earlier_use(prior: &str, name: &str) -> bool {
    if name.len() > 128 {
        return false;
    }
    let Ok(identifier) = Regex::new(&format!(r"\b{}\b", regex::escape(name))) else {
        return false;
    };
    let visible = crate::javascript::mask(prior);
    let mut uses = crate::javascript::captures(&identifier, &visible);
    uses.next()
        .and_then(|capture| capture.get(0))
        .is_some_and(|one| {
            uses.next().is_none() && !crate::javascript::inside_function(&visible, one.start())
        })
}

#[allow(clippy::unnecessary_wraps)]
fn tile_metadata(input: &str) -> Result<Request, DiscoveryError> {
    let uri = TILE_URL_RE.find(input).map_or_else(
        || input.to_owned(),
        |tile| {
            let prefix_end = if input.as_bytes()[tile.start()] == b'/' {
                tile.start() + 1
            } else {
                tile.start()
            };
            let prefix = &input[..prefix_end];
            let metadata = if prefix.is_empty() || prefix.ends_with('/') {
                format!("{prefix}ImageProperties.xml")
            } else {
                format!("{prefix}/ImageProperties.xml")
            };
            let suffix = tile
                .as_str()
                .find(['?', '#'])
                .map_or("", |index| &tile.as_str()[index..]);
            format!("{metadata}{suffix}")
        },
    );
    Ok(Request::new(uri))
}

fn image_properties(
    resource: crate::core::DiscoveryResource<'_>,
) -> Result<ParsedResource, DiscoveryError> {
    let (url, contents) = (resource.uri(), resource.bytes());
    let properties: ImageProperties = quick_xml::de::from_reader(contents).map_err(|error| {
        DiscoveryError::InvalidMetadata(format!("unable to parse Zoomify XML: {error}"))
    })?;
    if properties.width == 0 || properties.height == 0 || properties.tile_size == 0 {
        return Err(DiscoveryError::InvalidMetadata(
            "Zoomify XML must declare positive WIDTH, HEIGHT, and TILESIZE values".into(),
        ));
    }
    plan_from_properties(
        url.split("/ImageProperties.xml").next().unwrap_or(url),
        &properties,
    )
    .map(ParsedResource::Image)
}

fn plan_from_properties(
    base_url: &str,
    properties: &ImageProperties,
) -> Result<ImagePlan, DiscoveryError> {
    let (levels, warnings) = properties.levels_with_warnings();
    plan_from_levels(
        &format!("{base_url}/"),
        levels,
        properties.is_full_resolution_only(),
        warnings,
    )
}

fn plan_from_levels(
    tile_prefix: &str,
    level_info: Vec<ZoomLevelInfo>,
    full_resolution_only: bool,
    warnings: Vec<String>,
) -> Result<ImagePlan, DiscoveryError> {
    let tile_prefix: Arc<str> = tile_prefix.into();
    let base_name = tile_prefix
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty());
    let levels = level_info
        .into_iter()
        .enumerate()
        .map(|(index, info)| {
            let size = info.size;
            let tile_size = info.tile_size;
            let tile_prefix = Arc::clone(&tile_prefix);
            let level = ResolvedLevel::grid(size, tile_size, move |tile| {
                let cell: Vec2d = tile.coord.into();
                // Some producers declare only the full-resolution tile
                // count and consequently store every level in TileGroup0.
                let tile_group = if full_resolution_only {
                    0
                } else {
                    (info.tiles_before + tile.row_major_ordinal) / 256
                };
                Request::new(format!(
                    "{tile_prefix}TileGroup{tile_group}/{index}-{}-{}.jpg",
                    cell.x, cell.y
                ))
            })?;
            Ok(level.with_title(Some(match base_name {
                Some(base_name) => format!("{base_name} Zoomify level {index}"),
                None => format!("Zoomify level {index}"),
            })))
        })
        .collect::<Result<Vec<_>, DiscoveryError>>()?;
    let title = base_name.map(str::to_owned);
    Ok(ImagePlan::new(title, levels).with_warnings(warnings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{DiscoveredEntry, ResolvedImage, TileSource};
    use crate::test_support::{grid_tile, grid_tile_uri, resource_uri};

    const XML: &[u8] = br#"<IMAGE_PROPERTIES WIDTH="512" HEIGHT="256" NUMTILES="2" NUMIMAGES="1" VERSION="1.8" TILESIZE="256"/>"#;

    #[test]
    fn loaded_zoomify_checks_its_count_and_keeps_odd_sizes_and_tile_groups() {
        let image = |tile_count| {
            viewer_image(
                "https://images.test/relay?file=z-",
                crate::model::Size {
                    width: 2055,
                    height: 1029,
                },
                64,
                tile_count,
            )
        };
        assert!(image(769).is_err());
        let image = image(770).unwrap();
        assert_eq!(
            image.levels[4].source.image_size(),
            Some((1027, 514).into())
        );
        let grid = crate::test_support::grid(&image.levels[5]);
        assert_eq!(
            grid_tile_uri(grid, 47),
            "https://images.test/relay?file=z-TileGroup1/5-14-1.jpg"
        );
    }

    #[test]
    fn broker_origin_excludes_page_credentials_and_query() {
        assert_eq!(
            origin_of("https://user:password@fixtures.test:8443/viewer?token=secret"),
            "https://fixtures.test:8443"
        );
    }

    fn first_tile(catalog: crate::core::DiscoveryCatalog) -> String {
        let DiscoveredEntry::Ready(image) = &catalog.entries()[0] else {
            panic!("Zoomify metadata must produce a ready image")
        };
        let TileSource::Grid(plan) = &image.levels[0].source else {
            panic!("Zoomify levels must be grids")
        };
        grid_tile_uri(plan, 0)
    }

    #[test]
    fn specialized_viewers_follow_their_metadata_routes() {
        let (catalog, requests) = crate::test_support::discover(
            SPEC,
            "https://museum.example/viewer/page",
            &[
                (br#"<script>accessnumber='object42';</script>"#, None),
                (br#"<imagefile format="zoomify">https://museum.example/images/object42</imagefile>"#, None),
                (XML, None),
            ],
        );
        assert_eq!(
            requests[1].uri,
            "https://museum.example/scripts/XMLBroker.new.php?Lang=2&contentType=IMAGES&contentID=object42"
        );
        assert_eq!(
            requests[2].uri,
            "https://museum.example/images/object42/ImageProperties.xml"
        );
        assert_eq!(
            first_tile(catalog.unwrap()),
            "https://museum.example/images/object42/TileGroup0/0-0-0.jpg"
        );

        let (catalog, requests) = crate::test_support::discover(
            SPEC,
            "https://museum.example/viewer/page",
            &[
                (
                    br#"<div class="ete-openlayers-src"><template>wrong/path</template>../images/map</div>"#,
                    None,
                ),
                (XML, None),
            ],
        );
        assert_eq!(
            requests[1].uri,
            "https://museum.example/images/map/ImageProperties.xml"
        );
        assert_eq!(
            first_tile(catalog.unwrap()),
            "https://museum.example/images/map/TileGroup0/0-0-0.jpg"
        );
    }

    #[test]
    fn tile_urls_request_sibling_metadata() {
        let (catalog, requests) = crate::test_support::discover(
            SPEC,
            "https://example.com/images/book/TileGroup0/3-0-0.jpg?token=secret",
            &[(XML, None)],
        );
        assert_eq!(
            requests[0].uri,
            "https://example.com/images/book/ImageProperties.xml?token=secret"
        );
        assert_eq!(
            first_tile(catalog.unwrap()),
            "https://example.com/images/book/TileGroup0/0-0-0.jpg"
        );
    }

    #[test]
    fn viewer_pages_resolve_metadata_and_tile_bases() {
        let cases: &[(&str, &[u8], &str, &str)] = &[
            (
                "https://fixtures.test/zoomify-base-href/product.html",
                br#"<base href="https://fixtures.test/zoomify-base-href/assets/"><script>Z.showImage("viewer", "maps/sample"); Z.showImage("viewer", "maps/missing");</script>"#,
                "https://fixtures.test/zoomify-base-href/assets/maps/sample/ImageProperties.xml",
                "https://fixtures.test/zoomify-base-href/assets/maps/sample/TileGroup0/0-0-0.jpg",
            ),
            (
                "https://museum.example/viewer/object",
                br#"<script>Z.showImage("viewer", "https://museum.example/proxy/OBJECT_ID/");</script>"#,
                "https://museum.example/proxy/OBJECT_ID/ImageProperties.xml",
                "https://museum.example/proxy/OBJECT_ID/TileGroup0/0-0-0.jpg",
            ),
        ];
        for (input, page, metadata, tile) in cases {
            let (catalog, requests) =
                crate::test_support::discover(SPEC, input, &[(page, None), (XML, None)]);
            let catalog = catalog.unwrap_or_else(|error| panic!("{input}: {error}"));
            assert_eq!(requests[1].uri, *metadata, "{input}");
            assert_eq!(first_tile(catalog), *tile, "{input}");
        }
    }

    #[test]
    fn redirected_pages_and_metadata_keep_the_right_tile_bases() {
        // A redirected viewer page resolves showImage paths against the final
        // page URL, while redirected metadata keeps the requested tile base.
        let (catalog, requests) = crate::test_support::discover(
            SPEC,
            "https://museum.example/object/12",
            &[
                (
                    br#"<script>Z.showImage("viewer", "tiles");</script>"#,
                    Some("https://cdn.example/viewer/12/index.html"),
                ),
                (XML, None),
            ],
        );
        catalog.unwrap();
        assert_eq!(
            requests[1].uri,
            "https://cdn.example/viewer/12/tiles/ImageProperties.xml"
        );

        let (catalog, _) = crate::test_support::discover(
            SPEC,
            "https://origin.example/book/ImageProperties.xml",
            &[(XML, Some("https://cdn.example/metadata/content.xml"))],
        );
        assert_eq!(
            first_tile(catalog.unwrap()),
            "https://origin.example/book/TileGroup0/0-0-0.jpg"
        );
    }

    #[test]
    fn extracts_general_zoomify_declarations() {
        let input = "https://example.com/page";
        for (page, expected) in [
            (
                r#"if (a<b) showImage("viewer", "/zoomify");"#,
                "https://example.com/zoomify/ImageProperties.xml",
            ),
            (
                r#"var zoomifyImagePath = "/zoomify";"#,
                "https://example.com/zoomify/ImageProperties.xml",
            ),
            (
                r#"Z.showImage(container("viewer, main", { controls: [1, 2] }), "maps/\u0061?token=exact%2Bvalue&v=2");"#,
                "https://example.com/maps/a/ImageProperties.xml?token=exact%2Bvalue&v=2",
            ),
            (
                r#"const html = '<script src="x.js"></script><div>'; showImage(viewer, "/zoomify");"#,
                "https://example.com/zoomify/ImageProperties.xml",
            ),
            (
                r#"<body onload='Z.showImage("viewer", "https://example.com/proxy/IMAGE_ID/")'>"#,
                "https://example.com/proxy/IMAGE_ID/ImageProperties.xml",
            ),
            (
                r#"<body onload='Z.showImage("viewer", "unused")'>
                    <script>zoomifyImagePath = 'maps\/first';</script>"#,
                "https://example.com/maps/first/ImageProperties.xml",
            ),
        ] {
            let (catalog, requests) =
                crate::test_support::discover(SPEC, input, &[(page.as_bytes(), None), (XML, None)]);
            catalog.unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[1].uri, expected);
        }
    }

    #[test]
    fn refuses_partial_paths_from_dynamic_expressions() {
        for script in [
            r#"Z.showImage("viewer", "./zif/" + unknown + ".zif");"#,
            r#"Z.showImage("viewer", "./zif/" + getName() + ".zif");"#,
            r#"var name = 'known'; name += getName(); Z.showImage("viewer", './zif/' + name + '.zif');"#,
            r#"zoomifyImagePath = '/partial/' + unknown;"#,
            r#"<pre>{"type": "zoomifytileservice", "tilesUrl": "/displayed-not-executed"}</pre>"#,
            r#"<script>var viewer = {type: 'zoomifytileservice'}, config = {tilesUrl: '/other'};</script>"#,
        ] {
            let (result, requests) = crate::test_support::discover(
                SPEC,
                "https://example.com/page",
                &[(script.as_bytes(), None)],
            );
            assert!(result.is_err(), "{script}");
            assert_eq!(requests.len(), 1, "{script}");
        }
    }

    #[test]
    fn site_specific_url_assignments_use_the_script_value() {
        for (page, expected) in [
            (
                "https://www.ngv.vic.gov.au/explore/collection/work/3867/",
                "https://www.ngv.vic.gov.au/maps/first/ImageProperties.xml?token=exact%2Bvalue&v=2",
            ),
            (
                "https://biblio.unibe.ch/web-apps/maps/zoomify.php",
                "https://biblio.unibe.ch/maps/first/ImageProperties.xml?token=exact%2Bvalue&v=2",
            ),
        ] {
            let html = br#"<pre>var url = '/unrelated';</pre><script>
                // var url = '/comment';
                var url = '\/maps\/first?token=exact%2Bvalue\u0026v=2';
            </script>"#;
            let (catalog, requests) =
                crate::test_support::discover(SPEC, page, &[(html, None), (XML, None)]);
            catalog.unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[1].uri, expected);
        }
    }

    #[test]
    fn viewer_zif_paths_follow_the_container_with_a_bounded_header_request() {
        let source = r#"<base href="https://images.test/maps/"><script>var thisimg="004672986_o"; Z.showImage("viewer", "./zif/" + thisimg + ".zif?token=secret");</script>"#;
        let (_, requests) = crate::test_support::discover(
            SPEC,
            "https://viewer.test/page",
            &[(source.as_bytes(), None)],
        );
        assert_eq!(requests.len(), 2);
        let request = &requests[1];
        assert_eq!(
            request.uri,
            "https://images.test/maps/zif/004672986_o.zif?token=secret"
        );
        assert_eq!(request.header("range"), Some("bytes=0-15"));
    }

    #[test]
    fn unrelated_pages_are_rejected() {
        for page in [
            br#"<html><body>ordinary page</body></html>"#.as_slice(),
            br#"<script>var url = '/zoomify';</script>"#,
        ] {
            let (result, _) =
                crate::test_support::discover(SPEC, "https://example.com/page", &[(page, None)]);
            assert!(matches!(
                result,
                Err(DiscoveryError::NoCandidateAccepted { .. })
            ));
        }
    }

    #[test]
    fn inline_pyramid_includes_single_tile_and_floors_odd_dimensions() {
        for (width, height, expected) in [
            (200, 100, &[(200, 100, 0)][..]),
            (513, 513, &[(256, 256, 0), (513, 513, 1)]),
            (
                1027,
                1027,
                &[(256, 256, 0), (513, 513, 1), (1027, 1027, 10)],
            ),
        ] {
            let actual: Vec<_> = openseadragon_levels(width, height, 256)
                .into_iter()
                .map(|level| (level.size.x, level.size.y, level.tiles_before))
                .collect();
            assert_eq!(actual, expected);
        }
    }

    fn assert_inline_page(name: &str, page: &[u8], base: &str) {
        let (catalog, requests) = crate::test_support::discover(
            SPEC,
            "https://www.geographicus.com/P/AntiqueMap/example",
            &[(page, None)],
        );
        let catalog = catalog.unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(requests.len(), 1, "{name}");
        assert_eq!(catalog.len(), 2, "{name}");
        let DiscoveredEntry::Ready(first) = &catalog.entries()[0] else {
            panic!("inline Zoomify sources must be ready");
        };
        let DiscoveredEntry::Ready(second) = &catalog.entries()[1] else {
            panic!("inline Zoomify sources must be ready");
        };
        assert!(first.warnings.is_empty(), "{name}");
        assert_eq!(
            first.title.as_deref(),
            Some("Cowboys-mora-1941-3"),
            "{name}"
        );
        assert_eq!(
            second.title.as_deref(),
            Some("Cowboys-mora-1941-3-image2"),
            "{name}"
        );
        assert_eq!(first.levels.len(), 7, "{name}");
        for (image, title) in [
            (first, "Cowboys-mora-1941-3"),
            (second, "Cowboys-mora-1941-3-image2"),
        ] {
            let TileSource::Grid(plan) = &image.levels[0].source else {
                panic!("inline Zoomify levels must be grids");
            };
            let first_tile = grid_tile(plan, 0);
            assert_eq!(
                resource_uri(&first_tile.source),
                format!("{base}{title}/TileGroup0/0-0-0.jpg"),
                "{name}"
            );
        }
    }

    #[test]
    fn inline_tile_services_complete_without_metadata_fetch() {
        // Regression: the service cap must count matched services, never the
        // unrelated JSON objects that real pages carry ahead of the viewer
        // (geographicus.com ships dozens of analytics/bootstrap objects before
        // its OpenSeadragon `tileSources` block).
        let mut noisy = String::from("<html><body>");
        noisy.extend((0..12).map(|index| {
            format!("<script>var config{index} = {{type: \"other\", width: {index}, height: 1}};</script>")
        }));
        noisy.push_str(r#"<script>viewer = OpenSeadragon({ tileSources: [ { type: "zoomifytileservice", width: 7066, height: 9380, tilesUrl: "/mm5/graphics/zoomify/Cowboys-mora-1941-3/", tileSize: 256 }, { type: "zoomifytileservice", width: 3020, height: 5000, tilesUrl: "/mm5/graphics/zoomify/Cowboys-mora-1941-3-image2/", tileSize: 256 } ] });</script></body></html>"#);
        assert_inline_page(
            "unrelated JSON objects before the viewer",
            noisy.as_bytes(),
            "https://www.geographicus.com/mm5/graphics/zoomify/",
        );
        assert_inline_page("inline tileSources", br#"<html><head><base href="https://www.geographicus.com/mm5/" /></head><body><script>viewer = OpenSeadragon({ tileSources: [ { type: "zoomifytileservice", width: 7066, height: 9380, tilesUrl: "/mm5/graphics/00000001/zoomify/Cowboys-mora-1941-3/", tileSize: 256, fileFormat: 'jpg' }, { type: "zoomifytileservice", width: 3020, height: 5000, tilesUrl: "/mm5/graphics/00000001/zoomify/Cowboys-mora-1941-3-image2/", tileSize: 256, fileFormat: 'jpg' } ] });</script></body></html>"#, "https://www.geographicus.com/mm5/graphics/00000001/zoomify/");
    }

    #[test]
    fn inline_service_accepts_string_dimensions_and_any_case() {
        let services: Vec<InlineService> = crate::test_support::resource(
            "https://example.com/page",
            br#"Server warning <script type="application/json">{type: 'ZoomifyTileService', width: "1024",
                height: '768', tilesUrl: "/z/", tileSize: "64",};</script>"#,
            |resource| inline_tile_services(resource).collect(),
        );
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].width, 1024);
        assert_eq!(services[0].height, 768);
        assert_eq!(services[0].tile_size, 64);
        assert_eq!(services[0].tiles_url, "https://example.com/z");
    }

    #[test]
    fn inline_config_without_geometry_falls_back_to_xml() {
        let (catalog,requests)=crate::test_support::discover(SPEC,"https://example.com/page",&[(br#"<script>var config = {"type": "zoomifytileservice", "tilesUrl": "/zoomify"};</script>"#,None),(XML,None)]);
        catalog.unwrap();
        assert_eq!(
            requests[1].uri,
            "https://example.com/zoomify/ImageProperties.xml"
        );
    }

    fn ready_image(url: &str, contents: &[u8]) -> ResolvedImage {
        match image_properties(crate::core::DiscoveryResource::new(url, contents))
            .and_then(|step| step.compile("zoomify"))
            .unwrap()
            .into_entries()
            .pop()
            .unwrap()
        {
            DiscoveredEntry::Ready(image) => image,
            DiscoveredEntry::Deferred(_) => panic!("Zoomify is resolved"),
        }
    }

    fn levels(url: &str, contents: &[u8]) -> Vec<ResolvedLevel> {
        ready_image(url, contents).levels
    }

    #[test]
    fn zoomify_one_tile_overview_and_fractional_level_count_toward_tile_groups() {
        let contents =
            br#"<IMAGE_PROPERTIES WIDTH="16425" HEIGHT="12693" TILESIZE="256" NUMTILES="4388"/>"#;
        let base = "https://charts.test/sample";
        let image = ready_image(&format!("{base}/ImageProperties.xml"), contents);
        assert!(image.warnings.is_empty());
        assert_eq!(image.levels.len(), 8);

        for (level, ordinal, path) in [
            (0, 0, "TileGroup0/0-0-0.jpg"),
            (1, 1, "TileGroup0/1-1-0.jpg"),
            (7, 0, "TileGroup4/7-0-0.jpg"),
            (7, 141, "TileGroup4/7-11-2.jpg"),
            (7, 142, "TileGroup5/7-12-2.jpg"),
        ] {
            let TileSource::Grid(grid) = &image.levels[level].source else {
                panic!("Zoomify levels must be grids");
            };
            assert_eq!(grid_tile_uri(grid, ordinal), format!("{base}/{path}"));
        }
    }

    #[test]
    fn panorama_preserves_tile_order_and_normalized_levels() {
        let contents = br#"<IMAGE_PROPERTIES WIDTH="174550" HEIGHT="16991" NUMTILES="61284" NUMIMAGES="1" VERSION="1.8" TILESIZE="256"/>"#;
        let levels = levels("http://x.fr/y/ImageProperties.xml?t", contents);
        assert_eq!(levels.len(), 11);
        let areas: Vec<_> = levels
            .iter()
            .map(|level| level.source.image_size().unwrap().area())
            .collect();
        assert!(areas.windows(2).all(|pair| pair[0] <= pair[1]));
        let TileSource::Grid(plan) = &levels[3].source else {
            unreachable!()
        };
        let urls: Vec<_> = plan
            .tiles_row_major()
            .take(2)
            .map(Result::unwrap)
            .map(|tile| resource_uri(&tile.source).to_owned())
            .collect();
        assert_eq!(
            urls.join(","),
            "http://x.fr/y/TileGroup0/3-0-0.jpg,http://x.fr/y/TileGroup0/3-1-0.jpg"
        );
    }

    #[test]
    fn titles_and_warnings_are_retained() {
        let image = ready_image("http://example.com/images/manuscript123/ImageProperties.xml", br#"<IMAGE_PROPERTIES WIDTH="12000" HEIGHT="9788" NUMTILES="2477" NUMIMAGES="1" VERSION="1.8" TILESIZE="256"/>"#);
        assert_eq!(image.title.as_deref(), Some("manuscript123"));
        let image = ready_image("http://example.com/ImageProperties.xml", br#"<IMAGE_PROPERTIES WIDTH="500" HEIGHT="500" NUMTILES="9" NUMIMAGES="1" VERSION="1.8" TILESIZE="256"/>"#);
        assert_eq!(image.title.as_deref(), Some("example.com"));
        assert_eq!(
            image.warnings,
            ["Zoomify tile count mismatch: computed 5, metadata declares 9"]
        );
    }

    #[test]
    fn full_resolution_only_numtiles_uses_the_full_level() {
        let image = ready_image(
            "https://fixtures.test/zoomify-full-numtiles/ImageProperties.xml",
            br#"<IMAGE_PROPERTIES WIDTH="10240" HEIGHT="1792" NUMTILES="280" NUMIMAGES="1" VERSION="1.8" TILESIZE="256"/>"#,
        );
        let TileSource::Grid(plan) = &image.levels.last().unwrap().source else {
            unreachable!()
        };
        assert_eq!(plan.count(), 280);
        let urls: Vec<_> = plan
            .tiles_row_major()
            .map(Result::unwrap)
            .map(|tile| resource_uri(&tile.source).to_owned())
            .collect();
        assert!(urls.iter().all(|url| url.contains("/TileGroup0/")));
        assert!(urls.iter().any(|url| url.ends_with("/6-16-6.jpg")));
    }
}
