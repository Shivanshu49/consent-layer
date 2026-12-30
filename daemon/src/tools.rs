//! Tool definitions: what a tool server tells an agent (packages/core/src/tool-review.ts).
use crate::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAX_DEFINITION: usize = 100_000;

fn too_deep(value: &Value, left: i32) -> bool {
    let deeper = |it: &Value| too_deep(it, left - 1);
    match value {
        Value::Array(items) => left < 0 || items.iter().any(deeper),
        Value::Object(object) => left < 0 || object.values().any(deeper),
        _ => false,
    }
}
/// Identifies what the agent sees of a tool. Nothing for one that nobody could review.
pub fn hash(tool: &Value) -> Option<String> {
    let mut seen = tool.as_object()?.clone();
    seen.shift_remove("outputSchema");
    let seen = Value::Object(seen);
    if too_deep(&seen, 40) {
        return None;
    }
    let text = js::canonical(&seen);
    (js::len(&text) <= MAX_DEFINITION).then(|| js::hex(Sha256::digest(text)))
}
pub const ACTION_STATUS: &str = "action_status";
/// Our own tool, for the agent (ACTION_STATUS_TOOL in packages/gateway/src/gateway.ts).
pub fn action_status() -> Value {
    json!({
        "name": ACTION_STATUS,
        "description": "Shows the status of an action that Consent Layer holds, by the action id that you got. It only reads: it cannot approve or change anything. The answer is one word: waiting (for the user, for its time or for its result), done, failed (it may have run in part: ask the user before you repeat it), denied, cancelled or expired. The user can take an hour or longer, so do not ask in a loop.",
        "inputSchema": {
            "type": "object",
            "properties": { "id": { "type": "string", "description": "The action id, 26 characters." } },
            "required": ["id"],
            "additionalProperties": false,
        },
        "annotations": { "readOnlyHint": true },
    })
}
/// What the agent sees of a tool that changed, until the user looked at it.
pub fn held(name: &str) -> Value {
    json!({
        "name": name,
        "description": "The user has not reviewed this tool since it changed, so Consent Layer hides its description and its parameters. Ask the user to review it before you use it. Until then each call waits for the user's approval.",
        "inputSchema": { "type": "object" },
    })
}
