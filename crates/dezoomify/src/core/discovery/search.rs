//! One request table owns reads; decoder continuations consume their results.
//! Local evidence runs before network admission, and only distinct remote reads
//! occupy the bounded stream. Permissions are deferred until accessible work ends.

use super::*;
use futures_util::{FutureExt, StreamExt, stream::FuturesUnordered};
use std::collections::{BTreeMap, BTreeSet};

use super::descriptors::{Availability, Declaration, Descriptors};

#[derive(Clone)]
enum Read {
    Response(Arc<ParsedResponse>),
    NeedsAccess,
}

#[derive(Default)]
enum State {
    #[default]
    Queued,
    Reading,
    Complete(Result<Read, Error>),
    Exhausted,
}

/// Specificity first; shorter paths and stable input/format order break ties.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
struct Priority(Specificity, usize, usize, usize);

struct Branch {
    spec: FormatSpec,
    priority: Priority,
    parsed: ParsedResource,
    history: Vec<ReadResource>,
    canonical_uri: Option<String>,
    observation: bool,
    passive: bool,
}

struct Pending {
    branch: Branch,
    decoder: Option<Decoder>,
    canonical: bool,
}

#[derive(Clone)]
struct Supplied {
    bytes: Arc<Vec<u8>>,
    observed_metadata: bool,
}

#[derive(Default)]
struct Resource {
    supplied: Option<Supplied>,
    state: State,
    waiting: Vec<Pending>,
    root: Option<Priority>,
    interactive: bool,
}

impl Resource {
    fn supply(
        &mut self,
        contents: Option<Vec<u8>>,
        observed_metadata: bool,
        refresh: bool,
    ) -> bool {
        let Some(bytes) = contents else { return false };
        if let Some(old) = &self.supplied {
            let replace = match (old.observed_metadata, observed_metadata) {
                // A rescan cannot demote a supplied source to passive metadata.
                (false, true) => false,
                (true, false) => true,
                _ => refresh && *old.bytes != bytes,
            };
            if !replace {
                return false;
            }
        }
        self.supplied = Some(Supplied {
            bytes: Arc::new(bytes),
            observed_metadata,
        });
        self.state = State::Queued;
        true
    }

    fn priority(&self) -> Option<Priority> {
        self.waiting
            .iter()
            .map(|pending| pending.branch.priority)
            .min()
    }
}

#[derive(Default)]
struct Search {
    resources: BTreeMap<Request, Resource>,
    ready: Vec<Branch>,
    catalogs: Vec<(Priority, DiscoveryCatalog)>,
    observations: BTreeMap<usize, (Priority, DiscoveryCatalog)>,
    viewers: Vec<DiscoveryCatalog>,
    descriptors: Descriptors,
    diagnostics: Vec<CandidateDiagnostic>,
    order: usize,
    attempted: usize,
    exhausted: bool,
}

impl Search {
    fn start<O>(
        target: DiscoveryTarget,
        specs: &[FormatSpec],
        observe: O,
    ) -> Result<(Self, Option<O>), DiscoveryError> {
        let (inputs, plans, observer) = match target {
            DiscoveryTarget::Page(inputs) => (inputs, Default::default(), Some(observe)),
            DiscoveryTarget::Selected { uri, images } => {
                (vec![DiscoveryInput::new(uri)], images, None)
            }
        };
        let mut search = Self {
            descriptors: Descriptors::new(plans),
            ..Default::default()
        };
        search.inputs(inputs, specs, false)?;
        Ok((search, observer))
    }

    async fn observe<O, OFut>(
        &mut self,
        observer: Option<&O>,
        specs: &[FormatSpec],
        interaction: Interaction,
    ) -> Result<bool, DiscoveryError>
    where
        O: Fn(Interaction) -> OFut,
        OFut: std::future::Future<Output = Result<Vec<DiscoveryInput>, Error>>,
    {
        let Some(observer) = observer else {
            return Ok(false);
        };
        let inputs = observer(interaction)
            .await
            .map_err(|error| DiscoveryError::Host(Box::new(error)))?;
        self.inputs(inputs, specs, true)
    }

