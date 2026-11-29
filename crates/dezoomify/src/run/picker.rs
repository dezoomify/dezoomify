use super::{Job, discovery_failure};
use crate::core::{
    DiscoveredEntry, DiscoveryCatalog, DiscoveryError, RejectionKind, ResolvedImage,
};
use crate::{Host, model::Error};
use futures_util::{TryFutureExt, future::try_join_all};
use itertools::Itertools;
use std::collections::HashMap;

enum Lookup {
    Image(ResolvedImage),
    Invalid(Error),
    Deferred,
}

impl Job<'_> {
    /// Prepare the first few unresolved choices with one concurrent wave of
    /// metadata reads. A branch gets one resource attempt, so it cannot follow
    /// extra links or retry a blocked read with interaction before selection.
    pub async fn prepare_picker(
        &self,
        catalog: DiscoveryCatalog,
        host: &impl Host,
    ) -> Result<DiscoveryCatalog, Error> {
        const MAX_LOOKUPS: usize = 8;
        if catalog.len() < 2 {
            return Ok(catalog);
        }
        let lookups = catalog
            .entries()
            .iter()
            .filter_map(|entry| match entry {
                DiscoveredEntry::Deferred(link) if link.preview.is_none() => {
                    Some(link.uri.as_str())
                }
                _ => None,
            })
            .unique()
            .take(MAX_LOOKUPS.min(self.options.max_concurrent as usize))
            .map(|uri| {
                self.lookup(uri, host)
                    .map_ok(move |lookup| (uri.to_owned(), lookup))
            });
        let results: HashMap<_, _> = try_join_all(lookups).await?.into_iter().collect();
        if results.is_empty() {
            return Ok(catalog);
        }
        let mut entries = Vec::new();
        let mut rejected = None;
        for entry in catalog.into_entries() {
            let DiscoveredEntry::Deferred(link) = entry else {
                entries.push(entry);
                continue;
            };
            match results.get(&link.uri).filter(|_| link.preview.is_none()) {
                Some(Lookup::Image(image)) => entries.push(link.resolve(image.clone())),
                Some(Lookup::Invalid(error)) => rejected = Some(error.clone()),
                _ => entries.push(DiscoveredEntry::Deferred(link)),
            }
        }
        if entries.is_empty()
            && let Some(error) = rejected
        {
            return Err(error);
        }
        Ok(DiscoveryCatalog::new(entries))
    }

    async fn lookup(&self, uri: &str, host: &impl Host) -> Result<Lookup, Error> {
        let mut branch = self.clone();
        let Some(target) = branch.follow_target(uri.to_owned()) else {
            return Ok(Lookup::Deferred);
        };
        match branch.discover(target, 1, host).await {
            Ok(catalog) => match catalog.into_entries().into_iter().exactly_one() {
                Ok(DiscoveredEntry::Ready(image)) => Ok(Lookup::Image(image)),
                _ => Ok(Lookup::Deferred),
            },
            Err(DiscoveryError::Host(error)) if error.is_terminal() => Err(*error),
            Err(error) if invalid_descriptor(uri, &error) => {
                Ok(Lookup::Invalid(discovery_failure(error)))
            }
            Err(_) => Ok(Lookup::Deferred),
        }
    }
}

fn invalid_descriptor(uri: &str, error: &DiscoveryError) -> bool {
    use RejectionKind::*;
    let DiscoveryError::NoCandidateAccepted { diagnostics } = error else {
        return false;
    };
    diagnostics.iter().any(|d| d.kind != DidNotMatchUrl)
        && diagnostics.iter().all(|d| match d.kind {
            DidNotMatchUrl | DidNotMatchContent | InvalidMetadata | NoImage => true,
            FetchFailed => missing_descriptor(uri, d.cause.as_deref()),
            Failed => false,
        })
}

fn missing_descriptor(uri: &str, cause: Option<&Error>) -> bool {
    let Some(Error::Resource {
        request, source, ..
    }) = cause
    else {
        return false;
    };
    request == uri
        && matches!(
            source.cause(),
            Error::EmptyResource
                | Error::HttpError {
                    status: 404 | 410,
                    ..
                }
        )
}
