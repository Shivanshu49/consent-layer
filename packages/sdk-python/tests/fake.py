"""A fake `consent-layer guard`: writes down each event, and gives the next answer of a list."""

import json
import sys
from pathlib import Path

folder = Path(sys.argv[1])
event = json.load(sys.stdin)
with (folder / "events").open("a") as events:
    events.write(json.dumps(event) + "\n")
answers = folder / "answers"
if event["event"] == "call":
    first, *rest = json.loads(answers.read_text())
    # The last answer stays.
    answers.write_text(json.dumps(rest or [first]))
    print(first if isinstance(first, str) else json.dumps(first))
elif (folder / "deaf").exists():
    sys.exit(1)
else:
    print('{"ok":true}')
