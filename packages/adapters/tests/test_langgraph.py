import asyncio
from collections.abc import Callable
from typing import Any

import langgraph_mail
import pytest
from conftest import WAIT, Fake
from consent_layer import Consent
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import MessagesState, StateGraph
from langgraph.prebuilt import ToolNode

from consent_layer_adapters.langgraph import ask_first

ran: list[str] = []


@tool
def note(text: str) -> str:
    """Notes a text."""
    if text == "bad":
        raise RuntimeError("no paper")
    ran.append(text)
    return f"noted {text}"


def call_tools(fake: Fake, *texts: str, later: bool = False) -> list[ToolMessage]:
    ran.clear()
    node = ToolNode(
        [note],
        handle_tool_errors=True,
        **ask_first(fake.consent, "pad", actions={"note": "pad.n"}),
    )
    graph = StateGraph(MessagesState)
    graph.add_node("tools", node)
    graph.set_entry_point("tools")
    calls = [{"name": "note", "args": {"text": it}, "id": it} for it in texts]
    given: Any = {"messages": [AIMessage("", tool_calls=calls)]}
    app = graph.compile()
    done = asyncio.run(app.ainvoke(given)) if later else app.invoke(given)
    return [it for it in done["messages"] if isinstance(it, ToolMessage)]


def test_example(check_example: Callable[[Callable[[Consent], str]], None]) -> None:
    check_example(langgraph_mail.run)


@pytest.mark.parametrize("later", [False, True])
def test_each_call_asks_for_itself(fake: Fake, later: bool) -> None:
    # Both run at the same time, so the order is open.
    asked = [("pad.n", {"text": "a"}), ("pad.n", {"text": "b"})]
    said = call_tools(fake, "a", "b", later=later)
    assert [(it.tool_call_id, it.text) for it in said] == [("a", "noted a"), ("b", "noted b")]
    calls = fake.calls()
    assert sorted((it for it in calls if it[1] is not True), key=str) == asked
    assert (sorted(ran), calls.count(("pad.n", True))) == (["a", "b"], 2)
    fake.answer(WAIT)
    said = call_tools(fake, "a", "b", later=later)
    assert [(it.tool_call_id, it.text, it.status) for it in said] == [
        (it, WAIT["reason"], "error") for it in ("a", "b")
    ]
    assert (ran, sorted(fake.calls(), key=str)) == ([], asked)


@pytest.mark.parametrize("later", [False, True])
def test_reports_a_tool_that_fails(fake: Fake, later: bool) -> None:
    (said,) = call_tools(fake, "bad", later=later)
    assert said.status == "error" and "no paper" in said.text
    assert fake.calls() == [("pad.n", {"text": "bad"}), ("pad.n", False)]
