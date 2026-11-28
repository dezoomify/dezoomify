#[cfg(test)]
use crate::test_support::{grid_tile, resource_uri};
use std::sync::Arc;

use std::sync::LazyLock;
use tile_info::{ImageInfo, TileInfo, TileSizeFormat};
use url::Url;

use crate::Vec2d;
use crate::core::discovery::{
    Metadata, ScriptSelector, Specificity::Medium, any, file_name, image_url, json_metadata,
    metadata, url_matches, viewer,
};
use crate::core::{
    AdaptiveSource, CatalogPlan, DeferredResource, DiscoveryCatalog, DiscoveryError,
    DiscoveryResource, DiscoveryRoute, FormatSpec, Grid, GridRequests, GridTile, ImagePlan,
    ObservationResult, ParsedResource, Request, ResolvedGrid, ResolvedLevel, TileRole, TileSource,
    TileSpec, resolve_relative,
};
use crate::json_utils::all_json;
use crate::model::ViewerIiifTile;

#[cfg(test)]
use crate::core::DiscoveredEntry;

mod contentdm;
mod emuseum;
mod gallica;
pub mod manifest_types;
mod micrio;
mod mirador;
mod national_gallery;
mod onb;
mod philadelphia;
pub mod tile_info;

#[cfg(test)]
mod title_tests;

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Document {
    #[serde(deserialize_with = "image_metadata")]
    Image(Box<ImageInfo>),
    Current(manifest_types::Manifest),
    Legacy(manifest_types::LegacyManifest),
}

fn image_metadata<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Box<ImageInfo>, D::Error> {
    let info = <ImageInfo as serde::Deserialize>::deserialize(decoder)?;
    if !info.has_distinctive_iiif_properties() {
        return Err(serde::de::Error::custom("not an IIIF image service"));
    }
    Ok(Box::new(info))
}

const ROUTES: &[DiscoveryRoute] = &[
    image_url(|uri| image_request_info(uri).is_some())
        .resolve_metadata(|uri| {
            Ok(image_request_info(uri).expect("route matched IIIF image request"))
        })
        .then_decode(decode),
    viewer(url_matches(has_manifest_parameter))
        .resolve_metadata(manifest_parameter)
        .then_decode(decode),
    mirador::ROUTE.then_decode(decode),
    gallica::ROUTE.then_decode(decode),
    onb::ROUTE.then_decode(decode),
    contentdm::RECORD_ROUTE.then_decode(contentdm::follow_info),
    contentdm::METADATA_ROUTE,
    micrio::ROUTE.then_decode(decode),
    national_gallery::ROUTES[0],
    national_gallery::ROUTES[1],
    philadelphia::ROUTE.then_decode(decode),
    emuseum::ROUTE,
    metadata(file_name("info.json").specificity(Medium)).decode(decode),
    metadata(url_matches(has_iiif_info_query)).decode(decode),
    metadata(file_name("manifest.json").specificity(Medium)).decode(decode),
    json_metadata::<Document>(),
    metadata(any()).try_decode(embedded_metadata),
    DiscoveryRoute::reference(ScriptSelector::Url.matching(is_info_reference))
        .specificity(Medium)
        .then_decode(decode),
];

/// IIIF format. See <https://iiif.io/>.
pub const SPEC: FormatSpec = FormatSpec::new("iiif", ROUTES)
    .with_display_name("IIIF")
    .with_file_extensions(&["json"]);

fn decode(resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    catalog(resource.final_uri(), resource.bytes()).map(ParsedResource::Complete)
}

impl Metadata for Document {
    fn decode(self, resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
        let infos = match self {
            Self::Current(manifest) => manifest.extract_image_infos(resource.final_uri()),
            Self::Legacy(manifest) => manifest.extract_image_infos(resource.final_uri()),
            Self::Image(info) => {
                return catalog_from_levels(levels_from_info(resource.final_uri(), *info)?)
                    .map(ParsedResource::Complete);
            }
        };
        if infos.is_empty() {
            return Err(DiscoveryError::rejected(
                crate::core::discovery::RejectionKind::NoImage,
                "no IIIF painting images",
            ));
        }
        Ok(ParsedResource::Catalog(catalog_from_manifest_info(infos)))
    }
}

fn embedded_metadata(
    resource: DiscoveryResource<'_>,
) -> Option<Result<ParsedResource, DiscoveryError>> {
    // A JSON document must decode as a whole. Scanning its children after a
    // schema failure would discard the distinction between a painting image,
    // its canvas and its service (and hide the original metadata error).
    if serde_json::from_slice::<serde::de::IgnoredAny>(resource.bytes()).is_ok() {
        return None;
    }
    let mut infos = crate::web_page::script_bodies(resource)
        .flat_map(all_json::<ImageInfo>)
        .filter(ImageInfo::has_distinctive_iiif_properties)
        .peekable();
    infos.peek()?;
    Some(
        infos
            .map(|info| levels_from_info(resource.final_uri(), info))
            .collect::<Result<Vec<_>, _>>()
            .map_err(DiscoveryError::from)
            .and_then(|levels| catalog_from_levels(levels.into_iter().flatten().collect()))
            .map(ParsedResource::Complete),
    )
}

#[test]
fn schema_org_primary_image_is_not_embedded_iiif_metadata() {
    let page = br#"<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"ImageObject","inLanguage":"it-IT","@id":"https://pinacotecabrera.org/collezioni/collezione-on-line/sposalizio-della-vergine/#primaryimage","url":"https://pinacotecabrera.org/wp-content/uploads/2024/11/Raffaello_Sposalizio-della-Vergine-scaled.jpg","contentUrl":"https://pinacotecabrera.org/wp-content/uploads/2024/11/Raffaello_Sposalizio-della-Vergine-scaled.jpg","width":1785,"height":2560,"caption":"Sposalizio delle vergine di Raffaello"}]}</script>"#;
    let resource = DiscoveryResource::new(
        "https://pinacotecabrera.org/collezioni/collezione-on-line/sposalizio-della-vergine/",
        page,
    );

    assert!(embedded_metadata(resource).is_none());
}

