//! Google Arts discovery from page HTML or a detached live-viewer snapshot.

use crate::Vec2d;
use crate::core::discovery::{any, url_matches, viewer};
use crate::core::{
    DiscoveryError, DiscoveryResource, DiscoveryRoute, FormatSpec, Grid, ImagePlan, ParsedResource,
    ProcessingRecipe, Request, ResolvedLevel,
};
use std::sync::Arc;
use tile_info::{PageInfo, TileInfo};
pub(crate) mod decryption;
mod tile_info;
mod url;

const ROUTES: &[DiscoveryRoute] = &[
    viewer(url_matches(is_google_arts_url)).decode(parse_page),
    viewer(any()).try_decode(|resource| parse_page(resource).ok().map(Ok)),
];

pub const SPEC: FormatSpec =
    FormatSpec::new("google_arts_and_culture", ROUTES).with_display_name("Arts & Culture");

fn is_google_arts_url(uri: &str) -> bool {
    crate::core::uri::parse_uri(uri).is_ok_and(|url| match url.host_str() {
        Some("artsandculture.google.com") => true,
        Some("g.co") => url.path().starts_with("/arts/"),
        _ => false,
    })
}

fn parse_page(resource: DiscoveryResource<'_>) -> Result<ParsedResource, DiscoveryError> {
    Ok(ParsedResource::FollowIntermediate(
        Request::new(page_info(resource)?.tile_info_url()),
        parse_tile_information,
    ))
}

pub(crate) fn is_asset_page(page: &::url::Url, asset_id: &str) -> bool {
    !asset_id.is_empty()
        && page.host_str() == Some("artsandculture.google.com")
        && page.path().starts_with("/asset/")
        && page
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            == Some(asset_id)
}

pub(crate) fn viewer_image(
    source: &::url::Url,
    snapshot: crate::model::GoogleArtsMetadata,
) -> Result<ImagePlan, DiscoveryError> {
    if snapshot.tile_info.len() > 1024 * 1024
        || !crate::viewer::bounded_text(&snapshot.title, 2048)
        || !crate::viewer::bounded_text(&snapshot.token, 2048)
    {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid Google Arts snapshot".into(),
        ));
    }
    if !is_asset_page(source, &snapshot.asset_id) {
        return Err(DiscoveryError::InvalidMetadata(
            "Google Arts snapshot does not match the source asset".into(),
        ));
    }
    let base = crate::viewer::http_url(&snapshot.base_url)?;
    if base.path() == "/"
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
    {
        return Err(DiscoveryError::InvalidMetadata(
            "invalid Google Arts image URL".into(),
        ));
    }
    let page = Arc::new(PageInfo {
        base_url: snapshot.base_url,
        token: snapshot.token,
        name: snapshot.title,
    });
    decode(&page, snapshot.tile_info.as_bytes())
}

fn page_info(resource: DiscoveryResource<'_>) -> Result<PageInfo, DiscoveryError> {
    let source = std::str::from_utf8(resource.bytes())
        .map_err(|error| DiscoveryError::InvalidMetadata(error.to_string()))?;
    let mut page = source
        .parse::<PageInfo>()
        .map_err(|error| DiscoveryError::InvalidMetadata(error.to_string()))?;
    // Inherit a web page's scheme; saved pages retain the parser's HTTPS fallback.
    if ::url::Url::parse(resource.final_uri())
        .is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
    {
        page.base_url = crate::core::resolve_relative(resource.final_uri(), &page.base_url[6..]);
    }
    Ok(page)
}

fn parse_tile_information(
    resource: DiscoveryResource<'_>,
) -> Result<ParsedResource, DiscoveryError> {
    let page = resource
        .context()
        .resources()
        .find_map(|resource| page_info(resource).ok())
        .map(Arc::new)
        .ok_or_else(|| {
            DiscoveryError::InvalidMetadata("Google Arts page metadata is missing".into())
        })?;
    decode(&page, resource.bytes()).map(ParsedResource::Image)
}

