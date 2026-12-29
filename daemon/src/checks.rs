//! Rules 1b and 1c for one call, with a time limit (packages/core/src/protected-checks.ts).
use crate::commands::check_command;
use crate::js::{self, Object};
use crate::paths::{Hit, Lookups, ProtectedPaths, find_protected};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::Cell;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CommandCheck {
    /// The call reaches Consent Layer itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit: Option<CommandHit>,
    /// What the user has to look at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<Vec<String>>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommandHit {
    pub param: String,
    pub what: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Checks {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<Hit>,
    #[serde(default)]
    pub command: CommandCheck,
    /// Why they did not end. Then nothing here says anything about the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfinished: Option<String>,
}

pub fn run_checks(
    action: &str,
    params: &Object,
    paths: Option<&ProtectedPaths>,
    risk: u8,
    paths_done: &mut dyn FnMut(),
) -> Checks {
    let value = Value::Object(params.clone());
    let path = paths.and_then(|spec| find_protected(&value, spec, risk, &mut Lookups::default()));
    if path.as_ref().is_some_and(|it| !it.review) {
        return Checks { path, ..Checks::default() };
    }
    paths_done();
    let mut command = check_command(action, params, paths, risk);
    if let Some(path) = path
        && command.hit.is_none()
    {
        let note = format!(
            "couldn't check every path in \"{}\" ({}), needs your review",
            js::head(&path.param, 64),
            path.unchecked.unwrap_or_default()
        );
        command.review.get_or_insert_default().insert(0, note);
    }
    Checks { command, ..Checks::default() }
}

/// Closed for reads whose paths nobody checked, and a question for everything else.
fn unfinished(risk: u8, paths_done: bool, why: &str) -> Checks {
    let mut checks = Checks { unfinished: Some(why.into()), ..Checks::default() };
    if risk == 0 && !paths_done {
        checks.path = Some(Hit {
            param: String::new(),
            what: String::new(),
            unchecked: Some(why.into()),
            review: false,
        });
    } else {
        checks.command.review = Some(vec![format!("{why}, needs your review")]);
    }
    checks
}

pub const BUDGET: Duration = Duration::from_millis(50);
const WAIT: Duration = Duration::from_millis(100);
const MAX_WAITING: usize = 32;
static SLOTS: Semaphore = Semaphore::const_new(3);
static WAITING: AtomicUsize = AtomicUsize::new(0);

thread_local!(static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) });
struct TooSlow;
/// Every loop of the two rules that a call can make long goes through here. A thread cannot be
/// stopped from outside, so it stops itself.
pub fn tick() {
    if DEADLINE.get().is_some_and(|end| Instant::now() > end) {
        std::panic::resume_unwind(Box::new(TooSlow));
    }
}

/// The checks beside the other work. It never fails: what does not end in time says so.
pub async fn checks_for(action: String, params: Arc<Object>, paths: Arc<ProtectedPaths>, risk: u8) -> Checks {
    const BUSY: &str = "checks are busy";
    struct Waiting;
    impl Drop for Waiting {
        fn drop(&mut self) {
            WAITING.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let before = WAITING.fetch_add(1, Ordering::SeqCst);
    let waiting = Waiting;
    if before >= MAX_WAITING {
        return unfinished(risk, false, BUSY);
    }
    let Ok(Ok(slot)) = tokio::time::timeout(WAIT, SLOTS.acquire()).await else {
        return unfinished(risk, false, BUSY);
    };
    drop(waiting);
    let paths_done = Arc::new(AtomicBool::new(false));
    let done = paths_done.clone();
    let work = tokio::task::spawn_blocking(move || {
        // Kept until it ends: a thread that hangs in the file system takes its place with it.
        let _slot = slot;
        DEADLINE.set(Some(Instant::now() + BUDGET));
        let checks = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_checks(&action, &params, Some(&paths), risk, &mut || done.store(true, Ordering::SeqCst))
        }));
        DEADLINE.set(None);
        checks.map_err(|why| why.is::<TooSlow>())
    });
    const SLOW: &str = "check took too long";
    let why = match tokio::time::timeout(BUDGET, work).await {
        Ok(Ok(Ok(checks))) => return checks,
        Ok(Ok(Err(true))) | Err(_) => SLOW,
        _ => "check failed",
    };
    unfinished(risk, paths_done.load(Ordering::SeqCst), why)
}
