//! A descriptor names an openable resource. The observing page owns its tile
//! loaders, but never implicitly identifies one of the images on that page.

use crate::core::discovery::DiscoveryResult;
use crate::core::model::DescriptorImages;
use crate::core::{DiscoveredEntry, DiscoveryCatalog, DiscoveryError, FormatSpec, ResolvedImage};
use crate::model::{CatalogEntry, ViewerCatalog, ViewerEntry, ViewerSource};
use crate::viewer::{address, compile_source};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Clone, Eq, PartialEq, Ord, PartialOrd)]
enum Slot {
    Descriptor(String),
    Anonymous(usize),
}

#[derive(Default)]
pub(super) struct Viewers {
    plans: DescriptorImages,
    anonymous: Vec<(String, ViewerSource, ResolvedImage)>,
    groups: Vec<Vec<Slot>>,
    descriptors: BTreeSet<String>,
    replaced_documents: BTreeSet<String>,
}

impl Viewers {
    pub(super) fn new(plans: DescriptorImages) -> Self {
        Self {
            plans,
            ..Self::default()
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.groups.is_empty()
    }

    pub(super) fn declares(&self, uri: &str) -> bool {
        self.descriptors.contains(uri)
    }

    pub(super) fn replaces_document(&self, uri: &str) -> bool {
        self.replaced_documents.contains(uri)
    }

    pub(super) fn cached(&self, uri: &str) -> Option<&ResolvedImage> {
        self.plans.get(uri)
    }

    pub(super) fn observe(
        &mut self,
        catalog: ViewerCatalog,
        specs: &[FormatSpec],
        mut reject: impl FnMut(FormatSpec, DiscoveryError) -> Result<(), DiscoveryError>,
    ) -> Result<bool, DiscoveryError> {
        const MAX_ENTRIES: usize = 1024;
        let page = catalog.page_url;
        if address(&page).is_err() {
            return Ok(false);
        }
        // Reserve room for loaded images even when the active slot is beyond
        // the admitted prefix of a long book.
        let mut loaded = catalog
            .entries
            .iter()
            .filter(|entry| matches!(entry, ViewerEntry::Loaded { .. }))
            .count()
            .min(MAX_ENTRIES);
        let mut links = MAX_ENTRIES - loaded;
        let mut slots = Vec::new();
        for entry in catalog.entries {
            let slot = match entry {
                ViewerEntry::Link { url } if links > 0 => {
                    links -= 1;
                    if address(&url).is_err() {
                        continue;
                    }
                    Slot::Descriptor(url)
                }
                ViewerEntry::Loaded {
                    descriptor_url,
                    source,
                } if loaded > 0 => {
                    loaded -= 1;
                    let Some(spec) = specs.iter().find(|spec| spec.name() == source.format())
                    else {
                        continue;
                    };
                    match self.load(&page, descriptor_url, source) {
                        Ok(slot) => slot,
                        Err(error) => {
                            reject(*spec, error)?;
                            continue;
                        }
                    }
                }
                _ => continue,
            };
            if let Slot::Descriptor(url) = &slot {
                self.descriptors.insert(url.clone());
            }
            slots.push(slot);
        }
        if slots.is_empty() || self.groups.contains(&slots) {
            return Ok(false);
        }
        self.groups.push(slots);
        Ok(true)
    }

    fn load(
        &mut self,
        page: &str,
        descriptor: Option<String>,
        source: ViewerSource,
    ) -> Result<Slot, DiscoveryError> {
        if let Some(url) = descriptor.or_else(|| source.descriptor_url(page)) {
            address(&url)?;
            if self.cached(&url).is_none_or(|old| {
                old.format == crate::viewer::SPEC.name()
                    && !matches!(source, ViewerSource::Loader(_))
            }) {
                let replaces_page = page == url && matches!(source, ViewerSource::GoogleArts(_));
                let mut image = compile_source(page, source)?;
                image.source_url = Some(url.clone());
                Arc::make_mut(&mut self.plans).insert(url.clone(), image);
                if replaces_page {
                    self.replaced_documents.insert(url.clone());
                }
            }
            Ok(Slot::Descriptor(url))
        } else {
            let index = self
                .anonymous
                .iter()
                .position(|(old_page, old, _)| old_page == page && same_source(old, &source));
            if let Some(index) = index {
                return Ok(Slot::Anonymous(index));
            }
            let image = compile_source(page, source.clone())?;
            let index = self.anonymous.len();
            self.anonymous.push((page.to_owned(), source, image));
            Ok(Slot::Anonymous(index))
        }
    }

    pub(super) fn reconcile(
        mut self,
        catalogs: impl IntoIterator<Item = DiscoveryCatalog>,
    ) -> DiscoveryResult {
        let ordered: BTreeSet<_> = self
            .groups
            .iter()
            .filter(|group| group.len() > 1)
            .flatten()
            .cloned()
            .collect();
        let mut catalog = CatalogRows::collect(catalogs, &ordered);
        catalog.bind_descriptors(&ordered, &mut self.plans);
        let mut entries: Vec<_> = catalog
            .rows
            .into_iter()
            .map(|entry| resolve(entry, &self.plans))
            .collect();
        let mut emitted = BTreeSet::new();
        for group in self.groups {
            if matches!(group.as_slice(), [slot] if ordered.contains(slot)) {
                continue;
            }
            for slot in group.iter().filter(|slot| !emitted.contains(*slot)) {
                match slot {
                    Slot::Descriptor(url) if !catalog.represented.contains(url) => {
                        entries.push(resolve(
                            DiscoveredEntry::deferred(url, None, Vec::new()),
                            &self.plans,
                        ));
                    }
                    Slot::Anonymous(index) => {
                        entries.push(DiscoveredEntry::Ready(self.anonymous[*index].2.clone()))
                    }
                    Slot::Descriptor(_) => {}
                }
            }
            emitted.extend(group);
        }
        DiscoveryResult {
            catalog: DiscoveryCatalog::new(entries),
            descriptors: self.plans,
        }
    }
}

#[derive(Default)]
struct CatalogRows {
    rows: Vec<DiscoveredEntry>,
    represented: BTreeSet<String>,
    // A canonical URL can open a whole catalog. Only an unambiguous singleton
    // can supply an image for a deferred row in another catalog.
    singletons: BTreeMap<String, bool>,
}

impl CatalogRows {
    fn collect(
        catalogs: impl IntoIterator<Item = DiscoveryCatalog>,
        ordered: &BTreeSet<Slot>,
    ) -> Self {
        let mut result = Self::default();
        let mut seen = Vec::new();
        for catalog in catalogs {
            let previous = seen.len();
            let inventory = catalog.reference_inventory;
            let single = catalog.len() == 1;
            let public = catalog.public_catalog();
            for (entry, mut choice) in catalog.into_entries().into_iter().zip(public.entries) {
                if let CatalogEntry::Image(image) = &mut choice {
                    image.observed_on = None;
                }
                // Only earlier catalogs can cover a row; repeats within one
                // catalog may be distinct canvas positions.
                if seen[..previous].contains(&choice) {
                    continue;
                }
                match &entry {
                    DiscoveredEntry::Deferred(resource) => {
                        if inventory && ordered.contains(&Slot::Descriptor(resource.uri.clone())) {
                            continue;
                        }
                        result.represented.insert(resource.uri.clone());
                    }
                    DiscoveredEntry::Ready(image) => {
                        if let Some(uri) = &image.source_url {
                            result
                                .singletons
                                .entry(uri.clone())
                                .and_modify(|unique| *unique = false)
                                .or_insert(single);
                        }
                    }
                }
                result.rows.push(entry);
                seen.push(choice);
            }
        }
        result
    }

