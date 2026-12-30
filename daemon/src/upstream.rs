//! The tool servers: starts them, keeps them there, and calls their tools.
use crate::gateway::{Gateway, VERSION, text};
use crate::js::{self, Object};
use crate::log::log;
use rmcp::model::{
    CallToolRequest, CallToolRequestParams, CallToolResult, ClientConfig, ClientRequest, ErrorData,
    Implementation, RequestMetaObject, ServerResult, Tool,
};
use rmcp::service::{
    NotificationContext, Peer, PeerRequestOptions, RoleClient, RunningService, ServiceError,
};
use rmcp::transport::TokioChildProcess;
use rmcp::{ClientHandler, ServiceExt};
use serde_json::{Value, json};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};

const IDEMPOTENCY_KEY: &str = "consent-layer/idempotency_key";
const START: Duration = Duration::from_secs(60);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(60);
/// The pages of a list of tools that we read.
const PAGES: usize = 64;

/// How to start one tool server.
pub struct Launch {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    /// All that it gets: its own of the config, and a few of ours that every program needs.
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub timeout: Duration,
    /// Those of `env` that are secret.
    pub tokens: Vec<String>,
}

struct Client(Arc<Notify>);
impl ClientHandler for Client {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(Default::default(), Implementation::new("consent-layer-gateway", VERSION))
    }
    async fn on_tool_list_changed(&self, _: NotificationContext<RoleClient>) {
        self.0.notify_one();
    }
}
type Connection = RunningService<RoleClient, Client>;

async fn list(peer: &Peer<RoleClient>) -> Result<Vec<Tool>, String> {
    match tokio::time::timeout(START, peer.list_all_tools_with_max_pages(PAGES)).await {
        Ok(tools) => tools.map(|it| it.items).map_err(|err| match err {
            // Without its text, which goes to the log: that can be a parameter of a call.
            ServiceError::McpError(err) => format!("The tool server answered with error {}", err.code.0),
            ServiceError::ResponseDecode { .. } => "The tool server gave no answer that we can read".into(),
            err => err.to_string(),
        }),
        Err(_) => Err("no list of its tools in time".into()),
    }
}
async fn connect(server: &Launch, changed: Arc<Notify>) -> Result<(Connection, Vec<Tool>), String> {
    let mut command = tokio::process::Command::new(&server.command);
    command.args(&server.args).current_dir(&server.cwd).env_clear().envs(server.env.iter().cloned());
    let start = async {
        let (transport, _) = TokioChildProcess::builder(command)
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|err| format!("{}: {err}", server.command))?;
        Client(changed).serve(transport).await.map_err(|err| err.to_string())
    };
    let connection =
        tokio::time::timeout(START, start).await.map_err(|_| "it did not start in time".to_owned())??;
    let tools = list(connection.peer()).await?;
    Ok((connection, tools))
}

impl Gateway {
    /// Starts a tool server, and again whenever it stops, each time after a longer wait. `first`
    /// is dropped after the first try.
    pub async fn keep_connected(self: Arc<Self>, server: Launch, first: mpsc::Sender<()>) {
        let mut first = Some(first);
        let mut delay = FIRST_RETRY;
        let name = server.name.as_str();
        loop {
            let since = Instant::now();
            let changed = Arc::new(Notify::new());
            let started = tokio::select! {
                started = connect(&server, changed.clone()) => started,
                () = self.closed() => return,
            };
            match started {
                Ok((connection, tools)) => {
                    self.load_tools(name, tools);
                    self.connected(name, connection.peer().clone());
                    if first.take().is_none() {
                        log("info", "upstream_connected", json!({ "server": name }));
                    }
                    self.stay(name, connection, &changed).await;
                    self.disconnected(name);
                    if self.is_closing() {
                        return;
                    }
                    log("error", "upstream_stopped", json!({ "server": name }));
                    // One that ran for a while starts again soon.
                    if since.elapsed() > LAST_RETRY {
                        delay = FIRST_RETRY;
                    }
                }
                // Its tools are not there. The other servers go on.
                Err(err) => {
                    let error = js::head(&self.hide(&err), 300);
                    log("error", "upstream_error", json!({ "server": name, "error": error }));
                }
            }
            first = None;
            log("info", "upstream_retry", json!({ "server": name, "retry_in_ms": delay.as_millis() as u64 }));
            if !self.sleep(delay).await {
                return;
            }
            delay = (delay * 2).min(LAST_RETRY);
        }
    }