/// Determines the best title for an image from IIIF manifest metadata
#[must_use]
pub fn determine_title(image_info: &manifest_types::ExtractedImageInfo) -> Option<String> {
    let mut parts = Vec::new();

    if let Some(manifest_label) = &image_info.manifest_label {
        parts.push(manifest_label.as_str());
    }

    if let Some(metadata_title) = &image_info.metadata_title
        && !parts.contains(&metadata_title.as_str())
    {
        parts.push(metadata_title.as_str());
    }

    if let Some(canvas_label) = &image_info.canvas_label
        && !parts.contains(&canvas_label.as_str())
    {
        parts.push(canvas_label.as_str());
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" - "))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum IIIFError {
    #[error("Invalid IIIF info.json file: {0}")]
    JsonError(#[from] serde_json::Error),
    #[error("Could not parse IIIF manifest: {description}")]
    ManifestParseError { description: String },
    #[error("Invalid IIIF tile grid: {description}")]
    GeometryError { description: String },
}

impl From<IIIFError> for DiscoveryError {
    fn from(err: IIIFError) -> Self {
        Self::InvalidMetadata(err.to_string())
    }
}

fn has_manifest_parameter(uri: &str) -> bool {
    manifest_parameter_value(uri).is_some()
}

fn has_iiif_info_query(uri: &str) -> bool {
    Url::parse(uri).is_ok_and(|url| {
        url.query_pairs()
            .any(|(name, value)| name.eq_ignore_ascii_case("IIIF") && value.ends_with("/info.json"))
    })
}

fn manifest_parameter(uri: &str) -> Result<Request, DiscoveryError> {
    manifest_parameter_value(uri)
        .map(Request::new)
        .ok_or_else(|| DiscoveryError::InvalidMetadata("missing IIIF manifest parameter".into()))
}

fn manifest_parameter_value(uri: &str) -> Option<String> {
    let url = url::Url::parse(uri).ok()?;
    url.query_pairs()
        .find_map(|(name, value)| (name == "manifest").then(|| value.into_owned()))
        .or_else(|| {
            url.fragment().and_then(|fragment| {
                url::form_urlencoded::parse(fragment.trim_start_matches('?').as_bytes())
                    .find_map(|(name, value)| (name == "manifest").then(|| value.into_owned()))
            })
        })
        .filter(|value| !value.is_empty())
}

fn is_info_reference(uri: &str) -> bool {
    fn info_filename(path: &str) -> bool {
        let path = path
            .split_once("://")
            .map(|(_, rest)| rest)
            .or_else(|| path.strip_prefix("//"))
            .map_or(path, |host_and_path| {
                host_and_path.split_once('/').map_or("", |(_, path)| path)
            });
        !path.contains(['[', ']', '{', '}'])
            && path
                .rsplit('/')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("info.json"))
    }
    let without_fragment = uri.split('#').next().unwrap_or_default();
    let (path, query) = without_fragment
        .split_once('?')
        .unwrap_or((without_fragment, ""));
    info_filename(path)
        || query
            .split('&')
            .filter_map(|part| part.split_once('='))
            .any(|(key, value)| key.eq_ignore_ascii_case("iiif") && info_filename(value))
}
static IMAGE_REQUEST_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
    r"(?i)^(?P<base>https?://[^/?#]+/[^?#]+)/(?:full|square|\d+(?:,\d+){3}|pct:[\d.]+(?:,[\d.]+){3})/(?:\^?(?:max|full|\d+,\d+|\d+,|,\d+|pct:[\d.]+)|\^!?\d+,\d+)/!?\d+(?:\.\d+)?/[\w-]+\.(?:jpe?g|png|tiff?|webp|jp2|gif)(?P<query>\?[^#]*)?(?:#.*)?$",
).expect("constant IIIF image request pattern")
});

fn image_request_info(uri: &str) -> Option<Request> {
    if uri.to_ascii_lowercase().contains("?iiif=")
        && let Some((service, _)) = uri.rsplit_once("/full/")
    {
        return Some(Request::new(format!("{service}/info.json")));
    }
    let c = IMAGE_REQUEST_RE.captures(uri)?;
    Some(Request::new(format!(
        "{}/info.json{}",
        &c["base"],
        c.name("query").map_or("", |q| q.as_str())
    )))
}

#[test]
fn direct_image_request_url_maps_to_info_json() {
    let uri = "https://img.example/iiif/item.tif/0,0,256,256/256,256/0/default.jpg?v=1";
    let (_, requests) = crate::test_support::discover(SPEC, uri, &[]);
    assert_eq!(
        requests[0].uri,
        "https://img.example/iiif/item.tif/info.json?v=1"
    );
    assert!(image_request_info("https://img.example/photo.jpg").is_none());
}

fn catalog(uri: &str, contents: &[u8]) -> Result<DiscoveryCatalog, DiscoveryError> {
    let resource = DiscoveryResource::new(uri, contents);
    let parsed = match serde_json::from_slice::<Document>(contents) {
        Ok(document) => document.decode(resource),
        Err(error) => {
            if Url::parse(uri).is_ok_and(|url| url.path().ends_with("/info.json"))
                && let Ok(info) = serde_json::from_slice::<ImageInfo>(contents)
                && info.is_legacy_v1_info()
            {
                Document::Image(Box::new(info)).decode(resource)
            } else {
                Err(IIIFError::from(error).into())
            }
        }
    }?;
    parsed.compile("iiif")
}

fn catalog_from_manifest_info(image_infos: Vec<manifest_types::ExtractedImageInfo>) -> CatalogPlan {
    let resources = image_infos.into_iter().map(|image_info| {
        let title = determine_title(&image_info);
        DeferredResource {
            uri: image_info.image_uri,
            title,
            size: image_info.size,
            preview: image_info.preview,
            warnings: Vec::new(),
        }
    });
    CatalogPlan::deferred(resources)
}

