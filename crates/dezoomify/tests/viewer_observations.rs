mod support;

use dezoomify::core::discovery::{DiscoveryInput, DiscoveryLimits};
use dezoomify::core::{DiscoveredEntry, default_registry};
use dezoomify::model::{
    DiscoveryInputKind, GoogleArtsMetadata, Interaction, ResourceRead, ResourceResponse, Size,
    TileSource, ViewerCatalog, ViewerEntry, ViewerLevel, ViewerPyramid, ViewerSource,
    ViewerTileRequest,
};
use std::cell::RefCell;

const PAGE: &str = "https://museum.test/art";

fn pyramid() -> ViewerPyramid {
    ViewerPyramid {
        handle: "123".into(),
        levels: vec![ViewerLevel {
            level: 7,
            size: Size {
                width: 513,
                height: 257,
            },
            tile_size: Size {
                width: 256,
                height: 128,
            },
            overlap: Size {
                width: 0,
                height: 0,
            },
            grid_size: Size {
                width: 3,
                height: 3,
            },
        }],
    }
}

fn typed(url: &str, pyramid: ViewerPyramid) -> DiscoveryInput {
    viewer(url, vec![loader(None, pyramid)])
}

fn viewer(page: &str, entries: Vec<ViewerEntry>) -> DiscoveryInput {
    DiscoveryInput::Viewer(ViewerCatalog {
        page_url: page.into(),
        entries,
    })
}

fn loader(url: Option<&str>, pyramid: ViewerPyramid) -> ViewerEntry {
    ViewerEntry::Loaded {
        descriptor_url: url.map(str::to_owned),
        source: ViewerSource::Loader(pyramid),
    }
}

fn link(url: &str) -> ViewerEntry {
    ViewerEntry::Link { url: url.into() }
}

fn assert_loader_owner(image: &dezoomify::core::ResolvedImage, page: &str, handle: &str) {
    let TileSource::Viewer(tile) = support::grid_tile(support::grid(&image.levels[0]), 0).source
    else {
        panic!("expected page-owned tiles")
    };
    assert_eq!(image.observed_on.as_deref(), Some(page));
    assert_eq!(tile.source_url, page);
    assert_eq!(tile.handle, handle);
}

fn dzi(base: &str) -> String {
    format!(
        r#"<Image TileSize="128" Overlap="0" Format="png" Url="{base}"><Size Width="128" Height="128"/></Image>"#
    )
}

fn discover(
    pyramid: ViewerPyramid,
) -> Result<dezoomify::core::DiscoveryCatalog, dezoomify::core::DiscoveryError> {
    discover_at(PAGE, pyramid)
}

fn discover_at(
    url: &str,
    pyramid: ViewerPyramid,
) -> Result<dezoomify::core::DiscoveryCatalog, dezoomify::core::DiscoveryError> {
    support::discover_inputs(
        default_registry(),
        vec![typed(url, pyramid)],
        DiscoveryLimits::default(),
        |_| panic!("complete observations must not fetch metadata"),
    )
    .0
}

#[test]
fn viewers_on_one_page_stay_distinct_and_duplicates_do_not_add_choices() {
    let mut second = pyramid();
    second.handle = "456".into();
    let (catalog, requests) = support::discover_inputs(
        default_registry(),
        vec![
            typed(PAGE, pyramid()),
            typed(PAGE, second),
            typed(PAGE, pyramid()),
        ],
        DiscoveryLimits::default(),
        |uri| panic!("typed observations must not fetch: {uri}"),
    );
    let catalog = catalog.unwrap();
    assert_eq!(catalog.len(), 2);
    assert!(
        catalog
            .entries()
            .iter()
            .all(|entry| matches!(entry, dezoomify::core::DiscoveredEntry::Ready(image) if image.format == "viewer"))
    );
    assert!(requests.is_empty());
}

