"""An agent of the OpenAI Agents SDK whose email waits for your approval.

The model is a script, so no key is needed. Start Consent Layer with `npx consent-layer up`. Then
run this example and approve the email.
"""

import json
from collections.abc import AsyncIterator
from typing import Any

from agents import (
    Agent,
    Model,
    ModelResponse,
    Runner,
    Usage,
    function_tool,
    set_tracing_disabled,
)
from agents.items import TResponseStreamEvent
from consent_layer import Consent
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)

from consent_layer_adapters.openai_agents import ask_first

set_tracing_disabled(True)


@function_tool
def send_message(to: str, subject: str) -> str:
    """Sends an email."""
    print(f"Sent to {to}: {subject}")
    return "sent"


class Script(Model):
    """Leave this out, and give the agent `model="..."`."""

    async def get_response(
        self, system_instructions: str | None, input: Any, *_: Any, **__: Any
    ) -> ModelResponse:
        last = input[-1] if isinstance(input, list) else {}
        if last.get("type") == "function_call_output":
            text = ResponseOutputText(
                text=f"The tool said: {last['output']}",
                type="output_text",
                annotations=[],
            )
            message = ResponseOutputMessage(
                id="message-1",
                content=[text],
                role="assistant",
                status="completed",
                type="message",
            )
            return ModelResponse([message], Usage(), None)
        call = ResponseFunctionToolCall(
            call_id="call-1",
            name="send_message",
            arguments=json.dumps({"to": "ada@example.com", "subject": "Invoice 7"}),
            type="function_call",
        )
        return ModelResponse([call], Usage(), None)

    def stream_response(self, *_: Any, **__: Any) -> AsyncIterator[TResponseStreamEvent]:
        raise NotImplementedError


def run(consent: Consent) -> str:
    agent = Agent(
        name="Invoices",
        model=Script(),
        tools=ask_first(consent, "gmail", [send_message]),
    )
    consent.user_turn()
    return str(Runner.run_sync(agent, "Send Ada her invoice.").final_output)


if __name__ == "__main__":
    print(run(Consent("invoice-agent", wait=120)))
