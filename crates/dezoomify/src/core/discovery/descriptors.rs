use super::url_aliases::UrlAliases;
use super::{DescriptorImages, DiscoveryCatalog, Request, Specificity};
use crate::core::{DiscoveredEntry, ResolvedImage};
use crate::model::Image;
use std::{collections::BTreeMap, sync::Arc};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Declaration {
    Viewer,
    Resource(Specificity),
}

#[derive(Default)]
pub(super) struct Descriptors {
    pub images: DescriptorImages,
    pub aliases: UrlAliases,
    declarations: BTreeMap<String, Declaration>,
}

pub(super) enum Availability {
    Listed,
    Retained,
    DeferPassive(Specificity),
    Read,
}

impl Descriptors {
    pub(super) fn new(images: DescriptorImages) -> Self {
        Self {
            images,
            ..Self::default()
        }
    }

    pub(super) fn declare(&mut self, catalog: &DiscoveryCatalog, declaration: Declaration) {
        for entry in catalog.entries() {
            if (declaration == Declaration::Viewer || matches!(entry, DiscoveredEntry::Deferred(_)))
                && let Some(uri) = entry.uri()
            {
                self.declarations
                    .entry(uri.to_owned())
                    .and_modify(|existing| *existing = (*existing).min(declaration))
                    .or_insert(declaration);
            }
        }
    }

    /// Only a whole-resource request can be answered by an image. Supplied
    /// bytes still get decoded, except when a live asset replaces its stale HTML.
    pub(super) fn availability(&self, request: &Request, supplied: bool) -> Availability {
        let uri = request.uri.as_str();
        let image = self.images.get(uri);
        let replaces_page = image
            .and_then(|image| image.observation.as_ref())
            .is_some_and(|source| source.replaces_document(uri));
        if !request.headers.is_empty() || (supplied && !replaces_page) {
            return Availability::Read;
        }
        match (self.declarations.get(uri), image) {
            (Some(Declaration::Viewer), _) => Availability::Listed,
            (_, Some(_)) => Availability::Retained,
            (Some(Declaration::Resource(rank)), _) => Availability::DeferPassive(*rank),
            _ => Availability::Read,
        }
    }

    /// A canonical URL may reopen a whole catalog. Only a single, uncontested
    /// decoded image can answer requests for that URL in this job or a later choice.
    /// If real bytes disprove a live descriptor, keep the current observation
    /// independently selectable. A selected branch never inherits those choices.
    pub(super) fn index_decoded<'a>(
        &mut self,
        catalogs: impl Iterator<Item = &'a DiscoveryCatalog>,
    ) -> BTreeMap<String, ResolvedImage> {
        let mut decoded = BTreeMap::<&str, Option<&ResolvedImage>>::new();
        for catalog in catalogs {
            let Some(uri) = catalog.source_url.as_deref() else {
                continue;
            };
            let single = match catalog.entries() {
                [DiscoveredEntry::Ready(image)] => Some(image),
                _ => None,
            };
            decoded
                .entry(uri)
                .and_modify(|candidate| {
                    if let Some(old) = *candidate
                        && single.is_none_or(|new| Image::from(old) != Image::from(new))
                    {
                        *candidate = None;
                    }
                })
                .or_insert(single);
        }
        let mut unmatched = BTreeMap::new();
        for (uri, image) in decoded {
            if let Some(image) = image {
                Arc::make_mut(&mut self.images).insert(uri.to_owned(), image.clone());
            } else if self.images.contains_key(uri)
                && let Some(mut image) = Arc::make_mut(&mut self.images).remove(uri)
            {
                image.source_url = None;
                unmatched.insert(uri.to_owned(), image);
            }
        }
        unmatched
    }
}