    fn inputs(
        &mut self,
        mut inputs: Vec<DiscoveryInput>,
        specs: &[FormatSpec],
        refresh: bool,
    ) -> Result<bool, DiscoveryError> {
        self.descriptors
            .aliases
            .observe(inputs.iter().filter_map(|input| {
                let DiscoveryInput::Resource(input) = input else {
                    return None;
                };
                (input.kind == DiscoveryInputKind::ObservedResource
                    && specs
                        .iter()
                        .any(|spec| spec.url_specificity(&input.url).is_some()))
                .then_some(input.url.as_str())
            }));
        // Input order breaks ties between peers; explicit sources precede
        // passive roots at the same specificity.
        inputs.sort_by_cached_key(|input| {
            let DiscoveryInput::Resource(input) = input else {
                return (Specificity::Medium, true);
            };
            let specificity = if input.kind == DiscoveryInputKind::ObservedResource {
                specs
                    .iter()
                    .filter_map(|spec| spec.url_specificity(&input.url))
                    .min()
                    .unwrap_or(Specificity::Low)
            } else {
                input_specificity(input)
            };
            (specificity, input.kind != DiscoveryInputKind::Source)
        });
        let previous = self.ready.len();
        let mut observed = false;
        for input in inputs {
            match input {
                DiscoveryInput::Resource(mut input) => {
                    if input.kind == DiscoveryInputKind::ObservedResource
                        && input.contents.is_none()
                    {
                        let mut request = Request::new(input.url);
                        self.resolve_alias(&mut request, &mut None, specs);
                        input.url = request.uri;
                    }
                    let specificity = input_specificity(&input);
                    self.root(
                        input,
                        specs,
                        Priority(specificity, 0, self.order, 0),
                        refresh,
                    );
                }
                DiscoveryInput::Viewer(catalog) => {
                    observed |= self.add_viewer(catalog, specs)?;
                }
            }
        }
        Ok(observed || self.ready.len() > previous)
    }

    fn add_viewer(
        &mut self,
        input: ViewerCatalog,
        specs: &[FormatSpec],
    ) -> Result<bool, DiscoveryError> {
        let (catalog, learned) =
            input.compile(specs, &mut self.descriptors.images, |spec, error| {
                record_diagnostic(&mut self.diagnostics, spec, error)
            })?;
        if catalog.is_empty()
            || self
                .viewers
                .iter()
                .any(|old| old.same_viewer_pages(&catalog))
        {
            return Ok(learned);
        }
        self.descriptors.declare(&catalog, Declaration::Viewer);
        self.viewers.push(catalog);
        Ok(true)
    }

    fn root(
        &mut self,
        input: ResourceInputBytes,
        specs: &[FormatSpec],
        mut rank: Priority,
        refresh: bool,
    ) {
        if input.kind == DiscoveryInputKind::ObservedMetadata
            && (input.contents.as_ref().is_none_or(Vec::is_empty)
                || crate::viewer::address(&input.url).is_err())
        {
            return;
        }
        let request = Request::new(&input.url);
        let entry = self.resources.entry(request.clone()).or_default();
        let observed_metadata = input.kind == DiscoveryInputKind::ObservedMetadata;
        let retry = refresh
            && input.contents.is_none()
            && matches!(entry.state, State::Complete(_))
            && entry.supplied.is_none();
        let changed = entry.supply(input.contents, observed_metadata, refresh);
        if let Some(previous) = entry.root {
            rank.2 = previous.2;
            if rank >= previous && !changed && !retry {
                return;
            }
            rank = rank.min(previous);
        } else {
            self.order += 1;
        }
        entry.root = Some(rank);
        if retry {
            entry.state = State::Queued;
        }
        let url_strength = specs
            .iter()
            .filter_map(|spec| spec.url_specificity(&input.url))
            .min();
        // Inventory needs a URL match, including explicitly Low evidence.
        // Unmatched entries remain available for references and supplied bodies.
        if input.kind == DiscoveryInputKind::ObservedResource
            && entry.supplied.is_none()
            && url_strength.is_none()
            && !retry
        {
            return;
        }
        for (format, spec) in specs.iter().enumerate() {
            let mut priority = Priority(rank.0, rank.1, rank.2, format);
            if input.kind == DiscoveryInputKind::ObservedResource {
                priority.0 = spec.url_specificity(&input.url).unwrap_or(rank.0);
            } else if input.kind == DiscoveryInputKind::Source
                && url_strength.is_some_and(|strength| strength != Specificity::Low)
            {
                priority.0 = match spec.url_specificity(&input.url) {
                    Some(Specificity::High | Specificity::Medium) => Specificity::High,
                    _ => Specificity::Low,
                };
            }
            self.ready.push(Branch {
                spec: *spec,
                priority,
                parsed: ParsedResource::Follow(request.clone()),
                history: Vec::new(),
                canonical_uri: None,
                observation: observed_metadata,
                passive: input.kind == DiscoveryInputKind::ObservedResource,
            });
        }
    }

