"""The Claude Agent SDK: `ClaudeAgentOptions(hooks=ask_first(consent))`."""

import asyncio
import re
from collections.abc import Mapping
from functools import partial
from typing import Any
from uuid import uuid4

from claude_agent_sdk import HookContext, HookInput, HookJSONOutput, HookMatcher
from claude_agent_sdk.types import HookEvent
from consent_layer import Consent, ConsentError

from . import action_of

__all__ = ["ask_first"]


def ask_first(
    consent: Consent, *, actions: Mapping[str, str] | None = None
) -> dict[HookEvent, list[HookMatcher]]:
    """Hooks that ask before each tool runs, also before Claude's own ones and those of subagents.

    The action of `mcp__gmail__send_message` is `gmail.send_message`, and that of `Bash` is
    `claude.Bash`, as in the hook for Claude Code. `actions` gives a tool another action name. The
    hooks never allow a call that Claude's own permission rules refuse. Do not add another hook or a
    `can_use_tool` that changes the input of a tool: the user would not see the change.

    Call `consent.user_turn()` yourself for each message of your user. Claude's own event for it
    also comes for texts that no user wrote, such as what a subagent found.
    """

    planned = False

    def named(tool: str) -> str:
        mcp = re.match(r"mcp__(.+?)__(.+)$", tool)
        if (actions or {}).get(tool) or not mcp:
            return action_of("claude", tool, actions)
        return f"{mcp[1]}.{mcp[2]}"

    async def before(event: HookInput, _id: str | None, _: HookContext) -> HookJSONOutput:
        nonlocal planned
        assert event["hook_event_name"] == "PreToolUse"
        planned = planned or event["tool_name"] in ("CronCreate", "ScheduleWakeup")
        ask = partial(
            consent.guard,
            named(event["tool_name"]),
            event["tool_input"],
            call=event["tool_use_id"],
        )
        try:
            decision = await asyncio.to_thread(ask)
            if decision.allowed:
                return {}
            reason = decision.reason
        except ConsentError as error:
            reason = str(error)
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        }

    async def after(event: HookInput, _id: str | None, _: HookContext) -> HookJSONOutput:
        assert (
            event["hook_event_name"] == "PostToolUse"
            or event["hook_event_name"] == "PostToolUseFailure"
        )
        ok = event["hook_event_name"] == "PostToolUse"
        await asyncio.to_thread(
            consent.finished, named(event["tool_name"]), event["tool_use_id"], ok
        )
        return {}

    async def prompt(event: HookInput, _id: str | None, _: HookContext) -> HookJSONOutput:
        assert event["hook_event_name"] == "UserPromptSubmit"
        # What a subagent found comes as a prompt too, in a tag. A prompt that the model planned
        # looks like one of the user. Both count as the result of a tool.
        if planned or event["prompt"].lstrip().startswith("<"):
            await asyncio.to_thread(consent.finished, "claude.prompt", uuid4().hex)
        return {}

    # "block": an error or a timeout in here stops the call. The command itself needs up to 40 s.
    matcher: Any = partial(HookMatcher, timeout=consent.wait + 60)
    return {
        "PreToolUse": [matcher(hooks=[before], on_failure="block")],
        "PostToolUse": [matcher(hooks=[after])],
        "PostToolUseFailure": [matcher(hooks=[after])],
        "UserPromptSubmit": [matcher(hooks=[prompt])],
    }
