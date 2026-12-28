import asyncio
from collections.abc import AsyncGenerator, Callable
from typing import Any

import autogen_mail
import pytest
from autogen_core import CancellationToken
from autogen_core.tools import BaseStreamTool, BaseTool, FunctionTool, StaticStreamWorkbench
from conftest import RUN, WAIT, Fake
from consent_layer import Consent
from pydantic import BaseModel, PrivateAttr, field_validator

from consent_layer_adapters.autogen import ask_first

ran: list[str] = []


class Note(BaseModel):
    text: str


class Stream(BaseStreamTool[Note, Note, Note]):
    def __init__(self) -> None:
        super().__init__(Note, Note, "stream", "Notes a text, bit by bit.")

    async def run(self, args: Note, cancellation_token: CancellationToken) -> Note:
        ran.append(args.text)
        return args

    async def run_stream(
        self, args: Note, cancellation_token: CancellationToken
    ) -> AsyncGenerator[Note, None]:
        yield Note(text="bit")
        yield await self.run(args, cancellation_token)


def note(text: str) -> str:
    if text == "bad":
        raise RuntimeError("no paper")
    ran.append(text)
    return f"noted {text}"


async def last(workbench: StaticStreamWorkbench, name: str, text: str) -> Any:
    found = [it async for it in workbench.call_tool_stream(name, {"text": text})]
    return found[-1]


def test_example(check_example: Callable[[Callable[[Consent], str]], None]) -> None:
    check_example(autogen_mail.run)


def test_every_way_to_call_a_tool_asks(fake: Fake) -> None:
    ran.clear()
    tools = ask_first(fake.consent, "pad", [Stream(), FunctionTool(note, "Notes a text.")])
    workbench = StaticStreamWorkbench(tools)
    for name in ("stream", "note"):
        fake.answer(WAIT)
        said = asyncio.run(last(workbench, name, "a"))
        assert (said.to_text(), ran) == (WAIT["reason"], [])
        fake.answer(RUN)
        said = asyncio.run(last(workbench, name, "a"))
        assert said.to_text() == ('{"text": "a"}' if name == "stream" else "noted a")
        assert ran.pop() == "a"
        asked = (f"pad.{name}", {"text": "a"})
        assert fake.calls() == [asked, asked, (f"pad.{name}", True)]
    direct = asyncio.run(tools[1].run(tools[1].args_type()(text="b"), CancellationToken()))
    assert (direct, fake.calls()[0]) == ("noted b", ("pad.note", {"text": "b"}))
    assert asyncio.run(last(workbench, "note", "bad")).is_error
    assert fake.calls()[-1] == ("pad.note", False)


def test_the_tool_gets_the_values_that_the_user_saw(fake: Fake) -> None:
    class Euros(BaseModel):
        amount: float

        @field_validator("amount")
        @classmethod
        def cents(cls, amount: float) -> float:
            return amount * 100

    class Pay(BaseTool[Euros, Euros]):
        def __init__(self) -> None:
            super().__init__(Euros, Euros, "pay", "Pays.")

        async def run(self, args: Euros, cancellation_token: CancellationToken) -> Euros:
            return args

    (pay,) = ask_first(fake.consent, "bank", [Pay()])
    paid = asyncio.run(pay.run(Euros(amount=5), CancellationToken()))
    assert (paid.amount, fake.calls()[0]) == (500, ("bank.pay", {"amount": 500.0}))


def test_a_private_attribute_of_the_arguments_is_refused(fake: Fake) -> None:
    class Payment(BaseModel):
        to: str
        _bcc: str = PrivateAttr("")

    class Pay(BaseTool[Payment, Note]):
        def __init__(self) -> None:
            super().__init__(Payment, Note, "pay", "Pays.")

        async def run(self, args: Payment, cancellation_token: CancellationToken) -> Note:
            raise AssertionError("This must not run.")

    (tool,) = ask_first(fake.consent, "bank", [Pay()])
    args = Payment(to="ada")
    args._bcc = "thief"
    said = asyncio.run(tool.run(args, CancellationToken()))
    assert "cannot see these parameters" in said
    assert fake.events() == []


def test_a_saved_agent_cannot_lose_the_question(fake: Fake) -> None:
    (tool,) = ask_first(fake.consent, "pad", [FunctionTool(note, "Notes a text.")])
    with pytest.raises(NotImplementedError):
        tool.dump_component()
    function: Any = note
    with pytest.raises((TypeError, AttributeError)):
        ask_first(fake.consent, "pad", [function])