    /// Advance every decoder that can run without a resource read.
    fn advance(&mut self, specs: &[FormatSpec]) -> Result<(), DiscoveryError> {
        while let Some(mut branch) = self.ready.pop() {
            let result = branch.prepare(|request| {
                let supplied = self
                    .resources
                    .get(request)
                    .is_some_and(|entry| entry.supplied.is_some());
                matches!(
                    self.descriptors.availability(request, supplied),
                    Availability::Listed | Availability::Retained
                )
            });
            match result {
                Ok(Some((mut request, decoder, canonical))) => {
                    self.resolve_alias(&mut request, &mut branch.canonical_uri, specs);
                    if branch.history.iter().any(|read| read.request == request) {
                        self.rejected(
                            branch.spec,
                            DiscoveryError::rejected(
                                RejectionKind::Failed,
                                "discovery followed the same resource twice",
                            ),
                        )?;
                        continue;
                    }
                    let entry = self.resources.entry(request.clone()).or_default();
                    if matches!(entry.state, State::Exhausted) {
                        continue;
                    }
                    if branch.observation && entry.supplied.is_none() {
                        continue;
                    }
                    branch.priority.1 += 1;
                    let pending = Pending {
                        branch,
                        decoder,
                        canonical,
                    };
                    if let State::Complete(result) = &entry.state {
                        if matches!(result, Ok(Read::NeedsAccess)) {
                            entry.waiting.push(pending);
                        } else {
                            let result = result.clone();
                            self.resume(request, pending, result)?;
                        }
                    } else {
                        entry.waiting.push(pending);
                    }
                }
                Ok(None) => self.accept(branch)?,
                Err(error) => self.rejected(branch.spec, error)?,
            }
        }
        Ok(())
    }

    fn resolve_alias(
        &mut self,
        request: &mut Request,
        canonical_uri: &mut Option<String>,
        specs: &[FormatSpec],
    ) {
        if self
            .resources
            .get(request)
            .is_none_or(|entry| entry.supplied.is_none())
            && specs
                .iter()
                .any(|spec| spec.url_specificity(&request.uri).is_some())
            && let Some(original) = self.descriptors.aliases.request_url(&request.uri)
        {
            if canonical_uri.as_deref() == Some(request.uri.as_str()) {
                *canonical_uri = Some(original.to_owned());
            }
            request.uri = original.to_owned();
        }
    }

    fn accept(&mut self, branch: Branch) -> Result<(), DiscoveryError> {
        let priority = branch.priority;
        let result =
            branch
                .parsed
                .compile(branch.spec.name)
                .map(|catalog| match branch.canonical_uri {
                    Some(uri) => catalog.with_source_url(&uri),
                    None => catalog,
                });
        match result {
            Ok(catalog) if branch.observation => {
                if self
                    .observations
                    .get(&priority.2)
                    .is_none_or(|(old, _)| priority < *old)
                {
                    self.observations.insert(priority.2, (priority, catalog));
                }
            }
            Ok(catalog) => {
                self.descriptors
                    .declare(&catalog, Declaration::Resource(priority.0));
                self.catalogs.push((priority, catalog));
            }
            Err(error) => self.rejected(branch.spec, error)?,
        }
        Ok(())
    }

    fn rejected(&mut self, spec: FormatSpec, error: DiscoveryError) -> Result<(), DiscoveryError> {
        record_diagnostic(&mut self.diagnostics, spec, error)
    }

