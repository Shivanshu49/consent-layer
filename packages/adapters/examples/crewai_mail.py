"""A CrewAI agent whose email waits for your approval. The model is a script: no key is needed.

Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
"""

from typing import Any

from consent_layer import Consent
from crewai import Agent, BaseLLM, Crew, Task
from crewai.tools import BaseTool

from consent_layer_adapters.crewai import ask_first


class SendMessage(BaseTool):
    name: str = "send_message"
    description: str = "Sends an email."

    def _run(self, to: str, subject: str) -> str:
        print(f"Sent to {to}: {subject}")
        return "sent"


class Script(BaseLLM):
    """Leave this out, and give the agent `llm="..."`."""

    def call(self, messages: Any, *_: Any, **__: Any) -> str:
        _before, seen, result = str(messages[1:]).partition("Observation: ")
        if seen:
            return f"Thought: done\nFinal Answer: The tool said: {result}"
        return (
            "Thought: send it\nAction: send_message\n"
            'Action Input: {"to": "ada@example.com", "subject": "Invoice 7"}'
        )


def run(consent: Consent) -> str:
    agent = Agent(
        role="Invoices",
        goal="Send invoices.",
        backstory="You send invoices.",
        llm=Script(model="script"),
        tools=ask_first(consent, "gmail", [SendMessage()]),
    )
    task = Task(description="Send Ada her invoice.", expected_output="One line.", agent=agent)
    consent.user_turn()
    return str(Crew(agents=[agent], tasks=[task]).kickoff())


if __name__ == "__main__":
    print(run(Consent("invoice-agent", wait=120)))
