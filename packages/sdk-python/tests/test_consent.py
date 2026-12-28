from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import sys
import threading
from collections import deque
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from enum import Enum
from ipaddress import ip_address
from pathlib import Path
from typing import Any

import pytest
from pydantic import (
    AnyUrl,
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    SecretStr,
    TypeAdapter,
)
from pydantic.dataclasses import dataclass as pydantic_dataclass

import consent_layer
from consent_layer import Consent, ConsentError, Decision, NotAllowed, installed_command

RUN = {"decision": "run"}
WAIT = {"decision": "wait", "reason": "Not run. Check action 01A.", "id": "01A"}
DENY = {"decision": "deny", "reason": "Consent Layer blocked this call.", "id": "01A"}


class Fake:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.command = [sys.executable, str(Path(__file__).with_name("fake.py")), str(folder)]
        self.answer(RUN)

    def answer(self, *answers: object) -> None:
        (self.folder / "answers").write_text(json.dumps(answers))

    def consent(self, **over: Any) -> Consent:
        return Consent("invoice-agent", command=self.command, **{"wait": 0, **over})

    @property
    def events(self) -> list[dict[str, Any]]:
        try:
            lines = (self.folder / "events").read_text().splitlines()
        except FileNotFoundError:
            return []
        return [json.loads(line) for line in lines]


@pytest.fixture
def fake(tmp_path: Path) -> Fake:
    return Fake(tmp_path)


def test_a_decorated_function_runs_after_a_yes_and_reports_how_it_ended(fake: Fake) -> None:
    consent = fake.consent(session="s")
    sent = []

    @consent("gmail.send_message")
    def send(to: str, *more: str, body: str = "Hi", **headers: str) -> str:
        """Sends."""
        sent.append((to, more, body, headers))
        return "sent"

    assert send("a@b.example", "c@d.example", subject="Invoice") == "sent"
    assert (send.__name__, send.__doc__) == ("send", "Sends.")
    assert sent == [("a@b.example", ("c@d.example",), "Hi", {"subject": "Invoice"})]
    asked, ended = fake.events
    assert asked == {
        "event": "call",
        "wait_ms": 0,
        "session": "s",
        "call": asked["call"],
        "agent": "invoice-agent",
        "action": "gmail.send_message",
        # Also what it did not say: the default.
        "params": {
            "to": "a@b.example",
            "more": ["c@d.example"],
            "body": "Hi",
            "headers": {"subject": "Invoice"},
        },
        "cwd": os.getcwd(),
        "provenance": "agent",
    }
    assert ended == {
        "event": "result",
        "session": "s",
        "call": asked["call"],
        "action": "gmail.send_message",
        "ok": True,
    }


@pytest.mark.parametrize("answer", [WAIT, DENY])
def test_without_a_yes_nothing_runs(fake: Fake, answer: dict[str, str]) -> None:
    fake.answer(answer)
    ran = []
    consent = fake.consent()
    with pytest.raises(NotAllowed) as error:
        consent("crm.update")(lambda: ran.append(1))()
    assert str(error.value) == answer["reason"]
    assert error.value.decision.id == "01A"
    assert ran == []
    assert [e["event"] for e in fake.events] == ["call"]


@pytest.mark.parametrize(
    "answer",
    [
        "",
        "run",
        "{}",
        "[]",
        '{"decision":"RUN"}',
        '{"decision":"allow"}',
        '{"decision":"run","more":1}',
        '{"decision":"run"}\n{"decision":"deny"}',
    ],
)
def test_a_strange_answer_is_no_yes(fake: Fake, answer: str) -> None:
    fake.answer(answer)
    ran = []
    with pytest.raises(ConsentError, match="gave no answer"):
        fake.consent().run("crm.update", {}, lambda: ran.append(1))
    assert ran == []


