//! Transport regressions: single-attempt fetches, connection reuse on one
//! job-scoped transport, per-hop redirect rescoping, and `retry-after`
//! observation. Node-owned loopback sockets prove every byte crosses a
//! real socket and count exactly how many requests/connections arrive.

use dezoomify_fixture_server::{NodeServer, RawResponse};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use dezoomify::model::Error;
use dezoomify_native::http::{FetchLimits, UserHeaders};
use dezoomify_native::transport::NativeTransport;

fn limits() -> FetchLimits {
    FetchLimits {
        max_bytes: 1 << 20,
        timeout: std::time::Duration::from_secs(10),
        connect_timeout: std::time::Duration::from_secs(5),
        max_redirects: 5,
        max_idle_per_host: 32,
        tls: Default::default(),
    }
}

fn transport() -> NativeTransport {
    NativeTransport::new(&limits()).expect("transport builds")
}

#[test]
fn certificate_retry_skips_checks_for_one_job_including_redirects() {
    use dezoomify::model::{RequestPurpose, ResourceRequest};

    let other =
        NodeServer::raw_tls(|_| response("HTTP/1.1 200 OK", &[], b"redirected bytes").into());
    let other_origin = other.origin.clone();
    let server = NodeServer::raw_tls(move |request| {
        if request.path == "/redirect" {
            let target = format!("{other_origin}/image");
            response("HTTP/1.1 302 Found", &[("location", &target)], b"").into()
        } else {
            response("HTTP/1.1 200 OK", &[], b"image bytes").into()
        }
    });
    let fetch = |limits: &FetchLimits, path| {
        let transport = NativeTransport::new(limits).unwrap();
        let request = ResourceRequest {
            uri: format!("{}{path}", server.origin),
            purpose: RequestPurpose::Metadata,
            headers: vec![],
        };
        transport.block_on(transport.fetch_resource(&request, None, limits))
    };
    let verified = limits();
    assert_certificate_failure(fetch(&verified, "/image").unwrap_err(), &server.origin);

    let mut exception = limits();
    exception.tls.accept_invalid_certs = true;
    assert_eq!(fetch(&exception, "/image").unwrap().body, b"image bytes");
    assert_eq!(
        fetch(&exception, "/redirect").unwrap().body,
        b"redirected bytes"
    );
    assert_certificate_failure(fetch(&verified, "/image").unwrap_err(), &server.origin);
    server.join().unwrap();
    other.join().unwrap();
}

fn assert_certificate_failure(error: Error, expected_origin: &str) {
    let Error::TlsCertificate { origin, .. } = error.cause() else {
        panic!("expected a certificate failure, got {error:?}");
    };
    assert_eq!(origin, expected_origin);
    assert!(!error.retryable());
}

#[test]
fn generated_requests_keep_headers_and_redirect_results_for_every_purpose() {
    use dezoomify::model::{Header, RequestPurpose, ResourceRequest};
    let requests = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&requests);
    let server = NodeServer::raw("127.0.0.1", move |request| {
        assert!(request
            .head
            .to_lowercase()
            .contains("accept: application/xml"));
        let hop = count.fetch_add(1, Ordering::SeqCst);
        if hop.is_multiple_of(2) {
            response(
                "HTTP/1.1 302 Found",
                &[("location", "/final"), ("connection", "close")],
                b"",
            )
            .into()
        } else {
            response("HTTP/1.1 200 OK", &[("connection", "close")], b"resource").into()
        }
    });
    let origin = server.origin.clone();
    let transport = transport();
    for purpose in [
        RequestPurpose::Metadata,
        RequestPurpose::Tile,
        RequestPurpose::Probe,
    ] {
        let request = ResourceRequest {
            uri: format!("{origin}/start"),
            purpose,
            headers: vec![Header {
                name: "Accept".into(),
                value: "application/xml".into(),
            }],
        };
        let result = transport
            .block_on(transport.fetch_resource(&request, None, &limits()))
            .unwrap();
        assert_eq!(result.final_uri, format!("{origin}/final"));
        assert_eq!(result.body, b"resource");
    }
    server.join().unwrap();
    assert_eq!(requests.load(Ordering::SeqCst), 6);
}

