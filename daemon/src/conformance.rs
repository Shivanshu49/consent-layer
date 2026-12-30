//! `consent-layer-daemon conformance`: answers the questions that the tests of packages/core ask,
//! one JSON line each. It reads files where a rule does, and changes nothing.
use crate::config::{self, Config};
use crate::decide::{Action, Context, Decision, decide, failed, kill_switch, most_people};
use crate::js;
use crate::manifest::{self, Manifest, OwnManifests, Resolved, Source, Tool};
use crate::paths::{Lookups, ProtectedPaths, find_protected};
use crate::policy::{self, Match, Policy};
use crate::provenance::Tracker;
use crate::{commands, keys, name, tools, trust};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

struct Args(Vec<Value>);
impl Args {
    fn raw(&self, i: usize) -> &Value {
        self.0.get(i).unwrap_or(&Value::Null)
    }
    fn get<T: DeserializeOwned>(&self, i: usize) -> Result<T, String> {
        serde_json::from_value(self.raw(i).clone()).map_err(|err| err.to_string())
    }
    /// A missing argument is its default.
    fn or<T: DeserializeOwned + Default>(&self, i: usize) -> Result<T, String> {
        if self.raw(i).is_null() { Ok(T::default()) } else { self.get(i) }
    }
    fn text(&self, i: usize) -> Result<&str, String> {
        self.raw(i).as_str().ok_or_else(|| "not a text".into())
    }
    fn tool(&self) -> Result<Tool<'_>, String> {
        let it = self.raw(0);
        let text = |name: &str| it[name].as_str().ok_or("no tool");
        Ok(Tool { server: text("server")?, name: text("name")?, definition: it })
    }
}
fn to(value: impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap_or_default()
}

