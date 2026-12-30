//! The gateway (packages/gateway/src/gateway.ts): an MCP server with the tools of all your tool
//! servers. It asks the API about each call, and runs one only as the API and its own rules say.
//! It does less than the TypeScript one, and never runs more: docs/daemon.md.
use crate::api::{self, Api, ApiError, Claimed, Effective, Proposed};
use crate::checks::{Checks, checks_for};
use crate::config::{self, Loaded};
use crate::decide::{self, Action, Context, Decision, Kind, Provenance, Trusted};
use crate::js::{self, Object, pattern};
use crate::log::{iso, log};
use crate::manifest::{self, DEFAULT_UNDO_WINDOW_SEC, OwnManifests, Resolved, Settled};
use crate::paths::ProtectedPaths;
use crate::policy::{Limit, Policy};
use crate::provenance::Tracker;
use crate::stores::{Held, Known, Pins, Proposals, Record, params_hmac};
use crate::tools;
use crate::trust::{Call, trust_keys};
use crate::upstream::{Answer, Launch};
use indexmap::{IndexMap, IndexSet};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ErrorData, Implementation,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{Peer, RequestContext, RoleClient, RoleServer};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::Poll;
use std::time::Duration;
use tokio::sync::{Notify, mpsc, watch};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const UNREACHABLE: &str = "Not run: Consent Layer API unreachable. Nothing runs until it is back.";
const STOPPING: &str = "Not run: Consent Layer is stopping.";
const INCONSISTENT: &str = "Not run: Consent Layer returned an inconsistent answer.";
const USER_TURN: &str = "consent-layer/user_turn";

const CLAIM_WAIT: Duration = Duration::from_secs(25);
/// The least time between two looks for what the user confirmed.
const ASK_AGAIN_MS: u64 = 1000;
const FIRST_RETRY: Duration = Duration::from_secs(1);
const API_RETRY: Duration = Duration::from_secs(30);
/// How long the gateway waits for running calls when it stops.
const DRAIN: Duration = Duration::from_secs(10);
/// A re-check that did not finish: 1 s, doubling to 30 s, about nine minutes in all, inside the
/// lease of the API.
const RECHECKS: u32 = 22;
const LEASE_MS: u64 = 600_000;
/// Allowed difference between this clock and the API's.
const CLOCK_SKEW_MS: u64 = 2000;
/// The API holds an action for a week at most, and here it stays for a day more.
const KEEP_MS: u64 = 8 * 86_400_000;
const EXECUTED_MEMORY: usize = 10_000;
const MAX_TOOLS: usize = 1000;
const MAX_TOOLS_BYTES: usize = 4_000_000;

pattern!(PORTABLE, r"^[A-Za-z0-9_-]{1,64}$");
/// One tool that the agent can call, as its server described it.
pub struct Proxied {
    server: String,
    tool: Tool,
    /// The same as JSON, without its output schema: what the API and the user see.
    definition: Value,
    resolved: Resolved,
    hash: String,
}
impl Proxied {
    fn as_tool(&self) -> manifest::Tool<'_> {
        manifest::Tool { server: &self.server, name: &self.tool.name, definition: &self.definition }
    }
}

/// What the API has to hear, or we from it.
#[derive(Default)]
struct Todo {
    /// The kill switch in the file went on: held actions must go.
    cancel_held: bool,
    /// Our rules go to the API, and its rules come back.
    rules: bool,
    /// Only read the API's.
    effective: bool,
    lists: BTreeSet<String>,
    /// Paths and bodies, in this order.
    outbox: VecDeque<(String, Value)>,
}

struct State {
    kill_switch: bool,
    /// The API's own switch, as it last said.
    api_kill_switch: bool,
    online: bool,
    policies: Vec<Policy>,
    limits: Vec<Limit>,
    effective: Option<Arc<Effective>>,
    /// By the name that the agent uses.
    tools: IndexMap<String, Arc<Proxied>>,
    connected: HashMap<String, Peer<RoleClient>>,
    pins: Pins,
    /// The review that waits for each server, as last logged.
    reviews: HashMap<String, Option<String>>,
    proposals: Proposals,
    executed: IndexSet<String>,
    /// Proposals whose answer is not recorded yet.
    in_flight: HashSet<String>,
    /// Calls that run now, or are about to.
    running: usize,
    tracker: Tracker,
    todo: Todo,
    client: Option<Peer<RoleServer>>,
    /// The list of tools that the client has.
    announced: Vec<Tool>,
    lease_ms: u64,
}

pub struct Gateway {
    id: String,
    api: Api,
    secret: Vec<u8>,
    own: OwnManifests,
    my_domains: Vec<String>,
    paths: Arc<ProtectedPaths>,
    timeouts: HashMap<String, Duration>,
    queues: HashMap<String, mpsc::UnboundedSender<Due>>,
    /// The tokens that we give to tool servers, as they are and as JSON writes them.
    tokens: Vec<String>,
    state: Mutex<State>,
    /// There is something in `todo`.
    wake: Notify,
    /// Something changed for the loop that asks for due actions.
    claim: Notify,
    phase: watch::Sender<Phase>,
}
/// How far its end has come.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Phase {
    Open,
    /// No new call. Those that run can end.
    Closing,
    /// The tool servers stop.
    Over,
}
struct Due {
    action: Claimed,
    claimed_at: u64,
    attempt: u32,
}

/// Counts a call as running until it is dropped.
struct Running<'a>(&'a Gateway);
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.state().running -= 1;
    }
}
struct InFlight<'a>(&'a Gateway, String);
impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.state().in_flight.remove(&self.1);
    }
}

