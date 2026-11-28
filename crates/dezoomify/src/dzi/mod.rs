//! Pure discovery for Deep Zoom Image descriptors.

use std::sync::{Arc, LazyLock};

use dzi_file::DziFile;
use regex::Regex;

use crate::Vec2d;
use crate::core::discovery::{
    CallName::Suffix,
    Metadata, ScriptSelector,
    Specificity::{High, Low},
    any, css, image_url, metadata, url_matches, viewer, xml_metadata,
};
use crate::core::{
    CatalogPlan, DiscoveryError, DiscoveryResource, DiscoveryRoute, FormatSpec, Grid, ImagePlan,
    ParsedResource, RejectionKind, Request, ResolvedLevel,
};
use crate::json_utils::all_json;

mod dzi_file;
mod universum;

static TILE_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("_files/\\d+/\\d+_\\d+\\.(jpe?g|png)$").expect("constant DZI tile pattern")
});
const ROUTES: &[DiscoveryRoute] = &[
    universum::VIEWER_ROUTE,
    universum::METADATA_ROUTE,
    image_url(is_tile_url)
        .resolve_metadata(tile_metadata)
        .then_decode(decode_catalog),
    viewer(url_matches(is_bl_viewer_url).specificity(High))
        .resolve_metadata(bl_metadata)
        .then_decode(decode_catalog),
    viewer(url_matches(is_nla_view_url).specificity(High))
        .resolve_metadata(nla_metadata)
        .then_decode(decode_catalog),
    viewer(url_matches(is_polona_item_url).specificity(High)).decode(follow_polona_json),
    metadata(url_matches(is_polona_json_url))
        .decode(follow_polona_dzi)
        .non_canonical(),
    paris::ARK_ROUTE,
    paris::MANIFEST_ROUTE.then_decode(decode_catalog),
    DiscoveryRoute::reference(
        ScriptSelector::CallArgument(&[Suffix("Seadragon.embed")], 2).literal(),
    )
    .then_decode(decode_catalog),
    viewer(any().specificity(High)).try_decode(follow_wdl_template),
    DiscoveryRoute::reference(
        ScriptSelector::ConfiguredUrl(Some(Suffix("openDzi")))
            .matching(|url| has_link_extension(url, ".dzi")),
    ),
    DiscoveryRoute::reference(
        ScriptSelector::CallArgument(&[Suffix("openDzi")], 0)
            .matching(|url| has_link_extension(url, ".xml")),
    ),
    viewer(css("[dzi]"))
        .follow_attribute("dzi")
        .then_decode(decode_catalog),
    viewer(any().specificity(High)).try_decode(follow_dzi_option),
    DiscoveryRoute::reference(
        ScriptSelector::ConfiguredUrl(None).matching(|url| has_link_extension(url, ".xml")),
    )
    .specificity(Low),
    metadata(url_matches(is_dzi_url)).decode(decode_catalog),
    xml_metadata::<DziFile>(),
    metadata(any()).try_decode(embedded_metadata),
];

pub const SPEC: FormatSpec = FormatSpec::new("deepzoom", ROUTES)
    .with_display_name("Seadragon (Deep Zoom Image)")
    .with_file_extensions(&["dzi", "xml"]);

fn is_tile_url(input: &str) -> bool {
    TILE_URL.is_match(input) && describes_path(input, |path| TILE_URL.is_match(path))
}

fn is_dzi_url(input: &str) -> bool {
    describes_path(input, |path| path.ends_with(".dzi"))
}

fn describes_path(input: &str, matches: impl Fn(&str) -> bool) -> bool {
    crate::core::uri::parse_uri(input).is_ok_and(|url| {
        matches(url.path())
            || url.query_pairs().any(|(key, value)| {
                (key == "filename" || key.eq_ignore_ascii_case("DeepZoom")) && matches(&value)
            })
    })
}

fn is_metadata_link(url: &str) -> bool {
    has_link_extension(url, ".dzi") || has_link_extension(url, ".xml")
}

fn has_link_extension(url: &str, extension: &str) -> bool {
    !url.contains(['<', '>'])
        && url.split(['?', '#']).any(|part| {
            part.len() > extension.len()
                && part.as_bytes()[part.len() - extension.len()..]
                    .eq_ignore_ascii_case(extension.as_bytes())
        })
}