/// Presentation metadata can declare enough capabilities for a small, complete
/// image request. This never resolves the deferred info.json or probes a tile.
fn manifest_preview(
    manifest_url: &str,
    service: &manifest_types::ImageService,
    size: Option<&crate::model::Size>,
) -> Option<crate::model::Tile> {
    let size = size?;
    let mut profile = service.profile.clone()?;
    if profile == tile_info::Profile::Reference("level1".into())
        && service.service_type == "ImageService3"
    {
        profile = tile_info::Profile::Reference("http://iiif.io/api/image/3/level1.json".into());
    }
    let scale = (size.width.max(size.height) / 160).max(1);
    let mut extent = Vec2d {
        x: size.width,
        y: size.height,
    }
    .ceil_div(scale);
    let info = ImageInfo {
        width: size.width,
        height: size.height,
        profile: Some(profile),
        ..Default::default()
    };
    if !info.supports_custom_size() {
        return None;
    }
    let size_format = info.preferred_size_format();
    if size_format == TileSizeFormat::Width {
        let height = u64::from(size.height) * u64::from(extent.x);
        let width = u64::from(size.width);
        if width == 0 || height.div_ceil(width) > 1024 {
            return None;
        }
        // Width-only services may round the proportional height either way.
        extent.y = u32::try_from((height / width).max(1)).ok()?;
    }
    // The body may describe a scaled image rather than native service pixels.
    // Request the full region so those dimensions never become a crop.
    let path = format!(
        "full/{}/0/{}.jpg",
        TileSizeFormatter {
            w: extent.x,
            h: extent.y,
            format: size_format,
            use_size_upscaling: false,
            force_width_only: false,
        },
        info.best_quality(),
    );
    let uri = append_tile_path(&resolve_relative(manifest_url, &service.id), &path);
    let grid = Grid::with_requests(extent, extent, Vec2d::default(), move |_| {
        Request::new(&uri)
    })
    .ok()?;
    crate::core::model::image_preview(&crate::core::ResolvedImage {
        levels: vec![ResolvedLevel::new(grid)],
        ..Default::default()
    })
}

#[test]
fn manifest_previews_use_declared_capabilities_and_image_dimensions() {
    let mut service = manifest_types::ImageService {
        id: "https://images.test/page".into(),
        service_type: "ImageService3".into(),
        profile: Some(tile_info::Profile::Reference("level2".into())),
        ..Default::default()
    };
    let size = crate::model::Size {
        width: 764,
        height: 1664,
    };
    let preview =
        manifest_preview("https://images.test/manifest.json", &service, Some(&size)).unwrap();
    assert_eq!(
        resource_uri(&preview.source),
        "https://images.test/page/full/77,167/0/default.jpg"
    );
    assert_eq!(
        preview.placement.canvas,
        Some(crate::model::Size {
            width: 77,
            height: 167
        })
    );
    assert!(manifest_preview("https://images.test/manifest.json", &service, None).is_none());
    for profile in [
        serde_json::json!("level0"),
        serde_json::json!({"unknown": true}),
        serde_json::Value::Null,
    ] {
        service.profile = serde_json::from_value(profile).ok();
        assert!(
            manifest_preview("https://images.test/manifest.json", &service, Some(&size)).is_none()
        );
    }
    service.profile = Some(tile_info::Profile::Reference(
        "http://iiif.io/api/image/2/level1.json".into(),
    ));
    let needle = crate::model::Size {
        width: 1,
        height: 100_000,
    };
    assert!(
        manifest_preview("https://images.test/manifest.json", &service, Some(&needle)).is_none()
    );
}

fn catalog_from_levels(mut levels: Vec<ResolvedLevel>) -> Result<DiscoveryCatalog, DiscoveryError> {
    let mut warnings = Vec::new();
    for level in &mut levels {
        for warning in level.warnings.drain(..) {
            if !warnings.contains(&warning) {
                warnings.push(warning);
            }
        }
    }
    ImagePlan::new(None, levels)
        .with_warnings(warnings)
        .compile("iiif")
}

#[cfg(test)]
fn levels(url: &str, raw_info: &[u8]) -> Result<Vec<ResolvedLevel>, DiscoveryError> {
    Ok(crate::test_support::ready_image(catalog(url, raw_info)?).levels)
}

fn levels_from_info(url: &str, mut image_info: ImageInfo) -> Result<Vec<ResolvedLevel>, IIIFError> {
    let removed_test_id = image_info.remove_test_id();
    image_info.resolve_relative_urls(url);
    let mut warnings = image_info.warnings();
    if removed_test_id {
        warnings.push("Removed probably invalid IIIF image identifier".into());
    }
    let tiles = image_info.tiles();
    TileService {
        image_size: image_info.size(),
        quality: image_info.best_quality(),
        format: image_info.best_format(),
        size_format: image_info.preferred_size_format(),
        size_upscaling: image_info.supports_v3_size_upscaling(),
        base_url: image_info.id.unwrap_or_else(|| service_base_url(url)),
    }
    .levels(tiles, &warnings)
}

pub(crate) fn viewer_image(
    id: &str,
    version: u8,
    image_size: Vec2d,
    tiles: Vec<ViewerIiifTile>,
    format: String,
) -> Result<ImagePlan, DiscoveryError> {
    let size_format = match version {
        2 => TileSizeFormat::Width,
        3 => TileSizeFormat::WidthHeight,
        _ => {
            return Err(DiscoveryError::InvalidMetadata(
                "unsupported viewer IIIF version".into(),
            ));
        }
    };
    let count = 1..=crate::viewer::MAX_LEVELS;
    if !count.contains(&tiles.len())
        || tiles
            .iter()
            .any(|tile| !count.contains(&tile.scale_factors.len()))
    {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid viewer IIIF tiles or scales".into(),
        ));
    }
    let service = TileService {
        base_url: id.to_owned(),
        image_size,
        quality: "default".into(),
        format,
        size_format,
        size_upscaling: false,
    };
    let tiles = tiles.into_iter().map(|tile| TileInfo {
        width: tile.width,
        height: Some(tile.height),
        scale_factors: tile.scale_factors,
    });
    Ok(ImagePlan::new(None, service.levels(tiles, &[])?))
}

struct TileService {
    image_size: Vec2d,
    base_url: String,
    quality: String,
    format: String,
    size_format: TileSizeFormat,
    size_upscaling: bool,
}

impl TileService {
    fn levels(
        self,
        tiles: impl IntoIterator<Item = TileInfo>,
        warnings: &[String],
    ) -> Result<Vec<ResolvedLevel>, IIIFError> {
        let service = Arc::new(self);
        let mut levels = Vec::new();
        for (ordinal, tile) in tiles.into_iter().enumerate() {
            let tile_size = tile.size();
            for scale_factor in tile.scale_factors {
                let source = IIIFLevel {
                    service: Arc::clone(&service),
                    scale_factor,
                    force_width_only: false,
                }
                .into_source(tile_size)?;
                levels.push(
                    ResolvedLevel::new(source)
                        .with_title(Some(format!("IIIF level {ordinal}")))
                        .with_scale_factor(Some(scale_factor))
                        .with_warnings(warnings.to_vec()),
                );
            }
        }
        Ok(levels)
    }
}

