//! Compile detached viewer sources into the same grids used by format parsers.
//! Opaque tile loaders stay scoped to the Host and observing document.

use std::collections::HashSet;
use std::sync::Arc;

use crate::Vec2d;
use crate::core::{DiscoveryError, FormatSpec, ImagePlan, ResolvedImage, ResolvedLevel};
use crate::model::{Size, TileSource, ViewerLevel, ViewerPyramid, ViewerSource, ViewerTileRequest};

mod catalog;

/// The selectable format for loader-backed grids has no document discovery routes.
pub const SPEC: FormatSpec = FormatSpec::new("viewer", &[]).with_display_name("Page viewer");

pub(crate) const MAX_LEVELS: usize = 64;

/// An unaddressed image is identified by its source in the observing document.
/// Equal dimensions, previews, or tile prefixes alone do not identify an image.
#[derive(Debug, PartialEq, Eq)]
pub struct ViewerObservation {
    pub(crate) document: String,
    identity: ViewerIdentity,
}

#[derive(Debug, PartialEq, Eq)]
enum ViewerIdentity {
    Handle(String),
    Inline(ViewerSource),
}

impl ViewerObservation {
    pub(crate) fn replaces_document(&self, uri: &str) -> bool {
        self.document == uri
            && matches!(
                &self.identity,
                ViewerIdentity::Inline(ViewerSource::GoogleArts(_))
            )
    }

    fn is_loader(&self) -> bool {
        matches!(self.identity, ViewerIdentity::Handle(_))
    }
}

impl ViewerSource {
    const fn format(&self) -> &'static str {
        match self {
            Self::Dzi { .. } => crate::dzi::SPEC,
            Self::Zoomify { .. } => crate::zoomify::SPEC,
            Self::Iiif { .. } => crate::iiif::SPEC,
            Self::Iip { .. } => crate::iipimage::SPEC,
            Self::Krpano { .. } => crate::krpano::SPEC,
            Self::GoogleArts(_) => crate::google_arts_and_culture::SPEC,
            Self::Loader(_) => SPEC,
        }
        .name()
    }

    /// An independently openable descriptor, when the protocol facts identify one.
    fn descriptor_url(&self, page: &str) -> Option<String> {
        let url = match self {
            Self::Iiif { id, .. } => crate::iiif::service_info_url(address(id).ok()?),
            Self::Zoomify { base, .. } => {
                crate::zoomify::viewer_descriptor_url(address(base).ok()?)?
            }
            Self::Iip {
                server,
                image,
                transforms,
                ..
            } => crate::iipimage::viewer_descriptor_url(address(server).ok()?, image, transforms)?,
            Self::GoogleArts(snapshot) => {
                return crate::google_arts_and_culture::is_asset_page(
                    &http_url(page).ok()?,
                    &snapshot.asset_id,
                )
                .then(|| page.to_owned());
            }
            Self::Dzi { .. } | Self::Krpano { .. } | Self::Loader(_) => return None,
        };
        address(&url).ok()?;
        Some(url)
    }
}