fn follow_dzi_option(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    let mut values = resource
        .script_values(ScriptSelector::Named("dzi"))
        .filter_map(|option| {
            let value = option.string()?.trim();
            (!value.is_empty()).then_some((option.position().0, value))
        });
    let (script, first) = values.next()?;
    let reference = values
        .take_while(|(source, _)| *source == script)
        .last()
        .map_or(first, |(_, value)| value);
    Some(Ok(resource
        .follow_relative(reference)
        .decode_with(decode_catalog)))
}

static WDL_VIEW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"view/(\d+)/(\d+)").expect("constant WDL view pattern"));

fn follow_wdl_template(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    let template = resource
        .script_values(ScriptSelector::Named("dziUrlTemplate"))
        .find_map(|value| {
            let template = value
                .string()
                .or_else(|| value.same_object_string("template"))?;
            has_link_extension(template, ".dzi").then_some(template)
        })?;
    Some(expand_wdl_template(resource, template))
}

fn expand_wdl_template(
    resource: DiscoveryResource<'_>,
    template: &str,
) -> Result<ParsedResource, DiscoveryError> {
    let view = WDL_VIEW_RE.captures(resource.uri()).ok_or_else(|| {
        DiscoveryError::InvalidMetadata("WDL page URL has no view coordinates".into())
    })?;
    let url = template
        .replace("{group}", &view[1])
        .replace("{index}", &view[2]);
    Ok(resource.follow_relative(&url).decode_with(decode_catalog))
}

fn tile_metadata(input: &str) -> Result<Request, DiscoveryError> {
    let matched = TILE_URL
        .find(input)
        .ok_or_else(|| DiscoveryError::InvalidMetadata("not a DZI tile URL".into()))?;
    Ok(Request::new(format!("{}.dzi", &input[..matched.start()])))
}

fn is_bl_viewer_url(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| {
        url.host_str()
            .is_some_and(|host| host == "bl.uk" || host.ends_with(".bl.uk"))
            && url.path() == "/manuscripts/Viewer.aspx"
            && url
                .query_pairs()
                .any(|(name, value)| name == "ref" && !value.is_empty())
    })
}

#[allow(clippy::unnecessary_wraps)]
fn bl_metadata(input: &str) -> Result<Request, DiscoveryError> {
    // British Library viewer pages rewrite to their Proxy metadata endpoint:
    // `Viewer.aspx` becomes `Proxy.ashx` and `ref=<id>` becomes `view=<id>.xml`.
    static BL_REF_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"ref=([^&]*)").expect("constant BL ref pattern"));
    Ok(Request::new(BL_REF_RE.replace(
        &input.replace("Viewer.aspx", "Proxy.ashx"),
        "view=$1.xml",
    )))
}

fn is_polona_item_url(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| {
        matches!(url.host_str(), Some("polona.pl" | "www.polona.pl"))
            && matches!(url.path_segments().map(Iterator::collect::<Vec<_>>).as_deref(),
                Some(["item", id, _, ..]) if id.parse::<u64>().is_ok())
    })
}

fn is_nla_view_url(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| {
        url.host_str()
            .is_some_and(|host| host == "nla.gov.au" || host.ends_with(".nla.gov.au"))
            && url.path().ends_with("/view")
    })
}

fn nla_metadata(input: &str) -> Result<Request, DiscoveryError> {
    // National Library of Australia viewer pages expose extensionless DZI
    // metadata next to the viewer path: `.../view` becomes `.../dzi`.
    let url = url::Url::parse(input)
        .and_then(|url| url.join("dzi"))
        .map_err(|error| DiscoveryError::InvalidMetadata(error.to_string()))?;
    Ok(Request::new(url.to_string()))
}

fn is_polona_json_url(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| {
        matches!(url.host_str(), Some("polona.pl" | "www.polona.pl"))
            && matches!(url.path().trim_end_matches('/').split('/').collect::<Vec<_>>().as_slice(),
                ["", "resources", "item", id] if id.parse::<u64>().is_ok())
            && url
                .query_pairs()
                .any(|(name, value)| name == "format" && value == "json")
    })
}

fn follow_polona_json(resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    static ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"polona\.pl/item/(\d+)/").expect("constant Polona item pattern")
    });
    let id = ITEM_RE
        .captures(resource.uri())
        .and_then(|captures| captures.get(1))
        .map(|capture| capture.as_str().to_owned())
        .ok_or_else(|| DiscoveryError::InvalidMetadata("Polona item URL has no id".into()))?;
    Ok(ParsedResource::FollowIntermediate(
        Request::new(format!("http://polona.pl/resources/item/{id}/?format=json")),
        follow_polona_dzi,
    ))
}