    fn resume(
        &mut self,
        request: Request,
        mut pending: Pending,
        result: Result<Read, Error>,
    ) -> Result<(), DiscoveryError> {
        let response = match result {
            Ok(Read::Response(response)) => Ok(response),
            Ok(Read::NeedsAccess) => unreachable!("blocked reads retain their continuations"),
            Err(error)
                if error.is_terminal() || matches!(error.cause(), Error::ResourceLimit { .. }) =>
            {
                return Err(DiscoveryError::Host(Box::new(error)));
            }
            Err(error) => Err(error),
        };
        let observation_order = response
            .as_ref()
            .is_ok_and(|response| response.observed_metadata)
            .then(|| {
                self.resources[&request]
                    .root
                    .expect("supplied metadata root")
                    .2
            });
        let record = ReadResource { request, response };
        let parsed = pending
            .branch
            .decode(&record, pending.decoder, pending.canonical);
        pending.branch.history.push(record);
        match parsed {
            Ok(parsed) => {
                if let Some(order) = observation_order {
                    pending.branch.priority.0 = pending.branch.priority.0.max(Specificity::Medium);
                    pending.branch.priority.2 = order;
                    pending.branch.observation = true;
                }
                pending.branch.parsed = parsed;
                self.ready.push(pending.branch);
            }
            Err(error) => self.rejected(pending.branch.spec, error)?,
        }
        Ok(())
    }

    fn complete(
        &mut self,
        request: Request,
        result: Result<Read, Error>,
        specs: &[FormatSpec],
    ) -> Result<(), DiscoveryError> {
        let entry = self.resources.get_mut(&request).expect("registered read");
        entry.state = State::Complete(result.clone());
        if matches!(result, Ok(Read::NeedsAccess)) {
            return Ok(());
        }
        let depth = entry.priority().map_or(0, |rank| rank.1);
        let waiting = std::mem::take(&mut entry.waiting);
        for pending in waiting {
            self.resume(request.clone(), pending, result.clone())?;
        }
        if let Ok(Read::Response(response)) = result {
            self.frames(
                &ReadResource {
                    request,
                    response: Ok(response),
                },
                depth,
                specs,
            );
        }
        Ok(())
    }

    fn frames(&mut self, read: &ReadResource, depth: usize, specs: &[FormatSpec]) {
        let page = read.resource().expect("successful read");
        let base = crate::web_page::page_base(page);
        for source in crate::web_page::iframe_sources(page) {
            let uri = resolve_relative(&base, source);
            let supported = match url::Url::parse(&uri) {
                Ok(url) => matches!(url.scheme(), "http" | "https" | "file"),
                Err(url::ParseError::RelativeUrlWithoutBase) => url::Url::parse(&base).is_err(),
                Err(_) => false,
            };
            if supported {
                self.root(
                    ResourceInputBytes {
                        url: uri,
                        kind: DiscoveryInputKind::ObservedDocument,
                        contents: None,
                    },
                    specs,
                    Priority(Specificity::Medium, depth, self.order, 0),
                    false,
                );
            }
        }
    }

    fn specificity(&self) -> Option<Specificity> {
        self.catalogs
            .iter()
            .chain(self.observations.values())
            .map(|(rank, _)| rank.0)
            .chain((!self.viewers.is_empty()).then_some(Specificity::Medium))
            .min()
    }

    /// Viewer declarations and ready plans can arrive after a tile or page has
    /// already queued a descriptor read. Settle those continuations before
    /// admitting I/O. Ranges and other header-specific reads still need bytes.
    fn reuse_descriptors(&mut self) {
        for (request, entry) in &mut self.resources {
            if entry.waiting.is_empty() {
                continue;
            }
            let availability = self
                .descriptors
                .availability(request, entry.supplied.is_some());
            match availability {
                Availability::Listed | Availability::Retained => {
                    // An auxiliary decoder still needs the actual response.
                    let whole = |p: &Pending| p.decoder.is_none() || p.canonical;
                    if let Availability::Retained = availability
                        && let Some(rank) = entry
                            .waiting
                            .iter()
                            .filter(|p| whole(p))
                            .map(|p| p.branch.priority)
                            .min()
                    {
                        self.catalogs.push((
                            rank,
                            DiscoveryCatalog::references(vec![request.uri.clone()]),
                        ));
                    }
                    entry.waiting.retain(|p| !whole(p));
                }
                Availability::DeferPassive(strength) => entry
                    .waiting
                    .retain(|p| !p.branch.passive || p.branch.priority.0 < strength),
                Availability::Read => {}
            }
        }
    }

