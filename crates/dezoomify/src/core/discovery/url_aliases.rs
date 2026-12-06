use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
};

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

/// Keep unrecognized query pairs, including their spelling and order.
pub(super) fn cache_key(uri: &str, include_time: bool) -> Cow<'_, str> {
    if !(uri.starts_with("https://") || uri.starts_with("http://")) {
        return Cow::Borrowed(uri);
    }
    let address = uri.split_once('#').map_or(uri, |(address, _)| address);
    let Some((path, query)) = address.split_once('?') else {
        return Cow::Borrowed(uri);
    };
    let remaining: Vec<_> = query
        .split('&')
        .filter(|pair| {
            let Some((name, value)) = url::form_urlencoded::parse(pair.as_bytes()).next() else {
                return true;
            };
            // Some viewers append a bare query token, such as ?t1796561961353n19.
            let (name, value) = if pair.contains('=') {
                (name.as_ref(), value.as_ref())
            } else if let Some(start) = name.find(|ch: char| ch.is_ascii_digit()) {
                name.split_at(start)
            } else {
                return true;
            };
            let name = name.to_ascii_lowercase();
            !(has_timestamp(value) && (name.contains("cache") || (include_time && name == "t")))
        })
        .collect();
    let remaining = remaining.join("&");
    if remaining == query {
        return Cow::Borrowed(uri);
    }
    let mut key = path.to_owned();
    if !remaining.is_empty() {
        key.push('?');
        key.push_str(&remaining);
    }
    key.push_str(&uri[address.len()..]);
    Cow::Owned(key)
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