#[derive(Clone)]
struct IIIFLevel {
    service: Arc<TileService>,
    scale_factor: u32,
    force_width_only: bool,
}

impl IIIFLevel {
    fn image_size(&self) -> Vec2d {
        self.service.image_size.ceil_div(self.scale_factor)
    }

    fn use_size_upscaling(&self) -> bool {
        self.service.size_upscaling && self.scale_factor == 1
    }

    fn into_source(self, tile_size: Vec2d) -> Result<TileSource, IIIFError> {
        let invalid = |description: &str| IIIFError::GeometryError {
            description: description.into(),
        };
        if self.scale_factor == 0 {
            return Err(invalid("scale factor must be greater than zero"));
        }
        if tile_size.x == 0 || tile_size.y == 0 {
            return Err(invalid("IIIF tile dimensions must be greater than zero"));
        }
        let scaled_tile_size = tile_size
            .checked_mul(self.scale_factor.into())
            .ok_or_else(|| invalid("scaled IIIF tile dimensions overflow u32"))?;
        let level_size = self.image_size();
        let last_coord = level_size.ceil_div(tile_size) - Vec2d::square(1);
        if last_coord.checked_mul(scaled_tile_size).is_none() {
            return Err(invalid("scaled IIIF tile positions overflow u32"));
        }
        let grid = Grid::new(level_size, tile_size, Vec2d::default(), self.clone())
            .map_err(|error| invalid(&error.to_string()))?;
        Ok(if self.use_size_upscaling() {
            TileSource::Adaptive(AdaptiveSource::IiifUpscaling(IiifUpscalingProbe {
                declared: grid,
                requests: self,
            }))
        } else {
            TileSource::Grid(grid)
        })
    }
}

impl GridRequests for IIIFLevel {
    fn request(&self, tile: GridTile) -> crate::model::TileSource {
        let col_and_row_pos: Vec2d = tile.coord.into();
        let scaled_tile_size = tile
            .cell_size
            .checked_mul(Vec2d::square(self.scale_factor))
            .expect("IIIF scaled tile dimensions were validated");
        let xy_pos = col_and_row_pos
            .checked_mul(scaled_tile_size)
            .expect("IIIF scaled tile positions were validated");
        let scaled_tile_size = scaled_tile_size.min(self.service.image_size - xy_pos);
        let tile_size = scaled_tile_size.ceil_div(self.scale_factor);
        let path = format!(
            "{x},{y},{img_w},{img_h}/{tile_size}/{rotation}/{quality}.{format}",
            x = xy_pos.x,
            y = xy_pos.y,
            img_w = scaled_tile_size.x,
            img_h = scaled_tile_size.y,
            tile_size = TileSizeFormatter {
                w: tile_size.x,
                h: tile_size.y,
                format: self.service.size_format,
                use_size_upscaling: self.use_size_upscaling(),
                force_width_only: self.force_width_only,
            },
            rotation = 0,
            quality = self.service.quality,
            format = self.service.format,
        );
        Request::new(append_tile_path(&self.service.base_url, &path)).into()
    }
}

/// Full-resolution IIIF 3 size-upscaling compatibility only: some services
/// require a caret-prefixed width instead of the ordinary width/height form.
/// Other IIIF levels have metadata-defined geometry and need no serial probe.
#[derive(Clone, Debug)]
pub struct IiifUpscalingProbe {
    pub(crate) declared: Grid,
    requests: IIIFLevel,
}

impl IiifUpscalingProbe {
    #[allow(clippy::result_large_err)]
    pub(crate) async fn resolve(
        self,
        host: &impl crate::Host,
        mut remaining_probes: u32,
    ) -> Result<Option<ResolvedGrid>, crate::model::Error> {
        for attempt in 0..2 {
            let mut requests = self.requests.clone();
            requests.force_width_only = attempt > 0;
            let tile = Grid::new(
                requests.image_size(),
                self.declared.tile_size(),
                Vec2d::default(),
                requests.clone(),
            )?
            .tiles_row_major()
            .next()
            .expect("IIIF grids have tiles")?;
            let result = crate::run::probe(
                host,
                TileSpec {
                    role: TileRole::probe_and_output(),
                    ..tile
                },
                &mut remaining_probes,
            )
            .await?;
            if let ObservationResult::Available { size } = result
                && size.x > 0
                && size.y > 0
            {
                return Ok(Some(ResolvedGrid {
                    grid: Grid::new(requests.image_size(), size, Vec2d::default(), requests)?,
                    previously_output: vec![Vec2d::default()],
                }));
            }
        }
        Ok(Some(ResolvedGrid {
            grid: self.declared,
            previously_output: Vec::new(),
        }))
    }
}

fn service_base_url(uri: &str) -> String {
    let Ok(mut parsed) = Url::parse(uri) else {
        return uri.replace("/info.json", "");
    };
    let path = parsed
        .path()
        .strip_suffix("/info.json")
        .unwrap_or(parsed.path())
        .to_owned();
    parsed.set_path(&path);
    parsed.to_string()
}

pub(crate) fn service_info_url(service: &str) -> String {
    if let Some(uri) = append_to_iiif_query(service, "info.json") {
        return uri;
    }
    let Ok(mut url) = Url::parse(service) else {
        return service.to_owned();
    };
    if !url.path().ends_with("/info.json") {
        let path = format!("{}/info.json", url.path().trim_end_matches('/'));
        url.set_path(&path);
    }
    url.into()
}

fn append_tile_path(uri: &str, suffix: &str) -> String {
    if let Some(uri) = append_to_iiif_query(uri, suffix) {
        return uri;
    }
    let Ok(mut parsed) = Url::parse(uri) else {
        return format!("{}/{}", uri.trim_end_matches('/'), suffix);
    };
    let path = parsed.path().trim_end_matches('/');
    parsed.set_path(&format!("{path}/{suffix}"));
    parsed.to_string()
}