#[test]
fn duplicate_ranges_are_rejected_before_header_normalization() {
    use dezoomify::model::{Header, RequestPurpose, ResourceRequest};
    let transport = transport();
    // Either URI would fail with a network error if acquisition were attempted.
    for uri in [
        "http://127.0.0.1:9/container.zif",
        "/missing-dezoomify-range-fixture/container.zif",
    ] {
        for name in ["Range", "rAnGe"] {
            let request = ResourceRequest {
                uri: uri.into(),
                purpose: RequestPurpose::Metadata,
                headers: vec![
                    Header {
                        name: "Range".into(),
                        value: "bytes=0-3".into(),
                    },
                    Header {
                        name: name.into(),
                        value: "bytes=4-7".into(),
                    },
                ],
            };
            assert!(matches!(
                transport.block_on(transport.fetch_resource(&request, None, &limits())),
                Err(Error::BadUrl(_))
            ));
        }
        let headers = BTreeMap::from([
            ("Range".into(), "bytes=0-3".into()),
            ("rAnGe".into(), "bytes=4-7".into()),
        ]);
        assert!(matches!(
            transport.fetch(uri, &headers, None, &limits()),
            Err(Error::BadUrl(_))
        ));
    }
}

#[test]
fn finite_ranges_accept_bounded_partial_responses_after_redirects() {
    let cases = [
        ("valid", 206, Some("bytes 4-7/10"), "4567"),
        ("ignored", 200, None, "0123456789"),
        ("missing", 206, None, "4567"),
        ("empty", 206, Some(""), "4567"),
        ("wrong", 206, Some("bytes 0-3/10"), "0123"),
        ("unknown-total", 206, Some("bytes 4-7/*"), "4567"),
        ("bad-total", 206, Some("bytes 4-7/7"), "4567"),
        ("reversed", 206, Some("bytes 4-3/10"), "456"),
        ("short", 206, Some("bytes 4-7/10"), "456"),
        ("clipped", 206, Some("bytes 4-6/7"), "456"),
        ("past-end", 206, Some("bytes 4-8/10"), "4567"),
        ("long", 206, Some("bytes 4-7/10"), "45678"),
        (
            "duplicate",
            206,
            Some("bytes 4-7/10\r\nContent-Range: bytes 0-3/10"),
            "4567",
        ),
        ("refused", 416, None, "range refused"),
    ];
    let server = NodeServer::raw("127.0.0.1", move |request| {
        assert!(request.head.to_lowercase().contains("range: bytes=4-7"));
        // The raw server closes these sockets; advertise that so the pool
        // cannot reuse one before its FIN arrives during an early rejection.
        if request.path == "/redirect" {
            return response(
                "HTTP/1.1 302 Found",
                &[("connection", "close"), ("location", "/valid")],
                b"",
            )
            .into();
        }
        if request.path == "/chunked-short" || request.path == "/chunked-long" {
            let chunk = if request.path == "/chunked-short" {
                "3\r\n456"
            } else {
                "5\r\n45678"
            };
            return format!("HTTP/1.1 206 Partial Content\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n{chunk}\r\n0\r\n\r\n").into_bytes().into();
        }
        let (_, status, range, body) = cases
            .iter()
            .find(|(path, ..)| request.path == format!("/{path}"))
            .expect("known case");
        let mut headers = vec![("connection", "close")];
        if let Some(range) = range {
            headers.push(("content-range", *range));
        }
        response(&format!("HTTP/1.1 {status}"), &headers, body.as_bytes()).into()
    });
    let transport = transport();
    let headers = BTreeMap::from([("Range".into(), "bytes=4-7".into())]);
    let fetch = |path| {
        transport.fetch(
            &format!("{}/{path}", server.origin),
            &headers,
            None,
            &limits(),
        )
    };
    for (path, body) in [
        ("redirect", b"4567".as_slice()),
        ("missing", b"4567"),
        ("short", b"456"),
        ("clipped", b"456"),
        ("chunked-short", b"456"),
    ] {
        let valid = fetch(path).unwrap();
        assert_eq!(valid.status, 206);
        assert_eq!(valid.body, body);
    }
    for path in cases
        .iter()
        .filter(|case| !["valid", "missing", "short", "clipped", "refused"].contains(&case.0))
        .map(|case| case.0)
        .chain(["chunked-long"])
    {
        let error = fetch(path).unwrap_err();
        assert!(matches!(error, Error::BadUrl(_)), "{path}: {error}");
    }
    let refusal = fetch("refused").unwrap();
    assert_eq!(refusal.status, 416);
    let user = UserHeaders::new(BTreeMap::from([("Range".into(), "bytes=0-1".into())]), "");
    assert!(matches!(
        transport.fetch(
            &format!("{}/valid", server.origin),
            &headers,
            Some(&user),
            &limits()
        ),
        Err(Error::BadUrl(_))
    ));
    server.join().unwrap();
}