pub fn text(text: impl Into<String>, is_error: bool) -> CallToolResult {
    let content = vec![ContentBlock::text(text)];
    if is_error { CallToolResult::error(content) } else { CallToolResult::success(content) }
}
/// Not an error, but plainly not run (yet).
fn held_result(status: Held, res: &Proposed) -> CallToolResult {
    let (id, reason) = (&res.id, &res.decision.reason);
    let at = res.execute_at.as_ref().map(|at| format!(", at {at},")).unwrap_or_default();
    let said = match status {
        Held::Staged => format!(
            "Scheduled (action {id}): Consent Layer runs this after an undo window{at} unless the user cancels it. Reason: {reason}"
        ),
        Held::PendingApproval => format!(
            "Not run yet. Consent Layer is holding this action for the user's approval (action {id}). Reason: {reason}"
        ),
    };
    text(said, false)
}
fn blocked(reason: &str) -> CallToolResult {
    text(format!("Blocked by Consent Layer: {reason}"), true)
}
fn held(status: &str) -> Option<Held> {
    match status {
        "staged" => Some(Held::Staged),
        "pending_approval" => Some(Held::PendingApproval),
        _ => None,
    }
}
/// How many people must approve is only the API's to say: it knows the rules in force.
fn strict<'a>(policies: impl IntoIterator<Item = &'a Policy>) -> Vec<Policy> {
    let own = policies.into_iter().filter(|it| it.is_strict());
    own.map(|it| Policy { people: None, ..it.clone() }).collect()
}
/// Its rules could not decide, so the user has to. That a risky call needs a question is no such
/// case: the API says that itself. An `ask` policy of the file is one, in case the API does not
/// have it yet.
fn holds_for_review(it: &Decision) -> bool {
    let rule = it.rule_id.as_str();
    it.decision == Kind::Ask
        && (matches!(rule, "needs_review" | "fail_closed") || rule.starts_with("policy:"))
}
/// What every rule here sees. An error in our own code is a question, never a yes.
fn judge(action: &Action, context: &Context) -> Decision {
    let work = std::panic::AssertUnwindSafe(|| decide::decide(action, context));
    std::panic::catch_unwind(work).unwrap_or_else(|_| decide::failed("internal error"))
}

pub struct Options {
    pub id: String,
    pub api: Api,
    pub secret: Vec<u8>,
    pub loaded: Loaded,
    pub own: OwnManifests,
    pub paths: ProtectedPaths,
    pub proposals: Proposals,
    pub pins: Pins,
    pub servers: Vec<Launch>,
}

impl Gateway {
    /// Starts everything but the side that the agent talks to. It returns once each tool server
    /// had its first try, and the API too.
    pub async fn start(options: Options) -> Arc<Self> {
        let Options { id, api, secret, loaded, own, paths, proposals, pins, servers } = options;
        let config = loaded.config.clone();
        let mut queues = HashMap::new();
        let mut waiting = Vec::new();
        for server in &servers {
            let (sender, receiver) = mpsc::unbounded_channel();
            queues.insert(server.name.clone(), sender);
            waiting.push(receiver);
        }
        let tokens = servers.iter().flat_map(|it| &it.tokens);
        let tokens = tokens.flat_map(|it| [it.clone(), js::quote(it).trim_matches('"').to_owned()]).collect();
        let it = Arc::new(Self {
            id,
            api,
            secret,
            own,
            my_domains: config.my_domains,
            paths: Arc::new(paths),
            timeouts: servers.iter().map(|it| (it.name.clone(), it.timeout)).collect(),
            queues,
            tokens,
            state: Mutex::new(State {
                kill_switch: config.kill_switch,
                api_kill_switch: false,
                online: true,
                policies: config.policies,
                limits: config.limits,
                effective: None,
                tools: IndexMap::new(),
                connected: HashMap::new(),
                pins,
                reviews: HashMap::new(),
                proposals,
                executed: IndexSet::new(),
                in_flight: HashSet::new(),
                running: 0,
                tracker: Tracker::new(config.provenance),
                todo: Todo { cancel_held: config.kill_switch, rules: true, ..Todo::default() },
                client: None,
                announced: Vec::new(),
                lease_ms: LEASE_MS,
            }),
            wake: Notify::new(),
            claim: Notify::new(),
            phase: watch::Sender::new(Phase::Open),
        });
        for due in waiting {
            must_go_on("actions", it.clone().run_in_order(due));
        }
        // Each keeps a sender until its first try is over.
        let (first, mut tried) = mpsc::channel(1);
        for server in servers {
            tokio::spawn(it.clone().keep_connected(server, first.clone()));
        }
        drop(first);
        while tried.recv().await.is_some() {}
        if let Err(err) = it.sync().await {
            it.mark_down(&err);
        }
        must_go_on("sync", it.clone().sync_loop());
        must_go_on("claims", it.clone().claim_loop());
        must_go_on("config", it.clone().watch_config(loaded));
        it
    }

