mod support;

use dezoomify::core::discovery::DiscoveryInput;
use dezoomify::core::{
    DiscoveredEntry, DiscoveryCatalog, DiscoveryError, ResolvedImage, default_registry,
};
use dezoomify::model::{
    DiscoveryInputKind, Image, Interaction, ResourceRead, ResourceResponse, Size, TileSource,
    ViewerCatalog, ViewerEntry, ViewerIiifTile, ViewerLevel, ViewerPyramid, ViewerSource,
    ViewerTileRequest,
};
use std::cell::RefCell;

const PAGE: &str = "https://museum.test/art";

fn size(width: u32, height: u32) -> Size {
    Size { width, height }
}

fn pyramid() -> ViewerPyramid {
    ViewerPyramid {
        handle: "123".into(),
        levels: vec![ViewerLevel {
            level: 7,
            size: size(513, 257),
            tile_size: size(256, 128),
            overlap: size(0, 0),
            grid_size: size(3, 3),
        }],
    }
}

fn unlinked_loader(url: &str, pyramid: ViewerPyramid) -> DiscoveryInput {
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

fn local_catalog(inputs: Vec<DiscoveryInput>) -> Result<DiscoveryCatalog, DiscoveryError> {
    support::discover_inputs(default_registry(), inputs, Default::default(), |uri| {
        panic!("unexpected metadata read: {uri}")
    })
    .0
}

fn protocol_image(source: ViewerSource) -> ResolvedImage {
    let entry = ViewerEntry::Loaded {
        descriptor_url: None,
        source,
    };
    support::ready_image(local_catalog(vec![viewer(PAGE, vec![entry])]).unwrap())
}

fn iip(server: &str, image: &str, transforms: &str) -> ViewerSource {
    ViewerSource::Iip {
        server: server.into(),
        image: image.into(),
        transforms: transforms.into(),
        size: size(512, 512),
        tile_size: size(256, 256),
        levels: 2,
    }
}

fn zoomify(base: &str) -> ViewerSource {
    ViewerSource::Zoomify {
        base: base.into(),
        size: size(512, 512),
        tile_size: 256,
        tile_count: 5,
    }
}

#[test]
fn protocol_links_reopen_the_same_tiles_without_the_viewer() {
    let service = "https://images.test/iip?IIIF=book/a%2Bb.tif&token=S%2B42";
    let iiif = ViewerSource::Iiif {
        id: service.into(),
        version: 3,
        size: size(512, 512),
        tiles: vec![ViewerIiifTile {
            width: 256,
            height: 256,
            scale_factors: vec![1],
        }],
        format: "png".into(),
    };
    let info = include_str!("../../../fixtures/iiif/v3/info.json")
        .replace("{{origin}}/fixtures/iiif/v3", service);
    for (source, uri, body) in [
        (
            iiif,
            "https://images.test/iip?IIIF=book/a%2Bb.tif/info.json&token=S%2B42",
            info.as_bytes(),
        ),
        (
            iip("https://images.test/iip?", "book/a%2Fb+%26.tif", ""),
            "https://images.test/iip?FIF=book/a%2Fb+%26.tif&OBJ=Max-size&OBJ=Tile-size&OBJ=Resolution-number",
            include_bytes!("../../../fixtures/iipimage/approximate-basic/metadata.txt").as_slice(),
        ),
        (
            zoomify("https://images.test/dir%2Fx//"),
            "https://images.test/dir%2Fx//ImageProperties.xml",
            include_bytes!("../../../fixtures/zoomify/approximate-basic/ImageProperties.xml")
                .as_slice(),
        ),
    ] {
        let loaded = protocol_image(source);
        let link = loaded.source_url.as_deref().expect("openable image");
        assert_eq!(link, uri);
        let (reopened, _) = support::discover_resources(default_registry(), link, &[(uri, body)]);
        let full_level = |image: &ResolvedImage| support::tile_urls(image.levels.last().unwrap());
        assert_eq!(
            full_level(&loaded),
            full_level(&support::ready_image(reopened.unwrap()))
        );
    }
}

#[test]
fn tile_prefixes_that_cannot_reopen_an_image_leave_it_available_on_its_page() {
    let server = "https://images.test/iip";
    for source in [
        iip(server, "art.tif", "&CNT=2"),
        iip(server, "art.tif&mode=other", ""),
        iip("https://images.test/iip?token=a%2Bb", "art.tif", ""),
        iip("https://images.test/iip#view", "art.tif", ""),
        iip(server, &"a".repeat(2048), ""),
        zoomify("https://images.test/relay?dir=tiles/"),
        zoomify("https://images.test/tiles/#page/"),
        zoomify("https://images.test/prefix-"),
        ViewerSource::Dzi {
            base: "https://images.test/folio_files/".into(),
            size: size(512, 512),
            tile_size: 256,
            overlap: 0,
            format: "png".into(),
        },
    ] {
        let image = protocol_image(source);
        assert_eq!(image.source_url, None);
        assert_eq!(image.observed_on(), Some(PAGE));
    }
}

#[test]
fn a_loader_is_identified_by_both_its_document_and_handle() {
    let frame = "https://museum.test/frame";
    let mut second = pyramid();
    second.handle = "456".into();
    let mut refreshed = pyramid();
    refreshed.levels[0].size.width = 520;
    let catalog = local_catalog(vec![
        unlinked_loader(PAGE, pyramid()),
        unlinked_loader(PAGE, second),
        unlinked_loader(frame, pyramid()),
        unlinked_loader(PAGE, refreshed),
    ])
    .unwrap();
    let owners = [(PAGE, "123"), (PAGE, "456"), (frame, "123")];
    assert_eq!(catalog.len(), owners.len());
    for (entry, (page, handle)) in catalog.entries().iter().zip(owners) {
        let DiscoveredEntry::Ready(image) = entry else {
            panic!("expected a loaded image")
        };
        let tile = support::grid_tile(support::grid(&image.levels[0]), 0);
        let TileSource::Viewer(tile) = tile.source else {
            panic!("expected a viewer tile")
        };
        assert_eq!(image.observed_on(), Some(page));
        assert_eq!(tile.source_url, page);
        assert_eq!(tile.handle, handle);
    }
}

#[test]
fn a_loader_without_a_descriptor_keeps_its_document_and_edge_geometry() {
    let image =
        support::ready_image(local_catalog(vec![unlinked_loader(PAGE, pyramid())]).unwrap());
    assert_eq!(image.source_url, None);
    let edge = support::grid_tile(support::grid(&image.levels[0]), 8);
    assert_eq!(
        edge.source,
        TileSource::Viewer(ViewerTileRequest {
            handle: "123".into(),
            source_url: PAGE.into(),
            level: 7,
            column: 2,
            row: 2,
        })
    );
    assert_eq!(edge.expected_size, Some((1, 1).into()));
}

#[test]
fn complete_format_metadata_keeps_loader_only_siblings_without_fetching() {
    let catalog = local_catalog(vec![
        unlinked_loader(PAGE, pyramid()),
        DiscoveryInput::new("https://museum.test/image/info.json")
            .with_kind(DiscoveryInputKind::ObservedResource),
        DiscoveryInput::new("https://museum.test/image/0,0,256,256/256,256/0/default.png")
            .with_kind(DiscoveryInputKind::ObservedResource),
        DiscoveryInput::with_contents(
            "https://museum.test/image/info.json",
            include_str!("../../../fixtures/iiif/v3/info.json")
                .replace("{{origin}}/fixtures/iiif/v3", "https://museum.test/image"),
        )
        .with_kind(DiscoveryInputKind::ObservedMetadata),
    ])
    .unwrap();
    assert!(
        matches!(catalog.entries(), [DiscoveredEntry::Ready(iiif), DiscoveredEntry::Ready(loader)]
        if iiif.format == "iiif" && loader.format == "viewer")
    );
}

#[test]
fn live_sources_precede_weak_resource_reads() {
    let metadata = DiscoveryInput::with_contents(
        "https://museum.test/art.dzi",
        include_bytes!("../../../fixtures/deepzoom/basic/image.dzi"),
    )
    .with_kind(DiscoveryInputKind::ObservedMetadata);
    let viewer = unlinked_loader(PAGE, pyramid());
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
                unlinked_loader(PAGE, pyramid()),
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
        let catalog = result.unwrap();
        let entries = catalog.entries();
        if available {
            assert!(
                matches!(entries, [DiscoveredEntry::Ready(iiif), DiscoveredEntry::Ready(loader)]
                if iiif.format == "iiif" && loader.format == "viewer")
            );
        } else {
            assert_eq!(support::ready_image(catalog).format, "viewer");
        }
        assert_eq!(requests.len(), 1);
    }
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
        vec![
            DiscoveryInput::with_contents(PAGE, page),
            viewer(PAGE, vec![link(cover), link(scan), link(cover)]),
            DiscoveryInput::new("https://images.test/cover_files/7/0_0.jpg")
                .with_kind(DiscoveryInputKind::ObservedResource),
        ],
        Default::default(),
        |request, _| async move { panic!("unopened descriptor: {}", request.uri) },
        support::parse_html,
        |interaction| {
            assert_eq!(interaction, Interaction::Forbidden);
            async { Ok(vec![book.clone()]) }
        },
    ))
    .unwrap();
    assert!(matches!(catalog.entries(), [
        DiscoveredEntry::Deferred(front), DiscoveredEntry::Ready(active), DiscoveredEntry::Deferred(back)
    ] if front.uri == cover && active.source_url.as_deref() == Some(scan) && back.uri == cover));
}

