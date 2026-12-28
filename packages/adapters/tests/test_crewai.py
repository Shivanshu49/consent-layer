import asyncio
from collections.abc import Callable
from typing import Any

import crewai_mail
import pytest
from conftest import RUN, WAIT, Fake
from consent_layer import Consent
from crewai import Agent, BaseLLM, Crew, Task
from crewai.tools import BaseTool
from pydantic import BaseModel, field_validator

from consent_layer_adapters.crewai import ask_first

ran: list[str] = []


class Note(BaseTool):
    name: str = "note"
    description: str = "Notes a text."

    def _run(self, text: str) -> str:
        if text == "bad":
            raise RuntimeError("no paper")
        ran.append(text)
        return f"noted {text}"

    async def _arun(self, text: str) -> str:
        return self._run(text)


class Native(BaseLLM):
    """A model with its own form for tool calls: the same call twice, then the end."""

    def supports_function_calling(self) -> bool:
        return True

    def call(self, messages: Any, *_: Any, **__: Any) -> Any:
        results = [it for it in messages if it["role"] == "tool"]
        if len(results) == 2:
            return " | ".join(str(it["content"]) for it in results)
        function = {"name": "note", "arguments": '{"text": "a"}'}
        return [{"id": f"call-{len(results)}", "type": "function", "function": function}]


def test_example(check_example: Callable[[Callable[[Consent], str]], None]) -> None:
    check_example(crewai_mail.run)


def test_the_same_call_asks_again_and_never_comes_from_the_cache(fake: Fake) -> None:
    ran.clear()
    fake.answer(WAIT, RUN)
    agent = Agent(
        role="Notes",
        goal="Notes.",
        backstory="Notes.",
        llm=Native(model="script"),
        tools=ask_first(fake.consent, "pad", [Note()], actions={"note": "pad.write"}),
    )
    task = Task(description="Note it.", expected_output="One line.", agent=agent)
    said = str(Crew(agents=[agent], tasks=[task], cache=True).kickoff())
    assert said == f"{WAIT['reason']} | noted a"
    asked = ("pad.write", {"text": "a"})
    assert (ran, fake.calls()) == (["a"], [asked, asked, ("pad.write", True)])


def test_every_way_to_call_a_tool_asks(fake: Fake) -> None:
    ran.clear()
    (tool,) = ask_first(fake.consent, "pad", [Note(max_usage_count=1)])
    assert "Notes a text." in tool.description
    fake.answer(WAIT)
    assert tool.run(text="a") == WAIT["reason"]
    assert asyncio.run(tool.arun(text="a")) == WAIT["reason"]
    assert tool.to_structured_tool().invoke({"text": "a"}) == WAIT["reason"]
    # The tool is there for one call. Those that did not run do not count.
    fake.answer(RUN)
    assert ran == []
    assert asyncio.run(tool.arun(text="a")) == "noted a"
    assert "usage limit" in str(tool.run(text="a"))
    assert ran == ["a"]
    with pytest.raises(TypeError):
        tool.run("a")
    (bad,) = ask_first(fake.consent, "pad", [Note()])
    fake.events()
    with pytest.raises(RuntimeError):
        bad.run(text="bad")
    assert fake.calls() == [("pad.note", {"text": "bad"}), ("pad.note", False)]


def test_the_tool_gets_the_values_that_the_user_saw(fake: Fake) -> None:
    class Euros(BaseModel):
        amount: float

        @field_validator("amount")
        @classmethod
        def cents(cls, amount: float) -> float:
            return amount * 100

    class Pay(BaseTool):
        name: str = "pay"
        description: str = "Pays."
        args_schema: type[BaseModel] = Euros

        def _run(self, amount: float) -> str:
            return f"paid {amount}"

        async def _arun(self, amount: float) -> str:
            return self._run(amount)

    class Later(Pay):
        async def _run(self, amount: float) -> str:  # type: ignore[override]
            return f"paid {amount}"

    (pay, later) = ask_first(fake.consent, "bank", [Pay(), Later()])
    ways = [pay.run(amount=5), asyncio.run(pay.arun(amount=5)), later.run(amount=5)]
    assert ways == ["paid 500.0"] * 3
    assert fake.calls() == [("bank.pay", {"amount": 500.0}), ("bank.pay", True)] * 3


def test_a_saved_crew_cannot_lose_the_question(fake: Fake) -> None:
    (tool,) = ask_first(fake.consent, "pad", [Note()])
    saved = tool.model_dump()
    assert "consent" not in saved
    with pytest.raises(ValueError, match="consent"):
        type(tool).model_validate(saved)
    function: Any = print
    with pytest.raises((TypeError, AttributeError)):
        ask_first(fake.consent, "pad", [function])
