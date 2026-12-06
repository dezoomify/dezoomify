//! Merge choices from all discovery sources. Catalog order and image availability
//! are independent: a manifest can name the pages while a viewer supplies the pixels.

use super::descriptors::Descriptors;
use super::url_aliases::UrlAliases;
use super::{DescriptorImages, DiscoveryCatalog, DiscoveryResult};
use crate::core::model::CatalogOrder;
use crate::core::{DiscoveredEntry, ResolvedImage};
use crate::model::CatalogEntry;
use crate::viewer::ViewerObservation;
use std::{collections::BTreeMap, sync::Arc};

#[derive(PartialEq, Eq)]
enum Choice {
    Descriptor(String),
    Unaddressed(Arc<ViewerObservation>),
    Presented(Box<CatalogEntry>),
}

impl Choice {
    fn of(
        entry: &DiscoveredEntry,
        order: CatalogOrder,
        images: &DescriptorImages,
        aliases: &UrlAliases,
    ) -> Self {
        match entry {
            DiscoveredEntry::Deferred(link) if order != CatalogOrder::Declared => {
                Self::Descriptor(aliases.key(&link.uri).into_owned())
            }
            DiscoveredEntry::Ready(image) => match (&image.source_url, &image.observation) {
                (Some(url), _) if images.contains_key(url) => {
                    Self::Descriptor(aliases.key(url).into_owned())
                }
                (None, Some(viewer)) => Self::Unaddressed(viewer.clone()),
                _ => Self::Presented(Box::new(entry.into())),
            },
            _ => Self::Presented(Box::new(entry.into())),
        }
    }

    fn covers(&self, other: &Self, aliases: &UrlAliases) -> bool {
        match (self, other) {
            (Self::Presented(choice), Self::Descriptor(uri)) => {
                matches!(choice.as_ref(), CatalogEntry::ImageRequest(canvas)
                    if aliases.key(&canvas.uri) == uri.as_str())
            }
            _ => self == other,
        }
    }
}

impl DiscoveryCatalog {
    /// A declared book owns the positions of its pages, ahead of flat inventories
    /// and standalone images. Unrelated choices retain discovery priority.
    pub(super) fn merge(
        catalogs: impl IntoIterator<Item = Self>,
        mut descriptors: Descriptors,
    ) -> DiscoveryResult {
        let mut catalogs: Vec<_> = catalogs.into_iter().enumerate().collect();
        let mut unmatched = descriptors.index_decoded(catalogs.iter().map(|(_, catalog)| catalog));
        let images = descriptors.images;
        catalogs.sort_by_key(|(_, catalog)| catalog.order);
        let mut result = vec![Vec::new(); catalogs.len()];
        let mut seen = Vec::<Choice>::new();
        for (position, catalog) in catalogs {
            let extra = catalog.unmatched_images(&mut unmatched);
            for source in std::iter::once(catalog).chain(extra) {
                let previous = seen.len();
                let order = source.order;
                for entry in source.into_entries() {
                    let choice = Choice::of(&entry, order, &images, &descriptors.aliases);
                    // Compare only with earlier catalogs. A book may use the same
                    // image for two different pages, even with identical labels.
                    if !seen[..previous]
                        .iter()
                        .any(|old| old.covers(&choice, &descriptors.aliases))
                    {
                        seen.push(choice);
                        result[position].push(bind(entry, &images));
                    }
                }
            }
        }
        DiscoveryResult {
            catalog: Self::new(result.into_iter().flatten()),
            descriptors: images,
        }
    }

    /// If a viewer's descriptor opens a catalog, the live image remains a
    /// separate choice after that viewer's slots. A repeated slot claims it once.
    fn unmatched_images(&self, unmatched: &mut BTreeMap<String, ResolvedImage>) -> Vec<Self> {
        let mut extra = Vec::new();
        if !unmatched.is_empty()
            && matches!(
                self.order,
                CatalogOrder::Sequence | CatalogOrder::ViewerItem
            )
        {
            for entry in self.entries() {
                if let Some(image) = entry.uri().and_then(|uri| unmatched.remove(uri)) {
                    extra.push(Self::new([DiscoveredEntry::Ready(image)]));
                }
            }
        }
        extra
    }
}

fn bind(entry: DiscoveredEntry, images: &DescriptorImages) -> DiscoveredEntry {
    let Some(image) = entry.uri().and_then(|uri| images.get(uri)) else {
        return entry;
    };
    if let DiscoveredEntry::Deferred(link) = entry {
        link.resolve(image.clone())
    } else {
        DiscoveredEntry::Ready(image.clone())
    }
}
