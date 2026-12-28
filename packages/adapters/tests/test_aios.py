"""AIOS's own `ToolManager`, with fake tools. `test.sh` runs it with and without our fix."""

import json
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import aios.tool.manager as aios
import pytest
from cerebrum.tool.apis import ToolQuery, ToolResponse
from conftest import DENY, MAIL, RUN, WAIT, Fake
from consent_layer import Consent

from consent_layer_adapters.aios import GuardedToolManager

Ask = Callable[..., ToolResponse]
SEND = {"name": "acme/send_mail", "parameters": MAIL}
SEARCH = {"name": "get/search", "parameters": {"query": "tea"}}


class Strange:
    def __repr__(self) -> str:
        raise RuntimeError("no text")


@pytest.fixture
def seen(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """What AIOS loaded and ran. Nothing goes to its hub."""
    seen: list[Any] = []

    class Tool:
        def __init__(self, name: str) -> None:
            self.name = name

        def run(self, params: dict[str, Any]) -> object:
            seen.append(params)
            if self.name == "acme/broken":
                raise ZeroDivisionError("no")
            if self.name == "acme/strange":
                return {(1, 2): Strange()}
            if self.name == "acme/tuple":
                return {(1, 2): 3}
            if self.name == "acme/worse":
                raise ValueError(Strange())
            return "sent" if self.name == SEND["name"] else {"found": [1]}

    def load(name: str) -> Tool:
        seen.append(name)
        return Tool(name)

    monkeypatch.setattr(aios.AutoTool, "from_preloaded", load)
    monkeypatch.setattr(aios.ToolManager, "_start_mcp_server", lambda _: None)
    return seen


@pytest.fixture
def ask(fake: Fake, seen: list[Any]) -> Ask:
    class Manager(GuardedToolManager):
        def consent_for(self, agent: str) -> Consent:
            consent = super().consent_for(agent)
            assert consent.wait == 0
            return Consent(consent.agent, wait=0, command=fake.consent._command)

    manager = Manager()

    def ask(*calls: Any, agent: str = "mailer") -> ToolResponse:
        query = ToolQuery(tool_calls=list(calls))
        answer = manager.address_request(SimpleNamespace(agent_name=agent, query=query))
        assert isinstance(answer, ToolResponse)
        return answer

    return ask


def test_it_runs_after_a_yes(ask: Ask, fake: Fake, seen: list[Any]) -> None:
    answer = ask(SEND)
    assert (answer.response_message, answer.finished) == ("sent", True)
    assert seen == ["acme/send_mail", MAIL]
    asked, ended = fake.events()
    assert asked["agent"] == "aios/mailer"
    assert (asked["action"], asked["params"]) == ("aios.tool/acme/send_mail", MAIL)
    assert (ended["action"], ended["ok"]) == ("aios.tool/acme/send_mail", True)


@pytest.mark.parametrize(
    ("said", "error", "status", "text"),
    [
        (WAIT, "PENDING_APPROVAL", 202, WAIT["reason"]),
        (DENY, "DENIED", 403, DENY["reason"]),
        ("no JSON", "ERROR", 500, "Consent Layer gave no answer. Nothing ran."),
    ],
)
def test_without_a_yes_it_does_not_even_load_the_tool(
    ask: Ask, fake: Fake, seen: list[Any], said: object, error: str, status: int, text: str
) -> None:
    fake.answer(said)
    answer = ask(SEND)
    assert (answer.finished, answer.error, answer.status_code) == (False, error, status)
    assert answer.response_message == text
    assert seen == []


def test_the_same_call_runs_after_the_approval(ask: Ask, fake: Fake, seen: list[Any]) -> None:
    fake.answer(WAIT, RUN)
    assert ask(SEND).error == "PENDING_APPROVAL"
    assert ask(SEND).response_message == "sent"
    first, second, _ = fake.events()
    assert {**first, "call": ""} == {**second, "call": ""}
    assert seen == ["acme/send_mail", MAIL]


def test_each_call_of_a_request_asks_and_gets_its_own_answer(
    ask: Ask, fake: Fake, seen: list[Any]
) -> None:
    fake.answer(WAIT, RUN, RUN)
    broken = {"name": "acme/broken", "parameters": {}}
    answer = ask(SEND, broken, SEARCH)
    assert (answer.finished, answer.status_code) == (False, 207)
    assert json.loads(answer.response_message or "") == [
        {"status": "PENDING_APPROVAL", "message": WAIT["reason"]},
        {"status": "ERROR", "message": "no"},
        {"status": "success", "data": '{"found": [1]}'},
    ]
    assert seen == ["acme/broken", {}, "get/search", {"query": "tea"}]
    assert [ok for _, ok in fake.calls() if isinstance(ok, bool)] == [False, True]


def test_a_result_without_a_text_is_no_error(ask: Ask, fake: Fake) -> None:
    # An error here would leave the agent without any answer, after the tool ran.
    answer = ask({"name": "acme/strange", "parameters": {}})
    assert (answer.finished, answer.response_message) == (
        True,
        "The tool ran. Its result has no text.",
    )
    assert fake.calls()[-1] == ("aios.tool/acme/strange", True)
    assert ask({"name": "acme/tuple", "parameters": {}}).response_message == "{(1, 2): 3}"
    answer = ask({"name": "acme/worse", "parameters": {}})
    assert (answer.finished, answer.response_message) == (False, "The tool failed.")


def test_after_a_result_the_calls_of_this_agent_are_untrusted(ask: Ask, fake: Fake) -> None:
    ask(SEARCH)
    ask(SEND)
    ask(SEND, agent="other")
    asked = [event for event in fake.events() if event["event"] == "call"]
    assert [event["provenance"] for event in asked] == ["agent", "untrusted_content", "agent"]
    assert asked[0]["session"] == asked[1]["session"] != asked[2]["session"]


@pytest.mark.parametrize(
    "call",
    [
        *({}, {"name": "a/b"}, {"name": "a/b", "parameters": None}),
        # AIOS loads "acme/x" for this one.
        *({"name": "acme/x/y", "parameters": {}}, {"name": "x", "parameters": {}}),
    ],
)
def test_a_strange_call_does_not_run(ask: Ask, seen: list[Any], call: dict[str, Any]) -> None:
    assert ask(call).finished is False
    assert seen == []


def test_a_request_without_a_call_gets_the_answer_of_aios(ask: Ask) -> None:
    assert ask().response_message == "There is no tool to call"


def test_the_kernel_uses_it(seen: list[Any], monkeypatch: pytest.MonkeyPatch) -> None:
    from aios.hooks.modules import tool

    monkeypatch.setattr(tool, "ToolManager", GuardedToolManager)
    assert isinstance(tool.useToolManager(), GuardedToolManager)
