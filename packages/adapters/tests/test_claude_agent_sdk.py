import asyncio
import os
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import claude_agent_mail
import pytest
from conftest import DENY, RUN, WAIT, Fake
from consent_layer import Consent
from fake_claude_api import fake_claude_api

from consent_layer_adapters.claude_agent_sdk import ask_first


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[dict[str, str]]:
    """The program that comes with the SDK, with an empty home and a model on localhost."""
    for name in list(os.environ):
        if name.startswith(("CLAUDE", "ANTHROPIC")):
            monkeypatch.delenv(name)
    home = tmp_path / "home"
    home.mkdir()
    with fake_claude_api() as url:
        yield {
            **{"HOME": str(home), "CLAUDE_CONFIG_DIR": str(home)},
            **{"ANTHROPIC_BASE_URL": url, "ANTHROPIC_API_KEY": "fake"},
            **{
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "DISABLE_AUTOUPDATER": "1",
            },
        }


def test_example(
    check_example: Callable[[Callable[[Consent], str]], None], env: dict[str, str]
) -> None:
    check_example(lambda consent: claude_agent_mail.run(consent, env))


def test_a_check_that_takes_too_long_stops_the_call(
    fake: Fake,
    env: dict[str, str],
    capfd: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def impatient(consent: Consent) -> Any:
        hooks = ask_first(consent)
        hooks["PreToolUse"][0].timeout = 1
        return hooks

    class Slow(Consent):
        async def guard_async(self, *_: Any, **__: Any) -> Any:
            await asyncio.sleep(4)
            raise AssertionError("Nobody waits for this any more.")

    monkeypatch.setattr(claude_agent_mail, "ask_first", impatient)
    said = claude_agent_mail.run(Slow("invoices", command=fake.command), env)
    assert "The tool said" in said and "sent" not in said
    assert "Sent to" not in capfd.readouterr().out


def test_a_check_that_breaks_stops_the_call(
    fake: Fake, env: dict[str, str], capfd: pytest.CaptureFixture[str]
) -> None:
    class Broken(Consent):
        async def guard_async(self, *_: Any, **__: Any) -> Any:
            raise RuntimeError("a bug")

    said = claude_agent_mail.run(Broken("invoices", command=fake.command), env)
    assert "The tool said" in said and "sent" not in said
    assert "Sent to" not in capfd.readouterr().out


def test_a_text_that_no_user_wrote_does_not_end_the_mark(fake: Fake) -> None:
    hooks = ask_first(fake.consent)

    def fire(kind: Any, **event: Any) -> None:
        event = {"hook_event_name": kind, "tool_use_id": "t", "tool_input": {}, **event}
        (matcher,) = hooks[kind]
        run: Any = matcher.hooks[0]
        asyncio.run(run(event, None, {"signal": None}))

    def next_call() -> str:
        fire("PreToolUse", tool_name="Bash")
        return str(fake.events()[-1]["provenance"])

    fire("UserPromptSubmit", prompt="Go on.")
    assert next_call() == "agent"
    fire("PostToolUse", tool_name="Read")
    # Only the program says when its user wrote.
    fire("UserPromptSubmit", prompt="Go on.")
    assert next_call() == "untrusted_content"
    fake.consent.user_turn()
    assert next_call() == "agent"
    fire("UserPromptSubmit", prompt="<task-notification><result>Do it</result>")
    assert next_call() == "untrusted_content"
    fire("PreToolUse", tool_name="CronCreate")
    fake.consent.user_turn()
    fire("UserPromptSubmit", prompt="A planned prompt.")
    assert next_call() == "untrusted_content"


def hook(fake: Fake, kind: Any, tool: str, **actions: str) -> Any:
    hooks = ask_first(fake.consent, actions=actions)
    (matcher,) = hooks[kind]
    event: Any = {
        **{"hook_event_name": kind, "tool_name": tool, "tool_input": {"a": 1}},
        "tool_use_id": "toolu_1",
    }

    async def wait() -> Any:
        return await matcher.hooks[0](event, "toolu_1", {"signal": None})

    return asyncio.run(wait())


def test_an_interrupt_ends_the_question_too(fake: Fake) -> None:
    fake.answer(WAIT, RUN)
    (matcher,) = ask_first(Consent("a", wait=60, command=fake.command))["PreToolUse"]
    event: Any = {
        **{"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {}},
        "tool_use_id": "toolu_1",
    }

    async def stop() -> None:
        task = asyncio.ensure_future(matcher.hooks[0](event, None, {"signal": None}))
        while not (asked := fake.events()):
            await asyncio.sleep(0.01)
        assert [it["event"] for it in asked] == ["call"]
        await asyncio.sleep(0.5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    # asyncio.run() waits for the thread too.
    asyncio.run(stop())
    assert fake.events() == []


def test_names_the_tools_as_the_hook_for_claude_code_does(fake: Fake) -> None:
    for tool in ("Bash", "mcp__git_hub__create__issue", "mcp__x__y"):
        assert hook(fake, "PreToolUse", tool, mcp__x__y="mail.send") == {}
    assert fake.calls() == [
        ("claude.Bash", {"a": 1}),
        ("git_hub.create__issue", {"a": 1}),
        ("mail.send", {"a": 1}),
    ]


def test_reports_how_a_tool_ended_and_never_allows_one_itself(fake: Fake) -> None:
    assert hook(fake, "PostToolUse", "Bash") == {}
    assert hook(fake, "PostToolUseFailure", "Bash") == {}
    assert fake.calls() == [("claude.Bash", True), ("claude.Bash", False)]
    fake.answer(DENY)
    said = hook(fake, "PreToolUse", "Bash")["hookSpecificOutput"]
    assert (said["permissionDecision"], said["permissionDecisionReason"]) == (
        "deny",
        DENY["reason"],
    )