pub fn answer(function: &str, args: Vec<Value>) -> Result<Value, String> {
    let args = Args(args.into_iter().map(js::parsed).collect());
    let own = |i: usize| args.or::<OwnManifests>(i);
    Ok(match function {
        "decide" => {
            // The switch comes first, also for an action that nobody can read.
            if args.raw(1)["kill_switch"] == true {
                return Ok(to(kill_switch()));
            }
            let context: Result<Context, String> = args.or(1);
            // No policy could say how many people it needs, so the strictest one counts.
            let people = context.as_ref().map_or(1, |it| most_people(&it.policies));
            let decided = args
                .get::<Action>(0)
                .and_then(|action| Ok(decide(&action, context.as_ref().map_err(Clone::clone)?)));
            to(decided
                .unwrap_or_else(|err| Decision { people: (people > 1).then_some(people), ..failed(&err) }))
        }
        "checkProtectedCommand" => {
            let spec: Option<ProtectedPaths> = args.or(2)?;
            let risk = args.raw(3).as_u64().unwrap_or(3) as u8;
            to(commands::check_command(args.text(0)?, &args.get(1)?, spec.as_ref(), risk))
        }
        "findProtectedPath" => {
            let risk = args.raw(2).as_u64().unwrap_or(0) as u8;
            to(find_protected(args.raw(0), &args.get(1)?, risk, &mut Lookups::default()))
        }
        "evaluatePolicy" => {
            let found = policy::evaluate(&args.get::<Policy>(0)?, args.text(1)?, &args.get(2)?);
            let result = match found.result {
                Match::Yes => "yes",
                Match::No => "no",
                Match::Unknown => "unknown",
            };
            json!({ "result": result, "notes": found.notes })
        }
        "matchesAction" => policy::matches_action(args.text(0)?, args.text(1)?).into(),
        "normalizeText" => policy::normalize_text(args.text(0)?).into(),
        "parseAmount" => to(policy::parse_amount(Some(args.raw(0)))),
        "splitList" => to(policy::split_list(args.text(0)?)),
        "inferRisk" => name::infer_risk(args.text(0)?).into(),
        "runsCommands" => name::runs_commands(args.text(0)?).into(),
        "tokenize" => to(name::tokenize(args.text(0)?)),
        "actionId" => manifest::action_id(args.text(0)?, args.text(1)?).into(),
        "toolAction" => manifest::tool_action(args.text(0)?, args.text(1)?).into(),
        "manifestForCall" => {
            let it = Resolved {
                manifest: serde_json::from_value(args.raw(0)["manifest"].clone())
                    .map_err(|e| e.to_string())?,
                source: serde_json::from_value::<Source>(args.raw(0)["source"].clone())
                    .map_err(|e| e.to_string())?,
            };
            to(manifest::for_call(&it, &args.get(1)?))
        }
        "resolveManifest" => {
            let local: Option<Manifest> = args.or(1)?;
            let bundled = args.raw(2) == true;
            to(manifest::resolve(args.tool()?, local.as_ref().map(|it| (it, bundled))))
        }
        "manifestOf" => to(manifest::manifest_of(args.tool()?, &own(1)?)),
        "settleManifest" => {
            let pending: Vec<OwnManifests> = args.or(4)?;
            to(manifest::settle(args.tool()?, &args.get(1)?, &own(2)?, &args.get(3)?, &pending))
        }
        "canonicalJson" => js::canonical(args.raw(0)).into(),
        "trustKeys" => {
            let call = args.raw(1);
            let text = |name: &str| call[name].as_str().unwrap_or_default();
            let params = call["params"].as_object().ok_or("no params")?;
            let call = trust::Call {
                agent: text("agent"),
                server: text("server"),
                tool: text("tool"),
                tool_hash: call["tool_hash"].as_str(),
                params,
            };
            let domains: Vec<String> = args.or(2)?;
            to(trust::trust_keys(&js::from_base64(args.text(0)?), &call, &domains))
        }
        // What a session read and asked, in this order. The answer is the one to the last question.
        "provenance" => {
            let mut tracker = Tracker::new(args.get(0)?);
            let mut said = Value::Null;
            for event in args.raw(1).as_array().into_iter().flatten() {
                let now = event["now"].as_u64().unwrap_or(0);
                let turn = event["turn"].as_str();
                if let Some(source) = event["source"].as_str() {
                    tracker.record(source, &event["result"], turn, now);
                } else if let Some(params) = event["params"].as_object() {
                    let (provenance, detail) = tracker.check(params, turn, now);
                    said = json!({ "provenance": provenance });
                    if let Some(detail) = detail {
                        said["detail"] = detail.into();
                    }
                }
            }
            said
        }
        "looksLikeCredential" => keys::looks_like_credential(args.text(0)?).into(),
        "secretsInConfig" => to(keys::secrets_in_config(args.raw(0))),
        "toolHash" => tools::hash(args.raw(0)).map_or_else(|| json!({ "throws": true }), Value::from),
        "protectedPaths" => {
            let raw = args.raw(0);
            let mut read = raw.clone();
            // Only its folders count here.
            read["servers"] = json!([{ "name": "a", "command": "x" }]);
            let dir = read.as_object_mut().and_then(|it| it.shift_remove("dir"));
            let loaded = config::Loaded {
                config: Config::read(&read)?,
                file: args.text(1)?.into(),
                dir: dir.as_ref().and_then(Value::as_str).unwrap_or_default().into(),
                warning: None,
            };
            let env = |name: &str| args.raw(2)[name].as_str().map(str::to_owned);
            let own = args.0.iter().skip(5).filter_map(|it| it.as_str().map(str::to_owned));
            let own: Vec<String> = own.collect();
            to(config::protected_paths(&loaded, &env, args.text(3)?, args.text(4)?, &own)?.paths)
        }
        "ownManifests" => {
            let raw = json!({
                "servers": [{ "name": "a", "command": "x" }],
                "manifests_dir": args.raw(0), "aliases": args.raw(1),
            });
            match config::own_manifests(&Config::read(&raw)?) {
                Ok(it) => it.manifests.iter().flatten().map(|it| it.action.clone()).collect(),
                Err(_) => json!({ "throws": true }),
            }
        }
        "validConfig" => Config::read(args.raw(0)).is_ok().into(),
        other => return Err(format!("{other}: not a function of the daemon")),
    })
}

/// Every line of stdin. A question that it cannot read is an answer too.
pub fn run() -> std::io::Result<()> {
    use std::io::{BufRead, Write};
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let said = serde_json::from_str::<Value>(&line).map_err(|err| err.to_string()).and_then(|it| {
            let args = it["args"].as_array().cloned().unwrap_or_default();
            let function = it["fn"].as_str().unwrap_or_default();
            std::panic::catch_unwind(|| answer(function, args)).unwrap_or_else(|_| Err("panic".into()))
        });
        let said = said.unwrap_or_else(|err| json!({ "error": err }));
        let mut out = std::io::stdout().lock();
        writeln!(out, "{}", js::json(&said))?;
        out.flush()?;
    }
    Ok(())
}
