mod support;
use dezoomify::{Host, Job, dezoomify, model::*};
use futures::FutureExt;
use std::num::NonZeroU64;
use support::MemoryHost;
const DZI: &str =
    r#"<Image TileSize="256" Overlap="0" Format="jpg"><Size Width="512" Height="512"/></Image>"#;

#[test]
fn supplied_observations_never_follow_links() {
    let host = MemoryHost::default();
    let loaded = JobInput::Resource(ResourceInput {
        url: "https://page.test/metadata".into(),
        contents: Some(r#"<a href="https://must-not-fetch.test/info.json">image</a>"#.into()),
        kind: DiscoveryInputKind::ObservedMetadata,
    });
    let source = JobInput::with_contents("https://page.test", "<html></html>");
    let error =
        futures::executor::block_on(dezoomify(vec![source, loaded], Options::default(), &host))
            .unwrap_err();
    assert!(matches!(error, Error::DiscoveryFailed { .. }), "{error:?}");
    assert!(host.fetched.borrow().is_empty());
}

#[test]
fn metadata_requests_keep_decoded_literals_and_source_specific_entities() {
    let iiif = include_bytes!("../../../fixtures/iiif/v3/info.json").as_slice();
    for (format, page, expected, metadata) in [
        (
            "deepzoom",
            r#"<script>const sources = [
                'broken\xZZ.dzi',
                "https:\/\/images.test\/art\u{2e}dzi?token=exact%2Bvalue\u0026v=2",
                "https://images.test/art.dzi?token=exact%2Bvalue&v=2"
            ];</script>"#,
            "https://images.test/art.dzi?token=exact%2Bvalue&v=2",
            DZI.as_bytes(),
        ),
        (
            "deepzoom",
            r#"{"deepZoomManifest":"https:\/\/images.test\/art\u002edzi?token=exact%2Bvalue\u0026v=2"}"#,
            "https://images.test/art.dzi?token=exact%2Bvalue&v=2",
            DZI.as_bytes(),
        ),
        (
            "iiif",
            r#"<script type="application/json">{"sources": [
                "https:\/\/images.test\/art\/info\xZZ.json",
                "https:\/\/images.test\/art\/info\x2ejson",
                "https:\/\/images.test\/art\/info\u002ejson?token=exact%2Bvalue\u0026v=2",
                "https://images.test/art/info.json?token=exact%2Bvalue&v=2"
            ]}</script>"#,
            "https://images.test/art/info.json?token=exact%2Bvalue&v=2",
            iiif,
        ),
        (
            "deepzoom",
            r#"<base href="/scans/"><a href="art.dzi?token=exact%2Bvalue&amp;v=2">Image</a>"#,
            "https://museum.test/scans/art.dzi?token=exact%2Bvalue&v=2",
            DZI.as_bytes(),
        ),
        (
            "deepzoom",
            r#"<base href="/scans/"><script>const source = "art.dzi?token=exact%2Bvalue&amp;v=2";</script>"#,
            "https://museum.test/scans/art.dzi?token=exact%2Bvalue&amp;v=2",
            DZI.as_bytes(),
        ),
    ] {
        let mut host = MemoryHost::default();
        host.resources.insert(
            expected.into(),
            ResourceResponse {
                bytes: metadata.to_vec(),
                final_uri: None,
            },
        );
        let input = JobInput::with_contents("https://museum.test/views/page.html", page);
        let options = Options {
            format: Some(format.into()),
            ..Default::default()
        };
        let result = futures::executor::block_on(async {
            let result = Job::start(vec![input], &options, &host).await;
            host.settle().await;
            result
        });
        let (_, catalog) = result.unwrap();
        assert_eq!(support::ready_image(catalog).format, format);
        let requests = host.fetched.borrow();
        let [request] = requests.as_slice() else {
            panic!("expected exactly one metadata request, got {requests:?}");
        };
        assert_eq!(request.uri, expected);
        assert_eq!(request.purpose, RequestPurpose::Metadata);
    }
}
fn input() -> Vec<JobInput> {
    vec![JobInput::with_contents(
        "https://images.test/image.dzi",
        DZI,
    )]
}
fn options() -> Options {
    Options {
        format: Some("deepzoom".into()),
        ..Default::default()
    }
}
#[allow(clippy::result_large_err)]
fn invoke(host: &MemoryHost, options: Options) -> Result<Output, Error> {
    futures::executor::block_on(dezoomify(input(), options, host))
}
fn failure(status: u16) -> Error {
    Error::HttpError {
        status,
        retry_after_ms: None,
        preview: None,
        transport: ErrorTransport::DisplayOnly,
        failure: Failure::default(),
    }
}
fn fail(host: &MemoryHost, index: u32, errors: impl IntoIterator<Item = Error>) {
    host.failures
        .borrow_mut()
        .insert(index, errors.into_iter().collect());
}