pub(crate) fn compile_source(
    page_url: &str,
    source: ViewerSource,
    descriptor: Option<String>,
) -> Result<ResolvedImage, DiscoveryError> {
    let page = http_url(page_url)?;
    if let Some(uri) = &descriptor {
        address(uri)?;
    }
    let identity = match &source {
        ViewerSource::Loader(pyramid) => ViewerIdentity::Handle(pyramid.handle.clone()),
        _ => ViewerIdentity::Inline(source.clone()),
    };
    let format_id = source.format();
    let image = match source {
        ViewerSource::Dzi {
            base,
            size,
            tile_size,
            overlap,
            format,
        } => crate::dzi::image_plan(
            address(&base)?,
            dimensions(size),
            tile_size,
            overlap,
            extension(format)?,
            None,
        ),
        ViewerSource::Zoomify {
            base,
            size,
            tile_size,
            tile_count,
        } => crate::zoomify::viewer_image(address(&base)?, size, tile_size, tile_count),
        ViewerSource::Iiif {
            id,
            version,
            size,
            tiles,
            format,
        } => crate::iiif::viewer_image(
            address(&id)?,
            version,
            dimensions(size),
            tiles,
            extension(format)?,
        ),
        ViewerSource::Iip {
            server,
            image,
            transforms,
            size,
            tile_size,
            levels,
        } => crate::iipimage::viewer_image(
            address(&server)?,
            &image,
            &transforms,
            dimensions(size),
            dimensions(tile_size),
            levels,
        ),
        ViewerSource::Krpano {
            tile_size,
            base_index,
            levels,
        } => crate::krpano::viewer_image(page_url, tile_size, base_index, levels),
        ViewerSource::GoogleArts(snapshot) => {
            crate::google_arts_and_culture::viewer_image(&page, snapshot)
        }
        ViewerSource::Loader(pyramid) => compile_pyramid(page_url, pyramid),
    }?;
    let mut image = image.resolve(format_id)?;
    image.source_url = descriptor;
    image.observation = Some(Arc::new(ViewerObservation {
        document: page_url.to_owned(),
        identity,
    }));
    Ok(image)
}

/// Validate detached addresses without normalizing signed paths or query strings.
pub(crate) fn address(value: &str) -> Result<&str, DiscoveryError> {
    http_url(value)?;
    Ok(value)
}

pub(crate) fn http_url(value: &str) -> Result<url::Url, DiscoveryError> {
    if value.len() <= 2048
        && let Ok(url) = url::Url::parse(value)
        && matches!(url.scheme(), "http" | "https")
    {
        Ok(url)
    } else {
        Err(invalid("invalid viewer URL"))
    }
}

pub(crate) fn bounded_text(value: &str, max_utf16_units: usize) -> bool {
    value.encode_utf16().nth(max_utf16_units).is_none()
}

fn extension(value: String) -> Result<String, DiscoveryError> {
    if (1..=64).contains(&value.len()) && value.bytes().all(|c| c.is_ascii_alphanumeric()) {
        Ok(value)
    } else {
        Err(invalid("invalid viewer tile format"))
    }
}

fn dimensions(size: Size) -> Vec2d {
    (size.width, size.height).into()
}

fn compile_pyramid(source_url: &str, pyramid: ViewerPyramid) -> Result<ImagePlan, DiscoveryError> {
    let ViewerPyramid { handle, levels } = pyramid;
    if !valid_handle(&handle) || !(1..=MAX_LEVELS).contains(&levels.len()) {
        return Err(invalid("invalid viewer source or level count"));
    }
    let mut ids = HashSet::new();
    let levels = levels
        .into_iter()
        .map(|level| {
            if !ids.insert(level.level) {
                return Err(invalid("duplicate viewer level"));
            }
            grid(&handle, source_url, level)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ImagePlan::new(None, levels))
}

fn valid_handle(handle: &str) -> bool {
    !handle.is_empty()
        && handle.len() <= 128
        && handle
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn invalid(detail: impl std::fmt::Display) -> DiscoveryError {
    DiscoveryError::InvalidMetadata(detail.to_string())
}

fn grid(
    handle: &str,
    source_url: &str,
    level: ViewerLevel,
) -> Result<ResolvedLevel, DiscoveryError> {
    let handle = handle.to_owned();
    let source_url = source_url.to_owned();
    let id = level.level;
    let source = crate::core::Grid::with_requests(
        dimensions(level.size),
        dimensions(level.tile_size),
        dimensions(level.overlap),
        move |tile| {
            TileSource::Viewer(ViewerTileRequest {
                handle: handle.clone(),
                source_url: source_url.clone(),
                level: id,
                column: tile.coord.column,
                row: tile.coord.row,
            })
        },
    )
    .map_err(invalid)?;
    if source.shape() != dimensions(level.grid_size) {
        return Err(invalid("viewer grid does not cover the declared image"));
    }
    Ok(ResolvedLevel::new(source))
}