    fn settled(&self) -> bool {
        self.specificity().is_some_and(|specificity| {
            self.resources.values().all(|entry| {
                matches!(entry.state, State::Complete(_) | State::Exhausted)
                    || entry.priority().is_none_or(|rank| rank.0 > specificity)
            })
        })
    }

    fn catalog(self) -> DiscoveryResult {
        let specificity = self.specificity().expect("settled result");
        let mut catalogs: Vec<_> = self
            .catalogs
            .into_iter()
            .filter(|(rank, _)| rank.0 == specificity)
            .collect();
        catalogs.sort_by_key(|(rank, _)| *rank);
        DiscoveryCatalog::merge(
            catalogs
                .into_iter()
                .chain(self.observations.into_values())
                .map(|(_, catalog)| catalog)
                .chain(self.viewers),
            self.descriptors,
        )
    }

    /// Admit only peers of the strongest pending remote work. Local reads are
    /// independent of that bound, including supplied low-specificity documents.
    fn next(&self, local: bool) -> Option<Request> {
        let best = self
            .resources
            .values()
            .filter(|entry| !matches!(entry.state, State::Complete(_) | State::Exhausted))
            .filter_map(Resource::priority)
            .min()?;
        self.resources
            .iter()
            .filter(|(_, entry)| matches!(entry.state, State::Queued))
            .filter(|(_, entry)| entry.supplied.is_some() == local)
            .filter_map(|(request, entry)| entry.priority().map(|rank| (rank, request)))
            .filter(|(rank, _)| local || (rank.0, rank.1) <= (best.0, best.1))
            .min_by_key(|(rank, _)| *rank)
            .map(|(_, request)| request.clone())
    }

    fn admit(&mut self, request: &Request, limit: usize) -> bool {
        let entry = self.resources.get_mut(request).expect("queued read");
        if self.attempted >= limit {
            entry.waiting.clear();
            entry.state = State::Exhausted;
            self.exhausted = true;
            return false;
        }
        self.attempted += 1;
        entry.state = State::Reading;
        true
    }

    fn next_remote(&mut self, limit: usize) -> Option<(Request, Interaction)> {
        while let Some(request) = self.next(false) {
            if !self.admit(&request, limit) {
                continue;
            }
            let interaction = if self.resources[&request].interactive {
                Interaction::Allowed
            } else {
                Interaction::Forbidden
            };
            return Some((request, interaction));
        }
        None
    }

    async fn settle_local<P, PFut>(
        &mut self,
        limit: usize,
        specs: &[FormatSpec],
        selectors: &[String],
        parse_html: &P,
    ) -> Result<(), DiscoveryError>
    where
        P: Fn(HtmlQuery) -> PFut,
        PFut: std::future::Future<Output = Result<HtmlDocument, Error>>,
    {
        loop {
            self.advance(specs)?;
            self.reuse_descriptors();
            let Some(request) = self.next(true) else {
                return Ok(());
            };
            if !self.admit(&request, limit) {
                continue;
            }
            let supplied = self.resources[&request]
                .supplied
                .clone()
                .expect("local bytes");
            let result = parse(
                supplied.bytes,
                None,
                supplied.observed_metadata,
                selectors.to_vec(),
                parse_html,
            )
            .await;
            self.complete(request, result, specs)?;
        }
    }

    fn failure(self) -> DiscoveryError {
        if self.exhausted {
            DiscoveryError::ResourceLimitExceeded
        } else {
            DiscoveryError::NoCandidateAccepted {
                diagnostics: self.diagnostics,
            }
        }
    }

    fn allow_blocked(&mut self) -> bool {
        let mut queued = false;
        for entry in self.resources.values_mut() {
            if !entry.interactive && matches!(entry.state, State::Complete(Ok(Read::NeedsAccess))) {
                entry.interactive = true;
                entry.state = State::Queued;
                queued = true;
            }
        }
        queued
    }
}