#[test]
fn full_output_uses_lazy_geometry_and_honest_disposition() {
    let host = MemoryHost::default();
    host.yield_tiles.set(true);
    let output = invoke(&host, options()).unwrap();
    assert_eq!(
        output.canvas,
        Some(Size {
            width: 512,
            height: 512
        })
    );
    assert_eq!(output.disposition, OutputDisposition::BrowserSaveReady);
    assert_eq!(host.acquired.borrow().len(), 4);
    assert_eq!(host.peak.get(), 4);
    assert_eq!(host.settled.get(), 1);
    assert_eq!(host.outputs.borrow().len(), 1);
    assert!(host.progress.borrow().iter().any(|progress| {
        progress.source_url.as_deref() == Some("https://images.test/image.dzi")
    }));
    assert_four_tile_progress(&host.progress.borrow());
    assert_eq!(
        host.acquired.borrow()[3].placement.position,
        Point { x: 256, y: 256 }
    );
    assert!(
        support::resource_uri(&host.acquired.borrow()[3].source)
            .ends_with("/image_files/9/1_1.jpg")
    );
}

fn assert_four_tile_progress(progress: &[Progress]) {
    let tile_counts: Vec<_> = progress
        .iter()
        .filter_map(|progress| Some((progress.completed, progress.active_tiles?)))
        .collect();
    assert_eq!(tile_counts.first(), Some(&(0, 0)));
    assert!(tile_counts.contains(&(0, 4)));
    assert!(tile_counts.contains(&(2, 2)));
    assert_eq!(tile_counts.last(), Some(&(4, 0)));
}

#[test]
fn discovery_preserves_the_rejected_lookup_cause_after_a_failed_alternative() {
    let mut host = MemoryHost::default();
    host.resources.insert(
        "https://images.test/tour.xml".into(),
        ResourceResponse {
            bytes: b"<encrypted>not-valid-krpano-data</encrypted>".to_vec(),
            final_uri: None,
        },
    );
    let earlier = failure(403);
    host.fetch_failures
        .insert("https://images.test/first.js".into(), earlier);
    let rejected = Error::HttpError {
        status: 429,
        retry_after_ms: Some(7000),
        preview: Some("slow down".into()),
        transport: ErrorTransport::BrowserSession,
        failure: "final lookup details".to_string().into(),
    };
    host.fetch_failures
        .insert("https://images.test/second.js".into(), rejected.clone());
    let error = futures::executor::block_on(dezoomify(
        vec![JobInput::with_contents(
            "https://images.test/index.html",
            r#"<html><script src="first.js"></script><script src="second.js"></script><script>embedpano({xml:"tour.xml"});</script></html>"#,
        )],
        Options {
            format: Some("krpano".into()),
            ..Default::default()
        },
        &host,
    ))
    .unwrap_err();
    // The aggregate keeps the per-format evidence and the first typed
    // cause's complete context and retry verdict.
    let retained = rejected.resource("https://images.test/second.js", ResourceKind::Metadata);
    assert_eq!(
        error,
        Error::DiscoveryFailed {
            failure: " - krpano: HTTP 429 fetching this address"
                .to_string()
                .into(),
            cause: Some(Box::new(retained)),
        }
    );
    assert_eq!(error.cause().kind(), "http-error");
    assert!(error.retryable());
    assert_eq!(error.retry_after_ms(), Some(7000));
    assert_eq!(host.fetched.borrow().len(), 3);
    assert_eq!(host.settled.get(), 1);
}
#[test]
fn concurrency_remains_bounded_across_acquisition() {
    for concurrency in [1, 2, 3, 4] {
        let host = MemoryHost::default();
        host.yield_tiles.set(true);
        invoke(
            &host,
            Options {
                max_concurrent: concurrency,
                ..options()
            },
        )
        .unwrap();
        assert_eq!(host.peak.get(), concurrency);
    }
}

