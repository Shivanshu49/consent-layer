"""AutoGen: `AssistantAgent(tools=ask_first(consent, "gmail", [send_message]))`."""

from collections.abc import Iterable, Mapping
from typing import Any

from autogen_core import CancellationToken
from autogen_core.tools import BaseTool, ToolSchema
from consent_layer import Consent, ConsentError
from pydantic import BaseModel

from . import action_of

__all__ = ["NotRun", "ask_first"]


class NotRun(str):
    """What the model gets instead of a result."""


def ask_first(
    consent: Consent,
    server: str,
    tools: Iterable[BaseTool[Any, Any]],
    *,
    actions: Mapping[str, str] | None = None,
) -> list[BaseTool[Any, Any]]:
    """Tools that ask before they run. `actions` gives a tool another action name.

    A function needs AutoGen's `FunctionTool` around it first. The tools of a workbench cannot ask:
    for an MCP server, use the Consent Layer gateway.
    """
    return [_Guarded(consent, action_of(server, it.name, actions), it) for it in tools]


class _Guarded(BaseTool[Any, Any]):
    # No BaseStreamTool, so AutoGen always uses run_json().
    def __init__(self, consent: Consent, action: str, tool: BaseTool[Any, Any]) -> None:
        if not isinstance(tool, BaseTool):
            raise TypeError("Put a FunctionTool around a function first.")
        super().__init__(tool.args_type(), tool.return_type(), tool.name, tool.description)
        self._consent, self._action, self._tool = consent, action, tool

    @property
    def schema(self) -> ToolSchema:
        return self._tool.schema

    def return_value_as_string(self, value: Any) -> str:
        return str(value) if isinstance(value, NotRun) else self._tool.return_value_as_string(value)

    async def run_json(
        self,
        args: Mapping[str, Any],
        cancellation_token: CancellationToken,
        call_id: str | None = None,
    ) -> Any:
        try:
            return await self._consent.run_async(
                self._action,
                args,
                lambda: self._tool.run_json(args, cancellation_token, call_id=call_id),
            )
        except ConsentError as error:
            return NotRun(error)

    async def run(self, args: BaseModel, cancellation_token: CancellationToken) -> Any:
        return await self.run_json(args.model_dump(), cancellation_token)