#[test]
fn a_loader_without_a_descriptor_keeps_its_document_and_edge_geometry() {
    let image = support::ready_image(discover(pyramid()).unwrap());
    assert_eq!(image.format, "viewer");
    assert_eq!(image.source_url, None);
    assert_eq!(image.observed_on.as_deref(), Some(PAGE));
    let dezoomify::core::TileSource::Grid(grid) = &image.levels[0].source else {
        panic!("viewer grid")
    };
    let tiles = grid
        .tiles_row_major()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(tiles.len(), 9);
    assert_eq!(
        tiles[8].source,
        TileSource::Viewer(ViewerTileRequest {
            handle: "123".into(),
            source_url: PAGE.into(),
            level: 7,
            column: 2,
            row: 2,
        })
    );
    assert_eq!(
        tiles[8].expected_size,
        Some(dezoomify::Vec2d { x: 1, y: 1 })
    );
}

#[test]
fn complete_format_metadata_keeps_loader_only_siblings_without_fetching() {
    let (catalog, requests) = support::discover_inputs(
        default_registry(),
        vec![
            typed(PAGE, pyramid()),
            DiscoveryInput::new("https://museum.test/image/info.json")
                .with_kind(DiscoveryInputKind::ObservedResource),
            DiscoveryInput::new("https://museum.test/image/0,0,256,256/256,256/0/default.png")
                .with_kind(DiscoveryInputKind::ObservedResource),
            DiscoveryInput::new("https://museum.test/image/256,0,256,256/256,256/0/default.png")
                .with_kind(DiscoveryInputKind::ObservedResource),
            DiscoveryInput::with_contents(
                "https://museum.test/image/info.json",
                include_str!("../../../fixtures/iiif/v3/info.json")
                    .replace("{{origin}}/fixtures/iiif/v3", "https://museum.test/image"),
            )
            .with_kind(DiscoveryInputKind::ObservedMetadata),
        ],
        Default::default(),
        |uri| panic!("complete snapshots must not fetch: {uri}"),
    );
    let catalog = catalog.unwrap();
    assert_eq!(catalog.len(), 2);
    assert!(
        matches!(&catalog.entries()[0], dezoomify::core::DiscoveredEntry::Ready(image) if image.format == "iiif")
    );
    assert!(
        matches!(&catalog.entries()[1], dezoomify::core::DiscoveredEntry::Ready(image) if image.format == "viewer")
    );
    assert!(requests.is_empty());
}

#[test]
fn live_sources_precede_weak_resource_reads() {
    let metadata = DiscoveryInput::with_contents(
        "https://museum.test/art.dzi",
        include_bytes!("../../../fixtures/deepzoom/basic/image.dzi"),
    )
    .with_kind(DiscoveryInputKind::ObservedMetadata);
    let viewer = typed(PAGE, pyramid());
    for (expected, live) in [
        ("deepzoom", Some(metadata)),
        ("viewer", Some(viewer)),
        ("vls", None),
    ] {
        let available = live.is_some();
        let reads = RefCell::new(Vec::new());
        let registry = default_registry();
        let catalog = futures::executor::block_on(registry.discover(
            vec![
                DiscoveryInput::with_contents("https://museum.test/page", "<html></html>"),
                DiscoveryInput::new("https://museum.test/zoom/1")
                    .with_kind(DiscoveryInputKind::ObservedResource),
            ],
            Default::default(),
            |request, interaction| {
                assert_eq!(interaction, Interaction::Forbidden);
                reads.borrow_mut().push(request.uri);
                async {
                    Ok(ResourceRead::Response {
                        response: ResourceResponse {
                            bytes: include_bytes!(
                                "../../../fixtures/vls/approximate-basic/zoom/1.html"
                            )
                            .to_vec(),
                            final_uri: None,
                        },
                    })
                }
            },
            support::parse_html,
            |interaction| {
                assert_eq!(interaction, Interaction::Forbidden);
                let inputs = live.clone().into_iter().collect();
                async move { Ok(inputs) }
            },
        ))
        .unwrap();
        assert_eq!(support::ready_image(catalog).format, expected);
        assert_eq!(
            *reads.borrow(),
            if available {
                vec![]
            } else {
                vec!["https://museum.test/zoom/1"]
            }
        );
    }
}