    /// Never held while something waits.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub fn is_closing(&self) -> bool {
        *self.phase.borrow() >= Phase::Closing
    }
    pub async fn closed(&self) {
        let _ = self.phase.subscribe().wait_for(|it| *it >= Phase::Closing).await;
    }
    pub async fn over(&self) {
        let _ = self.phase.subscribe().wait_for(|it| *it == Phase::Over).await;
    }
    /// False if the gateway stopped first.
    pub async fn sleep(&self, time: Duration) -> bool {
        tokio::select! {
            () = tokio::time::sleep(time) => true,
            () = self.closed() => false,
        }
    }

    // --- texts of tool servers ---------------------------------------------------------------

    /// A token of ours that a tool server sends back goes to nobody, and into no log.
    pub fn hide(&self, text: &str) -> String {
        self.tokens.iter().fold(text.to_owned(), |text, token| text.replace(token, "[redacted]"))
    }
    /// The same for everything in a value, also a key or a number.
    pub fn scrub(&self, value: Value) -> Value {
        if self.tokens.is_empty() {
            return value;
        }
        match value {
            Value::String(text) => self.hide(&text).into(),
            Value::Number(n) if self.hide(&n.to_string()) != n.to_string() => "[redacted]".into(),
            Value::Array(items) => items.into_iter().map(|it| self.scrub(it)).collect(),
            Value::Object(object) => {
                object.into_iter().map(|(key, it)| (self.hide(&key), self.scrub(it))).collect()
            }
            other => other,
        }
    }
    fn message(&self, err: &str) -> String {
        js::head(&self.hide(err), 300)
    }

    // --- tools -------------------------------------------------------------------------------

    /// Replaces the tools of one server.
    pub fn load_tools(&self, server: &str, listed: Vec<Tool>) {
        let mut now: IndexMap<String, Arc<Proxied>> = IndexMap::new();
        let (mut bytes, mut refused) = (0, 0);
        for tool in listed {
            match self.read_tool(server, tool, &mut bytes, now.len()) {
                Ok(tool) => {
                    let name = format!("{server}__{}", tool.tool.name);
                    if !PORTABLE.is_match(&name) {
                        log(
                            "warn",
                            "tool_name_warning",
                            json!({ "tool": name, "expected": PORTABLE.as_str() }),
                        );
                    }
                    now.insert(name, Arc::new(tool));
                }
                Err((name, why)) => {
                    // Nobody could review it, so no agent gets it.
                    refused += 1;
                    if refused <= 20 {
                        let name = js::head(&self.hide(&name), 200);
                        log("warn", "tool_refused", json!({ "server": server, "tool": name, "error": why }));
                    }
                }
            }
        }
        if refused > 20 {
            log("warn", "tool_refused", json!({ "server": server, "more": refused - 20 }));
        }
        {
            let state = &mut *self.state();
            state.tools.retain(|_, it| it.server != server);
            state.tools.extend(now);
            state.todo.lists.insert(server.into());
        }
        self.announce();
        self.wake.notify_one();
    }
    fn read_tool(
        &self,
        server: &str,
        tool: Tool,
        bytes: &mut usize,
        count: usize,
    ) -> Result<Proxied, (String, &'static str)> {
        let name = tool.name.to_string();
        let no = |why| Err((name.clone(), why));
        if name.is_empty() || name.len() > 200 || !name.bytes().all(|b| b.is_ascii_graphic()) {
            return no("a name that Consent Layer does not take");
        }
        if count >= MAX_TOOLS {
            return no("the server has more than 1000 tools");
        }
        let mut definition = self.scrub(serde_json::to_value(&tool).unwrap_or_default());
        if let Some(it) = definition.as_object_mut() {
            it.shift_remove("outputSchema");
        }
        let definition = js::parsed(definition);
        let Some(hash) = tools::hash(&definition) else {
            return no("the definition is too long or nested too deep");
        };
        *bytes += definition.to_string().len();
        if *bytes > MAX_TOOLS_BYTES {
            return no("the server's definitions are too long together");
        }
        let Ok(tool) = serde_json::from_value::<Tool>(definition.clone()) else {
            return no("not a tool");
        };
        // Its name too can hold a token that we gave to the server.
        let it = manifest::Tool { server, name: &tool.name, definition: &definition };
        let resolved = manifest::manifest_of(it, &self.own);
        Ok(Proxied { server: server.into(), tool, definition, resolved, hash })
    }
    pub fn connected(&self, server: &str, peer: Peer<RoleClient>) {
        self.state().connected.insert(server.into(), peer);
        self.claim.notify_one();
    }
    pub fn disconnected(&self, server: &str) {
        self.state().connected.remove(server);
    }
    /// How many tools it has.
    pub fn count_tools(&self, server: &str) -> usize {
        self.state().tools.values().filter(|it| it.server == server).count()
    }

    /// Tells the client that its list of tools is old, if it is.
    fn announce(&self) {
        let client = {
            let state = &mut *self.state();
            let now = state.exposed();
            if now == state.announced {
                return;
            }
            state.announced = now;
            state.client.clone()
        };
        if let Some(client) = client {
            tokio::spawn(async move { client.notify_tool_list_changed().await });
        }
    }

    // --- the API -----------------------------------------------------------------------------

    fn mark_down(&self, err: &ApiError) {
        {
            let state = &mut *self.state();
            // It can be another one when it is back: it gets everything again.
            state.todo.rules = true;
            let servers: BTreeSet<_> = state.tools.values().map(|it| it.server.clone()).collect();
            state.todo.lists.extend(servers);
            if !std::mem::replace(&mut state.online, false) {
                return;
            }
        }
        log("error", "api_unreachable", json!({ "error": self.message(&err.to_string()) }));
        self.wake.notify_one();
    }
    /// The API hears it as soon as it can. Until then it is in memory only.
    fn tell(&self, path: String, body: Value) {
        self.state().todo.outbox.push_back((path, body));
        self.wake.notify_one();
    }
    fn report(&self, id: &str, error: Option<&str>) {
        let status = if error.is_some() { "failed" } else { "done" };
        let mut body = json!({ "gateway_id": self.id, "status": status });
        if let Some(error) = error {
            body["error"] = js::head(error, 300).into();
        }
        self.tell(format!("/actions/{id}/result"), body);
    }
    fn withdraw(&self, id: &str, reason: &str) {
        self.tell(format!("/actions/{id}/withdraw"), json!({ "reason": reason }));
    }

    async fn sync_loop(self: Arc<Self>) {
        let mut delay = FIRST_RETRY;
        while !self.is_closing() {
            let online = self.state().online;
            if online {
                tokio::select! {
                    () = self.wake.notified() => {}
                    () = self.closed() => return,
                }
            } else if !self.sleep(delay).await {
                return;
            }
            match self.sync().await {
                Err(err) => {
                    delay = if online { FIRST_RETRY } else { (delay * 2).min(API_RETRY) };
                    self.mark_down(&err);
                }
                Ok(()) => {
                    delay = FIRST_RETRY;
                    if !std::mem::replace(&mut self.state().online, true) {
                        log("info", "api_reachable", json!({}));
                    }
                    self.claim.notify_one();
                }
            }
        }
    }
    /// Everything in `todo`, the kill switch first. What fails stays there.
    async fn sync(&self) -> Result<(), ApiError> {
        if self.state().todo.cancel_held {
            let said = self.api.post("/actions/cancel-held", None).await;
            match said {
                Ok(said) => log("info", "held_actions_cancelled", said),
                Err(err @ ApiError::Down(_)) => return Err(err),
                Err(err) => return Err(ApiError::Down(err.to_string())),
            }
            self.state().todo.cancel_held = false;
        }
        self.send_outbox().await?;
        if self.state().todo.rules {
            self.sync_rules().await?;
        } else if self.state().todo.effective {
            let rules = self.api.effective().await?;
            let state = &mut *self.state();
            state.effective = Some(Arc::new(rules));
            state.todo.effective = false;
        }
        loop {
            let Some(server) = self.state().todo.lists.first().cloned() else { return Ok(()) };
            self.sync_tools(&server).await?;
        }
    }
    async fn send_outbox(&self) -> Result<(), ApiError> {
        loop {
            // Taken out first: two that send at once must not send the same.
            let Some((path, body)) = self.state().todo.outbox.pop_front() else { return Ok(()) };
            match self.api.post(&path, Some(&body)).await {
                Ok(_) => {}
                // Over already, or unknown: nothing is left to do for it.
                Err(ApiError::No(_, why)) => log("info", "report_refused", json!({ "error": why })),
                Err(err) => {
                    self.state().todo.outbox.push_front((path, body));
                    return Err(err);
                }
            }
        }
    }
    async fn sync_rules(&self) -> Result<(), ApiError> {
        let mut upload = json!(self.own);
        {
            let state = &mut *self.state();
            state.todo.rules = false;
            upload["gateway_id"] = self.id.clone().into();
            upload["policies"] = json!(state.policies);
            upload["limits"] = json!(state.limits);
        }
        let work = async {
            let revision = match self.api.post("/policies/revisions", Some(&upload)).await {
                // The rules that we have stay. Denies of our own file count here anyway.
                Err(ApiError::No(_, why)) if self.state().effective.is_some() => {
                    log("error", "policies_refused", json!({ "error": self.message(&why) }));
                    Value::Null
                }
                said => said?,
            };
            Ok((revision, self.api.effective().await?))
        };
        let (revision, rules) = work.await.inspect_err(|_: &ApiError| self.state().todo.rules = true)?;
        let mut more = json!({
            "revision": revision["id"],
            "status": revision["status"],
            "confirmed_revision": rules.confirmed_revision,
            "pending_revisions": rules.pending_revisions,
        });
        if revision.is_null() {
            return self.keep(rules);
        }
        if revision["status"] == "pending" {
            more["message"] = "Stricter rules apply now; looser ones (removed denies, raised limits, new delays) wait for the approver to confirm this revision.".into();
        }
        log("info", "policies_synced", more);
        self.keep(rules)
    }
    fn keep(&self, rules: Effective) -> Result<(), ApiError> {
        let state = &mut *self.state();
        state.effective = Some(Arc::new(rules));
        state.todo.effective = false;
        Ok(())
    }
    /// Tells the API what a server offers now, and learns which tools wait for the user.
    async fn sync_tools(&self, server: &str) -> Result<(), ApiError> {
        let offered: Vec<Arc<Proxied>> = {
            let state = &mut *self.state();
            // A list that is read meanwhile puts it there again.
            state.todo.lists.remove(server);
            state.tools.values().filter(|it| it.server == server).cloned().collect()
        };
        let definitions: Vec<&Value> = offered.iter().map(|it| &it.definition).collect();
        let upload = json!({ "gateway_id": self.id, "server": server, "tools": definitions });
        let answer = match self.api.upload_tools(&upload).await {
            Ok(answer) => answer,
            Err(err) => {
                if matches!(err, ApiError::Down(_)) && self.api.kill_switch().await.is_err() {
                    self.state().todo.lists.insert(server.into());
                    return Err(err);
                }
                // Only this list fails: nothing new of it is known, and the other servers go on.
                let refused = Some("refused".to_owned());
                if self.state().reviews.insert(server.into(), refused.clone()) != Some(refused) {
                    let error = self.message(&err.to_string());
                    log("error", "tools_refused", json!({ "server": server, "error": error }));
                }
                return Ok(());
            }
        };
        let waits: HashSet<&str> = answer.held.iter().map(String::as_str).collect();
        {
            let state = &mut *self.state();
            let known: Known = offered
                .iter()
                .filter_map(|it| {
                    let name = it.tool.name.to_string();
                    match waits.contains(name.as_str()) {
                        false => Some((name, it.hash.clone())),
                        // Of a tool that changed, only the name stays known.
                        true => state.pins.hash(server, &name).is_some().then(|| (name, String::new())),
                    }
                })
                .collect();
            state.pins.set(server, known);
            let before = state.reviews.insert(server.into(), answer.review.clone());
            if answer.review.is_some() && before != Some(answer.review.clone()) {
                log(
                    "warn",
                    "tools_held",
                    json!({
                        "server": server,
                        "review": answer.review,
                        "tools": waits.len(),
                        "message": "New or changed tools wait for the user's review. Until then the agent does not see what the server says about them, and each call waits for approval.",
                    }),
                );
            }
        }
        self.announce();
        Ok(())
    }

    // --- actions that waited -----------------------------------------------------------------

    async fn claim_loop(self: Arc<Self>) {
        let mut asked = api::now();
        while !self.is_closing() {
            let servers: Vec<String> = {
                let state = self.state();
                let ready = state.online && !state.kill_switch;
                state.connected.keys().filter(|_| ready).cloned().collect()
            };
            if servers.is_empty() {
                tokio::select! {
                    () = self.claim.notified() => continue,
                    () = self.closed() => return,
                }
            }
            let wait = CLAIM_WAIT.as_millis() as u64;
            let request = json!({ "gateway_id": self.id, "servers": servers, "wait_ms": wait });
            let due = tokio::select! {
                due = self.api.claim(&request, CLAIM_WAIT) => due,
                () = self.kill_switch_on() => continue,
                () = self.closed() => return,
            };
            let due = match due {
                Ok(due) => due,
                Err(err) => {
                    self.mark_down(&err);
                    continue;
                }
            };
            {
                let state = &mut *self.state();
                state.api_kill_switch = due.kill_switch;
                state.lease_ms = due.lease_ms.unwrap_or(LEASE_MS);
            }
            for action in due.actions {
                self.in_order(Due { action, claimed_at: api::now(), attempt: 0 });
            }
            for asked in &due.reverts {
                let error = json!({
                    "id": asked["id"], "server": asked["server"], "tool": asked["tool"],
                    "reason": "this program cannot propose the reverse call; the TypeScript gateway can",
                });
                log("error", "revert_not_proposed", error);
            }
            // Did the user confirm something? What they changed counts too if the API stops.
            if api::now() - asked >= ASK_AGAIN_MS {
                asked = api::now();
                let state = &mut *self.state();
                state.todo.effective = true;
                let waits: Vec<_> =
                    state.tools.values().filter(|it| state.waits(it)).map(|it| it.server.clone()).collect();
                state.todo.lists.extend(waits);
                self.wake.notify_one();
            }
            // The API answers at once while its own kill switch is on.
            if due.kill_switch {
                self.sleep(Duration::from_secs(5)).await;
            }
        }
    }
    async fn kill_switch_on(&self) {
        while !self.state().kill_switch {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// One after the other for each server, so that a slow one does not hold up the rest.
    fn in_order(&self, due: Due) {
        let id = due.action.id.clone();
        let sent = match self.queues.get(&due.action.server) {
            Some(queue) => queue.send(due).is_ok(),
            None => false,
        };
        if !sent {
            self.refuse(&id, "tool not available on this gateway", None);
        }
    }
    async fn run_in_order(self: Arc<Self>, mut queue: mpsc::UnboundedReceiver<Due>) {
        while let Some(due) = queue.recv().await {
            let Some(_running) = self.begin() else {
                self.refuse(&due.action.id, "the gateway stopped before its turn", None);
                continue;
            };
            if let Err(why) = self.execute(&due).await {
                self.recheck_later(due, why);
            }
        }
    }
    fn refuse(&self, id: &str, reason: &str, detail: Option<&str>) {
        log("error", "execution_refused", json!({ "id": id, "reason": reason, "detail": detail }));
        self.state().proposals.delete(id);
        let detail = detail.map(|it| format!(": {it}")).unwrap_or_default();
        self.report(id, Some(&format!("{reason}{detail}")));
    }
    /// It stays as it is, nothing is reported, and it is checked again later. If that never ends,
    /// the API's lease does.
    fn recheck_later(self: &Arc<Self>, mut due: Due, why: &'static str) {
        let last = due.attempt + 1 >= RECHECKS;
        let delay = Duration::from_secs((1 << due.attempt.min(5)).min(30));
        let next = if last {
            json!("giving up: the API marks it failed when its lease ends")
        } else {
            json!(format!("again in {} s", delay.as_secs()))
        };
        let action = &due.action;
        log(
            "warn",
            "recheck_unfinished",
            json!({
                "id": action.id, "server": action.server, "tool": action.tool, "reason": why,
                "attempt": due.attempt + 1, "next": next,
            }),
        );
        if last {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            if this.sleep(delay).await {
                due.attempt += 1;
                this.in_order(due);
            }
        });
    }

    /// An action that came due. It runs at most once, and only if this gateway proposed exactly
    /// this, its rules now allow it, and it came due as it should: through a delay policy and its
    /// whole undo window, or approved. Anything else comes from somebody with the gateway's key,
    /// not from this gateway. An error means: check again later.
    async fn execute(&self, due: &Due) -> Result<(), &'static str> {
        let Due { action, claimed_at, .. } = due;
        let Claimed { id, server, tool, params, via, .. } = action;
        let refuse = |reason: &str| {
            self.refuse(id, reason, None);
            Ok(())
        };
        let forged = |detail: &str| {
            self.refuse(id, "forged or unknown action", Some(detail));
            Ok(())
        };
        // The key is the action's id. Another one would let the same action run twice.
        if action.idempotency_key != *id {
            return forged("its idempotency key is not its id");
        }
        let timeout = self.timeouts.get(server).copied().unwrap_or_default().as_millis() as u64;
        {
            let state = self.state();
            if state.executed.contains(id) {
                log("info", "execution_refused", json!({ "id": id, "reason": "already ran" }));
                return Ok(());
            }
            let (stopped, lease) = (state.kill_switch || state.api_kill_switch, state.lease_ms);
            drop(state);
            if stopped {
                return refuse("kill switch is on");
            }
            if timeout >= lease {
                return refuse(
                    "EXECUTION_LEASE_SEC of the API must be longer than timeout_sec of the server",
                );
            }
        }
        let late = || api::now() + timeout > claimed_at + self.state().lease_ms;
        if late() {
            return refuse("it waited too long for its turn");
        }
        // The answer to its proposal may still be on its way.
        while self.state().in_flight.contains(id) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let Some(record) = self.state().proposals.get(id).cloned() else {
            return forged("this gateway did not propose it");
        };
        let same = record.params_hmac.as_deref() == Some(&params_hmac(&self.secret, params));
        if record.server != *server || record.tool != *tool || !same {
            return forged("it differs from what this gateway proposed");
        }
        let Some(proxied) = self.state().tools.get(&format!("{server}__{tool}")).cloned() else {
            return refuse("tool not available on this gateway");
        };
        if record.tool_hash.as_ref() != Some(&proxied.hash) {
            return refuse("the tool's definition changed while the action waited");
        }
        // The rules now, and not when it was proposed. If they cannot be read: the last ones.
        if let Ok(fresh) = self.api.effective().await {
            self.state().effective = Some(Arc::new(fresh));
        }
        let Some(rules) = self.state().effective.clone() else {
            return forged("the confirmed rules could not be read");
        };
        let (proposed, params) =
            self.settled(&proxied, params, &rules.own, record.provenance, record.provenance_detail.clone());
        let checks = self.checks(&proposed, &params).await;
        if checks.unfinished.is_some() {
            return Err("the checks of paths and commands did not finish");
        }
        let Some(peer) = self.state().connected.get(server).cloned() else {
            return Err("the tool server is not connected");
        };
        // Now, and not when we claimed it: others can have run before it for minutes.
        let Ok(stopped) = self.api.kill_switch().await else {
            return Err("the kill switch could not be read");
        };
        let context = {
            let state = &mut *self.state();
            state.api_kill_switch = stopped;
            let trusted = record.trust_keys.iter().flatten().any(|key| rules.trusted.contains(key));
            Context {
                kill_switch: state.kill_switch || stopped,
                protected_paths: Some((*self.paths).clone()),
                policies: rules.policies.iter().cloned().chain(strict(&state.policies)).collect(),
                checks: Some(checks),
                trusted: trusted.then(|| Trusted {
                    rule: "trust".into(),
                    reason: "you confirmed that such calls need no question".into(),
                }),
                ..Context::default()
            }
        };
        if context.kill_switch {
            return refuse("kill switch is on");
        }
        // The API can have taken long for the last answers.
        if late() {
            return refuse("it waited too long for its turn");
        }
        let local = judge(&proposed, &context);
        if local.decision == Kind::Deny {
            return forged(&format!("this gateway's rules deny it now: {}", local.reason));
        }
        if local.decision == Kind::Ask && local.rule_id == "fail_closed" {
            return forged(&format!("re-check could not finish: {}", local.reason));
        }
        match record.status {
            Held::Staged => {
                if via != "undo_window" {
                    return forged("a staged action handed out as approved");
                }
                if local.decision != Kind::Delay {
                    return forged("nothing that you confirmed lets it run without approval");
                }
                let window = proposed.manifest.undo_window_sec.unwrap_or(DEFAULT_UNDO_WINDOW_SEC);
                if api::now() + CLOCK_SKEW_MS < record.proposed_at + u64::from(window) * 1000 {
                    return forged("its undo window has not ended");
                }
            }
            Held::PendingApproval if via != "approval" => return forged("it was never approved"),
            Held::PendingApproval => {}
        }
        let forgotten = {
            let state = &mut *self.state();
            state.executed.insert(id.clone());
            if state.executed.len() > EXECUTED_MEMORY {
                state.executed.shift_remove_index(0);
            }
            state.proposals.delete(id)
        };
        if !forgotten {
            // After a restart the record would be there again.
            return refuse("its record could not be deleted");
        }
        let args = Arc::unwrap_or_clone(params);
        let answer = self.run(&peer, &proxied, args, id, std::future::pending()).await;
        self.log_action(
            id,
            &proxied,
            None,
            if answer.error.is_some() { "failed" } else { "done" },
            json!({
                "error": answer.logged(), "duration_ms": answer.ms,
            }),
        );
        self.report(id, answer.error.as_deref());
        Ok(())
    }

    // --- calls of the agent ------------------------------------------------------------------

    /// Counts it as running, unless the gateway stops.
    fn begin(&self) -> Option<Running<'_>> {
        if self.is_closing() {
            return None;
        }
        self.state().running += 1;
        Some(Running(self))
    }
    /// What counts for a call here, as the API works it out.
    fn settled(
        &self,
        it: &Proxied,
        params: &Object,
        confirmed: &OwnManifests,
        provenance: Provenance,
        provenance_detail: Option<String>,
    ) -> (Action, Arc<Object>) {
        let claimed = manifest::for_call(&it.resolved, params);
        let Settled { manifest, manifest_source, also_named, exact_name, .. } =
            manifest::settle(it.as_tool(), &claimed, confirmed, params, &[]);
        let params = Arc::new(params.clone());
        let action = Action {
            manifest,
            manifest_source,
            also_named,
            exact_name,
            params: (*params).clone(),
            provenance,
            provenance_detail,
        };
        (action, params)
    }
    async fn checks(&self, action: &Action, params: &Arc<Object>) -> Checks {
        let name = action.check_name().to_owned();
        checks_for(name, params.clone(), self.paths.clone(), action.manifest.risk).await
    }
    /// This gateway's own rules: the file's kill switch and deny policies, and the protected
    /// paths. They count whatever the API says, because somebody can change its rules.
    async fn own_rules(&self, action: &Action, params: &Arc<Object>, offline: bool) -> Decision {
        let (kill_switch, policies) = {
            let state = self.state();
            // Without the API: its switch and its deny policies, as we last saw them.
            let last = state.effective.as_deref().filter(|_| offline);
            let policies = state.policies.iter().chain(last.into_iter().flat_map(|it| &it.policies));
            (state.kill_switch || offline && state.api_kill_switch, strict(policies))
        };
        if kill_switch {
            return decide::kill_switch();
        }
        let checks = self.checks(action, params).await;
        let protected_paths = Some((*self.paths).clone());
        judge(action, &Context { protected_paths, policies, checks: Some(checks), ..Context::default() })
    }

    /// Runs one call with its idempotency key. Never twice: a server can ignore the key, so a call
    /// without an answer is the agent's to repeat.
    async fn run(
        &self,
        peer: &Peer<RoleClient>,
        it: &Proxied,
        params: Object,
        id: &str,
        stopped: impl Future<Output = ()>,
    ) -> Answer {
        let timeout = self.timeouts.get(&it.server).copied().unwrap_or_default();
        crate::upstream::call(self, peer, &it.tool.name, params, id, timeout, stopped).await
    }
    fn log_action(&self, id: &str, it: &Proxied, agent: Option<&str>, status: &str, more: Value) {
        let mut line = json!({
            "id": id, "server": it.server, "tool": it.tool.name, "action": it.resolved.manifest.action,
            "status": status,
        });
        if let (Some(line), Value::Object(more)) = (line.as_object_mut(), more) {
            line.extend(agent.map(|it| ("agent".to_owned(), it.into())));
            line.extend(more.into_iter().filter(|it| !it.1.is_null()));
        }
        log("info", "action", line);
    }

    /// Our own tool. It asks the API for one word. Nothing is proposed or recorded.
    async fn action_status(&self, agent: &str, args: &Object) -> CallToolResult {
        let id = args.get("id").and_then(Value::as_str).filter(|it| args.len() == 1 && api::is_ulid(it));
        let Some(id) = id else {
            return text("No status: give `id`, the 26 characters of an action id, and nothing else.", true);
        };
        let _turn = self.api.turn().await;
        match self.api.action_status(id, &self.id).await {
            Ok(status) => {
                log("info", "status_asked", json!({ "agent": agent, "id": id, "status": status }));
                text(format!("Action {id}: {status}"), false)
            }
            Err(err) => {
                let error = self.message(&err.to_string());
                log("info", "status_asked", json!({ "agent": agent, "id": id, "error": error }));
                // A 404 with other words can be an API without this route.
                let none =
                    matches!(&err, ApiError::No(404, why) if why.ends_with("No such action of this gateway"));
                let said = if none {
                    format!(
                        "No status: this gateway has no action {id}. Actions of the Claude Code hook or of an SDK are not here."
                    )
                } else {
                    "No status: Consent Layer cannot tell now. The action can still wait, run or be done."
                        .into()
                };
                text(said, true)
            }
        }
    }

    async fn call(
        &self,
        request: CallToolRequestParams,
        agent: &str,
        turn: Option<&str>,
        stopped: impl Future<Output = ()>,
    ) -> Result<CallToolResult, ErrorData> {
        let mut stopped = std::pin::pin!(stopped);
        let Some(_running) = self.begin() else { return Ok(text(STOPPING, true)) };
        if request.name == tools::ACTION_STATUS {
            return Ok(self.action_status(agent, &request.arguments.unwrap_or_default()).await);
        }
        let name = js::head(&request.name, 200);
        let Some(it) = self.state().tools.get(request.name.as_ref()).cloned() else {
            // Nothing can run, but it is worth seeing: an agent that looks for tools.
            log("info", "rejected_unknown_tool", json!({ "agent": agent, "tool": name }));
            return Err(ErrorData::invalid_params(format!("Unknown tool: {name}"), None));
        };
        let params = match js::parsed(Value::Object(request.arguments.unwrap_or_default())) {
            Value::Object(params) => params,
            _ => Object::new(),
        };
        // Did something that a tool returned before cause this call?
        let (provenance, detail) = self.state().tracker.check(&params, turn, api::now());
        let detail = detail.map(|it| js::head(&it, 1000));
        let manifest = manifest::for_call(&it.resolved, &params);
        let shared = Arc::new(params.clone());
        let action = Action {
            manifest: manifest.clone(),
            manifest_source: it.resolved.source,
            also_named: Vec::new(),
            exact_name: None,
            params: params.clone(),
            provenance,
            provenance_detail: detail.clone(),
        };
        if !self.state().online {
            return Ok(self.offline(&it, &params, provenance, detail, agent).await);
        }
        let own = self.own_rules(&action, &shared, false).await;
        let id = api::ulid();
        let mut proposal = json!({
            "id": id,
            "gateway_id": self.id,
            "agent": agent,
            "server": it.server,
            "tool": it.tool.name,
            "manifest": manifest,
            "manifest_source": it.resolved.source,
            "params": params,
            "tool_hash": it.hash,
            "provenance": provenance,
            "kill_switch": self.state().kill_switch,
            "protected_paths": *self.paths,
        });
        if let Some(detail) = &detail {
            proposal["provenance_detail"] = detail.as_str().into();
        }
        if !self.my_domains.is_empty() {
            proposal["my_domains"] = json!(self.my_domains);
        }
        if holds_for_review(&own) {
            proposal["hold_for_review"] = js::head(&own.reason, 1000).into();
        }
        let place = self.api.turn().await;
        if self.is_closing() {
            return Ok(text("Not run: the gateway stops.", true));
        }
        // From here: the time in the queue is no part of the undo window.
        let proposed_at = api::now();
        self.state().in_flight.insert(id.clone());
        let settling = InFlight(self, id.clone());
        let answer = self.api.propose(&proposal).await;
        drop(place);
        let res = match answer {
            Ok(res) => res,
            Err(ApiError::No(status, why)) => {
                log("error", "proposal_refused", json!({ "id": id, "error": self.message(&why) }));
                let said = format!("Not run: the Consent Layer API refused this action (HTTP {status}).");
                return Ok(text(said, true));
            }
            Err(err) => {
                // It may have it, although its answer got lost. It cannot run: we have no record.
                self.withdraw(&id, "lost_reply");
                self.mark_down(&err);
                return Ok(self.offline(&it, &params, provenance, detail, agent).await);
            }
        };
        self.state().api_kill_switch = res.kill_switch;
        // One line for the decision, one for what came of it.
        let logged = |by: &Decision, status: &str, more: Value| {
            let mut line = json!({
                "decision": by.decision, "rule_id": by.rule_id, "reason": by.reason,
                "provenance": provenance, "provenance_detail": detail,
            });
            if let (Some(line), Value::Object(more)) = (line.as_object_mut(), more) {
                line.extend(more);
            }
            self.log_action(&res.id, &it, Some(agent), status, line);
        };
        let waits = held(&res.status);
        let runs = res.status == "executing";
        if res.decision.decision != Kind::Deny {
            let local = self.own_rules(&action, &shared, false).await;
            let review = holds_for_review(&local) && (runs || waits == Some(Held::Staged));
            if local.decision == Kind::Deny || review {
                if runs {
                    let why = format!("refused by this gateway's own rules ({})", local.rule_id);
                    self.report(&res.id, Some(&why));
                } else if waits.is_some() {
                    self.withdraw(&res.id, "local_deny");
                }
                logged(&local, "proposed", json!({ "api_decision": res.decision.decision }));
                logged(&local, "denied", json!({}));
                return Ok(blocked(&local.reason));
            }
        }
        if res.duplicate {
            log("info", "duplicate_pending", json!({ "id": res.id, "agent": agent, "tool": it.tool.name }));
            return Ok(waits.map_or_else(|| text(INCONSISTENT, true), |it| held_result(it, &res)));
        }
        let created = iso(proposed_at);
        logged(&res.decision, "proposed", json!({ "created_at": created }));
        let logged = |status: &str, more: Value| logged(&res.decision, status, more);
        if res.id != id {
            logged("failed", json!({ "error": "the answer is about another action" }));
            return Ok(text(INCONSISTENT, true));
        }
        match (res.decision.decision, waits) {
            (Kind::Deny, _) => {
                logged("denied", json!({}));
                Ok(blocked(&res.decision.reason))
            }
            (Kind::Ask | Kind::Delay, Some(status)) => {
                let call = Call {
                    agent,
                    server: &it.server,
                    tool: &it.tool.name,
                    tool_hash: Some(&it.hash),
                    params: &params,
                };
                let record = Record {
                    id: id.clone(),
                    server: it.server.clone(),
                    tool: it.tool.name.to_string(),
                    params_hmac: Some(params_hmac(&self.secret, &params)),
                    params_sha256: None,
                    tool_hash: Some(it.hash.clone()),
                    trust_keys: Some(trust_keys(&self.secret, &call, &self.my_domains)),
                    provenance,
                    provenance_detail: detail.clone(),
                    status,
                    proposed_at,
                    keep_until: api::now() + KEEP_MS,
                };
                if !self.state().proposals.put(record) {
                    self.withdraw(&id, "not_recorded");
                    logged("failed", json!({ "error": "could not record it locally" }));
                    return Ok(text(
                        "Not run: Consent Layer could not record this action locally, so it was withdrawn.",
                        true,
                    ));
                }
                logged(&res.status, json!({}));
                Ok(held_result(status, &res))
            }
            (Kind::Allow, _) if runs => {
                drop(settling);
                let Some(peer) = self.state().connected.get(&it.server).cloned() else {
                    self.report(&id, Some("the tool server is not connected"));
                    logged("failed", json!({ "error": "the tool server is not connected" }));
                    return Ok(text("Not run: the tool server is not connected.", true));
                };
                // While the API decided, you can have pressed Stop, or closed the client.
                let gone = std::future::poll_fn(|cx| Poll::Ready(stopped.as_mut().poll(cx).is_ready()));
                if gone.await || self.is_closing() {
                    const GONE: &str = "the agent stopped waiting";
                    self.report(&id, Some(GONE));
                    logged("failed", json!({ "error": GONE }));
                    return Ok(text("Not run: the agent stopped waiting.", true));
                }
                let answer = self.run(&peer, &it, params.clone(), &id, stopped).await;
                // Whatever the tool said is untrusted from now on, an error message too.
                self.state().tracker.record(&manifest.action, &answer.read(), turn, api::now());
                self.report(&id, answer.error.as_deref());
                logged(
                    if answer.error.is_some() { "failed" } else { "done" },
                    json!({ "error": answer.logged(), "duration_ms": answer.ms }),
                );
                answer.said
            }
            // An answer that says yes, but not that the call runs, is no yes.
            _ => {
                logged(
                    "failed",
                    json!({ "error": format!("unexpected status {}", js::head(&res.status, 40)) }),
                );
                Ok(text(INCONSISTENT, true))
            }
        }
    }

    /// Nothing runs. The reason is the rule that denies it anyway, if there is one.
    async fn offline(
        &self,
        it: &Proxied,
        params: &Object,
        provenance: Provenance,
        detail: Option<String>,
        agent: &str,
    ) -> CallToolResult {
        let rules = self.state().effective.clone();
        let none = OwnManifests::default();
        let own = rules.as_ref().map_or(&none, |it| &it.own);
        let (action, params) = self.settled(it, params, own, provenance, detail);
        let local = self.own_rules(&action, &params, true).await;
        let denied = local.decision == Kind::Deny;
        let rule = if denied { local.rule_id.as_str() } else { "api_unreachable" };
        self.log_action(&api::ulid(), it, Some(agent), "denied", json!({ "rule_id": rule, "offline": true }));
        if denied { blocked(&local.reason) } else { text(UNREACHABLE, true) }
    }

    // --- the config file ---------------------------------------------------------------------

    /// The kill switch, policies and limits count at once. A file that nobody can read turns the
    /// kill switch on until it is valid again.
    async fn watch_config(self: Arc<Self>, mut loaded: Loaded) {
        use std::os::unix::fs::MetadataExt;
        let file = loaded.file.clone();
        let stat = || {
            std::fs::metadata(&file)
                .ok()
                .map(|it| (it.dev(), it.ino(), it.size(), it.mtime(), it.mtime_nsec(), it.ctime_nsec()))
        };
        // Nothing yet: it can have changed while the gateway started.
        let mut seen = None;
        let mut invalid = false;
        while self.sleep(Duration::from_secs(1)).await {
            let now = stat();
            // After an error it tries again each time: the file itself can be fine.
            if seen == Some(now) && !invalid {
                continue;
            }
            seen = Some(now);
            let home = crate::home();
            match config::load(&file, &|name| std::env::var(name).ok(), &home) {
                Ok(next) => {
                    if std::mem::take(&mut invalid) {
                        log("info", "config_valid_again", json!({ "file": file }));
                    }
                    self.apply(&mut loaded, next);
                }
                Err(err) => {
                    if !std::mem::replace(&mut invalid, true) {
                        log(
                            "error",
                            "config_invalid",
                            json!({
                                "file": file,
                                "error": js::head(&err, 500),
                                "message": "Kill switch forced ON until the config file is valid again.",
                            }),
                        );
                    }
                    self.set_kill_switch(true, "invalid_config");
                }
            }
        }
    }
    fn apply(&self, loaded: &mut Loaded, next: Loaded) {
        self.set_kill_switch(next.config.kill_switch, "config");
        let rules = {
            let state = &mut *self.state();
            let same = state.policies == next.config.policies && state.limits == next.config.limits;
            if !same {
                state.policies.clone_from(&next.config.policies);
                state.limits.clone_from(&next.config.limits);
                state.todo.rules = true;
            }
            !same
        };
        if rules {
            log("info", "policies_changed", json!({ "file": next.file }));
            self.wake.notify_one();
        }
        let mut rest = loaded.config.clone();
        rest.kill_switch = next.config.kill_switch;
        rest.policies.clone_from(&next.config.policies);
        rest.limits.clone_from(&next.config.limits);
        if rest != next.config {
            log(
                "info",
                "config_change_ignored",
                json!({
                    "file": next.file,
                    "message": "Only kill_switch, policies and limits apply live; restart the gateway for other changes.",
                }),
            );
        }
        *loaded = next;
    }
    fn set_kill_switch(&self, on: bool, source: &str) {
        {
            let state = &mut *self.state();
            if state.kill_switch == on {
                return;
            }
            state.kill_switch = on;
            state.todo.cancel_held |= on;
        }
        log("info", "kill_switch_changed", json!({ "kill_switch": on, "source": source }));
        self.wake.notify_one();
        self.claim.notify_one();
    }

    // --- the end -----------------------------------------------------------------------------

    /// New calls are refused, those that run get some seconds to end, and the API hears how.
    pub async fn stop(&self) {
        self.phase.send_replace(Phase::Closing);
        let drained = async {
            while self.state().running > 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        if tokio::time::timeout(DRAIN, drained).await.is_err() {
            let running = self.state().running;
            log("warn", "calls_cut_off", json!({ "calls": running }));
        }
        // Now, because the client can end us at any time.
        let send = || tokio::time::timeout(Duration::from_secs(5), self.send_outbox());
        let _ = send().await;
        // Each task closes its own tool server. That ends the calls which still run.
        self.phase.send_replace(Phase::Over);
        let gone = async {
            while !self.state().connected.is_empty() || self.state().running > 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(8), gone).await;
        let _ = send().await;
        log("info", "gateway_stopped", json!({ "at": iso(api::now()) }));
    }
}