#[test]
fn local_ranges_seek_without_reading_the_whole_container() {
    let work = dezoomify_fixture_server::temp_dir("local-ranges");
    let path = work.join("container.bin");
    std::fs::write(&path, b"0123456789").unwrap();
    let transport = transport();
    let mut small = limits();
    small.max_bytes = 4;
    for uri in [
        path.to_str().unwrap().to_owned(),
        format!("file://{}", path.display()),
    ] {
        let headers = BTreeMap::from([("Range".into(), "bytes=4-7".into())]);
        let outcome = transport.fetch(&uri, &headers, None, &small).unwrap();
        assert_eq!(outcome.status, 206);
        assert_eq!(outcome.body, b"4567");
        for value in [
            "bytes=8-11",
            "bytes=-3",
            "bytes=3-",
            "bytes=4-3",
            "bytes=0-1,4-5",
            "bytes=+0-1",
            "bytes=0-18446744073709551615",
        ] {
            let headers = BTreeMap::from([("Range".into(), value.into())]);
            assert!(
                matches!(
                    transport.fetch(&uri, &headers, None, &small),
                    Err(Error::BadUrl(_))
                ),
                "{value}"
            );
        }
        assert!(matches!(
            transport.fetch(&uri, &BTreeMap::new(), None, &small),
            Err(Error::SizeLimit { .. })
        ));
    }
    std::fs::remove_dir_all(work).unwrap();
}

