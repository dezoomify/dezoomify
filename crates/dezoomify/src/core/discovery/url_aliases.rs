use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
};

use crate::core::uri::parse_uri;

#[derive(Default)]
pub(super) struct UrlAliases {
    time_keys: BTreeSet<String>,
    originals: BTreeMap<String, String>,
}

impl UrlAliases {
    pub(super) fn observe<'a>(&mut self, urls: impl Iterator<Item = &'a str>) {
        let mut variants = BTreeMap::new();
        for uri in urls {
            let explicit = cache_key(uri, false);
            let with_time = cache_key(uri, true);
            if explicit == with_time {
                continue;
            }
            match variants.entry(with_time.into_owned()) {
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(explicit);
                }
                std::collections::btree_map::Entry::Occupied(entry) => {
                    if *entry.get() != explicit {
                        self.time_keys.insert(entry.key().clone());
                    }
                }
            }
        }
    }

    pub(super) fn key<'a>(&self, uri: &'a str) -> Cow<'a, str> {
        let with_time = cache_key(uri, true);
        if self.time_keys.contains(with_time.as_ref()) {
            with_time
        } else {
            cache_key(uri, false)
        }
    }

    /// Remember a real URL for every range of the resource, including follow-up reads.
    pub(super) fn request_url(&mut self, uri: &str) -> Option<&str> {
        let key = self.key(uri).into_owned();
        let original = self.originals.entry(key).or_insert_with(|| uri.to_owned());
        (original != uri).then_some(original.as_str())
    }
}

/// Filter the comparison key. Requests retain the original URI.
pub(super) fn cache_key(uri: &str, include_time: bool) -> Cow<'_, str> {
    let Ok(url) = parse_uri(uri) else {
        return Cow::Borrowed(uri);
    };
    if !matches!(url.scheme(), "http" | "https") || url.query().is_none() {
        return Cow::Borrowed(uri);
    }
    let mut pairs: Vec<_> = url.query_pairs().collect();
    if pairs.is_empty() {
        return Cow::Borrowed(uri);
    }
    pairs.retain(|(name, value)| !is_cache_buster(name, value, include_time));
    let mut key = url.clone();
    key.set_query(None);
    if !pairs.is_empty() {
        key.query_pairs_mut().extend_pairs(pairs);
    }
    if key.as_str() == uri {
        Cow::Borrowed(uri)
    } else {
        Cow::Owned(key.into())
    }
}

fn is_cache_buster(name: &str, value: &str, include_time: bool) -> bool {
    // The URL parser exposes a bare token, such as ?t1796561961353n19, as a name with an empty value.
    let (name, value) = match (value.is_empty(), name.find(|ch: char| ch.is_ascii_digit())) {
        (true, Some(start)) => name.split_at(start),
        _ => (name, value),
    };
    let name = name.to_ascii_lowercase();
    (name.contains("cache") || (include_time && name == "t")) && has_timestamp(value)
}

fn has_timestamp(value: &str) -> bool {
    value.split(|ch: char| !ch.is_ascii_digit()).any(|run| {
        let divisor = match run.len() {
            10 => 1,
            13 => 1000,
            _ => return false,
        };
        // A fixed window keeps discovery independent of the current clock.
        run.parse::<u64>()
            .is_ok_and(|value| (946_684_800..4_102_444_800).contains(&(value / divisor)))
    })
}