#[test]
fn slow_first_tile_does_not_hold_back_other_completions() {
    for output in [OutputFormat::Png, OutputFormat::Zif] {
        let host = MemoryHost::default();
        let (release, first) = futures::channel::oneshot::channel();
        *host.first_tile.borrow_mut() = Some(first);
        let job = dezoomify(
            input(),
            Options {
                output,
                max_concurrent: 2,
                ..options()
            },
            &host,
        );
        futures::pin_mut!(job);
        assert!(job.as_mut().now_or_never().is_none());
        assert_eq!(host.attempts.borrow().len(), 4);
        release.send(()).unwrap();
        assert!(futures::executor::block_on(job).is_ok());
        assert_eq!(
            host.acquired.borrow().len(),
            if output == OutputFormat::Zif { 5 } else { 4 }
        );
        assert_eq!(
            host.output_plans.borrow()[0].tile_count,
            if output == OutputFormat::Zif { 5 } else { 4 }
        );
        assert_eq!(host.settled.get(), 1);
    }
}

#[test]
fn accepted_catalog_warns_once_for_malformed_siblings_and_keeps_valid_images() {
    let host = MemoryHost::default();
    host.image.set(1);
    let output = futures::executor::block_on(dezoomify(
        vec![JobInput::with_contents(
            "https://images.test/tour.xml",
            r#"<krpano>
                <scene name="bad1"><image><level tiledimagewidth="100" tiledimageheight="100"><flat url="missing.jpg"/></level></image></scene>
                <scene name="good"><image tilesize="100"><level tiledimagewidth="100" tiledimageheight="100"><flat url="tile.jpg"/></level></image></scene>
                <scene name="bad2"><image><level tiledimagewidth="100" tiledimageheight="100"><flat url="missing.jpg"/></level></image></scene>
                </krpano>"#,
        )],
        Options {
            format: Some("krpano".into()),
            ..Default::default()
        },
        &host,
    ))
    .unwrap();
    assert_eq!(output.disposition, OutputDisposition::BrowserSaveReady);
    assert_eq!(host.acquired.borrow().len(), 1);
    assert_eq!(host.outputs.borrow()[0].title.as_deref(), Some("good"));
    assert_eq!(
        *host.warnings.borrow(),
        ["bad krpano level: missing tile size"]
    );
}
#[test]
fn transient_failures_honor_exact_budget_and_retry_after() {
    let host = MemoryHost::default();
    let throttled = Error::HttpError {
        status: 429,
        retry_after_ms: Some(7000),
        preview: None,
        transport: ErrorTransport::DisplayOnly,
        failure: Failure::default(),
    };
    let network = Error::NetworkFailure {
        transport: ErrorTransport::Direct,
        failure: Failure::default(),
    }
    .resource("https://images.test/tile.jpg", ResourceKind::Tile);
    assert!(network.retryable());
    fail(&host, 0, [throttled, network]);
    invoke(&host, options()).unwrap();
    assert_eq!(
        host.attempts.borrow().iter().filter(|i| **i == 0).count(),
        3
    );
    assert_eq!(&host.sleeps.borrow()[..2], [7000, 2000]);
    assert!(host.approvals.borrow().is_empty());
}
#[test]
fn permanent_failures_abort_without_approval_or_publication() {
    for error in [
        failure(403),
        Error::DecodeFailed("corrupt tile".into()),
        Error::ProcessingFailed("bad encryption".into()),
    ] {
        let host = MemoryHost::default();
        fail(&host, 0, [error.clone()]);
        let result = invoke(
            &host,
            Options {
                interactive_retries: true,
                ..options()
            },
        )
        .unwrap_err();
        assert_eq!(
            result,
            Error::TileFailed {
                tile: 0,
                attempts: 1,
                cause: Box::new(error)
            }
        );
        assert!(host.approvals.borrow().is_empty());
        assert!(host.sleeps.borrow().is_empty());
        assert!(host.outputs.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
}
#[test]
fn optional_retries_preserve_successes_and_attempt_context() {
    let host = MemoryHost::default();
    fail(&host, 1, [failure(503), failure(503), failure(503)]);
    host.choices
        .borrow_mut()
        .extend([RetryChoice::Retry, RetryChoice::Retry]);
    invoke(
        &host,
        Options {
            max_retries: 1,
            interactive_retries: true,
            ..options()
        },
    )
    .unwrap();
    assert_eq!(host.acquired.borrow().len(), 4);
    for id in [0, 2, 3] {
        assert_eq!(
            host.attempts.borrow().iter().filter(|i| **i == id).count(),
            1
        );
    }
    let requests: Vec<_> = host
        .requests
        .borrow()
        .iter()
        .filter(|r| r.tile.index == 1)
        .cloned()
        .collect();
    assert_eq!(
        requests
            .iter()
            .map(|r| (r.attempt, r.requires_approval))
            .collect::<Vec<_>>(),
        [(0, false), (1, false), (2, true), (3, true)]
    );
    assert!(requests[0].previous_failure.is_none());
    assert_eq!(requests[3].previous_failure.as_deref(), Some(&failure(503)));
    assert_eq!(*host.sleeps.borrow(), [1000, 2000, 4000]);
}
#[test]
fn exhausted_retries_and_cancelled_approval_never_publish() {
    let host = MemoryHost::default();
    fail(&host, 0, [failure(503), failure(503)]);
    let error = invoke(
        &host,
        Options {
            max_retries: 1,
            ..options()
        },
    )
    .unwrap_err();
    assert_eq!(
        error,
        Error::TileFailed {
            tile: 0,
            attempts: 2,
            cause: Box::new(failure(503))
        }
    );
    assert!(host.approvals.borrow().is_empty());
    assert!(host.outputs.borrow().is_empty());
    let host = MemoryHost::default();
    fail(&host, 0, [failure(503)]);
    assert_eq!(
        invoke(
            &host,
            Options {
                max_retries: 0,
                interactive_retries: true,
                ..options()
            }
        )
        .unwrap_err(),
        Error::Cancelled
    );
    assert_eq!(host.approvals.borrow().len(), 1);
    assert_eq!(
        host.attempts.borrow().iter().filter(|i| **i == 0).count(),
        1
    );
    assert!(host.outputs.borrow().is_empty());
    assert_eq!(host.settled.get(), 1);
}
#[test]
fn invalid_binding_and_output_failures_abort_immediately() {
    for error in [
        Error::BindingInvalidValue("bad result".to_string().into()),
        Error::OutputUnavailable("canvas allocation failed".to_string().into()),
    ] {
        let host = MemoryHost::default();
        let expected = error.clone();
        fail(&host, 0, [error]);
        assert_eq!(
            invoke(&host, Options { ..options() }).unwrap_err(),
            expected
        );
        assert!(host.approvals.borrow().is_empty());
        assert!(host.outputs.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
}
#[test]
fn cancellation_and_publication_failure_always_settle() {
    let host = MemoryHost::default();
    host.cancel_after.set(Some(1));
    assert!(matches!(
        invoke(&host, options()).unwrap_err(),
        Error::Cancelled
    ));
    assert!(host.outputs.borrow().is_empty());
    assert_eq!(host.settled.get(), 1);
    let host = MemoryHost::default();
    *host.finish_error.borrow_mut() = Some(Error::OutputDenied);
    assert!(matches!(
        invoke(&host, options()).unwrap_err(),
        Error::OutputDenied
    ));
    assert_eq!(host.settled.get(), 1);
}
#[test]
fn host_reports_the_actual_output_disposition() {
    let host = MemoryHost::default();
    host.display_only.set(true);
    let output = invoke(&host, options()).unwrap();
    assert_eq!(output.disposition, OutputDisposition::DisplayOnly);
    assert_eq!(host.outputs.borrow().len(), 1);
}
#[test]
fn invalid_inputs_and_limits_are_rejected_before_host_reads() {
    for (options, kind) in [
        (
            Options {
                max_concurrent: 0,
                ..options()
            },
            "invalid-options",
        ),
        (
            Options {
                max_tiles: 0,
                ..options()
            },
            "invalid-options",
        ),
        (
            Options {
                max_bytes: 0,
                ..options()
            },
            "invalid-options",
        ),
        (
            Options {
                max_concurrent: 65,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_tiles: 16_777_217,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_bytes: 1,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_bytes: 4_294_967_297,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_retries: 1025,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_deferred_follows: 65,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                retry_base_delay_ms: 300_001,
                ..options()
            },
            "resource-limit",
        ),
        (
            Options {
                max_tiles: 1,
                ..options()
            },
            "invalid-options",
        ),
    ] {
        let host = MemoryHost::default();
        assert_eq!(invoke(&host, options).unwrap_err().kind(), kind);
        assert!(host.fetched.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
    let host = MemoryHost::default();
    assert_eq!(
        futures::executor::block_on(dezoomify(Vec::new(), options(), &host))
            .unwrap_err()
            .kind(),
        "invalid-input"
    );
    assert!(host.fetched.borrow().is_empty());
    assert_eq!(host.settled.get(), 1);
}
#[test]
fn supplied_documents_obey_resource_limits_before_host_io() {
    for contents in [String::new(), "é".repeat(513)] {
        let host = MemoryHost::default();
        let error = futures::executor::block_on(dezoomify(
            vec![JobInput::with_contents(
                "https://images.test/image.dzi",
                contents,
            )],
            Options {
                max_bytes: 1024,
                ..options()
            },
            &host,
        ))
        .unwrap_err();
        assert_eq!(error.kind(), "resource-limit");
        assert!(host.fetched.borrow().is_empty());
        assert!(host.probes.borrow().is_empty());
        assert!(host.acquired.borrow().is_empty());
        assert!(host.outputs.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
}
#[test]
fn image_and_level_choices_are_checked() {
    let host = MemoryHost::default();
    host.image.set(20);
    assert_eq!(
        invoke(&host, options()).unwrap_err().kind(),
        "invalid-state"
    );
    let host = MemoryHost::default();
    host.level.set(Some(20));
    assert_eq!(
        invoke(&host, options()).unwrap_err().kind(),
        "invalid-state"
    );
    let host = MemoryHost::default();
    assert_eq!(
        invoke(
            &host,
            Options {
                max_tiles: 3,
                max_concurrent: 3,
                ..options()
            }
        )
        .unwrap_err()
        .kind(),
        "resource-limit"
    );
    assert!(host.acquired.borrow().is_empty());
}

#[test]
fn generic_probes_reuse_placed_tiles_and_keep_boundaries() {
    let host = MemoryHost::default();
    host.probe_results.borrow_mut().extend([
        ProbeOutcome::Available {
            width: NonZeroU64::new(256).unwrap(),
            height: NonZeroU64::new(256).unwrap(),
        },
        ProbeOutcome::Missing,
        ProbeOutcome::Missing,
        ProbeOutcome::Missing,
    ]);
    let output = futures::executor::block_on(dezoomify(
        vec![JobInput::new("https://tiles.test/{{X}}/{{Y}}.jpg")],
        Options {
            format: Some("generic".into()),
            ..Default::default()
        },
        &host,
    ))
    .unwrap();
    assert_eq!(
        output.canvas,
        Some(Size {
            width: 256,
            height: 256
        })
    );
    assert!(host.acquired.borrow().is_empty());
    assert_eq!(host.probes.borrow().len(), 4);
    assert_eq!(
        host.probes.borrow()[0].placement.role,
        TileRole::probe_and_output()
    );
}

#[test]
fn probe_budget_stops_generic_search_and_iiif_fallback_before_excess_io() {
    let metadata = r#"{"@context":"http://iiif.io/api/image/3/context.json","id":"https://tiles.test/iiif","type":"ImageService3","width":256,"height":256,"extraFeatures":["sizeUpscaling"],"tiles":[{"width":256,"scaleFactors":[1]}]}"#;
    for (input, first_probe) in [
        (
            JobInput::new("https://tiles.test/{{X}}/{{Y}}.jpg"),
            ProbeOutcome::Available {
                width: NonZeroU64::new(256).unwrap(),
                height: NonZeroU64::new(256).unwrap(),
            },
        ),
        (
            JobInput::with_contents("https://tiles.test/iiif/info.json", metadata),
            ProbeOutcome::Missing,
        ),
    ] {
        let host = MemoryHost::default();
        host.probe_results.borrow_mut().push_back(first_probe);
        let error = futures::executor::block_on(dezoomify(
            vec![input],
            Options {
                max_tiles: 1,
                max_concurrent: 1,
                ..Default::default()
            },
            &host,
        ))
        .unwrap_err();
        assert_eq!(error.kind(), "resource-limit");
        assert_eq!(host.probes.borrow().len(), 1);
        assert!(host.fetched.borrow().is_empty());
        assert!(host.acquired.borrow().is_empty());
        assert!(host.outputs.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
}

#[test]
fn pause_blocks_new_acquisition_and_retry_waits_until_resume() {
    for failed in [false, true] {
        let host = MemoryHost::default();
        let (resume, barrier) = futures::channel::oneshot::channel();
        *host.resume.borrow_mut() = Some(barrier);
        host.pause_after_attempt.set(Some(1));
        if failed {
            fail(&host, 0, [failure(503)]);
        }
        let mut future = Box::pin(dezoomify(
            input(),
            Options {
                max_concurrent: 1,
                ..options()
            },
            &host,
        ));
        assert!(future.as_mut().now_or_never().is_none());
        assert_eq!(host.attempts.borrow().len(), 1);
        assert!(host.sleeps.borrow().is_empty());
        assert!(host.outputs.borrow().is_empty());
        host.paused.set(false);
        resume.send(()).unwrap();
        assert!(futures::executor::block_on(future).is_ok());
        assert_eq!(host.acquired.borrow().len(), 4);
        assert_eq!(host.sleeps.borrow().len(), usize::from(failed));
    }
}

#[test]
fn graphical_picker_resolves_links_once_and_keeps_uncertain_or_nested_choices() {
    const ROOT: &str = "https://images.test/";
    let mut host = MemoryHost::default();
    for (path, body) in [
        ("image.dzi", DZI),
        (
            "info.json",
            include_str!("../../../fixtures/iiif/v3/info.json"),
        ),
        (
            "empty.dzi",
            r#"<Image TileSize="256" Overlap="0" Format="jpg"><Size Width="0" Height="0"/></Image>"#,
        ),
        (
            "book.txt",
            "https://other.test/page1.dzi\nhttps://other.test/page2.dzi",
        ),
    ] {
        host.resources.insert(
            format!("{ROOT}{path}"),
            ResourceResponse {
                bytes: body.as_bytes().to_vec(),
                final_uri: None,
            },
        );
    }
    let list = [
        "empty.dzi",
        "gone.dzi",
        "image.dzi First",
        "offline",
        "book.txt",
        "info.json",
        "image.dzi Repeated",
        "later",
    ]
    .map(|line| format!("{ROOT}{line}"))
    .join("\n");
    host.level.set(Some(8));
    host.fetch_failures.insert(
        format!("{ROOT}gone.dzi"),
        Error::HttpError {
            status: 410,
            retry_after_ms: None,
            preview: None,
            transport: ErrorTransport::Direct,
            failure: Failure::default(),
        },
    );
    futures::executor::block_on(dezoomify(
        vec![JobInput::with_contents(format!("{ROOT}list.txt"), list)],
        Options {
            prepare_image_picker: true,
            max_concurrent: 6,
            ..Default::default()
        },
        &host,
    ))
    .unwrap();
    let catalogs = host.catalogs.borrow();
    let [catalog] = catalogs.as_slice() else {
        panic!("expected one picker")
    };
    let [
        CatalogEntry::Image(first),
        CatalogEntry::ImageRequest(offline),
        CatalogEntry::ImageRequest(book),
        CatalogEntry::Image(iiif),
        CatalogEntry::Image(repeated),
        CatalogEntry::ImageRequest(later),
    ] = catalog.entries.as_slice()
    else {
        panic!("{:?}", catalog.entries)
    };
    assert_eq!(first.title.as_deref(), Some("First"));
    assert!(first.preview.is_some());
    assert_eq!(
        [&offline.uri, &book.uri, &later.uri],
        [
            &format!("{ROOT}offline"),
            &format!("{ROOT}book.txt"),
            &format!("{ROOT}later")
        ]
    );
    assert_eq!(iiif.format, "iiif");
    assert_eq!(repeated.title.as_deref(), Some("Repeated"));
    let reads = host.fetched.borrow();
    assert_eq!(reads.len(), 6);
    assert!(!reads.iter().any(|request| request.uri == later.uri));
}

#[test]
fn picker_reports_a_discovery_error_when_every_descriptor_is_empty() {
    let mut host = MemoryHost::default();
    let urls = ["https://images.test/a.dzi", "https://images.test/b.dzi"];
    for url in urls {
        host.resources.insert(
            url.into(),
            ResourceResponse {
                bytes: Vec::new(),
                final_uri: None,
            },
        );
    }
    let error = futures::executor::block_on(dezoomify(
        vec![JobInput::with_contents(
            "https://images.test/list.txt",
            urls.join("\n"),
        )],
        Options {
            prepare_image_picker: true,
            ..Default::default()
        },
        &host,
    ))
    .unwrap_err();
    assert!(matches!(error.cause(), Error::EmptyResource));
    assert!(host.catalogs.borrow().is_empty());
}

#[test]
fn host_selection_follows_catalog_entries() {
    let mut host = MemoryHost::default();
    host.resources.insert(
        "https://images.test/list.txt".into(),
        ResourceResponse {
            bytes: b"https://images.test/image.dzi".to_vec(),
            final_uri: None,
        },
    );
    host.resources.insert(
        "https://images.test/image.dzi".into(),
        ResourceResponse {
            bytes: DZI.as_bytes().to_vec(),
            final_uri: None,
        },
    );
    let inputs = vec![JobInput::new("https://images.test/list.txt")];
    host.level.set(Some(8));
    let opts = Options {
        max_deferred_follows: 1,
        ..Default::default()
    };
    let output = futures::executor::block_on(dezoomify(inputs, opts, &host)).unwrap();
    assert_eq!(output.canvas.unwrap().width, 256);
    let catalogs = host.catalogs.borrow();
    assert_eq!(catalogs.len(), 2);
    assert!(matches!(
        catalogs[0].entries[0],
        CatalogEntry::ImageRequest(_)
    ));
    assert!(matches!(catalogs[1].entries[0], CatalogEntry::Image(_)));
    assert!(host
        .progress
        .borrow()
        .iter()
        .filter(|progress| progress.selected.is_some())
        .all(|progress| progress.source_url.as_deref() == Some("https://images.test/image.dzi")));
    assert_eq!(
        host.fetched
            .borrow()
            .iter()
            .filter(|request| request.uri.ends_with("image.dzi"))
            .count(),
        1
    );
}

#[test]
fn following_a_subcatalog_reuses_only_loaded_images_it_references() {
    use dezoomify::core::DiscoveredEntry;
    const PAGE: &str = "https://book.test/register";
    const BOOK: &str = "https://book.test/volume";
    const ACTIVE: &str = "https://book.test/42.dzi";
    const MISSING: &str = "https://book.test/43.dzi";
    let mut host = MemoryHost::default();
    host.observations.push(JobInput::Viewer(ViewerCatalog {
        page_url: PAGE.into(),
        entries: vec![
            ViewerEntry::Link { url: BOOK.into() },
            support::loaded_dzi(ACTIVE, "https://book.test/loaded/"),
            support::loaded_dzi("https://book.test/other.dzi", "https://book.test/other/"),
        ],
    }));
    host.resources.insert(
        BOOK.into(),
        ResourceResponse {
            bytes: br#"<a href="/42.dzi">42</a><a href="/43.dzi">43</a>"#.to_vec(),
            final_uri: None,
        },
    );
    futures::executor::block_on(async {
        let options = Options::default();
        let (mut job, catalog) = Job::start(
            vec![JobInput::with_contents(PAGE, "<html></html>")],
            &options,
            &host,
        )
        .await
        .unwrap();
        let DiscoveredEntry::Deferred(book) = &catalog.entries()[0] else {
            panic!("volume link")
        };
        let volume = job.follow(book.clone(), &host).await.unwrap();
        let [
            DiscoveredEntry::Ready(active),
            DiscoveredEntry::Deferred(missing),
        ] = volume.entries()
        else {
            panic!("volume pages: {:?}", volume.entries())
        };
        assert_eq!(active.source_url.as_deref(), Some(ACTIVE));
        assert_eq!(active.observed_on(), Some(PAGE));
        assert_eq!(missing.uri, MISSING);
        let error = job.follow(missing.clone(), &host).await.unwrap_err();
        host.settle().await;
        assert!(matches!(error, Error::DiscoveryFailed { .. }), "{error:?}");
    });
    assert_eq!(
        host.fetched
            .borrow()
            .iter()
            .map(|request| request.uri.as_str())
            .collect::<Vec<_>>(),
        [BOOK, MISSING]
    );
}

#[test]
fn host_selection_rejects_deferred_cycles() {
    let mut host = MemoryHost::default();
    host.resources.insert(
        "https://images.test/list.txt".into(),
        ResourceResponse {
            bytes: b"https://images.test/list.txt".to_vec(),
            final_uri: None,
        },
    );
    let options = Options::default();
    let error = futures::executor::block_on(dezoomify(
        vec![JobInput::new("https://images.test/list.txt")],
        options,
        &host,
    ))
    .unwrap_err();
    assert_eq!(error, Error::DeferredLimit { max: 8 });
    assert_eq!(host.fetched.borrow().len(), 1);
    assert!(host.outputs.borrow().is_empty());
}

#[test]
fn deferred_cycles_do_not_reacquire_supplied_sources_or_their_redirected_addresses() {
    const SOURCE: &str = "https://images.test/list.txt";
    const REDIRECTED: &str = "https://images.test/catalog/list.txt";
    for (supplied, final_uri, target) in [
        (true, None, SOURCE),
        (false, Some(REDIRECTED), SOURCE),
        (false, Some(REDIRECTED), REDIRECTED),
    ] {
        let mut host = MemoryHost::default();
        host.resources.insert(
            SOURCE.into(),
            ResourceResponse {
                bytes: target.as_bytes().to_vec(),
                final_uri: final_uri.map(str::to_owned),
            },
        );
        let error = futures::executor::block_on(dezoomify(
            vec![if supplied {
                JobInput::with_contents(SOURCE, target)
            } else {
                JobInput::new(SOURCE)
            }],
            Options {
                format: Some("bulk_text".into()),
                ..Default::default()
            },
            &host,
        ))
        .unwrap_err();
        assert_eq!(error, Error::DeferredLimit { max: 8 });
        assert_eq!(host.fetched.borrow().len(), usize::from(!supplied));
        assert!(host.outputs.borrow().is_empty());
        assert_eq!(host.settled.get(), 1);
    }
}

#[test]
fn unsupported_schemes_are_rejected() {
    for uri in [
        "ftp://images.test/image.dzi",
        "javascript:void(0)",
        "data:text/html,metadata",
        "file://remote.test/image.dzi",
    ] {
        let host = MemoryHost::default();
        let error =
            futures::executor::block_on(dezoomify(vec![JobInput::new(uri)], options(), &host))
                .unwrap_err();
        assert_eq!(error.kind(), "invalid-input");
        assert!(host.fetched.borrow().is_empty());
    }
}

#[test]
fn failed_tiles_preserve_the_complete_original_host_error() {
    let host = MemoryHost::default();
    let error = Error::HttpError {
        status: 403,
        retry_after_ms: Some(5000),
        preview: Some("denied body".into()),
        transport: ErrorTransport::Native,
        failure: Failure {
            request: Some("https://redirected.test/image?signature=precise".into()),
            detail: Some("original diagnostic context".into()),
        },
    };
    fail(&host, 0, [error.clone(), error.clone()]);
    let result = invoke(&host, options()).unwrap_err();
    let Error::TileFailed {
        tile,
        attempts,
        cause,
    } = result
    else {
        panic!("tile context is retained")
    };
    assert_eq!((tile, attempts), (0, 2));
    assert_eq!(*cause, error);
    assert!(!cause.retryable());
    assert_eq!(cause.retry_after_ms(), Some(5000));
}