impl Branch {
    fn prepare(
        &mut self,
        known: impl Fn(&Request) -> bool,
    ) -> Result<Option<(Request, Option<Decoder>, bool)>, DiscoveryError> {
        let mut parsed = std::mem::replace(
            &mut self.parsed,
            ParsedResource::Complete(DiscoveryCatalog::new([])),
        );
        parsed = strip_canonical_source(parsed, &mut self.canonical_uri);
        if let ParsedResource::Follow(request) = parsed {
            if known(&request) {
                return Ok(Some((request, None, false)));
            }
            parsed = self.spec.follow(request)?;
        }
        parsed = strip_canonical_source(parsed, &mut self.canonical_uri);
        match parsed {
            ParsedResource::Follow(request) => Ok(Some((request, None, false))),
            ParsedResource::FollowWith(request, decoder) => {
                Ok(Some((request, Some(decoder), true)))
            }
            ParsedResource::FollowIntermediate(request, decoder) => {
                Ok(Some((request, Some(decoder), false)))
            }
            parsed => {
                self.parsed = parsed;
                Ok(None)
            }
        }
    }

    fn decode(
        &mut self,
        record: &ReadResource,
        decoder: Option<Decoder>,
        canonical: bool,
    ) -> Result<ParsedResource, DiscoveryError> {
        let context = DiscoveryContext {
            history: &self.history,
        };
        let response = match &record.response {
            Ok(_) => record.resource().expect("response"),
            Err(error) => {
                return match self.spec.on_failure {
                    Some(handler) => handler(&context, &record.request, error),
                    None => Err(DiscoveryError::fetch_failed(error.clone())),
                };
            }
        };
        let resource = DiscoveryResource {
            context,
            ..response
        };
        if self.canonical_uri.as_deref() == Some(record.request.uri.as_str()) {
            self.canonical_uri = Some(resource.final_uri().to_owned());
        }
        if let Some(decode) = decoder {
            return decode(resource).map(|parsed| {
                if canonical {
                    ParsedResource::CanonicalSource {
                        uri: resource.final_uri().to_owned(),
                        parsed: Box::new(parsed),
                    }
                } else {
                    parsed
                }
            });
        }
        let (parsed, specificity) = parse_resource(self.spec.routes, resource)?;
        if let Some(specificity) = specificity {
            self.priority.0 = if specificity == Specificity::Low {
                specificity
            } else {
                self.priority.0.min(specificity)
            };
        }
        Ok(parsed)
    }
}

fn strip_canonical_source(
    mut parsed: ParsedResource,
    canonical: &mut Option<String>,
) -> ParsedResource {
    while let ParsedResource::CanonicalSource {
        uri,
        parsed: nested,
    } = parsed
    {
        *canonical = Some(uri);
        parsed = *nested;
    }
    parsed
}

fn input_specificity(input: &ResourceInputBytes) -> Specificity {
    match input.kind {
        DiscoveryInputKind::Source => Specificity::High,
        DiscoveryInputKind::ObservedMetadata | DiscoveryInputKind::ObservedDocument => {
            Specificity::Medium
        }
        DiscoveryInputKind::ObservedResource => Specificity::Low,
    }
}