fn append_to_iiif_query(uri: &str, suffix: &str) -> Option<String> {
    let (resource, fragment) = uri.split_at(uri.find('#').unwrap_or(uri.len()));
    let (base, query) = resource.split_once('?')?;
    let mut found = false;
    let query = query
        .split('&')
        .map(|part| {
            let Some((name, value)) = part.split_once('=') else {
                return Some(part.to_owned());
            };
            let decoded_name = url::form_urlencoded::parse(name.as_bytes())
                .next()
                .map(|(name, _)| name.into_owned())?;
            if !decoded_name.eq_ignore_ascii_case("IIIF") {
                return Some(part.to_owned());
            }
            found = true;
            let value = value
                .strip_suffix("/info.json")
                .unwrap_or(value)
                .trim_end_matches('/');
            Some(format!("{name}={value}/{suffix}"))
        })
        .collect::<Option<Vec<_>>>()?;
    found.then(|| format!("{base}?{}{fragment}", query.join("&")))
}

struct TileSizeFormatter {
    w: u32,
    h: u32,
    format: TileSizeFormat,
    use_size_upscaling: bool,
    force_width_only: bool,
}

impl std::fmt::Display for TileSizeFormatter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.use_size_upscaling && self.force_width_only {
            write!(f, "^")?;
        }
        if self.force_width_only {
            return write!(f, "{},", self.w);
        }
        match self.format {
            TileSizeFormat::WidthHeight => write!(f, "{},{}", self.w, self.h),
            TileSizeFormat::Width => write!(f, "{},", self.w),
        }
    }
}

impl std::fmt::Debug for IIIFLevel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = self
            .service
            .base_url
            .split('/')
            .next_back()
            .and_then(|s: &str| {
                let s = s.trim();
                if s.is_empty() { None } else { Some(s) }
            })
            .unwrap_or("IIIF Image");
        write!(f, "{name}")
    }
}

/// Parses a IIIF Presentation API Manifest from byte content.
///
/// # Arguments
/// * `bytes` - The raw byte content of the manifest file.
/// * `manifest_url` - The original URL from which the manifest was fetched. This is crucial
///   for resolving any relative URLs found within the manifest.
///
/// # Returns
/// A `Result` containing a vector of `ExtractedImageInfo` if successful,
/// or an `IIIFError` if parsing fails or the content is not a valid manifest.
///
/// # Errors
///
/// Returns an error when the input is not valid JSON or cannot be parsed as a supported manifest.
pub fn parse_iiif_manifest_from_bytes(
    bytes: &[u8],
    manifest_url: &str,
) -> Result<Vec<manifest_types::ExtractedImageInfo>, IIIFError> {
    Ok(
        match serde_json::from_slice::<Document>(bytes).map_err(IIIFError::JsonError)? {
            Document::Current(manifest) => manifest.extract_image_infos(manifest_url),
            Document::Legacy(manifest) => manifest.extract_image_infos(manifest_url),
            Document::Image(_) => Vec::new(),
        },
    )
}

#[test]
fn test_tiles() {
    let data = br#"{"@context": "http://iiif.io/api/image/2/context.json", "@id": "http://www.asmilano.it/fast/iipsrv.fcgi?IIIF=/opt/divenire/files/./tifs/05/36/536765.tif", "protocol": "http://iiif.io/api/image", "width": 15001, "height": 48002, "tiles": [{ "width": 512, "height": 512, "scaleFactors": [1, 2, 4, 8, 16, 32, 64, 128] }], "profile": ["http://iiif.io/api/image/2/level1.json", { "formats": ["jpg"], "qualities": ["native", "color", "gray"], "supports": ["regionByPct", "sizeByForcedWh", "sizeByWh", "sizeAboveFull", "rotationBy90s", "mirroring", "gray"] }]}"#;
    let levels = levels("test.com", data).unwrap();
    let tiles = tile_urls(level_with_scale(&levels, 64)).join(",");
    assert_eq!(
        tiles,
        "http://www.asmilano.it/fast/iipsrv.fcgi?IIIF=/opt/divenire/files/./tifs/05/36/536765.tif/0,0,15001,32768/235,512/0/default.jpg,http://www.asmilano.it/fast/iipsrv.fcgi?IIIF=/opt/divenire/files/./tifs/05/36/536765.tif/0,32768,15001,15234/235,239/0/default.jpg"
    );
}

#[test]
fn test_tiles_max_area_filter() {
    // Predefined tile size (1024x1024) is over maxArea (262144 = 512x512).
    // See https://github.com/dezoomify/dezoomify-rs/issues/107#issuecomment-862225501
    let data =
        br#"{"width": 1024, "height": 1024, "tiles": [{ "width": 1024, "scaleFactors": [1] }], "profile": [{ "maxArea": 262144 }]}"#;
    let levels = levels("http://ophir.dev/info.json", data).unwrap();
    let tiles = tile_urls(level_with_scale(&levels, 1)).join(",");
    assert_eq!(
        tiles,
        "http://ophir.dev/0,0,512,512/512,512/0/default.jpg,http://ophir.dev/512,0,512,512/512,512/0/default.jpg,http://ophir.dev/0,512,512,512/512,512/0/default.jpg,http://ophir.dev/512,512,512,512/512,512/0/default.jpg"
    );
}

#[test]
fn tile_paths_follow_the_iiif_image_identifier() {
    let plain =
        br#"{"type": "ImageService3", "width": 512, "height": 512, "tiles": [{ "width": 512, "scaleFactors": [1] }]}"#;
    let cases: &[(&str, &[u8], &str)] = &[
        (
            // A missing identifier falls back to the request URL.
            "http://test.com/info.json",
            br#"{"type": "ImageService3", "width": 600, "height": 350}"#,
            "http://test.com/0,0,512,350/512,350/0/default.jpg,http://test.com/512,0,88,350/88,350/0/default.jpg",
        ),
        (
            "https://example.com/image/info.json?token=secret",
            plain,
            "https://example.com/image/0,0,512,512/512,512/0/default.jpg?token=secret",
        ),
        (
            "https://example.com/info.json",
            br#"{"type": "ImageService3", "id": "https://images.example.test/iipsrv.fcgi?IIIF=/images/item.tif&download", "width": 512, "height": 512, "tiles": [{ "width": 512, "scaleFactors": [1] }]}"#,
            "https://images.example.test/iipsrv.fcgi?IIIF=/images/item.tif/0,0,512,512/512,512/0/default.jpg&download",
        ),
        (
            "https://auchinleck.nls.uk/imageserver/iipsrv.fcgi?iiif=/auchinleck/105v.jp2/info.json",
            plain,
            "https://auchinleck.nls.uk/imageserver/iipsrv.fcgi?iiif=/auchinleck/105v.jp2/0,0,512,512/512,512/0/default.jpg",
        ),
    ];
    for (uri, data, expected) in cases {
        let levels = levels(uri, data).unwrap();
        assert_eq!(
            tile_urls(level_with_scale(&levels, 1)).join(","),
            *expected,
            "{uri}"
        );
    }
}

