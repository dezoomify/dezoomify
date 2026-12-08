use std::collections::BTreeMap;
use std::time::Duration;

/// Trusted user headers. Credentials are scoped to the origin of the supplied source.
#[derive(Clone, Debug, Default)]
pub struct UserHeaders {
    pub map: BTreeMap<String, String>,
    origin: Option<url::Origin>,
}

impl UserHeaders {
    #[must_use]
    pub fn new(map: BTreeMap<String, String>, source: &str) -> Self {
        let origin = url::Url::parse(source).ok().map(|url| url.origin());
        Self { map, origin }
    }

    fn is_credential(name: &str) -> bool {
        ["cookie", "authorization", "proxy-authorization"]
            .iter()
            .any(|header| name.eq_ignore_ascii_case(header))
    }

    pub fn for_uri(&self, uri: &str) -> impl Iterator<Item = (&String, &String)> {
        let same_origin = url::Url::parse(uri)
            .ok()
            .is_some_and(|url| self.origin.as_ref() == Some(&url.origin()));
        self.map
            .iter()
            .filter(move |(name, _)| same_origin || !Self::is_credential(name))
    }

    pub(crate) fn apply(&self, request: &mut crate::client::EffectiveRequest) {
        request.headers.extend(
            self.for_uri(&request.uri)
                .map(|(name, value)| (name.to_ascii_lowercase(), value.clone())),
        );
    }
}

use dezoomify::model::Error;

/// TLS policy for one job. Exceptions are never enabled by default.
#[derive(Clone, Debug, Default)]
pub struct TlsPolicy {
    pub accept_invalid_certs: bool,
    /// Canonical HTTPS origin, checked again at every redirect.
    pub certificate_exception: Option<String>,
}

#[derive(Clone, Debug)]
pub struct FetchLimits {
    pub max_bytes: u64,
    /// Max time for one logical fetch including redirects (default 30s).
    pub timeout: Duration,
    /// Max time to establish a connection (default 6s).
    pub connect_timeout: Duration,
    pub max_redirects: usize,
    /// Max idle connections kept per host (default 32).
    pub max_idle_per_host: usize,
    pub tls: TlsPolicy,
}

impl Default for FetchLimits {
    fn default() -> Self {
        Self {
            max_bytes: 64 << 20,
            timeout: Duration::from_secs(30),
            connect_timeout: Duration::from_secs(6),
            max_redirects: 5,
            max_idle_per_host: 32,
            tls: TlsPolicy::default(),
        }
    }
}

/// Result of one logical fetch: final (post-redirect) URI plus body bytes.
#[derive(Clone, Debug)]
pub struct FetchOutcome {
    pub content_type: Option<String>,
    pub status: u16,
    pub final_uri: String,
    pub body: Vec<u8>,
    pub retry_after_ms: Option<u64>,
}

impl FetchOutcome {
    #[must_use]
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// One-shot fetch for out-of-band reads. Builds an ephemeral transport per
/// call, so hot paths must prefer a job-scoped [`crate::transport::NativeTransport`]
/// to reuse connections. Behavior (redirects, scoping, limits, local reads)
/// is identical: one implementation serves both.
pub fn fetch(
    uri: &str,
    extra_headers: &BTreeMap<String, String>,
    user: Option<&UserHeaders>,
    limits: &FetchLimits,
) -> Result<FetchOutcome, Error> {
    crate::transport::NativeTransport::new(limits)?.fetch(uri, extra_headers, user, limits)
}
