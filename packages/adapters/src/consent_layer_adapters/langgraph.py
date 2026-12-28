"""LangGraph: `ToolNode(tools, **ask_first(consent, "gmail"))`."""

from collections.abc import Awaitable, Callable, Mapping
from typing import Any, TypedDict

from consent_layer import Consent, ConsentError
from langchain_core.messages import ToolMessage
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command

from . import action_of

__all__ = ["Wrappers", "ask_first"]

Result = ToolMessage | Command[Any]


class _Failed(Exception):
    """The tool ran and failed. LangGraph made a message of it."""

    def __init__(self, message: ToolMessage) -> None:
        self.message = message


def _checked(result: Result) -> Result:
    if isinstance(result, ToolMessage) and result.status == "error":
        raise _Failed(result)
    return result


class Wrappers(TypedDict):
    """Two arguments of `ToolNode`."""

    wrap_tool_call: Callable[[ToolCallRequest, Callable[[ToolCallRequest], Result]], Result]
    awrap_tool_call: Callable[
        [ToolCallRequest, Callable[[ToolCallRequest], Awaitable[Result]]],
        Awaitable[Result],
    ]


def ask_first(
    consent: Consent, server: str, *, actions: Mapping[str, str] | None = None
) -> Wrappers:
    """Asks before each tool of the node runs. `actions` gives a tool another action name."""

    def not_run(request: ToolCallRequest, error: ConsentError) -> ToolMessage:
        call = request.tool_call
        return ToolMessage(str(error), name=call["name"], tool_call_id=call["id"], status="error")

    def now(request: ToolCallRequest, execute: Callable[[ToolCallRequest], Result]) -> Result:
        call = request.tool_call
        try:
            return consent.run(
                action_of(server, call["name"], actions),
                call["args"],
                lambda: _checked(execute(request)),
            )
        except _Failed as failed:
            return failed.message
        except ConsentError as error:
            return not_run(request, error)

    async def later(
        request: ToolCallRequest,
        execute: Callable[[ToolCallRequest], Awaitable[Result]],
    ) -> Result:
        call = request.tool_call

        async def run() -> Result:
            return _checked(await execute(request))

        try:
            return await consent.run_async(
                action_of(server, call["name"], actions), call["args"], run
            )
        except _Failed as failed:
            return failed.message
        except ConsentError as error:
            return not_run(request, error)

    return {"wrap_tool_call": now, "awrap_tool_call": later}