#[test]
fn loaded_iiif_keeps_its_service_id_declared_scales_and_versioned_sizes() {
    let page = "https://museum.test/view";
    for (version, id, descriptor, edge_tile) in [
        (
            2,
            "http://localhost:8080/service?IIIF=a%2Fb&token=S%2B42",
            "http://localhost:8080/service?IIIF=a%2Fb/info.json&token=S%2B42",
            "http://localhost:8080/service?IIIF=a%2Fb/512,256,88,44/44,/0/default.png&token=S%2B42",
        ),
        (
            3,
            "https://images.test/a%2Fb/?token=S%2B42",
            "https://images.test/a%2Fb/info.json?token=S%2B42",
            "https://images.test/a%2Fb/512,256,88,44/44,22/0/default.png?token=S%2B42",
        ),
        (
            3,
            "https://images.test/book#view?IIIF=other",
            "https://images.test/book/info.json#view?IIIF=other",
            "https://images.test/book/512,256,88,44/44,22/0/default.png#view?IIIF=other",
        ),
    ] {
        let source = crate::model::ViewerSource::Iiif {
            id: id.into(),
            version,
            size: crate::model::Size {
                width: 600,
                height: 300,
            },
            tiles: vec![ViewerIiifTile {
                width: 256,
                height: 64,
                scale_factors: vec![2],
            }],
            format: "png".into(),
        };
        assert_eq!(source.descriptor_url(page).as_deref(), Some(descriptor));
        let image = crate::viewer::compile_source(page, source).unwrap();
        assert_eq!(image.levels.len(), 1);
        let grid = crate::test_support::grid(&image.levels[0]);
        assert_eq!(grid.image_size(), (300, 150).into());
        assert_eq!(crate::test_support::grid_tile_uri(grid, 5), edge_tile);
    }
}

#[test]
fn malformed_loaded_iiif_tiles_do_not_gain_fallback_levels() {
    for (width, scale_factors) in [
        (0, vec![1]),
        (256, vec![]),
        (256, vec![1, 0]),
        (256, vec![u32::MAX]),
        (256, vec![1; 65]),
    ] {
        let tiles = vec![ViewerIiifTile {
            width,
            height: 256,
            scale_factors,
        }];
        assert!(
            viewer_image(
                "https://images.test/id",
                2,
                (600, 300).into(),
                tiles,
                "jpg".into()
            )
            .is_err()
        );
    }
}

#[test]
fn overflowing_scaled_tile_geometry_is_rejected() {
    let data = format!(
        r#"{{
          "type": "ImageService3",
          "width": {},
          "height": {},
          "tiles": [{{ "width": {}, "scaleFactors": [{}] }}]
        }}"#,
        u32::MAX,
        u32::MAX,
        u32::MAX,
        u32::MAX
    );
    assert!(levels("https://example.com/info.json", data.as_bytes()).is_err());
}

#[test]
fn test_false_positive() {
    let data = br#"
    var mainImage={
        type:       "zoomifytileservice",
        width:      62596,
        height:     38467,
        tilesUrl:   "./ORIONFINAL/"
    };
    "#;
    let res = levels("https://orion2020v5b.spaceforeverybody.com/", data);
    assert!(
        res.is_err(),
        "openseadragon zoomify image should not be misdetected"
    );
}

#[test]
fn test_qualities() {
    let data = br#"{"@context": "http://library.stanford.edu/iiif/image-api/1.1/context.json", "@id": "https://images.britishart.yale.edu/iiif/fd470c3e-ead0-4878-ac97-d63295753f82", "tile_height": 1024, "tile_width": 1024, "width": 5156, "height": 3816, "profile": "http://library.stanford.edu/iiif/image-api/1.1/compliance.html#level0", "qualities": ["native", "color", "bitonal", "gray", "zorglub"], "formats": ["png", "zorglub"], "scale_factors": [10]}"#;
    let levels = levels("test.com", data).unwrap();
    let level = level_with_scale(&levels, 10);
    assert_eq!(level.source.image_size(), Some(Vec2d { x: 516, y: 382 })); // ceil(5156/10), ceil(3816/10)
    // tile_width and tile_height are not used from profile here but from image_info.tile_w/h
    assert_eq!(
        tile_urls(level).join(","),
        "https://images.britishart.yale.edu/iiif/fd470c3e-ead0-4878-ac97-d63295753f82/0,0,5156,3816/516,382/0/native.png"
    );
}

#[cfg(test)]
fn level_with_scale(levels: &[ResolvedLevel], scale_factor: u32) -> &ResolvedLevel {
    levels
        .iter()
        .find(|level| level.scale_factor == Some(scale_factor))
        .expect("expected IIIF scale factor")
}

#[cfg(test)]
fn tile_urls(level: &ResolvedLevel) -> Vec<String> {
    crate::test_support::tile_urls(level)
}

#[test]
fn discovery_requests_metadata_then_returns_normalized_replayable_levels() {
    let (result, requests) = crate::test_support::discover(
        SPEC,
        "https://example.com/image/info.json",
        &[(
            br#"{"type":"ImageService3", "id":"https://images.example/item", "width":1000, "height":1500, "tiles":[{"width":512,"height":512,"scaleFactors":[1,2,4]}]}"#,
            None,
        )],
    );
    let catalog = result.unwrap();
    assert_eq!(requests.len(), 1);

    let [DiscoveredEntry::Ready(image)] = catalog.entries() else {
        panic!("info.json must be ready, not deferred");
    };
    let areas: Vec<_> = image
        .levels
        .iter()
        .map(|level| level.source.image_size().unwrap().area())
        .collect();
    assert!(areas.windows(2).all(|pair| pair[0] <= pair[1]));
    let level = level_with_scale(&image.levels, 1);
    let TileSource::Grid(plan) = &level.source else {
        panic!("ordinary IIIF geometry must not require probing");
    };
    let first = grid_tile(plan, 0);
    assert_eq!(
        (
            first.ordinal,
            first.source.resource().unwrap().header("Referer")
        ),
        (
            0,
            Some("https://images.example/item/0,0,512,512/512,512/0/default.jpg")
        )
    );
}