/// Without one of these parts, the gateway no longer knows your kill switch or your rules. If one
/// ends by an error of ours, the whole program ends: then nothing runs.
fn must_go_on(part: &'static str, work: impl Future<Output = ()> + Send + 'static) {
    tokio::spawn(async move {
        if crashed(work).await {
            log("error", "gateway_crashed", json!({ "part": part }));
            std::process::exit(70);
        }
    });
}
async fn crashed(work: impl Future<Output = ()> + Send + 'static) -> bool {
    tokio::spawn(work).await.is_err_and(|err| err.is_panic())
}

impl State {
    /// The user has to look at its definition: the agent does not see it, and calls wait.
    fn waits(&self, it: &Proxied) -> bool {
        self.pins.hash(&it.server, &it.tool.name) != Some(&it.hash)
    }
    fn exposed(&self) -> Vec<Tool> {
        let shown = |(name, it): (&String, &Arc<Proxied>)| {
            if self.waits(it) {
                // No word of the server that you have not reviewed, so not a new tool's name either.
                self.pins.hash(&it.server, &it.tool.name)?;
                return serde_json::from_value(tools::held(name)).ok();
            }
            let mut tool = it.tool.clone();
            tool.name = name.clone().into();
            Some(tool)
        };
        self.tools.iter().filter_map(shown).collect()
    }
}

/// The side that the agent talks to.
pub struct Front(pub Arc<Gateway>);
impl rmcp::ServerHandler for Front {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().enable_tool_list_changed().build())
            .with_server_info(Implementation::new("consent-layer", VERSION))
    }
    async fn on_initialized(&self, context: rmcp::service::NotificationContext<RoleServer>) {
        self.0.state().client = Some(context.peer);
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut tools = self.0.state().exposed();
        tools.extend(serde_json::from_value::<Tool>(tools::action_status()));
        Ok(ListToolsResult::with_all_items(tools))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // It says so itself: good enough to tell agents apart, not to trust one.
        let agent = context.client_info().map(|it| it.name).filter(|it| (1..=100).contains(&js::len(it)));
        let turn = context.meta.0.get(USER_TURN).and_then(Value::as_str).map(|it| js::head(it, 200));
        let agent = agent.as_deref().unwrap_or("unknown");
        let said = self.0.call(request, agent, turn.as_deref(), context.ct.cancelled()).await?;
        Ok(said.into())
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn knows_a_crash_from_an_end() {
        assert!(!super::crashed(async {}).await);
        assert!(super::crashed(async { panic!("a test") }).await);
    }
}
