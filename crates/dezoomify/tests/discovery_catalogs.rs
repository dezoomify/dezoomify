mod support;

use dezoomify::{
    core::{DiscoveredEntry, default_registry, discovery::DiscoveryInput},
    model::{
        DiscoveryInputKind, JobInput, Options, ProbeOutcome, ResourceInput, ResourceResponse, Size,
    },
};

#[test]
fn iiif_and_deep_zoom_images_on_the_same_page_are_both_offered() {
    let page_url = "https://museum.test/object";
    let iiif = "https://images.test/scan/info.json";
    let dzi = "https://images.test/other-scan.dzi";
    let page = format!(r#"<script>const scans = ["{iiif}", "{dzi}"];</script>"#);
    let dzi_metadata = br#"<Image TileSize="256" Overlap="0" Format="jpg"><Size Width="1024" Height="768"/></Image>"#;
    for (index, expected) in [
        (
            0,
            Size {
                width: 512,
                height: 512,
            },
        ),
        (
            1,
            Size {
                width: 1024,
                height: 768,
            },
        ),
    ] {
        let host = support::MemoryHost {
            resources: [
                (page_url, page.as_bytes()),
                (
                    iiif,
                    include_bytes!("../../../fixtures/iiif/v2/info.json").as_slice(),
                ),
                (dzi, dzi_metadata.as_slice()),
            ]
            .into_iter()
            .map(|(url, bytes)| {
                (
                    url.into(),
                    ResourceResponse {
                        bytes: bytes.to_vec(),
                        final_uri: None,
                    },
                )
            })
            .collect(),
            ..Default::default()
        };
        host.image.set(index);
        let output = futures::executor::block_on(dezoomify::dezoomify(
            vec![JobInput::new(page_url)],
            Options::default(),
            &host,
        ))
        .unwrap();
        assert_eq!(host.catalogs.borrow()[0].entries.len(), 2);
        assert_eq!(output.canvas, Some(expected));
    }
}

#[test]
fn pnav_offers_distinct_observed_images_from_the_record() {
    let page = "https://museum.test/entity/OBJECT/1";
    let front = "https://museum.test/api/spf/front";
    let back = "https://museum.test/api/spf/back";
    let image_urls = [
        format!("{front}.jpg?w=1000&h=1000"),
        format!("{front}.webp?w=1000&h=1000"),
        format!("{back}.webp?w=1000&h=1000"),
        format!("{back}.jpg?w=512&h=512&cl=0&ct=0&cw=512&ch=512"),
    ];
    let html = format!(r#"<meta property="og:image" content="{}">"#, image_urls[0]);
    let inputs = std::iter::once(JobInput::with_contents(page, html))
        .chain(image_urls.map(|url| {
            JobInput::Resource(ResourceInput {
                url,
                contents: None,
                kind: DiscoveryInputKind::ObservedResource,
            })
        }))
        .collect();
    let host = support::MemoryHost {
        resources: [(front, 512), (back, 1024)]
            .into_iter()
            .map(|(image, width)| {
                (
                    format!("{image}.json"),
                    ResourceResponse {
                        bytes: format!(r#"{{"width":{width},"height":512}}"#).into_bytes(),
                        final_uri: None,
                    },
                )
            })
            .collect(),
        probe_results: std::collections::VecDeque::from([ProbeOutcome::Available {
            width: 512.try_into().unwrap(),
            height: 512.try_into().unwrap(),
        }])
        .into(),
        ..Default::default()
    };
    host.image.set(1);
    let output =
        futures::executor::block_on(dezoomify::dezoomify(inputs, Options::default(), &host))
            .unwrap();
    assert_eq!(host.catalogs.borrow()[0].entries.len(), 2);
    assert_eq!(
        output.canvas,
        Some(Size {
            width: 1024,
            height: 512,
        })
    );
}

#[test]
fn zoomify_cache_busters_leave_one_choice_per_descriptor() {
    let base = "https://images.test/scan";
    let descriptor = format!("{base}/ImageProperties.xml");
    let edition = format!("{descriptor}?edition=2%26print%3dyes");
    let observed = [
        format!("{descriptor}?cache=1796507478914"),
        format!("{base}/TileGroup0/1-0-0.jpg?noCacheSfx=1796507479038"),
        format!("{edition}&noCacheSfx=refresh-1796507479"),
        format!("{edition}&noCacheSfx=refresh-1796507480"),
        edition.clone(),
    ];
    let page = format!(r#"<script>Z.showImage("viewer", "{base}");</script>"#);
    let inputs = std::iter::once(DiscoveryInput::with_contents(
        "https://museum.test/chart",
        page,
    ))
    .chain(
        observed
            .map(|uri| DiscoveryInput::new(uri).with_kind(DiscoveryInputKind::ObservedResource)),
    )
    .collect();
    let (catalog, requests) =
        support::discover_inputs(default_registry(), inputs, Default::default(), |uri| {
            uri.starts_with(&descriptor).then(|| {
                let xml =
                    br#"<IMAGE_PROPERTIES WIDTH="256" HEIGHT="256" TILESIZE="256" NUMTILES="1"/>"#;
                Ok((xml.to_vec(), None))
            })
        });
    let reads: Vec<_> = requests
        .iter()
        .filter(|request| request.uri.starts_with(&descriptor))
        .collect();
    assert_eq!(reads.len(), 2);
    assert!(reads.iter().any(|request| {
        request
            .uri
            .starts_with(&format!("{edition}&noCacheSfx=refresh-"))
    }));
    let catalog = catalog.unwrap();
    assert_eq!(catalog.len(), 2);
    assert!(catalog.entries().iter().any(|entry| {
        matches!(entry, DiscoveredEntry::Ready(image) if image.source_url.as_deref().is_some_and(|url| url.starts_with(&edition)))
    }));
}

#[test]
fn embedded_images_from_different_formats_remain_selectable() {
    let metadata = include_str!("../../../fixtures/iiif/v2/info.json");
    let page = format!(
        r#"<script type="application/json">{metadata}</script>
        <script>const scan = {{"TileSize":256,"Overlap":0,"Format":"jpg",
            "Url":"https://images.test/other_files/","Size":{{"Width":1024,"Height":768}}}};</script>"#
    );
    let (catalog, _) = support::discover_inputs(
        default_registry(),
        vec![DiscoveryInput::with_contents(
            "https://museum.test/object",
            page,
        )],
        Default::default(),
        |_| panic!("both images are described in the page"),
    );
    assert_eq!(catalog.unwrap().len(), 2);
}

#[test]
fn the_same_catalog_found_on_two_pages_appears_once() {
    let page = br#"<script>const scan = 'https://images.test/image.dzi';</script>"#;
    let (catalog, _) = support::discover_inputs(
        default_registry(),
        ["https://museum.test/first", "https://museum.test/second"]
            .into_iter()
            .map(|url| DiscoveryInput::with_contents(url, page))
            .collect(),
        Default::default(),
        |_| {
            Some(Ok((
                include_bytes!("../../../fixtures/deepzoom/basic/image.dzi").to_vec(),
                None,
            )))
        },
    );
    assert_eq!(catalog.unwrap().len(), 1);
}

#[test]
fn overlapping_manifests_keep_distinct_presentations_and_share_identical_rows() {
    use dezoomify::model::{CatalogEntry, ViewerCatalog, ViewerEntry};
    use serde_json::json;

    let cover = ("https://images.test/a", Some("Cover"));
    let bare = (cover.0, None);
    let index = ("https://images.test/b", Some("Index"));
    let plate = ("https://images.test/c", None);
    let manifest = |url: &str, rows: &[(&str, Option<&str>)]| {
        let canvases: Vec<_> = rows
            .iter()
            .map(|&(id, label)| {
                json!({
                    "type": "Canvas", "label": {"en": label.as_slice()},
                    "items": [{"items": [{"body": {"type": "Image", "id": id}}]}]
                })
            })
            .collect();
        DiscoveryInput::with_contents(
            url,
            json!({"type": "Manifest", "items": canvases}).to_string(),
        )
    };
    let one = manifest("https://museum.test/one.json", &[cover, index]);
    let two = manifest("https://museum.test/two.json", &[bare, plate, index]);
    for (first, second, expected) in [
        (one.clone(), two.clone(), [cover, index, bare, plate]),
        (two, one, [bare, plate, index, cover]),
    ] {
        let viewer = DiscoveryInput::Viewer(ViewerCatalog {
            page_url: "https://museum.test/view".into(),
            entries: vec![ViewerEntry::Link {
                url: index.0.into(),
            }],
        });
        let (catalog, _) = support::discover_inputs(
            default_registry(),
            vec![first, second, viewer],
            Default::default(),
            |_| None,
        );
        let catalog = catalog.unwrap().public_catalog();
        let choices: Vec<_> = catalog
            .entries
            .iter()
            .map(|entry| match entry {
                CatalogEntry::ImageRequest(image) => (image.uri.as_str(), image.title.as_deref()),
                _ => panic!("expected a deferred canvas"),
            })
            .collect();
        assert_eq!(choices, expected);
    }
}