fn follow_polona_dzi(resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    let context = resource.context();
    static PAGE_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"polona\.pl/item/\d+/(\d+)").expect("constant Polona page pattern")
    });
    let page: usize = context
        .resources()
        .find_map(|prior| PAGE_RE.captures(prior.uri()))
        .and_then(|captures| captures.get(1))
        .and_then(|capture| capture.as_str().parse().ok())
        .ok_or_else(|| DiscoveryError::InvalidMetadata("Polona JSON has no item context".into()))?;
    let manifest: serde_json::Value =
        serde_json::from_slice(resource.bytes()).map_err(|error| {
            DiscoveryError::InvalidMetadata(format!("invalid Polona JSON: {error}"))
        })?;
    let dzi = manifest
        .get("pages")
        .and_then(|pages| pages.get(page))
        .and_then(|page| page.get("dzi_url"))
        .and_then(|url| url.as_str())
        .ok_or_else(|| DiscoveryError::InvalidMetadata("Polona JSON has no page DZI URL".into()))?;
    Ok(ParsedResource::FollowWith(
        Request::new(dzi.to_owned()),
        decode_catalog,
    ))
}

mod paris;

impl Metadata for DziFile {
    fn decode(self, resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
        catalog_from_dzi(resource.final_uri(), [self]).map(ParsedResource::Catalog)
    }
}

fn embedded_metadata(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    let mut images = all_json::<DziFile>(resource.bytes()).peekable();
    images.peek()?;
    Some(catalog_from_dzi(resource.final_uri(), images).map(ParsedResource::Catalog))
}

fn decode_catalog(resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    let (url, contents) = (resource.final_uri(), resource.bytes());
    let xml_result = quick_xml::de::from_reader::<_, DziFile>(contents);
    let xml_err = xml_result.as_ref().err().map(ToString::to_string);
    let parsed = xml_result
        .ok()
        .into_iter()
        .chain(all_json::<DziFile>(contents))
        .collect::<Vec<_>>();
    if parsed.is_empty() {
        let detail = xml_err.map(|e| format!(": {e}")).unwrap_or_default();
        return Err(DiscoveryError::InvalidMetadata(format!(
            "unable to parse DZI metadata{detail}"
        )));
    }
    catalog_from_dzi(url, parsed).map(ParsedResource::Catalog)
}

fn catalog_from_dzi(
    url: &str,
    images: impl IntoIterator<Item = DziFile>,
) -> Result<CatalogPlan, DiscoveryError> {
    images
        .into_iter()
        .map(|image| {
            let mut prefix = image.base_url(url);
            // Descriptor bases are directories except for query endpoints such as `?tile=`.
            if !prefix.ends_with(['=', '/']) {
                prefix.push('/');
            }
            image_plan(
                &prefix,
                image.get_size(),
                image.tile_size,
                image.overlap,
                image.format,
                image.title,
            )
        })
        .collect::<Result<Vec<_>, _>>()
        .map(CatalogPlan::images)
}

/// Append tile names verbatim: a prefix can end in a query value or a directory separator.
pub(crate) fn image_plan(
    tile_prefix: &str,
    image_size: Vec2d,
    tile_size: u32,
    overlap: u32,
    format: String,
    title: Option<String>,
) -> Result<ImagePlan, DiscoveryError> {
    if tile_size == 0 {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid DZI zero tile size".into(),
        ));
    }
    if image_size.x == 0 || image_size.y == 0 {
        return Err(DiscoveryError::rejected(
            RejectionKind::NoImage,
            "the document declares an empty image",
        ));
    }
    let title = title.filter(|title| !title.trim().is_empty()).or_else(|| {
        tile_prefix
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .map(|s| s.trim_end_matches("_files").to_owned())
    });
    let tile_prefix: Arc<str> = tile_prefix.into();
    let format: Arc<str> = format.into();
    let max_level = u32::BITS - (image_size.x.max(image_size.y) - 1).leading_zeros();
    let mut levels = std::iter::successors(Some(image_size), |size| {
        (size.x > 1 || size.y > 1).then(|| size.ceil_div(2))
    })
    .zip((0..=max_level).rev())
    .enumerate()
    .map(|(ordinal, (size, zoom))| {
        let tile_prefix = Arc::clone(&tile_prefix);
        let format = Arc::clone(&format);
        let source = Grid::with_requests(size, tile_size.into(), overlap.into(), move |tile| {
            Request::new(format!(
                "{tile_prefix}{zoom}/{}_{}.{format}",
                tile.coord.column, tile.coord.row
            ))
        })
        .map_err(|error| DiscoveryError::InvalidMetadata(format!("invalid DZI grid: {error}")))?;
        Ok(ResolvedLevel::new(source).with_title(Some(format!("DZI level {ordinal}"))))
    })
    .collect::<Result<Vec<_>, DiscoveryError>>()?;
    levels.reverse();
    Ok(ImagePlan::new(title, levels))
}

