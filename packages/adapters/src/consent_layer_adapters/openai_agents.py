"""The OpenAI Agents SDK: `Agent(tools=ask_first(consent, "gmail", [send_message]))`."""

import copy
import json
from collections.abc import Iterable, Mapping
from typing import Any

from agents import FunctionTool, Tool
from agents.tool_context import ToolContext
from consent_layer import Consent, ConsentError

from . import action_of

__all__ = ["ask_first"]


def ask_first(
    consent: Consent,
    server: str,
    tools: Iterable[Tool],
    *,
    actions: Mapping[str, str] | None = None,
) -> list[Tool]:
    """Copies of the tools that ask before they run. `actions` gives a tool another action name.

    Only function tools can ask. A tool that runs at OpenAI, or one of an MCP server, cannot: for
    MCP servers, use the Consent Layer gateway.
    """
    return [_guarded(consent, server, tool, actions) for tool in tools]


def _guarded(
    consent: Consent, server: str, tool: Tool, actions: Mapping[str, str] | None
) -> FunctionTool:
    if not isinstance(tool, FunctionTool):
        raise TypeError(f"{type(tool).__name__} does not run here, so it cannot ask first.")
    action = action_of(server, tool.name, actions)

    async def invoke(context: ToolContext[Any], text: str) -> Any:
        try:
            params = json.loads(text) if text else {}
        except ValueError:
            return "Not run: the arguments are no JSON."
        if not isinstance(params, dict):
            return "Not run: the arguments are no JSON object."
        try:
            # What the user sees. In the model's own text, a name can be there twice.
            shown = json.dumps(params)
            return await consent.run_async(
                action, params, lambda: tool.on_invoke_tool(context, shown)
            )
        except ConsentError as error:
            return str(error)

    guarded = copy.copy(tool)
    guarded.on_invoke_tool = invoke
    return guarded
