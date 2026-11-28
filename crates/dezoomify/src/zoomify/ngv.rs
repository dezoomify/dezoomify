use crate::core::DiscoveryRoute;
use crate::core::discovery::{ScriptSelector, url_matches, viewer};
pub(super) const ROUTE: DiscoveryRoute = viewer(url_matches(is_work_page)).reference_file(
    ScriptSelector::Declaration("url").literal(),
    "ImageProperties.xml",
);

pub(super) fn is_work_page(uri: &str) -> bool {
    url::Url::parse(uri).is_ok_and(|url| {
        matches!(
            url.host_str(),
            Some("ngv.vic.gov.au" | "www.ngv.vic.gov.au")
        ) && url
            .path()
            .strip_prefix("/explore/collection/work/")
            .is_some_and(|identifier| !identifier.trim_matches('/').is_empty())
    })
}