#[test]
fn recognized_metadata_precedes_a_live_loader_and_failure_keeps_the_loader_available() {
    for (uri, available) in [
        ("https://museum.test/image/info.json", true),
        ("https://museum.test/iipsrv?IIIF=/image.tif/info.json", true),
        ("https://museum.test/image/info.json", false),
    ] {
        let (result, requests) = support::discover_inputs(
            default_registry(),
            vec![
                typed(PAGE, pyramid()),
                DiscoveryInput::new(uri).with_kind(DiscoveryInputKind::ObservedResource),
            ],
            Default::default(),
            |request| {
                assert_eq!(request, uri);
                available.then(|| {
                    Ok((
                        include_bytes!("../../../fixtures/iiif/v3/info.json").to_vec(),
                        None,
                    ))
                })
            },
        );
        let formats: Vec<_> = result
            .unwrap()
            .into_entries()
            .into_iter()
            .map(|entry| match entry {
                DiscoveredEntry::Ready(image) => image.format,
                _ => panic!("expected a ready choice"),
            })
            .collect();
        assert_eq!(
            formats,
            if available {
                &["iiif", "viewer"][..]
            } else {
                &["viewer"][..]
            }
        );
        assert_eq!(requests.len(), 1);
    }
}

#[test]
fn sequence_order_and_the_selected_loader_survive_duplicate_links_and_passive_tiles() {
    let first = "https://images.test/first.dzi";
    let second = "https://images.test/second.dzi";
    let third = "https://images.test/third.dzi";
    let book = viewer(
        PAGE,
        vec![link(first), loader(Some(second), pyramid()), link(third)],
    );
    let mut other = pyramid();
    other.handle = "other-view".into();
    let mut inputs = vec![
        book.clone(),
        typed("https://museum.test/other", other),
        viewer(PAGE, vec![link(second)]),
        book,
    ];
    inputs.extend(
        [
            first,
            second,
            third,
            "https://images.test/first_files/7/0_0.jpg",
            "https://images.test/second_files/7/0_0.jpg",
            "https://images.test/third_files/7/0_0.jpg",
        ]
        .map(|uri| DiscoveryInput::new(uri).with_kind(DiscoveryInputKind::ObservedResource)),
    );
    let (result, _) =
        support::discover_inputs(default_registry(), inputs, Default::default(), |uri| {
            panic!("neither a listed descriptor nor its tiles should be read: {uri}")
        });
    let entries = result.unwrap().into_entries();
    let [
        DiscoveredEntry::Deferred(a),
        DiscoveredEntry::Ready(b),
        DiscoveredEntry::Deferred(c),
        DiscoveredEntry::Ready(extra),
    ] = &entries[..]
    else {
        panic!("wrong book order or duplicate loader: {entries:?}")
    };
    assert_eq!(
        (a.uri.as_str(), b.source_url.as_deref(), c.uri.as_str()),
        (first, Some(second), third)
    );
    assert_loader_owner(b, PAGE, "123");
    assert_eq!(extra.source_url, None);
    assert_loader_owner(extra, "https://museum.test/other", "other-view");
}

