"""CrewAI: `Agent(tools=ask_first(consent, "gmail", [SendMessage()]))`."""

from collections.abc import Iterable, Mapping
from typing import Any

from consent_layer import Consent, ConsentError
from crewai.tools import BaseTool
from pydantic import Field

from . import action_of

__all__ = ["NotRun", "ask_first"]


class NotRun(str):
    """What the model gets instead of a result."""


def ask_first(
    consent: Consent,
    server: str,
    tools: Iterable[BaseTool],
    *,
    actions: Mapping[str, str] | None = None,
) -> list[BaseTool]:
    """Tools that ask before they run. `actions` gives a tool another action name.

    Give `Consent` a `wait`: CrewAI refuses a call that is the same as the one before it, so its
    agent cannot always try again after your approval.
    """
    return [_guarded(consent, action_of(server, it.name, actions), it) for it in tools]


def _never(_args: Any = None, _result: Any = None) -> bool:
    """CrewAI must not keep a result: "not run" can be different after an approval."""
    return False


class _Guarded(BaseTool):
    # Not in a saved crew: without them, a restored tool fails and does not run.
    consent: Any = Field(exclude=True)
    action: str
    tool: BaseTool

    def _run(self, **params: Any) -> Any:
        try:
            return self.consent.run(self.action, params, lambda: self.tool.run(**params))
        except ConsentError as error:
            return NotRun(error)

    async def _arun(self, **params: Any) -> Any:
        try:
            return await self.consent.run_async(
                self.action, params, lambda: self.tool.arun(**params)
            )
        except ConsentError as error:
            return NotRun(error)


def _guarded(consent: Consent, action: str, tool: BaseTool) -> BaseTool:
    if not isinstance(tool, BaseTool):
        raise TypeError("Only a CrewAI tool can ask first.")
    # The limit stays with the tool itself, so that a call that did not run does not count.
    changed = {"cache_function", "max_usage_count", "current_usage_count"}
    return _Guarded(
        **{name: getattr(tool, name) for name in BaseTool.model_fields if name not in changed},
        cache_function=_never,
        consent=consent,
        action=action,
        tool=tool,
    )