fn decode(page: &Arc<PageInfo>, bytes: &[u8]) -> Result<ImagePlan, DiscoveryError> {
    let TileInfo {
        tile_width,
        tile_height,
        pyramid_level,
        ..
    } = quick_xml::de::from_reader(bytes).map_err(|error| {
        DiscoveryError::InvalidMetadata(format!("invalid Google Arts tile XML: {error}"))
    })?;
    let levels: Vec<_> = pyramid_level
        .into_iter()
        .enumerate()
        .map(|(z, level)| {
            let extent = |tiles: u32, tile: u32, empty: u32| {
                tiles
                    .checked_mul(tile)
                    .and_then(|size| size.checked_sub(empty))
                    .filter(|size| *size > 0 && empty < tile)
                    .ok_or_else(|| {
                        DiscoveryError::InvalidMetadata(
                            "invalid Google Arts level dimensions".into(),
                        )
                    })
            };
            let size = Vec2d {
                x: extent(level.num_tiles_x, tile_width, level.empty_pels_x)?,
                y: extent(level.num_tiles_y, tile_height, level.empty_pels_y)?,
            };
            let tile_size = Vec2d {
                x: tile_width,
                y: tile_height,
            };
            // A page without a signing path cannot tile; reject it once
            // here instead of failing per tile.
            let sign_path = page
                .path()
                .map_err(|error| DiscoveryError::InvalidMetadata(error.to_string()))?
                .to_owned();
            let request_page = Arc::clone(page);
            let source = Grid::with_processed_requests(
                size,
                tile_size,
                Vec2d::default(),
                ProcessingRecipe::GoogleArtsDecrypt,
                move |tile| {
                    let cell: Vec2d = tile.coord.into();
                    Request::new(url::compute_url(
                        &request_page,
                        &sign_path,
                        url::TileCoord {
                            x: cell.x,
                            y: cell.y,
                            z,
                        },
                    ))
                },
            )
            .map_err(|error| {
                DiscoveryError::InvalidMetadata(format!("invalid Google Arts grid: {error}"))
            })?;
            Ok(ResolvedLevel::new(source).with_title(Some(page.name.clone())))
        })
        .collect::<Result<Vec<_>, DiscoveryError>>()?;
    Ok(ImagePlan::new(Some(page.name.clone()), levels))
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{DiscoveredEntry, DiscoveryCatalog, TileSource};
    use crate::test_support::resource_uri;

    const PAGE: &[u8] = include_bytes!(
        "../../../../testdata/scenarios/rs-core/formats/payloads/google_arts_and_culture/page_source.html"
    );
    const TILE_INFO: &[u8] = include_bytes!(
        "../../../../testdata/scenarios/rs-core/formats/payloads/google_arts_and_culture/tile_info.xml"
    );

    fn fixture_catalog() -> DiscoveryCatalog {
        let mut catalog = None;
        for (input, scheme) in [
            ("https://artsandculture.google.com/asset/test", "https:"),
            ("http://artsandculture.google.com/asset/test", "http:"),
            ("/saved/artsandculture.google.com.html", "https:"),
            ("file:///saved/artsandculture.google.com.html", "https:"),
            (r"C:\saved\artsandculture.google.com.html", "https:"),
        ] {
            let (result, requests) =
                crate::test_support::discover(SPEC, input, &[(PAGE, None), (TILE_INFO, None)]);
            assert_eq!(requests.len(), 2, "{input}");
            assert!(requests[1].uri.ends_with("=g"), "{input}");
            assert!(
                requests[1].uri.starts_with(scheme),
                "{input}: {}",
                requests[1].uri
            );
            catalog = Some(result.unwrap());
        }
        catalog.unwrap()
    }

    #[test]
    fn fixture_preserves_identity_levels_and_tile_geometry() {
        let catalog = fixture_catalog();
        let [DiscoveredEntry::Ready(image)] = catalog.entries() else {
            panic!("Google Arts produces one ready image");
        };
        assert_eq!(image.format, "google_arts_and_culture");
        assert_eq!(image.title.as_deref(), Some("©Designers Anonymes"));
        assert_eq!(image.levels.len(), 5);
        // Level names must carry the page title, as they did before the core refactor.
        assert!(
            image
                .levels
                .iter()
                .all(|level| level.title.as_deref() == Some("©Designers Anonymes"))
        );
        assert!(image.levels.iter().enumerate().all(|(position, level)| {
            level
                .display_label(position)
                .contains("©Designers Anonymes")
        }));
        assert_fixture_geometry(image);
    }

    fn assert_fixture_geometry(image: &crate::core::ResolvedImage) {
        let areas: Vec<_> = image
            .levels
            .iter()
            .map(|level| level.source.image_size().unwrap().area())
            .collect();
        assert!(areas.windows(2).all(|pair| pair[0] <= pair[1]));

        let level = image.levels.last().expect("largest level");
        assert_eq!(level.source.image_size(), Some(Vec2d { x: 5436, y: 4080 }));
        assert_eq!(level.source.tile_size(), Some(Vec2d { x: 512, y: 512 }));
        let TileSource::Grid(plan) = &level.source else {
            panic!("Google Arts geometry is a grid");
        };
        assert_eq!(plan.count(), 88);
        let tiles: Vec<_> = plan.tiles_row_major().map(Result::unwrap).collect();
        assert_fixture_tiles(&tiles);
    }

    fn assert_fixture_tiles(tiles: &[crate::core::TileSpec]) {
        let first = &tiles[0];
        assert_eq!(first.destination, Vec2d::default());
        assert_eq!(first.expected_size, Some(Vec2d { x: 512, y: 512 }));
        assert!(resource_uri(&first.source).contains("=x0-y0-z4-t"));
        assert_eq!(first.processing, ProcessingRecipe::GoogleArtsDecrypt);
        let last = &tiles[87];
        assert_eq!(last.destination, Vec2d { x: 5120, y: 3584 });
        assert_eq!(last.expected_size, Some(Vec2d { x: 316, y: 496 }));
        assert!(resource_uri(&last.source).contains("=x10-y7-z4-t"));
    }

    #[test]
    fn unrecognized_inventory_urls_are_not_read() {
        for input in [
            "https://example.com/test",
            "https://lh3.googleusercontent.com/image-id=g",
            "https://analytics.test/collect?dl=https%3A%2F%2Fartsandculture.google.com%2Fasset%2Ftest",
            "https://analytics.test/#https://g.co/arts/test",
            "https://g.co/other/arts/test",
        ] {
            let (result, requests) = crate::test_support::discover_inputs(
                crate::core::registry_for("google_arts_and_culture").unwrap(),
                vec![
                    crate::core::discovery::DiscoveryInput::new(input)
                        .with_kind(crate::model::DiscoveryInputKind::ObservedResource),
                ],
                Default::default(),
                |_| panic!("unrecognized inventory URL must not be read: {input}"),
            );
            assert!(
                matches!(result, Err(DiscoveryError::NoCandidateAccepted { .. })),
                "{input}"
            );
            assert!(requests.is_empty(), "{input}");
        }
    }

    #[test]
    fn recognizes_google_arts_short_urls() {
        let (_, requests) = crate::test_support::discover(SPEC, "https://g.co/arts/fixture", &[]);
        assert_eq!(requests[0].uri, "https://g.co/arts/fixture");
    }

    #[test]
    fn invalid_tile_information_is_reported_as_a_parser_error() {
        let (result, _) = crate::test_support::discover(
            SPEC,
            "https://artsandculture.google.com/asset/test",
            &[(PAGE, None), (b"<invalid>not a tile info</invalid>", None)],
        );
        let error = result.unwrap_err().to_string();
        assert!(error.contains("invalid Google Arts tile XML"));
    }

    fn live_snapshot() -> crate::model::GoogleArtsMetadata {
        crate::model::GoogleArtsMetadata {
            asset_id: "current".into(),
            title: "Current artwork".into(),
            base_url: "https://images.test/current".into(),
            token: "fixture-token".into(),
            tile_info: std::str::from_utf8(TILE_INFO).unwrap().into(),
        }
    }

    #[test]
    fn the_current_artwork_supersedes_stale_page_html() {
        use crate::core::discovery::DiscoveryInput;
        use crate::model::{ViewerCatalog, ViewerEntry, ViewerSource};
        use crate::test_support::{discover_inputs, grid, grid_tile_uri, ready_image};
        let page = "https://artsandculture.google.com/asset/painting/current?lang=en#view";
        let (catalog, _) = discover_inputs(
            crate::core::default_registry(),
            vec![
                DiscoveryInput::with_contents(page, PAGE),
                DiscoveryInput::Viewer(ViewerCatalog {
                    page_url: page.into(),
                    entries: vec![ViewerEntry::Loaded {
                        descriptor_url: None,
                        source: ViewerSource::GoogleArts(live_snapshot()),
                    }],
                }),
            ],
            Default::default(),
            |uri| panic!("stale artwork read: {uri}"),
        );
        let image = ready_image(catalog.unwrap());
        assert_eq!(image.title.as_deref(), Some("Current artwork"));
        assert_eq!(image.source_url.as_deref(), Some(page));
        let tile = grid_tile_uri(grid(&image.levels[0]), 0);
        assert!(tile.starts_with("https://images.test/current="), "{tile}");
    }

    #[test]
    fn live_metadata_rejects_a_different_asset_or_invalid_geometry() {
        for wrong_page in [
            "https://artsandculture.google.com/asset/previous",
            "https://museum.test/asset/current",
        ] {
            let page = ::url::Url::parse(wrong_page).unwrap();
            assert!(viewer_image(&page, live_snapshot()).is_err());
        }
        let page = ::url::Url::parse("https://artsandculture.google.com/asset/current").unwrap();
        let mut snapshot = live_snapshot();
        snapshot.tile_info = snapshot
            .tile_info
            .replace("empty_pels_x=\"196\"", "empty_pels_x=\"512\"");
        assert!(viewer_image(&page, snapshot).is_err());
    }
}