#[test]
fn a_viewer_sequence_keeps_repeated_covers_and_beats_the_flat_page_inventory() {
    let cover = "https://images.test/cover.dzi";
    let scan = "https://images.test/scan.dzi";
    let page = format!(r#"<a href="{scan}">Scan</a><a href="{cover}">Cover</a>"#);
    let book = viewer(
        PAGE,
        vec![link(cover), loader(Some(scan), pyramid()), link(cover)],
    );
    let catalog = futures::executor::block_on(default_registry().discover(
        vec![DiscoveryInput::with_contents(PAGE, page)],
        Default::default(),
        |request, _| async move { panic!("unopened descriptor: {}", request.uri) },
        support::parse_html,
        |interaction| {
            assert_eq!(interaction, Interaction::Forbidden);
            let inputs = vec![book.clone(), book.clone()];
            async move { Ok(inputs) }
        },
    ))
    .unwrap();
    assert!(matches!(catalog.entries(), [
        DiscoveredEntry::Deferred(front), DiscoveredEntry::Ready(active), DiscoveredEntry::Deferred(back)
    ] if front.uri == cover && active.source_url.as_deref() == Some(scan) && back.uri == cover));
}

#[test]
fn exact_google_arts_asset_metadata_supersedes_the_stale_page() {
    let page = "https://artsandculture.google.com/asset/exhibit/current";
    let loaded = ViewerEntry::Loaded {
        descriptor_url: Some(page.into()),
        source: ViewerSource::GoogleArts(GoogleArtsMetadata {
            asset_id: "current".into(),
            title: "Current exhibit".into(),
            base_url: "https://images.test/current".into(),
            token: "current-token".into(),
            tile_info: r#"<TileInfo tile_width="256" tile_height="256"><pyramid_level num_tiles_x="1" num_tiles_y="1" empty_pels_x="0" empty_pels_y="0"/></TileInfo>"#.into(),
        }),
    };
    let (catalog, _) = support::discover_inputs(
        default_registry(),
        vec![
            DiscoveryInput::with_contents(page, r#"],"//images.test/stale","stale-token""#),
            viewer(page, vec![loaded]),
        ],
        Default::default(),
        |uri| panic!("stale asset read: {uri}"),
    );
    let image = support::ready_image(catalog.unwrap());
    assert_eq!(image.title.as_deref(), Some("Current exhibit"));
    assert_eq!(image.source_url.as_deref(), Some(page));
    assert_eq!(image.observed_on.as_deref(), Some(page));
    assert!(
        support::grid_tile_uri(support::grid(&image.levels[0]), 0)
            .starts_with("https://images.test/current=")
    );
}

#[test]
fn a_page_with_two_inline_images_is_not_a_descriptor_for_its_live_loader() {
    let image = |base: &str| {
        serde_json::json!({
            "TileSize": 256, "Overlap": 0, "Format": "png", "Url": base, "Size": {"Width": 512, "Height": 512},
        })
    };
    let page = format!(
        "<script>const images = [{},{}];</script>",
        image("/left/"),
        image("/right/")
    );
    let (catalog, _) = support::discover_inputs(
        default_registry(),
        vec![
            DiscoveryInput::with_contents(PAGE, page),
            typed(PAGE, pyramid()),
        ],
        Default::default(),
        |uri| panic!("inline image discovery read {uri}"),
    );
    let catalog = catalog.unwrap();
    let [
        DiscoveredEntry::Ready(left),
        DiscoveredEntry::Ready(right),
        DiscoveredEntry::Ready(live),
    ] = catalog.entries()
    else {
        panic!("lost independent images: {:?}", catalog.entries())
    };
    for (image, path) in [(left, "left"), (right, "right")] {
        assert_eq!(image.source_url.as_deref(), Some(PAGE));
        assert_eq!(
            support::grid_tile_uri(support::grid(&image.levels[0]), 0),
            format!("https://museum.test/{path}/0/0_0.png")
        );
    }
    assert_eq!(live.source_url, None);
    assert_loader_owner(live, PAGE, "123");
}

#[test]
fn an_exact_descriptor_chooses_real_metadata_then_protocol_facts_then_the_loader() {
    let descriptor = "https://images.test/art.dzi";
    let protocol = ViewerEntry::Loaded {
        descriptor_url: Some(descriptor.into()),
        source: ViewerSource::Dzi {
            base: "https://images.test/observed/".into(),
            size: Size {
                width: 128,
                height: 128,
            },
            tile_size: 128,
            overlap: 0,
            format: "png".into(),
        },
    };
    for (with_bytes, loader_first) in [(false, true), (false, false), (true, true)] {
        let mut inputs = vec![
            viewer(PAGE, vec![loader(Some(descriptor), pyramid())]),
            viewer(PAGE, vec![protocol.clone()]),
        ];
        if !loader_first {
            inputs.reverse();
        }
        if with_bytes {
            inputs.push(
                DiscoveryInput::with_contents(descriptor, dzi("https://images.test/metadata/"))
                    .with_kind(DiscoveryInputKind::ObservedMetadata),
            );
        }
        let (catalog, _) =
            support::discover_inputs(default_registry(), inputs, Default::default(), |uri| {
                panic!("redundant descriptor read: {uri}")
            });
        let image = support::ready_image(catalog.unwrap());
        assert_eq!(image.source_url.as_deref(), Some(descriptor));
        let expected = if with_bytes { "metadata" } else { "observed" };
        assert_eq!(
            support::grid_tile_uri(support::grid(&image.levels[0]), 0),
            format!("https://images.test/{expected}/0/0_0.png")
        );
    }
}

#[test]
fn an_observation_cannot_replace_an_explicit_descriptor_body_at_the_same_url() {
    let descriptor = "https://images.test/art.dzi";
    let observed = DiscoveryInput::with_contents(descriptor, dzi("https://images.test/observed/"))
        .with_kind(DiscoveryInputKind::ObservedMetadata);
    let catalog = futures::executor::block_on(default_registry().discover(
        vec![DiscoveryInput::with_contents(
            descriptor,
            dzi("https://images.test/chosen/"),
        )],
        Default::default(),
        |request, _| async move { panic!("redundant metadata read: {}", request.uri) },
        support::parse_html,
        |_| {
            let inputs = vec![observed.clone()];
            async move { Ok(inputs) }
        },
    ))
    .unwrap();
    let image = support::ready_image(catalog);
    assert_eq!(
        support::grid_tile_uri(support::grid(&image.levels[0]), 0),
        "https://images.test/chosen/0/0_0.png"
    );
}

#[test]
fn only_the_exact_descriptor_fills_declared_canvases_and_their_labels_stay_distinct() {
    let selected = "https://images.test/item?key=a%2Bb";
    let other = "https://images.test/item?key=a+b";
    let canvas = |id: &str, label: &str| {
        serde_json::json!({
            "type": "Canvas", "label": {"en": [label]}, "items": [{"items": [{"body": {"type": "Image", "id": id}}]}]
        })
    };
    let declared = serde_json::json!({
        "type": "Manifest", "items": [canvas(selected, "Front"), canvas(other, "Back"), canvas(selected, "Front detail")],
    });
    let (result, _) = support::discover_inputs(
        default_registry(),
        vec![
            DiscoveryInput::with_contents(
                "https://museum.test/manifest.json",
                declared.to_string(),
            ),
            viewer(PAGE, vec![loader(Some(selected), pyramid())]),
        ],
        Default::default(),
        |uri| panic!("unselected image was fetched: {uri}"),
    );
    let entries = result.unwrap().into_entries();
    let [
        DiscoveredEntry::Ready(front),
        DiscoveredEntry::Deferred(back),
        DiscoveredEntry::Ready(detail),
    ] = &entries[..]
    else {
        panic!("unexpected catalog: {entries:?}")
    };
    assert_eq!(
        (front.title.as_deref(), detail.title.as_deref()),
        (Some("Front"), Some("Front detail"))
    );
    assert_eq!(front.source_url.as_deref(), Some(selected));
    assert_eq!(detail.source_url.as_deref(), Some(selected));
    assert_eq!(back.uri, other);
}

#[test]
fn a_book_larger_than_the_catalog_limit_keeps_the_loaded_page() {
    let active = "https://images.test/last.dzi";
    let mut pages: Vec<_> = (0..1200)
        .map(|index| link(&format!("https://images.test/{index}.dzi")))
        .collect();
    pages.push(loader(Some(active), pyramid()));
    let (result, _) = support::discover_inputs(
        default_registry(),
        vec![viewer(PAGE, pages)],
        Default::default(),
        |_| panic!("viewer catalog needs no network"),
    );
    let catalog = result.unwrap();
    assert_eq!(catalog.len(), 1024);
    assert!(
        matches!(catalog.entries().last(), Some(DiscoveredEntry::Ready(image)) if image.source_url.as_deref() == Some(active))
    );
}

#[test]
fn inconsistent_or_unbounded_observations_are_rejected() {
    for invalid in [
        "grid",
        "size",
        "duplicates",
        "foreign",
        "capability",
        "levels",
    ] {
        let mut pyramid = pyramid();
        match invalid {
            "grid" => pyramid.levels[0].grid_size.width = 2,
            "size" => pyramid.levels[0].tile_size.height = 0,
            "duplicates" => pyramid.levels.push(pyramid.levels[0].clone()),
            "foreign" => {
                assert!(
                    discover_at("file:///private", pyramid.clone()).is_err(),
                    "{invalid}"
                );
                continue;
            }
            "capability" => pyramid.handle = PAGE.into(),
            _ => pyramid.levels = vec![pyramid.levels[0].clone(); 65],
        }
        assert!(discover(pyramid).is_err(), "{invalid}");
    }
}
