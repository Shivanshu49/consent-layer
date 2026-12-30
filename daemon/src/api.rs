//! Talks to the Consent Layer API (packages/gateway/src/api-client.ts and packages/core/src/reply.ts).
use crate::decide::Decision;
use crate::js::{self, Object};
use crate::keys;
use crate::manifest::OwnManifests;
use crate::policy::Policy;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    // It asks the system, and needs no file for that.
    getrandom::fill(&mut bytes).expect("the system has no random numbers");
    bytes
}
/// Milliseconds since 1970.
pub fn now() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |it| it.as_millis() as u64)
}
pub fn ulid() -> String {
    const DIGITS: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut bits = u128::from(now()) << 80 | u128::from_be_bytes(random()) >> 48;
    let mut out = [0; 26];
    for digit in out.iter_mut().rev() {
        *digit = DIGITS[(bits & 31) as usize];
        bits >>= 5;
    }
    out.iter().map(|it| char::from(*it)).collect()
}
pub fn is_ulid(text: &str) -> bool {
    text.len() == 26
        && matches!(text.as_bytes()[0], b'0'..=b'7')
        && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'Z') && !b"ILOU".contains(&b))
}

#[derive(Clone, Debug, PartialEq)]
pub enum ApiError {
    /// No answer that we can take: the API counts as down.
    Down(String),
    /// It said no: a bad request, or something that it does not do now.
    No(u16, String),
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let (Self::Down(text) | Self::No(_, text)) = self;
        f.write_str(text)
    }
}

#[derive(Deserialize)]
pub struct Proposed {
    pub id: String,
    #[serde(flatten)]
    pub decision: Decision,
    pub status: String,
    /// An identical call waits already: this is that one.
    pub duplicate: bool,
    pub kill_switch: bool,
    pub execute_at: Option<String>,
}
#[derive(Clone, Deserialize)]
pub struct Claimed {
    pub id: String,
    pub server: String,
    pub tool: String,
    pub params: Object,
    pub idempotency_key: String,
    pub via: String,
}
#[derive(Deserialize)]
pub struct Due {
    pub kill_switch: bool,
    pub actions: Vec<Claimed>,
    #[serde(default)]
    pub reverts: Vec<Value>,
    pub lease_ms: Option<u64>,
}
/// The rules in force, as the user confirmed them.
#[derive(Clone, Deserialize)]
pub struct Effective {
    pub policies: Vec<Policy>,
    pub confirmed_revision: Option<String>,
    pub pending_revisions: Vec<String>,
    #[serde(flatten)]
    pub own: OwnManifests,
    /// Kinds of calls that need no question.
    #[serde(default)]
    pub trusted: Vec<String>,
}
#[derive(Deserialize)]
pub struct Reviewed {
    pub review: Option<String>,
    pub held: Vec<String>,
}

const TIMEOUT: Duration = Duration::from_secs(5);
/// It scans every definition.
const LONG_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REPLY: u64 = 64 << 20;
/// So many of an agent's requests at once. Each one is an open file, and a system can allow few.
const AT_ONCE: usize = 64;

pub struct Api {
    host: String,
    port: u16,
    /// Before each path, usually nothing.
    base: String,
    secret: Vec<u8>,
    reply_key: Vec<u8>,
    free: Semaphore,
}
impl Api {
    pub fn new(url: &str, secret: Vec<u8>) -> Result<Self, String> {
        let url = url::Url::parse(url).map_err(|_| "api_url: not an address")?;
        let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
        if url.scheme() != "http" || !["127.0.0.1", "localhost", "::1"].contains(&host) {
            return Err(
                "api_url: this program talks to an API on this computer only (http://127.0.0.1:<port>)"
                    .into(),
            );
        }
        Ok(Self {
            host: host.into(),
            port: url.port().unwrap_or(80),
            base: url.path().trim_end_matches('/').into(),
            reply_key: keys::derived(&secret, "reply/v1"),
            secret,
            free: Semaphore::new(AT_ONCE),
        })
    }

    /// One request on a connection of its own. HTTP/1.0: the answer ends where the connection does.
    async fn exchange(&self, head: String, body: &[u8]) -> std::io::Result<Vec<u8>> {
        let mut stream = TcpStream::connect((self.host.as_str(), self.port)).await?;
        stream.set_nodelay(true)?;
        stream.write_all(&[head.as_bytes(), body].concat()).await?;
        let mut reply = Vec::new();
        stream.take(MAX_REPLY).read_to_end(&mut reply).await?;
        Ok(reply)
    }