#[cfg(test)]
fn load_catalog(
    url: &str,
    contents: &[u8],
) -> Result<crate::core::DiscoveryCatalog, DiscoveryError> {
    decode_catalog(DiscoveryResource::new(url, contents))?.compile("deepzoom")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{DiscoveredEntry, TileSource};
    use crate::model::{Size, ViewerSource};
    use crate::test_support::ready_image;
    use crate::test_support::{grid_tile_uri, resource_uri};

    #[test]
    fn loaded_dzi_keeps_the_exact_query_prefix_format_and_overlap() {
        let source = ViewerSource::Dzi {
            base: "https://images.test/relay?token=a%2Bb&region=tile-".into(),
            size: Size {
                width: 513,
                height: 385,
            },
            tile_size: 256,
            overlap: 1,
            format: "JpEg".into(),
        };
        let page = "https://museum.test/page";
        let image = crate::viewer::compile_source(page, source).unwrap();
        assert_eq!(image.format, "deepzoom");
        assert_eq!(image.observed_on.as_deref(), Some(page));
        assert_eq!(image.source_url, None);
        let full = crate::test_support::grid(image.levels.last().unwrap());
        let last = crate::test_support::grid_tile(full, full.count() - 1);
        assert_eq!(
            resource_uri(&last.source),
            "https://images.test/relay?token=a%2Bb&region=tile-10/2_1.JpEg"
        );
        assert_eq!(last.destination, (511, 255).into());
        assert_eq!(last.expected_size, Some((2, 130).into()));
    }

    #[test]
    fn panorama_preserves_urls_overlap_and_normalized_level_order() {
        let contents = br#"<Image TileSize="256" Overlap="2" Format="jpg"><Size Width="600" Height="300"/></Image>"#;
        let catalog = load_catalog("http://x.fr/y/test.dzi", contents).unwrap();
        let DiscoveredEntry::Ready(image) = &catalog.entries()[0] else {
            panic!("DZI is immediately ready")
        };
        assert_eq!(image.title.as_deref(), Some("test"));
        let levels = ready_image(catalog).levels;
        assert_eq!(levels.len(), 11);
        assert!(
            levels
                .windows(2)
                .all(|pair| pair[0].source.image_size().unwrap().area()
                    <= pair[1].source.image_size().unwrap().area())
        );
        let TileSource::Grid(plan) = &levels[9].source else {
            panic!("DZI is a grid");
        };
        let urls: Vec<_> = plan
            .tiles_row_major()
            .take(2)
            .map(Result::unwrap)
            .map(|tile| resource_uri(&tile.source).to_owned())
            .collect();
        assert_eq!(
            urls.join(","),
            "http://x.fr/y/test_files/9/0_0.jpg,http://x.fr/y/test_files/9/1_0.jpg"
        );
    }

    #[test]
    fn parses_xml_with_bom_and_openseadragon_configuration() {
        let bom = "\u{feff}<Image TileSize=\"256\" Overlap=\"0\" Format=\"jpg\"><Size Width=\"6261\" Height=\"6047\"/></Image>";
        let catalog = load_catalog("http://test.com/test.xml", bom.as_bytes()).unwrap();
        assert_eq!(catalog.len(), 1);
        let image = ready_image(catalog);
        assert_eq!(
            image.levels.last().unwrap().source.image_size(),
            Some(Vec2d { x: 6261, y: 6047 })
        );
        let script = r#"OpenSeadragon({tileSources:{Image:{Url:"/example-images/highsmith/highsmith_files/",Format:"jpg",Overlap:"2",TileSize:"256",Size:{Height:"9221",Width:"7026"}}}});"#;
        let levels =
            ready_image(load_catalog("http://test.com/x/test.xml", script.as_bytes()).unwrap())
                .levels;
        let large = levels.last().unwrap();
        assert_eq!(large.source.image_size(), Some(Vec2d { x: 7026, y: 9221 }));
        let TileSource::Grid(plan) = &large.source else {
            unreachable!()
        };
        assert_eq!(
            grid_tile_uri(plan, 0),
            "http://test.com/example-images/highsmith/highsmith_files/14/0_0.jpg"
        );
    }
}