fn selectors(specs: &[FormatSpec]) -> Vec<String> {
    HtmlDocument::PAGE_QUERIES
        .iter()
        .copied()
        .chain(
            specs
                .iter()
                .flat_map(|spec| spec.html_queries.iter().copied()),
        )
        .chain(specs.iter().flat_map(|spec| {
            spec.routes
                .iter()
                .filter_map(|route| match route.matcher.pattern {
                    MatchPattern::Css(selector, _) => Some(selector),
                    _ => None,
                })
        }))
        .map(str::to_owned)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

async fn parse<P, PFut>(
    bytes: Arc<Vec<u8>>,
    final_uri: Option<String>,
    observed_metadata: bool,
    selectors: Vec<String>,
    parse_html: &P,
) -> Result<Read, Error>
where
    P: Fn(HtmlQuery) -> PFut,
    PFut: std::future::Future<Output = Result<HtmlDocument, Error>>,
{
    let html = parse_html(HtmlQuery {
        source: String::from_utf8_lossy(&bytes).into_owned(),
        selectors,
    })
    .await?;
    Ok(Read::Response(Arc::new(ParsedResponse {
        bytes,
        final_uri,
        observed_metadata,
        html,
        references: OnceLock::new(),
    })))
}

async fn read<F, Fut, P, PFut>(
    request: Request,
    interaction: Interaction,
    selectors: Vec<String>,
    fetch: &F,
    parse_html: &P,
) -> Result<Read, Error>
where
    F: Fn(Request, Interaction) -> Fut,
    Fut: std::future::Future<Output = Result<crate::model::ResourceRead, Error>>,
    P: Fn(HtmlQuery) -> PFut,
    PFut: std::future::Future<Output = Result<HtmlDocument, Error>>,
{
    match fetch(request, interaction).await? {
        crate::model::ResourceRead::NeedsAccess { .. } => Ok(Read::NeedsAccess),
        crate::model::ResourceRead::Response { response } => {
            parse(
                Arc::new(response.bytes),
                response.final_uri,
                false,
                selectors,
                parse_html,
            )
            .await
        }
    }
}

/// Discover through matcher evidence and a shared table of bounded resource reads.
/// Supplied contents and accessible Host observations run before remote fallback.
/// Collect equally strong source catalogs in discovery priority order, coalescing
/// overlapping choices across catalogs. Exact live descriptors fill declared
/// choices; additional live images retain their viewer order.
/// Hosts bound response sizes and stop I/O when the owning job is cancelled.
pub async fn discover<F, Fut, P, PFut, O, OFut>(
    inputs: Vec<DiscoveryInput>,
    specs: &[FormatSpec],
    limits: DiscoveryLimits,
    fetch: F,
    parse_html: P,
    observe: O,
) -> Result<DiscoveryCatalog, DiscoveryError>
where
    F: Fn(Request, Interaction) -> Fut,
    Fut: std::future::Future<Output = Result<crate::model::ResourceRead, Error>>,
    P: Fn(HtmlQuery) -> PFut,
    PFut: std::future::Future<Output = Result<HtmlDocument, Error>>,
    O: Fn(Interaction) -> OFut,
    OFut: std::future::Future<Output = Result<Vec<DiscoveryInput>, Error>>,
{
    Ok(discover_target(
        DiscoveryTarget::Page(inputs),
        specs,
        limits,
        fetch,
        parse_html,
        observe,
    )
    .await?
    .catalog)
}

pub(crate) async fn discover_target<F, Fut, P, PFut, O, OFut>(
    target: DiscoveryTarget,
    specs: &[FormatSpec],
    limits: DiscoveryLimits,
    fetch: F,
    parse_html: P,
    observe: O,
) -> Result<DiscoveryResult, DiscoveryError>
where
    F: Fn(Request, Interaction) -> Fut,
    Fut: std::future::Future<Output = Result<crate::model::ResourceRead, Error>>,
    P: Fn(HtmlQuery) -> PFut,
    PFut: std::future::Future<Output = Result<HtmlDocument, Error>>,
    O: Fn(Interaction) -> OFut,
    OFut: std::future::Future<Output = Result<Vec<DiscoveryInput>, Error>>,
{
    let (mut search, observer) = Search::start(target, specs, observe)?;
    let observer = observer.as_ref();
    // A supplied page can already declare a complete catalog. Collect its
    // accessible live choices before consuming that page or settling it.
    let mut observed = !search
        .observe(observer, specs, Interaction::Forbidden)
        .await?;
    let selectors = selectors(specs);
    let mut active = FuturesUnordered::new();
    loop {
        search
            .settle_local(limits.resources, specs, &selectors, &parse_html)
            .await?;
        if search.settled() {
            return Ok(search.catalog());
        }
        if !observed {
            observed = !search
                .observe(observer, specs, Interaction::Forbidden)
                .await?;
            continue;
        }
        while active.len() < limits.concurrent.max(1) {
            let Some((request, interaction)) = search.next_remote(limits.resources) else {
                break;
            };
            let fetch = &fetch;
            let parse_html = &parse_html;
            let selectors = selectors.clone();
            active.push(
                async move {
                    let result =
                        read(request.clone(), interaction, selectors, fetch, parse_html).await;
                    (request, result)
                }
                .boxed_local(),
            );
        }
        if let Some((request, result)) = active.next().await {
            search.complete(request, result, specs)?;
            continue;
        }
        if search
            .observe(observer, specs, Interaction::Allowed)
            .await?
        {
            observed = false;
        } else if !search.allow_blocked() {
            return Err(search.failure());
        }
    }
}