    fn bind_descriptors(&mut self, ordered: &BTreeSet<Slot>, plans: &mut DescriptorImages) {
        self.rows.retain(|entry| {
            let DiscoveredEntry::Ready(image) = entry else {
                return true;
            };
            let Some(uri) = image.source_url.as_ref() else {
                return true;
            };
            if self.singletons.get(uri) != Some(&true) {
                return true;
            }
            if image.observed_on.is_none() || !plans.contains_key(uri) {
                Arc::make_mut(plans).insert(uri.clone(), image.clone());
            }
            // A declared slot will show this image in place. Keep an unmatched
            // result as its own row, ahead of any remaining viewer choices.
            !ordered.contains(&Slot::Descriptor(uri.clone()))
                && self.represented.insert(uri.clone())
        });
    }
}

fn resolve(entry: DiscoveredEntry, plans: &DescriptorImages) -> DiscoveredEntry {
    let DiscoveredEntry::Deferred(resource) = entry else {
        return entry;
    };
    if let Some(image) = plans.get(&resource.uri) {
        let mut image = image.clone();
        if resource.title.is_some() {
            image.title = resource.title;
        }
        image.warnings.extend(resource.warnings);
        DiscoveredEntry::Ready(image)
    } else {
        DiscoveredEntry::Deferred(resource)
    }
}

fn same_source(first: &ViewerSource, second: &ViewerSource) -> bool {
    match (first, second) {
        (ViewerSource::Loader(a), ViewerSource::Loader(b)) => a.handle == b.handle,
        _ => first == second,
    }
}
