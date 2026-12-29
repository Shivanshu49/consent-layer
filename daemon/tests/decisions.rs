//! The decision tables of the TypeScript tests, exported as JSON (`pnpm --filter
//! @consent-layer/core export:decisions`). `pnpm test:conformance` asks many more questions live.
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[test]
fn every_decision_is_the_same_as_in_typescript() {
    let table = include_str!("decisions.jsonl");
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_consent-layer-daemon"))
        .arg("conformance")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = daemon.stdin.take().unwrap();
    let mut answers = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let mut different = vec![];
    for line in table.lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        writeln!(stdin, "{}", json!({ "fn": case["fn"], "args": case["args"] })).unwrap();
        let mut said: Value = serde_json::from_str(&answers.next().unwrap().unwrap()).unwrap();
        let mut expected = case["answer"].clone();
        // The text of an error comes from the language.
        if expected["rule_id"] == "fail_closed" && said["rule_id"] == "fail_closed" {
            said["reason"] = Value::Null;
            expected["reason"] = Value::Null;
        }
        if said != expected {
            different.push(format!("{line}\n  daemon: {said}"));
        }
    }
    drop(stdin);
    daemon.wait().unwrap();
    assert!(table.lines().count() > 1000);
    assert!(
        different.is_empty(),
        "{} differ:\n{}",
        different.len(),
        different[..different.len().min(5)].join("\n")
    );
}