fn response(status_line: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(status_line.as_bytes());
    out.extend_from_slice(b"\r\n");
    for (name, value) in headers {
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    out.extend_from_slice(format!("content-length: {}\r\n", body.len()).as_bytes());
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

/// Node serves canned bytes while Rust observes request and connection counts.
fn serve_counted(
    responses: Vec<Vec<u8>>,
    per_connection: usize,
    expected_connections: usize,
) -> (u16, Arc<AtomicUsize>, Arc<AtomicUsize>, NodeServer) {
    let connections = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let conns = Arc::clone(&connections);
    let reqs = Arc::clone(&requests);
    let per_conn = std::sync::Mutex::new(std::collections::HashMap::<usize, usize>::new());
    let server = NodeServer::raw("127.0.0.1", move |request| {
        assert!(
            request.connection <= expected_connections,
            "unexpected connection"
        );
        conns.fetch_max(request.connection, Ordering::SeqCst);
        let mut counts = per_conn.lock().unwrap();
        let count = counts.entry(request.connection).or_default();
        *count += 1;
        let close = *count >= per_connection;
        drop(counts);
        let index = reqs.fetch_add(1, Ordering::SeqCst);
        RawResponse {
            bytes: responses[index % responses.len()].clone(),
            close,
        }
    });
    (server.port(), connections, requests, server)
}

#[test]
fn sequential_fetches_reuse_the_job_transport_connection() {
    let (port, connections, requests, server) =
        serve_counted(vec![response("HTTP/1.1 200 OK", &[], b"tile")], 2, 1);
    let transport = transport();
    for _ in 0..2 {
        let outcome = transport
            .fetch(
                &format!("http://127.0.0.1:{port}/tile"),
                &BTreeMap::new(),
                None,
                &limits(),
            )
            .expect("fetch");
        assert_eq!(outcome.body, b"tile");
    }
    server.join().expect("Node server");
    assert_eq!(requests.load(Ordering::SeqCst), 2);
    assert_eq!(connections.load(Ordering::SeqCst), 1);
}

#[test]
fn http_refusal_returns_once_without_retry() {
    let (port, _conns, requests, server) = serve_counted(
        vec![response(
            "HTTP/1.1 403 Forbidden",
            &[("content-type", "text/plain")],
            b"denied",
        )],
        4,
        1,
    );
    let outcome = transport()
        .fetch(
            &format!("http://127.0.0.1:{port}/tile.png"),
            &BTreeMap::new(),
            None,
            &limits(),
        )
        .expect("refusal returns as outcome");
    assert_eq!(outcome.status, 403);
    assert!(!outcome.ok());
    server.join().expect("server exits after one connection");
    assert_eq!(
        requests.load(Ordering::SeqCst),
        1,
        "a 403 must hit the server exactly once"
    );
}

#[test]
fn redirect_rejects_userinfo_and_unsupported_schemes() {
    // Credential-bearing redirect targets never leave the transport: userinfo
    // is rejected before any second request is made.
    let (port, _conns, requests, server) = serve_counted(
        vec![response(
            "HTTP/1.1 302 Found",
            &[("location", "http://user:pass@127.0.0.1/x")],
            b"",
        )],
        1,
        1,
    );
    let error = transport()
        .fetch(
            &format!("http://127.0.0.1:{port}/start"),
            &BTreeMap::new(),
            None,
            &limits(),
        )
        .expect_err("userinfo redirect rejected");
    assert!(matches!(error, Error::BadRedirect { .. }));
    server.join().expect("server exits after one connection");
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[test]
fn redirect_drops_credentials_across_hosts() {
    // A redirect to a different loopback host (127.0.0.2 vs 127.0.0.1)
    // rescopes credentials: the scoped cookie arrives on hop one and never
    // on hop two, while plain headers survive.
    let hop2_heads: Arc<std::sync::Mutex<Vec<String>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let hop2_sink = Arc::clone(&hop2_heads);
    // Different loopback hosts retain the original credential-scoping test.
    let hop2_server = NodeServer::raw("127.0.0.2", move |request| {
        hop2_sink.lock().expect("lock").push(request.head);
        response(
            "HTTP/1.1 200 OK",
            &[("content-type", "text/plain")],
            b"final",
        )
        .into()
    });
    let hop2_port = hop2_server.port();
    let hop1_server = NodeServer::raw("127.0.0.1", move |_| {
        response(
            "HTTP/1.1 302 Found",
            &[("location", &format!("http://127.0.0.2:{hop2_port}/final"))],
            b"",
        )
        .into()
    });
    let hop1_port = hop1_server.port();
    let mut headers = BTreeMap::new();
    headers.insert("Cookie".to_string(), "session=abc".to_string());
    headers.insert("Accept".to_string(), "image/png".to_string());
    let user = UserHeaders::new(headers, &format!("http://127.0.0.1:{hop1_port}"));
    let outcome = transport()
        .fetch(
            &format!("http://127.0.0.1:{hop1_port}/start"),
            &BTreeMap::new(),
            Some(&user),
            &limits(),
        )
        .expect("redirect followed");
    assert_eq!(outcome.status, 200);
    assert_eq!(outcome.body, b"final");
    hop1_server.join().expect("hop1");
    hop2_server.join().expect("hop2");
    let heads = hop2_heads.lock().expect("lock");
    assert_eq!(heads.len(), 1, "exactly one hop-two request");
    assert!(
        !heads[0].to_ascii_lowercase().contains("cookie:"),
        "cookie must not cross hosts: {}",
        heads[0]
    );
    assert!(
        heads[0].to_ascii_lowercase().contains("accept: image/png"),
        "plain headers survive redirects: {}",
        heads[0]
    );
}

#[test]
fn retry_after_seconds_hint_flows_to_the_outcome() {
    let (port, _conns, _reqs, server) = serve_counted(
        vec![response(
            "HTTP/1.1 429 Too Many Requests",
            &[("content-type", "text/plain"), ("retry-after", "2")],
            b"slow down",
        )],
        1,
        1,
    );
    let outcome = transport()
        .fetch(
            &format!("http://127.0.0.1:{port}/limited"),
            &BTreeMap::new(),
            None,
            &limits(),
        )
        .expect("429 returns as outcome");
    assert_eq!(outcome.status, 429);
    assert_eq!(outcome.retry_after_ms, Some(2000));
    server.join().expect("server exits after one connection");
}
