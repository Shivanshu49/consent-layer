"""An AutoGen agent whose email waits for your approval. The model is a script: no key is needed.

Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
"""

import asyncio
import json

from autogen_agentchat.agents import AssistantAgent
from autogen_agentchat.messages import ToolCallSummaryMessage
from autogen_core import FunctionCall
from autogen_core.models import CreateResult, ModelFamily, ModelInfo, RequestUsage
from autogen_core.tools import FunctionTool
from autogen_ext.models.replay import ReplayChatCompletionClient
from consent_layer import Consent

from consent_layer_adapters.autogen import ask_first


def send_message(to: str, subject: str) -> str:
    print(f"Sent to {to}: {subject}")
    return "sent"


def script() -> ReplayChatCompletionClient:
    """Put your model here, such as an `OpenAIChatCompletionClient`."""
    arguments = json.dumps({"to": "ada@example.com", "subject": "Invoice 7"})
    call = CreateResult(
        finish_reason="function_calls",
        content=[FunctionCall(id="call-1", name="send_message", arguments=arguments)],
        usage=RequestUsage(prompt_tokens=0, completion_tokens=0),
        cached=False,
    )
    info = ModelInfo(
        vision=False,
        function_calling=True,
        json_output=False,
        family=ModelFamily.UNKNOWN,
        structured_output=False,
    )
    return ReplayChatCompletionClient([call], model_info=info)


async def talk(consent: Consent) -> str:
    tool = FunctionTool(send_message, "Sends an email.")
    agent = AssistantAgent("invoices", script(), tools=[*ask_first(consent, "gmail", [tool])])
    consent.user_turn()
    done = await agent.run(task="Send Ada her invoice.")
    last = done.messages[-1]
    assert isinstance(last, ToolCallSummaryMessage)
    return f"The tool said: {last.content}"


def run(consent: Consent) -> str:
    return asyncio.run(talk(consent))


if __name__ == "__main__":
    print(run(Consent("invoice-agent", wait=120)))