#[test]
fn page_with_embedded_info_json_url_is_followed() {
    let (result, requests) = crate::test_support::discover(
        SPEC,
        "https://viewer.example/lots/1/images/1",
        &[
            (
                br#"<div id="zoom-viewer" data-image-url="//img.viewer.example/iiif/Online/2510/br_item.tif/info.json"></div>"#,
                None,
            ),
            (
                br#"{"type":"ImageService3", "id":"https://img.viewer.example/iiif/Online/2510/br_item.tif", "width":1000, "height":1500, "tiles":[{"width":256,"height":256,"scaleFactors":[1,2]}]}"#,
                None,
            ),
        ],
    );
    let catalog = result.unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[1].uri,
        "https://img.viewer.example/iiif/Online/2510/br_item.tif/info.json"
    );

    let [DiscoveredEntry::Ready(image)] = catalog.entries() else {
        panic!("followed info.json must be ready");
    };
    assert_eq!(image.levels.len(), 2);
    let tiles = tile_urls(level_with_scale(&image.levels, 1));
    assert!(tiles[0].starts_with("https://img.viewer.example/iiif/Online/2510/br_item.tif/"));
}

#[test]
fn absolute_and_relative_iiif_links_are_all_offered() {
    let (catalog, _) = crate::test_support::discover(
        SPEC,
        "https://museum.example/exhibit/page",
        &[(
            br#"<a href="//cdn.example/iiif/item/info.json">A</a>
            <a href="./local/info.json">B</a>
            <script>const duplicate = '//cdn.example/iiif/item/info.json';</script>"#,
            None,
        )],
    );
    let urls: Vec<_> = catalog
        .unwrap()
        .into_entries()
        .into_iter()
        .map(|entry| match entry {
            DiscoveredEntry::Deferred(image) => image.uri,
            _ => panic!("expected image choices"),
        })
        .collect();
    assert_eq!(
        urls,
        [
            "https://cdn.example/iiif/item/info.json",
            "https://museum.example/exhibit/local/info.json"
        ]
    );
}

#[test]
fn direct_info_json_bodies_are_not_harvested() {
    let (result, requests) = crate::test_support::discover(
        SPEC,
        "https://images.example/item/info.json",
        &[(
            br#"{"type":"ImageService3", "id":"https://images.example/item/info.json", "width":512, "height":512, "tiles":[{"width":256,"scaleFactors":[1]}]}"#,
            None,
        )],
    );
    let catalog = result.unwrap();
    assert_eq!(requests.len(), 1);

    assert_eq!(catalog.len(), 1);
}

#[cfg(test)]
mod manifest_parsing_tests {
    use super::*;

