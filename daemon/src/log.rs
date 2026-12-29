//! JSON lines on stderr. Stdout belongs to the MCP client.
use crate::api;
use serde_json::{Value, json};
use std::io::Write;

/// `2026-12-29T10:15:00.000Z`
pub fn iso(ms: u64) -> String {
    let (days, rest) = (ms / 86_400_000, ms % 86_400_000);
    // Civil date from days, by Howard Hinnant: years start in March, eras have 400 of them.
    let z = days + 719_468;
    let (era, doe) = (z / 146_097, z % 146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let year = era * 400 + yoe + u64::from(month <= 2);
    let (hour, minute, second) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z", rest % 1000)
}

pub fn log(level: &str, event: &str, more: Value) {
    let mut line = json!({ "ts": iso(api::now()), "level": level, "event": event });
    if let (Some(line), Value::Object(more)) = (line.as_object_mut(), more) {
        line.extend(more);
    }
    // Nobody reads it any more: that is no reason to stop.
    let _ = writeln!(std::io::stderr(), "{line}");
}

#[test]
fn writes_a_time_as_javascript_does() {
    for (ms, text) in [
        (0, "1970-01-01T00:00:00.000Z"),
        (951_782_400_000, "2000-02-29T00:00:00.000Z"),
        (1_798_529_361_943, "2026-12-29T07:29:21.943Z"),
        (4_102_444_799_999, "2099-12-31T23:59:59.999Z"),
    ] {
        assert_eq!(iso(ms), text);
    }
}
