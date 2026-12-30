//! The decision for one call (packages/core/src/decide.ts). The API decides; a gateway asks the
//! same questions about its own rules, before a call and again before one runs that waited.
use crate::checks::{Checks, run_checks};
use crate::js::{self, Notes, Object};
use crate::manifest::{DEFAULT_UNDO_WINDOW_SEC, Manifest, Source};
use crate::name::runs_commands;
use crate::paths::ProtectedPaths;
use crate::policy::{
    Effect, Limit, Match, Policy, evaluate, matches_action, needs_review, parse_amount, values_of,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provenance {
    User,
    Agent,
    UntrustedContent,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Kind {
    Allow,
    Delay,
    Ask,
    Deny,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Decision {
    pub decision: Kind,
    pub rule_id: String,
    pub reason: String,
    /// ASK: how many different people must approve. Without it, one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people: Option<u8>,
}
fn decision(decision: Kind, rule_id: impl Into<String>, reason: impl Into<String>) -> Decision {
    Decision { decision, rule_id: rule_id.into(), reason: reason.into(), people: None }
}

#[derive(Deserialize)]
pub struct Action {
    pub manifest: Manifest,
    #[serde(default = "local")]
    pub manifest_source: Source,
    #[serde(default)]
    pub also_named: Vec<String>,
    pub exact_name: Option<String>,
    pub params: Object,
    pub provenance: Provenance,
    pub provenance_detail: Option<String>,
}
fn local() -> Source {
    Source::Local
}
#[derive(Deserialize)]
pub struct Counted {
    pub action: String,
    pub own_name: Option<String>,
    pub at: f64,
    pub params: Object,
}
#[derive(Clone, Deserialize)]
pub struct Trusted {
    pub rule: String,
    pub reason: String,
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Context {
    pub kill_switch: bool,
    pub protected_paths: Option<ProtectedPaths>,
    pub policies: Vec<Policy>,
    pub limits: Vec<Limit>,
    pub history: Vec<Counted>,
    pub now: f64,
    pub checks: Option<Checks>,
    pub trusted: Option<Trusted>,
}

const READ_FROM: &str =
    "may have been prompted by content the agent read (an email, web page or file), not by you";

impl Action {
    /// What rules 1b and 1c look at.
    pub fn check_name(&self) -> &str {
        self.also_named.iter().find(|name| runs_commands(name)).unwrap_or(&self.manifest.action)
    }
}

pub fn kill_switch() -> Decision {
    decision(Kind::Deny, "kill_switch", "The kill switch is on: every agent action is paused.")
}
pub fn decide(action: &Action, context: &Context) -> Decision {
    if context.kill_switch {
        return kill_switch();
    }
    match &context.checks {
        Some(checks) => with_ask_policies(judge(action, context, checks), action, context),
        None => {
            let paths = context.protected_paths.as_ref();
            let checks =
                run_checks(action.check_name(), &action.params, paths, action.manifest.risk, &mut || {});
            with_ask_policies(judge(action, context, &checks), action, context)
        }
    }
}

/// The highest number of people that any policy asks for.
pub fn most_people<'a>(policies: impl IntoIterator<Item = &'a Policy>) -> u8 {
    policies.into_iter().map(Policy::people).max().unwrap_or(1)
}

/// An `ask` policy only makes a decision stricter. One that cannot be read counts as a match.
fn with_ask_policies(decided: Decision, action: &Action, context: &Context) -> Decision {
    if decided.decision == Kind::Deny {
        return decided;
    }
    let names = || std::iter::once(&action.manifest.action).chain(&action.also_named);
    let asking: Vec<&Policy> = context
        .policies
        .iter()
        .filter(|it| it.effect == Effect::Ask)
        .filter(|it| names().any(|name| evaluate(it, name, &action.params).result != Match::No))
        .collect();
    let people = most_people(asking.iter().copied());
    let Some(policy) = asking.iter().find(|it| it.people() == people) else {
        return decided;
    };
    let count = format!("{people} people must approve it.");
    let many = (people > 1).then_some(people);
    if decided.decision == Kind::Ask {
        return match many {
            None => decided,
            Some(_) => Decision {
                reason: format!("{} Your policy \"{}\" says that {count}", decided.reason, policy.id),
                people: many,
                ..decided
            },
        };
    }
    let reason =
        policy.reason.clone().unwrap_or(format!("Your policy \"{}\" asks about every such call.", policy.id));
    Decision {
        decision: Kind::Ask,
        rule_id: format!("policy:{}", policy.id),
        reason: if many.is_some() { format!("{reason} {count}") } else { reason },
        people: many,
    }
}

/// Fail closed: ASK, for whatever went wrong.
pub fn failed(detail: &str) -> Decision {
    let detail = js::head(detail, 200);
    decision(
        Kind::Ask,
        "fail_closed",
        format!("Consent Layer could not check this action safely ({detail}), so it needs your approval."),
    )
}

fn judge(action: &Action, context: &Context, checks: &Checks) -> Decision {
    let Action { manifest, params, provenance, .. } = action;
    let risk = manifest.risk;
    let names: Vec<&String> = std::iter::once(&manifest.action).chain(&action.also_named).collect();
    if let Some(hit) = &checks.path {
        let param = js::head(&hit.param, 64);
        let reason = match &hit.unchecked {
            None => {
                format!("Blocked: \"{param}\" points at {}, which agents may not read or change.", hit.what)
            }
            Some(why) if param.is_empty() => {
                format!("Blocked: couldn't check every path ({why}), so it does not run.")
            }
            Some(why) => {
                format!("Blocked: couldn't check every path in \"{param}\" ({why}), so it does not run.")
            }
        };
        return decision(Kind::Deny, "protected_path", reason);
    }
    if let Some(hit) = &checks.command.hit {
        let param = js::head(&hit.param, 64);
        let reason = format!("Blocked: \"{param}\" {}; agents may not do that through a tool.", hit.what);
        return decision(Kind::Deny, "protected_command", reason);
    }
    let from_content = match &action.provenance_detail {
        Some(detail) if !detail.is_empty() => format!("{READ_FROM}: {detail}"),
        _ => READ_FROM.to_owned(),
    };
    // Values that a rule could not read. They never decide on their own.
    let mut review = checks.command.review.clone().unwrap_or_default();
    if let Some(large) = too_large(params) {
        review.push(format!("too large to review ({large}): you can only deny it"));
    }

    for policy in context.policies.iter().filter(|it| it.effect == Effect::Deny) {
        for name in &names {
            let found = evaluate(policy, name, params);
            if found.result == Match::Yes {
                let reason =
                    policy.reason.clone().unwrap_or(format!("Blocked by your policy \"{}\".", policy.id));
                return decision(Kind::Deny, format!("policy:{}", policy.id), reason);
            }
            review.extend(found.notes);
        }
    }

    for limit in &context.limits {
        if !names.iter().any(|name| matches_action(&limit.action, name)) {
            continue;
        }
        let history = context.history.iter().filter(|it| {
            [&it.action, it.own_name.as_ref().unwrap_or(&it.action)]
                .iter()
                .any(|name| **name == manifest.action || matches_action(&limit.action, name))
        });
        match check_limit(limit, params, history, context.now) {
            Limited::Exceeded(reason) => return decision(Kind::Deny, format!("limit:{}", limit.id), reason),
            Limited::Review(note) => review.push(note),
            Limited::No => {}
        }
    }

    if *provenance == Provenance::UntrustedContent && risk >= 2 {
        return if !review.is_empty() {
            let notes = joined(review);
            let reason = format!(
                "Blocked: this action {from_content}, and part of it could not be checked. Note: {notes}."
            );
            decision(Kind::Deny, "provenance", reason)
        } else if risk == 3 {
            decision(
                Kind::Deny,
                "provenance",
                format!("Blocked: this high-risk action (risk 3) {from_content}."),
            )
        } else {
            decision(Kind::Ask, "provenance", format!("This action {from_content}."))
        };
    }

    let mut other_name = String::new();
    for policy in context.policies.iter().filter(|it| risk <= 2 && it.effect == Effect::Delay) {
        let found = evaluate(policy, &manifest.action, params);
        let yes = found.result == Match::Yes;
        if yes && action.exact_name.as_ref().is_some_and(|name| !matches_action(&policy.action, name)) {
            other_name = format!(
                " Your policy \"{}\" does not count for it, because the tool's exact name is another one. An alias can say that they are the same.",
                policy.id
            );
            continue;
        }
        if yes && review.is_empty() {
            let seconds = manifest.undo_window_sec.unwrap_or(DEFAULT_UNDO_WINDOW_SEC);
            let reason = policy.reason.clone().unwrap_or(format!(
                "Your policy \"{}\" lets this run after a {seconds}-second undo window.",
                policy.id
            ));
            return decision(Kind::Delay, format!("policy:{}", policy.id), reason);
        }
        review.extend(found.notes);
    }

    if !review.is_empty() {
        let text = joined(review);
        let mut chars = text.chars();
        let first: String = chars.next().into_iter().flat_map(char::to_uppercase).collect();
        return decision(Kind::Ask, "needs_review", format!("{first}{}.", chars.as_str()));
    }

    // Untrusted content never gets here with risk 2. It is said again, because this loosens.
    if let Some(trusted) = &context.trusted
        && risk == 2
        && *provenance != Provenance::UntrustedContent
    {
        let reason = format!("Runs after an undo window: {}.", trusted.reason);
        return decision(Kind::Delay, trusted.rule.clone(), reason);
    }

    let (kind, reason) = match risk {
        0 => (Kind::Allow, "Read-only action (risk 0)."),
        1 => (Kind::Allow, "Draft or local-only action (risk 1)."),
        2 => (Kind::Ask, "This action writes, sends or posts (risk 2)."),
        _ => (Kind::Ask, "This action deletes, pays, shares or changes access (risk 3)."),
    };
    let source = match action.manifest_source {
        Source::Local => "",
        Source::Embedded => " Its risk comes from the server's own, unverified manifest.",
        Source::Inferred => " This tool has no manifest, so its risk was inferred from its name.",
    };
    decision(kind, "risk_tier", format!("{reason}{source}{other_name}"))
}

fn joined(notes: Vec<String>) -> String {
    let mut out = Notes::default();
    notes.into_iter().for_each(|note| out.add(note));
    out.0.join("; ")
}

enum Limited {
    No,
    Exceeded(String),
    Review(String),
}
fn check_limit<'a>(
    limit: &Limit,
    params: &Object,
    history: impl Iterator<Item = &'a Counted>,
    now: f64,
) -> Limited {
    let max = js::as_f64(&limit.max);
    let shown = js::number(max);
    let id = &limit.id;
    if let Some(items) = &limit.items {
        let count: usize = items.iter().map(|name| values_of(params.get(name)).len()).sum();
        return if count as f64 > max {
            let names = items.join(", ");
            Limited::Exceeded(format!(
                "This has {count} values in {names}; your limit \"{id}\" allows {shown} per action."
            ))
        } else {
            Limited::No
        };
    }
    let Some(per) = limit.per else { return Limited::Review(needs_review(id)) };
    let recent: Vec<_> = history.filter(|it| it.at > now - per.ms()).collect();
    let word = per.word();
    if let Some(sum) = &limit.sum {
        let amount = |params: &Object| parse_amount(params.get(sum)).filter(|n| *n >= 0.0);
        let Some(mut total) = amount(params) else { return Limited::Review(needs_review(sum)) };
        for earlier in recent {
            let Some(n) = amount(&earlier.params) else {
                return Limited::Review(format!(
                    "couldn't total {sum} for limit \"{id}\" (an earlier value is unreadable), needs your review"
                ));
            };
            total += n;
        }
        return if total > max {
            let total = js::number(total);
            Limited::Exceeded(format!(
                "This would bring \"{sum}\" to {total} in the last {word}; your limit \"{id}\" is {shown}."
            ))
        } else {
            Limited::No
        };
    }
    if recent.len() as f64 >= max {
        return Limited::Exceeded(format!(
            "{} matching actions in the last {word} already ran or are waiting; your limit \"{id}\" is {shown}.",
            recent.len()
        ));
    }
    Limited::No
}

/// Why the terminal and the phone could not show these params in full (REVIEW_LIMITS in
/// packages/core/src/describe.ts), so that the user can only deny them.
pub fn too_large(params: &Object) -> Option<&'static str> {
    const VALUES: usize = 10_000;
    const CHARS: usize = 1_000_000;
    fn walk(value: &Value, path: usize, depth: usize, seen: &mut (usize, usize)) -> Option<&'static str> {
        const LONG: &str = "more than 1,000,000 characters";
        if depth > 32 {
            return Some("nested more than 32 levels deep");
        }
        if path > CHARS - seen.1 {
            return Some(LONG);
        }
        match value {
            Value::Array(items) if !items.is_empty() || depth == 0 => items
                .iter()
                .enumerate()
                .find_map(|(i, it)| walk(it, path + i.to_string().len() + 2, depth + 1, seen)),
            Value::Object(object) if !object.is_empty() || depth == 0 => object
                .iter()
                .find_map(|(key, it)| walk(it, path + js::len(key) + usize::from(path > 0), depth + 1, seen)),
            leaf => {
                if seen.0 >= VALUES {
                    return Some("more than 10,000 values");
                }
                let text = leaf.as_str().map_or_else(|| js::len(&js::json(leaf)), js::len);
                if seen.1 + path + text > CHARS {
                    return Some(LONG);
                }
                *seen = (seen.0 + 1, seen.1 + path + text);
                None
            }
        }
    }
    // By reference would need a second kind of value, and params are small.
    walk(&Value::Object(params.clone()), 0, 0, &mut (0, 0))
}
