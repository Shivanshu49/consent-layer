"""A fake `consent-layer guard`, the same one as in the tests of the Python SDK."""

import json
import os
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from consent_layer import Consent

HERE = Path(__file__).parent
FAKE = HERE.parents[1] / "sdk-python/tests/fake.py"
# Nothing in a test goes to a server of a framework.
os.environ.update(
    CREWAI_DISABLE_TELEMETRY="true",
    CREWAI_TRACING_ENABLED="false",
    OTEL_SDK_DISABLED="true",
)

RUN = {"decision": "run"}
WAIT = {"decision": "wait", "reason": "Not run. Check action 01A.", "id": "01A"}
DENY = {"decision": "deny", "reason": "Consent Layer blocked this call.", "id": "01A"}
MAIL = {"to": "ada@example.com", "subject": "Invoice 7"}


class Fake:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.command = [sys.executable, str(FAKE), str(folder)]
        self.consent = Consent("invoices", wait=0, command=self.command)
        self.answer(RUN)

    def answer(self, *answers: object) -> None:
        (self.folder / "answers").write_text(json.dumps(answers))

    def events(self) -> list[dict[str, Any]]:
        """All since the last time."""
        file = self.folder / "events"
        lines = file.read_text().splitlines() if file.exists() else []
        file.unlink(missing_ok=True)
        return [json.loads(line) for line in lines]

    def calls(self) -> list[tuple[str, Any]]:
        """What it asked, and how each call ended."""
        found: list[tuple[str, Any]] = []
        for event in self.events():
            if event["event"] == "call":
                found.append((event["action"], event["params"]))
            elif event["event"] == "result":
                found.append((event["action"], event["ok"]))
        return found


@pytest.fixture
def fake(tmp_path: Path) -> Fake:
    return Fake(tmp_path)


@pytest.fixture
def check_example(
    fake: Fake, capfd: pytest.CaptureFixture[str]
) -> Callable[[Callable[[Consent], str]], None]:
    """The example sends its email only if Consent Layer says so, and tells the model if not."""

    def check(run: Callable[[Consent], str]) -> None:
        asked = ("gmail.send_message", MAIL)
        for answer, text in (
            (WAIT, WAIT["reason"]),
            (DENY, DENY["reason"]),
            ("no JSON", "Consent Layer gave no answer. Nothing ran."),
        ):
            fake.answer(answer)
            assert text in run(fake.consent)
            assert "Sent to" not in capfd.readouterr().out
            first, *calls = fake.events()
            assert first["event"] == "user_turn"
            assert [(it["action"], it["params"]) for it in calls] == [asked]
        fake.answer(RUN)
        assert "The tool said: sent" in run(fake.consent)
        assert capfd.readouterr().out.count("Sent to ada@example.com: Invoice 7") == 1
        assert fake.calls() == [asked, ("gmail.send_message", True)]

    return check