    /// For what an agent asks: one of a few at once. Its time does not count while it waits here.
    /// Nothing else waits: an approved action, the kill switch or a report must never wait for an agent.
    async fn queued(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value, ApiError> {
        let _one = self.free.acquire().await;
        self.send(method, path, body, timeout).await
    }
    /// Takes only an answer with the proof that our API gave it to this very request.
    async fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value, ApiError> {
        let down = |why: &str| ApiError::Down(format!("{method} {path}: {why}"));
        let path = format!("{}{path}", self.base);
        let nonce = js::base64url(&random::<16>());
        let body = body.map(js::json).unwrap_or_default();
        let kind = if body.is_empty() { "" } else { "content-type: application/json\r\n" };
        let head = format!(
            "{method} {path} HTTP/1.0\r\nhost: {}:{}\r\nauthorization: Bearer {}\r\nx-consent-nonce: {nonce}\r\n{kind}content-length: {}\r\nconnection: close\r\n\r\n",
            if self.host == "::1" { "[::1]" } else { &self.host },
            self.port,
            keys::service_token(&self.secret, now()),
            body.len(),
        );
        let reply = tokio::time::timeout(timeout, self.exchange(head, body.as_bytes()))
            .await
            .map_err(|_| down("no answer in time"))?
            .map_err(|err| down(&err.to_string()))?;
        let (status, proof, reply) = parse(&reply).ok_or_else(|| down("not an answer in HTTP"))?;
        let hash = |bytes: &[u8]| Value::from(js::hex(Sha256::digest(bytes)));
        let proves = |body: Value| {
            let said = json!({
                "nonce": nonce, "method": method, "path": path, "body": body, "status": status, "reply": hash(reply),
            });
            keys::is_hmac(&self.reply_key, js::canonical(&said).as_bytes(), &js::from_base64(proof))
        };
        let sent = if body.is_empty() { Value::Null } else { hash(body.as_bytes()) };
        // It refuses a body that is too large before it reads it.
        if !proves(sent) && !(status >= 400 && proves(Value::Null)) {
            return Err(down(
                "the answer does not come from your Consent Layer API. If you updated it or changed service.key, restart it. If not, find out which program uses its port.",
            ));
        }
        let json: Value = serde_json::from_slice(reply).unwrap_or_default();
        match status {
            200..300 => Ok(js::parsed(json)),
            300..500 => {
                let why = js::head(json["message"].as_str().unwrap_or_default(), 200);
                Err(ApiError::No(status, format!("{method} {path}: HTTP {status} {why}").trim_end().into()))
            }
            _ => Err(down(&format!("HTTP {status}"))),
        }
    }
    /// An answer that we cannot read is no answer.
    async fn ask<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<T, ApiError> {
        read(method, path, self.send(method, path, body, timeout).await?)
    }
    pub async fn post(&self, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
        self.send("POST", path, body, TIMEOUT).await
    }

    pub async fn propose(&self, proposal: &Value) -> Result<Proposed, ApiError> {
        let (method, path) = ("POST", "/actions");
        read(method, path, self.queued(method, path, Some(proposal), TIMEOUT).await?)
    }
    pub async fn claim(&self, request: &Value, wait: Duration) -> Result<Due, ApiError> {
        self.ask("POST", "/executions/claim", Some(request), wait + TIMEOUT).await
    }
    pub async fn kill_switch(&self) -> Result<bool, ApiError> {
        let said = self.send("GET", "/kill-switch", None, TIMEOUT).await?;
        said["kill_switch"]
            .as_bool()
            .ok_or_else(|| ApiError::Down("GET /kill-switch: unexpected response".into()))
    }
    /// How an action that this gateway proposed stands, in one word.
    pub async fn action_status(&self, id: &str, gateway: &str) -> Result<&'static str, ApiError> {
        let path = format!("/actions/{id}/status?gateway_id={gateway}");
        let said = self.queued("GET", &path, None, TIMEOUT).await?;
        ["waiting", "done", "failed", "denied", "cancelled", "expired"]
            .into_iter()
            .find(|it| said["status"] == **it)
            .ok_or_else(|| ApiError::Down(format!("GET {path}: unexpected response")))
    }
    pub async fn effective(&self) -> Result<Effective, ApiError> {
        self.ask("GET", "/policies/effective", None, TIMEOUT).await
    }
    pub async fn upload_tools(&self, upload: &Value) -> Result<Reviewed, ApiError> {
        self.ask("POST", "/tools/definitions", Some(upload), LONG_TIMEOUT).await
    }
}

fn read<T: DeserializeOwned>(method: &str, path: &str, said: Value) -> Result<T, ApiError> {
    serde_json::from_value(said).map_err(|_| ApiError::Down(format!("{method} {path}: unexpected response")))
}

/// The status, the proof and the body.
fn parse(reply: &[u8]) -> Option<(u16, &str, &[u8])> {
    let end = reply.windows(4).position(|it| it == b"\r\n\r\n")?;
    let mut lines = std::str::from_utf8(&reply[..end]).ok()?.split("\r\n");
    let mut first = lines.next()?.split(' ');
    first.next().filter(|it| it.starts_with("HTTP/1."))?;
    let status = first.next()?.parse().ok()?;
    let proof = lines
        .filter_map(|it| it.split_once(':'))
        .find(|it| it.0.eq_ignore_ascii_case("x-consent-reply"))
        .map_or("", |it| it.1.trim());
    Some((status, proof, &reply[end + 4..]))
}