    fn legacy_manifest_data() -> &'static [u8] {
        r#"{"@context":"http://iiif.io/api/presentation/2/context.json","@type":"sc:Manifest","label":"Legacy Book","sequences":[{"canvases":[{"label":"Page 1","images":[{"resource":{"@type":"dctypes:Image","@id":"https://example.com/iiif/page1/full/843,/0/default.jpg","service":{"@context":"http://iiif.io/api/image/2/context.json","@id":"https://example.com/iiif/page1"}}}]}]}]}"#
            .as_bytes()
    }

    #[test]
    fn test_parse_simple_manifest_from_bytes() {
        let manifest_url = "https://example.com/manifest.json";
        let json_data = r#"{"@context": "http://iiif.io/api/presentation/3/context.json", "id": "https://example.org/iiif/book1/manifest", "type": "Manifest", "label": {"en": ["Book Example"]}, "items": [{"id": "canvas1", "type": "Canvas", "label": {"en": ["Page 1"]}, "items": [{"id": "anno_page1", "type": "AnnotationPage", "items": [{"id": "anno1", "type": "Annotation", "motivation": "painting", "body": {"id": "http://example.images/page1_img_direct.jpg", "type": "Image", "service": [{"id": "svc/page1_svc", "type": "ImageService2"}]}}]}]}]}"#;
        let infos = parse_iiif_manifest_from_bytes(json_data.as_bytes(), manifest_url).unwrap();
        assert_eq!(infos.len(), 1);
        let info = &infos[0];
        assert_eq!(
            info.image_uri,
            "https://example.com/svc/page1_svc/info.json"
        ); // Resolved
        assert_eq!(info.manifest_label.as_deref(), Some("Book Example"));
        assert_eq!(info.metadata_title, None);
        assert_eq!(info.canvas_label.as_deref(), Some("Page 1"));
        assert_eq!(info.canvas_index, 0);
    }

    #[test]
    fn test_parse_manifest_with_relative_paths_from_bytes() {
        let manifest_url = "https://library.example.edu/collection/item123/manifest.json";
        let json_data = r#"{"id": "relative-manifest", "type": "Manifest", "label": {"en": ["RelPath Test"]}, "items": [
          {"id": "c1", "type": "Canvas", "label": {"en": ["C1 Rel Svc"]}, "items": [{"id": "ap1", "type": "AnnotationPage", "items": [{"id": "a1", "type": "Annotation", "motivation": "painting", "body": {"id": "../images/image1.jpg", "type": "Image", "service": [{"id": "../services/image1_svc", "type": "ImageService3"}]}}]}]},
          {"id": "c2", "type": "Canvas", "label": {"en": ["C2 Abs Path Svc"]}, "items": [{"id": "ap2", "type": "AnnotationPage", "items": [{"id": "a2", "type": "Annotation", "motivation": "painting", "body": {"id": "/img/abs_image2.png", "type": "Image", "service": [{"id": "/iiif-services/abs_image2_svc", "type": "ImageService2"}]}}]}]},
          {"id": "c3", "type": "Canvas", "label": {"en": ["C3 Direct Rel Img"]}, "items": [{"id": "ap3", "type": "AnnotationPage", "items": [{"id": "a3", "type": "Annotation", "motivation": "painting", "body": {"id": "images/cover_art.jpeg", "type": "Image"}}]}]}
        ]}"#;

        let infos = parse_iiif_manifest_from_bytes(json_data.as_bytes(), manifest_url).unwrap();
        let uris: Vec<_> = infos.iter().map(|info| info.image_uri.as_str()).collect();
        assert_eq!(
            uris,
            [
                "https://library.example.edu/collection/services/image1_svc/info.json",
                "https://library.example.edu/iiif-services/abs_image2_svc/info.json",
                "https://library.example.edu/collection/item123/images/cover_art.jpeg",
            ]
        );
        assert_eq!(infos[0].manifest_label, Some("RelPath Test".to_string()));
        let canvases: Vec<_> = infos
            .iter()
            .map(|info| info.canvas_label.as_deref())
            .collect();
        assert_eq!(
            canvases,
            [
                Some("C1 Rel Svc"),
                Some("C2 Abs Path Svc"),
                Some("C3 Direct Rel Img")
            ]
        );
    }

    #[test]
    fn repeated_metadata_values_do_not_turn_a_manifest_thumbnail_into_a_service() {
        let manifest = include_str!("../../../../fixtures/iiif/repeated-metadata/manifest.json")
            .replace("{{origin}}", "https://library.test");
        let (result, _) = crate::test_support::discover(
            SPEC,
            "https://library.test/manifest",
            &[(manifest.as_bytes(), None)],
        );
        let catalog = result.unwrap();
        let [DiscoveredEntry::Deferred(image)] = catalog.entries() else {
            panic!("manifest should defer to the image service, not its static thumbnail");
        };
        assert_eq!(image.uri, "https://library.test/fixtures/iiif/v2/info.json");
        assert_eq!(image.title.as_deref(), Some("Legacy manifest - Map"));
        assert_eq!(
            image.size,
            Some(crate::model::Size {
                width: 512,
                height: 512
            })
        );
    }

    #[test]
    fn legacy_manifests_parse_and_label_images() {
        let infos = parse_iiif_manifest_from_bytes(
            legacy_manifest_data(),
            "https://api.artic.edu/api/v1/artworks/103887/manifest.json",
        )
        .unwrap();
        assert_eq!(infos.len(), 1);
        assert_eq!(
            infos[0].image_uri,
            "https://example.com/iiif/page1/info.json"
        );

        let catalog = catalog("https://example.com/manifest.json", legacy_manifest_data()).unwrap();
        let [DiscoveredEntry::Deferred(image)] = catalog.entries() else {
            panic!("manifest should produce one deferred image");
        };
        assert_eq!(
            (image.uri.as_str(), image.title.as_deref()),
            (
                "https://example.com/iiif/page1/info.json",
                Some("Legacy Book - Page 1")
            )
        );
    }

    #[test]
    fn test_parse_invalid_json_manifest() {
        let manifest_url = "https://example.com/invalid.json";
        let json_data = r#"{ "id": "test", "type": "Manifest", items: [ -- broken json -- ] }"#;
        assert!(matches!(
            parse_iiif_manifest_from_bytes(json_data.as_bytes(), manifest_url),
            Err(IIIFError::JsonError(_))
        ));
    }

    #[test]
    fn test_parse_json_not_a_manifest_type() {
        let manifest_url = "https://example.com/not_a_manifest.json";
        let json_data = r#"{"id": "test", "type": "NotAManifest", "items": [{"id":"canvas","type":"Canvas","items":[{"items":[{"motivation":"painting","body":{"id":"image.jpg","type":"Image","service":[{"id":"https://example.com/iiif/page1","type":"ImageService3"}]}}]}]}]}"#;
        assert!(parse_iiif_manifest_from_bytes(json_data.as_bytes(), manifest_url).is_err());
        assert!(catalog(manifest_url, json_data.as_bytes()).is_err());
    }

    #[test]
    fn test_images_with_manifest() {
        let manifest_data = r#"{"@context": "http://iiif.io/api/presentation/3/context.json", "id": "https://example.org/iiif/book1/manifest", "type": "Manifest", "label": {"en": ["Test Book"]}, "items": [{"id": "canvas1", "type": "Canvas", "label": {"en": ["Page 1"]}, "items": [{"id": "anno_page1", "type": "AnnotationPage", "items": [{"id": "anno1", "type": "Annotation", "motivation": "painting", "body": {"id": "image.jpg", "type": "Image", "service": [{"id": "https://example.com/iiif/page1", "type": "ImageService3"}]}}]}]}]}"#
            .as_bytes();

        let catalog = catalog("https://example.com/manifest.json", manifest_data).unwrap();
        let [DiscoveredEntry::Deferred(image)] = catalog.entries() else {
            panic!("manifest should produce one deferred image");
        };
        assert_eq!(image.uri, "https://example.com/iiif/page1/info.json");
        assert_eq!(image.title.as_deref(), Some("Test Book - Page 1"));
    }

    #[test]
    fn test_images_with_info_json() {
        let info_data = r#"{"@context": "http://iiif.io/api/image/2/context.json", "@id": "https://example.com/image", "protocol": "http://iiif.io/api/image", "width": 1000, "height": 1500, "tiles": [{"width": 512, "height": 512, "scaleFactors": [1, 2, 4]}]}"#
            .as_bytes();

        let catalog = catalog("https://example.com/image/info.json", info_data).unwrap();
        let [DiscoveredEntry::Ready(image)] = catalog.entries() else {
            panic!("info.json should produce one ready image");
        };
        assert_eq!(image.title, None);
        assert_eq!(image.levels.len(), 3);
    }

    #[test]
    fn info_json_warnings_are_attached_to_the_image() {
        let cases: &[(&[u8], &str)] = &[
            (
                br#"{"@id": "https://www.example.org/image", "width": 1000, "height": 1500, "tiles": [{"width": 512, "scaleFactors": [1]}]}"#,
                "Removed probably invalid IIIF image identifier",
            ),
            (
                br#"{"width": 1000, "height": 1500, "profile": ["https://example.com/unknown-profile"], "tiles": [{"width": 512, "scaleFactors": [1]}]}"#,
                "Unknown IIIF profile reference 'https://example.com/unknown-profile'; using default capabilities",
            ),
        ];
        for (info_data, warning) in cases {
            let catalog = catalog("https://example.com/image/info.json", info_data).unwrap();
            let [DiscoveredEntry::Ready(image)] = catalog.entries() else {
                panic!("info.json should produce one ready image");
            };
            assert_eq!(image.warnings, [*warning]);
        }
    }
}
