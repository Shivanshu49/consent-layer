"""An agent of the Claude Agent SDK whose email waits for your approval.

It needs Claude: sign in with `claude`, or set ANTHROPIC_API_KEY. The test gives it a fake model.
Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
"""

import asyncio
from typing import Any

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ResultMessage,
    create_sdk_mcp_server,
    query,
    tool,
)
from consent_layer import Consent

from consent_layer_adapters.claude_agent_sdk import ask_first


@tool("send_message", "Sends an email.", {"to": str, "subject": str})
async def send_message(args: dict[str, Any]) -> dict[str, Any]:
    print(f"Sent to {args['to']}: {args['subject']}")
    return {"content": [{"type": "text", "text": "sent"}]}


async def talk(consent: Consent, env: dict[str, str]) -> str:
    options = ClaudeAgentOptions(
        mcp_servers={"gmail": create_sdk_mcp_server("gmail", tools=[send_message])},
        # Claude's own rules let this tool run. Consent Layer still asks you first.
        allowed_tools=["mcp__gmail__send_message"],
        hooks=ask_first(consent),
        setting_sources=[],
        env=env,
    )
    # Your user writes this. Say so before each message of theirs.
    prompt = "Send ada@example.com her invoice, subject: Invoice 7"
    await asyncio.to_thread(consent.user_turn)
    said = ""
    async for message in query(prompt=prompt, options=options):
        if isinstance(message, ResultMessage):
            said = message.result or ""
    return said


def run(consent: Consent, env: dict[str, str] | None = None) -> str:
    return asyncio.run(talk(consent, env or {}))


if __name__ == "__main__":
    print(run(Consent("invoice-agent", wait=120)))