    /// Until the server or the gateway stops. If the server says that its tools changed, they are
    /// read again, each time after a longer wait: it must not keep the gateway and the audit log
    /// busy.
    async fn stay(&self, name: &str, mut connection: Connection, changed: &Notify) {
        let peer = connection.peer().clone();
        let mut reads: Vec<Instant> = Vec::new();
        let reading = async {
            loop {
                changed.notified().await;
                reads.retain(|at| at.elapsed() < Duration::from_secs(600));
                if !reads.is_empty() {
                    let wait = Duration::from_millis(250) * (1 << reads.len().min(8));
                    tokio::time::sleep(wait.min(LAST_RETRY)).await;
                }
                reads.push(Instant::now());
                match list(&peer).await {
                    Ok(tools) => {
                        self.load_tools(name, tools);
                        log(
                            "info",
                            "tools_changed",
                            json!({ "server": name, "tools": self.count_tools(name) }),
                        );
                    }
                    // The old list stays.
                    Err(err) => {
                        let error = js::head(&self.hide(&err), 300);
                        log("error", "upstream_error", json!({ "server": name, "error": error }));
                    }
                }
            }
        };
        let ended = async {
            while !peer.is_transport_closed() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        };
        tokio::select! {
            () = reading => {}
            () = ended => {}
            () = self.over() => {}
        }
        let _ = connection.close_with_timeout(Duration::from_secs(5)).await;
    }
}

/// How one call ended.
pub struct Answer {
    /// For the agent.
    pub said: Result<CallToolResult, ErrorData>,
    /// Nothing if the tool says that it worked.
    pub error: Option<String>,
    pub ms: u64,
}
impl Answer {
    /// The error without what the tool server said: that can be a parameter of the call.
    pub fn logged(&self) -> Option<String> {
        match &self.said {
            Err(_) => Some("The tool server refused the call".into()),
            Ok(_) => self.error.as_ref().map(|it| it.split(" (").next().unwrap_or_default().to_owned()),
        }
    }
    /// What the agent reads of it, as an MCP result.
    pub fn read(&self) -> Value {
        match &self.said {
            Ok(result) => serde_json::to_value(result).unwrap_or_default(),
            Err(err) => json!({
                "content": [{ "type": "text", "text": err.message }],
                "structuredContent": err.data,
            }),
        }
    }
}

pub async fn call(
    gateway: &Gateway,
    peer: &Peer<RoleClient>,
    tool: &str,
    params: Object,
    id: &str,
    timeout: Duration,
    stopped: impl Future<Output = ()>,
) -> Answer {
    let started = Instant::now();
    let mut meta = RequestMetaObject::new();
    meta.0.insert(IDEMPOTENCY_KEY.into(), id.into());
    let request = ClientRequest::CallToolRequest(CallToolRequest::new(
        CallToolRequestParams::new(tool.to_owned()).with_arguments(params),
    ));
    // Whatever goes wrong: nobody knows if it ran.
    let lost = |why: String| {
        let said = format!("{why}. It may have run.");
        (Ok(text(said.clone(), true)), Some(said))
    };
    let options = PeerRequestOptions::no_options().with_meta(meta);
    let (said, error) = match peer.send_cancellable_request(request, options).await {
        Err(err) => lost(unreadable(gateway, &err)),
        Ok(mut handle) => {
            tokio::select! {
                reply = &mut handle.rx => match reply {
                    Ok(Ok(ServerResult::CallToolResult(result))) => answered(gateway, result),
                    Ok(Ok(_)) => lost("The tool server gave no answer that we can read".into()),
                    Ok(Err(ServiceError::McpError(err))) => {
                        // The server said no.
                        let message = gateway.hide(&err.message);
                        let data = err.data.map(|it| gateway.scrub(it));
                        (Err(ErrorData::new(err.code, message.clone(), data)), Some(js::head(&message, 300)))
                    }
                    Ok(Err(err)) => lost(unreadable(gateway, &err)),
                    Err(_) => lost("The tool server stopped before it answered".into()),
                },
                () = tokio::time::sleep(timeout) => {
                    let _ = handle.cancel(Some("no answer in time".into())).await;
                    lost(format!("No answer from the tool in {} seconds", timeout.as_secs()))
                }
                () = stopped => {
                    let _ = handle.cancel(Some("the agent stopped waiting".into())).await;
                    lost("The agent stopped waiting".into())
                }
            }
        }
    };
    Answer { said, error, ms: started.elapsed().as_millis() as u64 }
}
fn unreadable(gateway: &Gateway, err: &ServiceError) -> String {
    match err {
        ServiceError::TransportClosed => "The tool server stopped before it answered".into(),
        err => {
            let why = js::head(&gateway.hide(&err.to_string()), 150);
            format!("The tool server gave no answer that we can read ({why})")
        }
    }
}
fn answered(
    gateway: &Gateway,
    result: CallToolResult,
) -> (Result<CallToolResult, ErrorData>, Option<String>) {
    let clean = serde_json::to_value(&result).map(|it| gateway.scrub(it)).and_then(serde_json::from_value);
    let Ok(result): Result<CallToolResult, _> = clean else {
        let said = "The tool ran, but its answer cannot be shown.".to_owned();
        return (Ok(text(said.clone(), true)), Some(said));
    };
    let failed = result.is_error == Some(true);
    (Ok(result), failed.then(|| "The tool says that it failed".into()))
}
