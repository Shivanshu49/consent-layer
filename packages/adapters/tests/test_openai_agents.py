import asyncio
import json
from collections.abc import Callable
from typing import Any

import openai_agents_mail
import pytest
from agents import FunctionTool, WebSearchTool, function_tool
from agents.tool_context import ToolContext
from conftest import WAIT, Fake
from consent_layer import Consent

from consent_layer_adapters.openai_agents import ask_first

ran: list[str] = []


@function_tool(failure_error_function=None)
def note(text: str) -> str:
    if text == "bad":
        raise RuntimeError("no paper")
    ran.append(text)
    return f"noted {text}"


def call(tool: object, text: str) -> object:
    assert isinstance(tool, FunctionTool)
    context = ToolContext(None, tool_name=tool.name, tool_call_id="1", tool_arguments=text)

    async def wait() -> Any:
        return await tool.on_invoke_tool(context, text)

    return asyncio.run(wait())


def test_example(check_example: Callable[[Callable[[Consent], str]], None]) -> None:
    check_example(openai_agents_mail.run)


def test_runs_exactly_what_the_user_saw(fake: Fake) -> None:
    (tool,) = ask_first(fake.consent, "pad", [note], actions={"note": "pad.write"})
    ran.clear()
    assert call(tool, '{"text": "a", "text": "b"}') == "noted b"
    assert (ran, fake.calls()) == (
        ["b"],
        [("pad.write", {"text": "b"}), ("pad.write", True)],
    )
    for text in ("[1]", "{", "null", '"a"'):
        assert str(call(tool, text)).startswith("Not run")
    # JSON has no NaN, so nobody could show it.
    assert "cannot see" in str(call(tool, '{"text": NaN}'))
    assert (ran, fake.calls()) == (["b"], [])
    with pytest.raises(RuntimeError):
        call(tool, json.dumps({"text": "bad"}))
    assert fake.calls()[-1] == ("pad.write", False)


def test_leaves_the_tool_itself_alone_and_refuses_one_that_runs_elsewhere(
    fake: Fake,
) -> None:
    fake.answer(WAIT)
    (tool,) = ask_first(fake.consent, "pad", [note])
    assert call(tool, '{"text": "a"}') == WAIT["reason"]
    assert call(note, '{"text": "a"}') == "noted a"
    with pytest.raises(TypeError, match="WebSearchTool"):
        ask_first(fake.consent, "pad", [WebSearchTool()])
