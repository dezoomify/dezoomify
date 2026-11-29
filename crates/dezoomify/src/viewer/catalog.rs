//! Admit bounded, format-checked viewer observations as ordinary discovery catalogs.

use super::{address, compile_source};
use crate::core::model::DescriptorImages;
use crate::core::{DiscoveredEntry, DiscoveryCatalog, DiscoveryError, FormatSpec};
use crate::model::{ViewerCatalog, ViewerEntry, ViewerSource};
use std::sync::Arc;

impl ViewerCatalog {
    pub(crate) fn compile(
        self,
        specs: &[FormatSpec],
        images: &mut DescriptorImages,
        mut reject: impl FnMut(FormatSpec, DiscoveryError) -> Result<(), DiscoveryError>,
    ) -> Result<(DiscoveryCatalog, bool), DiscoveryError> {
        let page = self.page_url;
        if address(&page).is_err() {
            return Ok((DiscoveryCatalog::default(), false));
        }
        let mut entries = Vec::new();
        let mut learned = false;
        for entry in admitted(self.entries) {
            let entry = match entry {
                ViewerEntry::Link { url } if address(&url).is_ok() => {
                    DiscoveredEntry::deferred(url, None, Vec::new())
                }
                ViewerEntry::Link { .. } => continue,
                ViewerEntry::Loaded {
                    descriptor_url,
                    source,
                } => {
                    let Some(spec) = specs.iter().find(|spec| spec.name() == source.format())
                    else {
                        continue;
                    };
                    match load(&page, descriptor_url, source, images) {
                        Ok((entry, new_image)) => {
                            learned |= new_image;
                            entry
                        }
                        Err(error) => {
                            reject(*spec, error)?;
                            continue;
                        }
                    }
                }
            };
            entries.push(entry);
        }
        Ok((DiscoveryCatalog::sequence(entries), learned))
    }
}

impl DiscoveryCatalog {
    /// Loading another page updates the descriptor index without retaining another book.
    pub(crate) fn same_viewer_pages(&self, other: &Self) -> bool {
        self.len() == other.len()
            && self
                .entries()
                .iter()
                .zip(other.entries())
                .all(|(a, b)| match (a, b) {
                    (DiscoveredEntry::Ready(a), DiscoveredEntry::Ready(b)) => {
                        a.observation == b.observation
                    }
                    (DiscoveredEntry::Deferred(a), DiscoveredEntry::Deferred(b)) => a == b,
                    _ => false,
                })
    }
}

fn load(
    page: &str,
    descriptor: Option<String>,
    source: ViewerSource,
    images: &mut DescriptorImages,
) -> Result<(DiscoveredEntry, bool), DiscoveryError> {
    let descriptor = descriptor.or_else(|| source.descriptor_url(page));
    if let Some(uri) = &descriptor
        && let Some(old) = images.get(uri)
        && (old
            .observation
            .as_ref()
            .is_none_or(|source| !source.is_loader())
            || matches!(source, ViewerSource::Loader(_)))
    {
        return Ok((DiscoveredEntry::deferred(uri, None, Vec::new()), false));
    }
    let image = compile_source(page, source, descriptor)?;
    if let Some(uri) = image.source_url.clone() {
        Arc::make_mut(images).insert(uri.clone(), image);
        Ok((DiscoveredEntry::deferred(uri, None, Vec::new()), true))
    } else {
        Ok((DiscoveredEntry::Ready(image), false))
    }
}

/// Reserve room for loaded pages even beyond the admitted prefix of a long book.
fn admitted(entries: Vec<ViewerEntry>) -> impl Iterator<Item = ViewerEntry> {
    const MAX_ENTRIES: usize = 1024;
    let loaded = entries
        .iter()
        .filter(|entry| matches!(entry, ViewerEntry::Loaded { .. }))
        .count();
    let mut links = MAX_ENTRIES.saturating_sub(loaded);
    entries
        .into_iter()
        .filter(move |entry| match entry {
            ViewerEntry::Loaded { .. } => true,
            ViewerEntry::Link { .. } if links > 0 => {
                links -= 1;
                true
            }
            ViewerEntry::Link { .. } => false,
        })
        .take(MAX_ENTRIES)
}
