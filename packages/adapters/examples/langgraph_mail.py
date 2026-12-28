"""A LangGraph agent whose email waits for your approval. The model is a script: no key is needed.

Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
"""

from consent_layer import Consent
from langchain_core.messages import AIMessage, AnyMessage, HumanMessage
from langchain_core.tools import tool
from langgraph.graph import MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from consent_layer_adapters.langgraph import ask_first


@tool
def send_message(to: str, subject: str) -> str:
    """Sends an email."""
    print(f"Sent to {to}: {subject}")
    return "sent"


def model(state: MessagesState) -> dict[str, list[AnyMessage]]:
    """Put your model here: `init_chat_model(...).bind_tools([send_message])`."""
    last = state["messages"][-1]
    if last.type == "tool":
        return {"messages": [AIMessage(f"The tool said: {last.text}")]}
    args = {"to": "ada@example.com", "subject": "Invoice 7"}
    return {
        "messages": [
            AIMessage("", tool_calls=[{"name": "send_message", "args": args, "id": "call-1"}])
        ]
    }


def run(consent: Consent) -> str:
    graph = StateGraph(MessagesState)
    graph.add_node("model", model)
    graph.add_node("tools", ToolNode([send_message], **ask_first(consent, "gmail")))
    graph.set_entry_point("model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    consent.user_turn()
    done = graph.compile().invoke({"messages": [HumanMessage("Send Ada her invoice.")]})
    return str(done["messages"][-1].text)


if __name__ == "__main__":
    print(run(Consent("invoice-agent", wait=120)))