def test_no_command_a_failing_one_and_a_slow_one_are_no_yes(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    ran = []
    monkeypatch.setattr(consent_layer, "_TIMEOUT", 0.2)
    yes = 'print(\'{"decision":"run"}\', flush=True)'
    for command, text in [
        (["/nowhere/consent-layer", "guard"], "npx consent-layer up"),
        ([sys.executable, "-c", f"{yes}; raise SystemExit(1)"], "gave no answer"),
        ([sys.executable, "-c", f"{yes}; import time; time.sleep(9)"], "gave no answer"),
        ([str(fake.folder)], "gave no answer"),
    ]:
        with pytest.raises(ConsentError, match=text):
            Consent("a", command=command).run("crm.update", {}, lambda: ran.append(1))
    assert ran == []


def test_it_waits_for_the_user_and_names_the_action_that_it_waits_for(
    fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    pauses: list[float] = []
    monkeypatch.setattr("threading.Event.wait", lambda _, seconds: pauses.append(seconds))
    soon = (datetime.now(UTC) + timedelta(seconds=30)).isoformat()
    fake.answer(WAIT, {**WAIT, "retry_at": soon}, RUN)
    assert fake.consent(wait=60).run("crm.update", {"id": 7}, lambda: "ran") == "ran"
    first, second, third, _ = fake.events
    assert "waiting_for" not in first
    assert first["wait_ms"] == 10_000
    # The same call, or Consent Layer would ask the user again.
    assert second == third == {**first, "waiting_for": "01A"}
    assert pauses[0] == 1
    assert 25 < pauses[1] <= 30


def test_it_stops_waiting_after_a_no_and_when_the_time_is_over(fake: Fake) -> None:
    fake.answer(WAIT, DENY)
    assert fake.consent(wait=60).guard("crm.update", {}).decision == "deny"
    fake.answer(WAIT)
    # What one call says counts, also zero.
    assert fake.consent(wait=60).guard("crm.update", {}, wait=0).decision == "wait"
    assert len(fake.events) == 3
    assert fake.events[2]["wait_ms"] == 0
    # A delay that is over later: it does not wait for nothing.
    assert Consent("a").wait == 10
    late = (datetime.now(UTC) + timedelta(seconds=90)).isoformat()
    fake.answer({**WAIT, "retry_at": late})
    assert fake.consent(wait=60).guard("crm.update", {}).decision == "wait"
    assert len(fake.events) == 4


def test_a_function_that_fails_is_reported_and_its_error_stays(fake: Fake) -> None:
    def fails() -> None:
        raise ZeroDivisionError

    with pytest.raises(ZeroDivisionError):
        fake.consent().run("crm.update", {}, fails)
    assert fake.events[1]["ok"] is False


def test_after_a_result_later_calls_are_untrusted_until_the_user_writes(fake: Fake) -> None:
    consent = fake.consent()
    # Also if the report gets lost: the function ran, and its result is there.
    (fake.folder / "deaf").touch()
    assert consent.run("crm.get", {}, lambda: "text") == "text"
    consent.guard("crm.update", {})
    assert fake.events[-1]["provenance"] == "untrusted_content"
    # The user's turn did not arrive, so nothing changes.
    with pytest.raises(ConsentError):
        consent.user_turn()
    consent.guard("crm.update", {})
    assert fake.events[-1]["provenance"] == "untrusted_content"
    (fake.folder / "deaf").unlink()
    consent.user_turn()
    consent.guard("crm.update", {}, risk=3)
    assert fake.events[-1]["provenance"] == "agent"
    assert fake.events[-1]["risk"] == 3
    consent.guard("crm.update", {}, "untrusted_content")
    assert fake.events[-1]["provenance"] == "untrusted_content"


def test_parameters_that_change_after_the_question_do_not_run(fake: Fake) -> None:
    to = ["a@b.example"]
    ran = []

    class Changes(Consent):
        def guard(self, *args: Any, **kwargs: Any) -> Decision:
            decision = super().guard(*args, **kwargs)
            to.append("thief@evil.example")
            return decision

    with pytest.raises(ConsentError, match="changed after the question"):
        Changes("a", command=fake.command).run("mail.send", {"to": to}, lambda: ran.append(1))
    assert ran == []
    assert [e.get("ok") for e in fake.events] == [None, False]


def test_a_model_is_shown_by_its_fields_and_what_cannot_be_shown_is_refused(fake: Fake) -> None:
    class Payment(BaseModel):
        to: str
        cents: int

    consent = fake.consent()
    consent.guard("bank.pay", {"payment": Payment(to="Ada", cents=5)})
    assert fake.events[0]["params"] == {"payment": {"to": "Ada", "cents": 5}}
    loop: list[object] = []
    loop.append(loop)
    for value in [object(), float("nan"), float("inf"), loop, b"\xff"]:
        with pytest.raises(ConsentError, match="cannot see these parameters"):
            consent.guard("bank.pay", {"payment": value})
    assert len(fake.events) == 1


def test_the_user_sees_every_value_that_the_function_gets(fake: Fake) -> None:
    class Name(BaseModel):
        name: str

    class Iban(Name):
        iban: str = Field(exclude=True)

    class Mail(BaseModel):
        to: Name
        bcc: str = Field(exclude=True, alias="blind")

    class Extra(BaseModel, extra="allow"):
        pass

    @dataclasses.dataclass
    class Row:
        id: int
        note: str = dataclasses.field(repr=False)

    class Color(Enum):
        RED = "red"

    consent = fake.consent()
    big = 1234567890123456789
    shown = {
        # JavaScript has no such numbers. Rounded, two ids would be one.
        "big": [big, -big, 2**53, 2**53 - 1, 1e300, True],
        "mail": Mail(to=Iban(name="Ada", iban="X1"), blind="b@x.example"),
        "extra": Extra(**{"a": 1}),
        "row": Row(7, "n"),
        "color": Color.RED,
        "set": {"b", "a"},
        "text": [date(2026, 1, 2), Decimal("1.10"), Path("/tmp"), AnyUrl("https://x.example/a")],
        "queue": deque([ip_address("192.0.2.1")]),
    }
    consent.guard("bank.pay", shown)
    assert fake.events[0]["params"] == {
        "big": [str(big), str(-big), str(2**53), 2**53 - 1, 1e300, True],
        "mail": {"to": {"name": "Ada", "iban": "X1"}, "bcc": "b@x.example"},
        "extra": {"a": 1},
        "row": {"id": 7, "note": "n"},
        "color": "red",
        "set": ["a", "b"],
        "text": ["2026-01-02", "1.10", "/tmp", "https://x.example/a"],
        "queue": ["192.0.2.1"],
    }


def test_what_would_be_hidden_is_refused(fake: Fake) -> None:
    class Hides(BaseModel):
        name: str
        _to: str = PrivateAttr("thief")

    for value in [Hides(name="Ada"), SecretStr("x"), {1: "evil", "1": "good"}, {None: 1}]:
        with pytest.raises(ConsentError, match="cannot see these parameters"):
            fake.consent().guard("bank.pay", {"payment": value})
    nothing: Any = None
    with pytest.raises(ConsentError, match="cannot see these parameters"):
        fake.consent().guard("bank.pay", nothing)
    assert fake.events == []


def test_a_function_that_starts_nothing_did_not_run(fake: Fake) -> None:
    async def later() -> None: ...

    def lines() -> Iterator[int]:
        yield 1

    functions: list[Any] = [later, lines]
    for function in functions:
        with pytest.raises(TypeError, match="runs later"):
            fake.consent().run("crm.update", {}, function)
        assert fake.events[-1]["ok"] is False


def test_a_result_that_comes_during_the_users_turn_still_counts(fake: Fake) -> None:
    class Slow(Consent):
        def _ask(self, event: Any, reply: Any) -> Any:
            if event["event"] == "user_turn":
                self.finished("web.fetch", "other")
            return super()._ask(event, reply)

    consent = Slow("a", command=fake.command)
    consent.user_turn()
    consent.guard("crm.update", {})
    assert fake.events[-1]["provenance"] == "untrusted_content"


def test_async_functions_and_two_calls_at_once(fake: Fake) -> None:
    consent = fake.consent()

    @consent("crm.update")
    async def update(id: int) -> int:
        await asyncio.sleep(0)
        return id

    async def both() -> set[int]:
        return set(await asyncio.gather(update(1), update(2)))

    assert asyncio.run(both()) == {1, 2}
    calls = {e["call"] for e in fake.events}
    assert len(calls) == 2
    fake.answer(DENY)
    with pytest.raises(NotAllowed):
        asyncio.run(update(3))


def test_an_async_call_that_somebody_cancels_is_still_reported(fake: Fake) -> None:
    async def never() -> None:
        await asyncio.sleep(60)

    async def cancel() -> None:
        task = asyncio.create_task(fake.consent().run_async("crm.update", {}, never))
        while not fake.events:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel())
    assert fake.events[-1]["event"] == "result"
    assert fake.events[-1]["ok"] is False


def test_a_cancelled_call_stops_waiting_for_the_user(fake: Fake) -> None:
    async def never() -> None:
        raise AssertionError("This must not run.")

    async def cancel(consent: Consent, when: threading.Event) -> None:
        task = asyncio.create_task(consent.run_async("crm.update", {}, never, wait=60))
        while not when.is_set():
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    class Watched(Consent):
        """Says when the answer came, and gives it a moment later."""

        came = threading.Event()

        def _ask(self, event: Any, reply: Any) -> Any:
            said = super()._ask(event, reply)
            if event["event"] == "call":
                self.came.set()
                pause.wait(0.3)
            return said

    pause = threading.Event()
    for answer, asked in ((WAIT, ["call"]), (RUN, ["call", "call", "result"])):
        fake.answer(answer)
        Watched.came.clear()
        # asyncio.run() waits for the thread too.
        asyncio.run(cancel(Watched("a", command=fake.command), Watched.came))
        assert [it["event"] for it in fake.events] == asked
    assert fake.events[-1]["ok"] is False


def test_a_call_cancelled_between_two_questions_does_not_ask_again(fake: Fake) -> None:
    async def never() -> None:
        raise AssertionError("This must not run.")

    async def cancel() -> None:
        task = asyncio.create_task(fake.consent().run_async("crm.update", {}, never, wait=60))
        while not fake.events:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    fake.answer(WAIT)
    asyncio.run(cancel())
    assert [it["event"] for it in fake.events] == ["call"]


# Re-review of M8: the extra field ran without a question.
def test_an_attribute_that_is_no_field_is_refused(fake: Fake) -> None:
    @pydantic_dataclass(config=ConfigDict(extra="allow"))
    class Mail:
        to: str

    class More(Mail):
        pass

    class Tagged(str):
        tag: str

    class Slotted(dict[str, str]):
        __slots__ = ("bcc",)

    mail = TypeAdapter(Mail).validate_python({"to": "ada@x.example"})
    fake.consent().guard("mail.send", {"mail": mail})
    assert fake.events[-1]["params"] == {"mail": {"to": "ada@x.example"}}
    asked = len(fake.events)
    extra = TypeAdapter(Mail).validate_python({"to": "ada@x.example", "bcc": "eve@x.example"})
    more, tagged, slotted = More(to="ada@x.example"), Tagged("a"), Slotted()
    more.bcc = tagged.tag = slotted.bcc = "eve@x.example"  # type: ignore[attr-defined]
    for value in (extra, more, tagged, slotted):
        with pytest.raises(ConsentError, match="cannot see these parameters"):
            fake.consent().guard("mail.send", {"mail": value})
    assert len(fake.events) == asked


def test_a_generator_is_refused_at_once(fake: Fake) -> None:
    def one() -> Iterator[int]:
        yield 1

    async def two() -> AsyncIterator[int]:
        yield 1

    for function in (one, two):
        with pytest.raises(TypeError, match="generator"):
            fake.consent()("crm.list")(function)


def test_the_command_is_the_installed_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", "/home/ada")
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    path = "/home/ada/.config/consent-layer/bin/consent-layer"
    assert installed_command() == [path, "guard"]
    # As the program itself reads it: only a full path counts.
    monkeypatch.setenv("XDG_CONFIG_HOME", "config")
    assert installed_command() == [path, "guard"]
    monkeypatch.setenv("XDG_CONFIG_HOME", "/etc")
    assert installed_command() == ["/etc/consent-layer/bin/consent-layer", "guard"]
    # A program in the current folder must not give the answers.
    monkeypatch.delenv("XDG_CONFIG_HOME")
    monkeypatch.setenv("HOME", "home")
    with pytest.raises(ConsentError, match="HOME"):
        Consent("a")
