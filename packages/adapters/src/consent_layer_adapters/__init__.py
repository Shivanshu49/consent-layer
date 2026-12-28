"""Consent Layer in front of the tools of an agent framework.

Each module needs its own framework: `langgraph`, `crewai`, `openai_agents`, `claude_agent_sdk`,
`autogen` and `aios`. A tool runs only if Consent Layer says so. If not, the model gets the reason
as the tool's result. Nothing here can approve a call: the user does that on a paired phone or in
the terminal.
"""

from collections.abc import Mapping

__all__ = ["action_of"]


def action_of(server: str, tool: str, actions: Mapping[str, str] | None) -> str:
    """The name that your rules know: from `actions`, or else `<server>.<tool>`."""
    return (actions or {}).get(tool) or f"{server}.{tool}"