#[test]
fn multi_image_links_stay_deferred_and_their_live_images_keep_viewer_order() {
    let manifest = "https://museum.test/album/manifest.json";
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
    let catalog = local_catalog(vec![
        DiscoveryInput::with_contents(PAGE, page).with_kind(DiscoveryInputKind::ObservedDocument),
        DiscoveryInput::with_contents(
            manifest,
            include_str!("../../../fixtures/iiif/catalog/manifest.json"),
        )
        .with_kind(DiscoveryInputKind::ObservedMetadata),
        viewer(manifest, vec![loader(Some(manifest), pyramid())]),
        viewer(PAGE, vec![loader(Some(PAGE), pyramid())]),
        viewer(
            "https://museum.test/register",
            vec![link(PAGE), link(manifest)],
        ),
    ])
    .unwrap();
    let [
        DiscoveredEntry::Ready(left),
        DiscoveredEntry::Ready(right),
        DiscoveredEntry::Deferred(_),
        DiscoveredEntry::Deferred(_),
        DiscoveredEntry::Deferred(page),
        DiscoveredEntry::Deferred(album),
        DiscoveredEntry::Ready(live),
        DiscoveredEntry::Ready(other),
    ] = catalog.entries()
    else {
        panic!("lost independent images: {:?}", catalog.entries())
    };
    for (image, prefix) in [
        (left, "https://museum.test/left/"),
        (right, "https://museum.test/right/"),
    ] {
        assert_eq!(image.source_url.as_deref(), Some(PAGE));
        let tile = support::grid_tile_uri(support::grid(&image.levels[0]), 0);
        assert!(tile.starts_with(prefix), "{tile}");
    }
    for (link, image, document) in [(page, live, PAGE), (album, other, manifest)] {
        assert_eq!(link.uri, document);
        assert_eq!(image.source_url, None);
        assert_eq!(image.observed_on(), Some(document));
    }
}

