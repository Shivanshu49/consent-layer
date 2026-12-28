"""A fake `consent-layer guard`: writes down each event, and gives the next answer of a list."""

import json
import os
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
    # Another call can read it at the same time, so it is never half there.
    new = folder / f"answers.{os.getpid()}"
    new.write_text(json.dumps(rest or [first]))
    new.replace(answers)
    print(first if isinstance(first, str) else json.dumps(first))
elif (folder / "deaf").exists():
    sys.exit(1)
else:
    print('{"ok":true}')