#[test]
fn an_exact_descriptor_chooses_real_metadata_then_protocol_facts_then_the_loader() {
    let descriptor = "https://images.test/art.dzi";
    let loader = viewer(PAGE, vec![loader(Some(descriptor), pyramid())]);
    let dzi = support::loaded_dzi(descriptor, "https://images.test/observed/");
    let protocol = viewer(PAGE, vec![dzi]);
    let body = DiscoveryInput::with_contents(
        descriptor,
        include_bytes!("../../../fixtures/deepzoom/basic/image.dzi"),
    )
    .with_kind(DiscoveryInputKind::ObservedMetadata);
    for (inputs, expected) in [
        (vec![loader.clone(), protocol.clone()], size(128, 96)),
        (vec![protocol.clone(), loader.clone()], size(128, 96)),
        (vec![loader, protocol, body], size(512, 512)),
    ] {
        let image = Image::from(&support::ready_image(local_catalog(inputs).unwrap()));
        assert_eq!(image.size, Some(expected));
    }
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
    let catalog = local_catalog(vec![
        DiscoveryInput::with_contents("https://museum.test/manifest.json", declared.to_string()),
        viewer(PAGE, vec![loader(Some(selected), pyramid())]),
    ])
    .unwrap();
    let [
        DiscoveredEntry::Ready(front),
        DiscoveredEntry::Deferred(back),
        DiscoveredEntry::Ready(detail),
    ] = catalog.entries()
    else {
        panic!("unexpected catalog: {:?}", catalog.entries())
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
fn truncating_a_long_book_keeps_its_last_loaded_page() {
    let active = "https://images.test/last.dzi";
    let mut pages: Vec<_> = (0..1200)
        .map(|index| link(&format!("https://images.test/{index}.dzi")))
        .collect();
    pages.push(loader(Some(active), pyramid()));
    let catalog = local_catalog(vec![viewer(PAGE, pages)]).unwrap();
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
        let mut page = PAGE;
        match invalid {
            "grid" => pyramid.levels[0].grid_size.width = 2,
            "size" => pyramid.levels[0].tile_size.height = 0,
            "duplicates" => pyramid.levels.push(pyramid.levels[0].clone()),
            "foreign" => page = "file:///private",
            "capability" => pyramid.handle = PAGE.into(),
            _ => pyramid.levels = vec![pyramid.levels[0].clone(); 65],
        }
        assert!(
            local_catalog(vec![unlinked_loader(page, pyramid)]).is_err(),
            "{invalid}"
        );
    }
}
