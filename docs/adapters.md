# Use Consent Layer in an agent framework

An adapter puts Consent Layer in front of the tools of LangGraph, CrewAI, the OpenAI Agents SDK, the Claude Agent SDK, AutoGen or AIOS. If a call cannot run, the model gets the reason as the tool's result, and the agent goes on.

The adapters use the [Python SDK](./sdks.md). Its rules about names, answers, limits and the user's messages count here too. An adapter can show and tighten. It cannot approve.

## 1. Install

Start Consent Layer once with [`consent-layer up`](./up.md). The adapters are not published yet, so install them from a checkout, with your framework. You need Python 3.11, 3.12 or 3.13.

```bash
uv add <path>/packages/adapters
```

## 2. Wrap your tools

Make one `Consent` for each conversation. With `wait`, a call waits up to that many seconds for your answer.

```python
from consent_layer import Consent

consent = Consent("invoice-agent", wait=120)
```

`"gmail"` in these examples is the name of the server. With the tool's name, it gives the [action](./sdks.md#3-choose-the-names): `gmail.send_message`. For a tool with another name, add `actions={"send_email": "gmail.send_message"}`.

### LangGraph

```python
from consent_layer_adapters.langgraph import ask_first

ToolNode([send_message], **ask_first(consent, "gmail"))
```

This covers each tool of that node, with `invoke` and with `ainvoke`. [The complete example](../packages/adapters/examples/langgraph_mail.py).

### CrewAI

```python
from consent_layer_adapters.crewai import ask_first

Agent(tools=ask_first(consent, "gmail", [SendMessage()]), ...)
```

Always give `Consent` a `wait` here. CrewAI can refuse a call that is the same as the one before it, so the agent cannot always try again after your approval. CrewAI does not keep the answer of a wrapped tool in its cache. If the same crew also has the tool without the adapter, CrewAI can give that tool's old answer without a question. Nothing runs then. [The complete example](../packages/adapters/examples/crewai_mail.py).

### OpenAI Agents SDK

```python
from consent_layer_adapters.openai_agents import ask_first

Agent(name="Invoices", tools=ask_first(consent, "gmail", [send_message]))
```

Only function tools can ask. A tool that runs at OpenAI, such as web search, is refused with a `TypeError`. [The complete example](../packages/adapters/examples/openai_agents_mail.py).

### Claude Agent SDK

```python
from consent_layer_adapters.claude_agent_sdk import ask_first

ClaudeAgentOptions(hooks=ask_first(consent))
```

This covers every tool, also Claude's own ones such as `Bash`, and those of subagents. `mcp__gmail__send_message` is the action `gmail.send_message`, and `Bash` is `claude.Bash`, as in the [hook for Claude Code](./claude-code.md). Claude's own permission rules still count: the adapter never allows a call that they refuse. Do not change the input of a tool in another hook or in `can_use_tool`: you would not see the change.

If you have hooks of your own, add theirs to these lists. If your agent uses the Consent Layer gateway as an MCP server too, you are asked twice for its tools. [The complete example](../packages/adapters/examples/claude_agent_mail.py).

### AutoGen

```python
from consent_layer_adapters.autogen import ask_first

tool = FunctionTool(send_message, "Sends an email.")
AssistantAgent("invoices", model, tools=[*ask_first(consent, "gmail", [tool])])
```

AutoGen is in maintenance mode: its last release is from September 2025. For a new project, choose another framework. [The complete example](../packages/adapters/examples/autogen_mail.py).

### AIOS

[AIOS](https://github.com/agiresearch/AIOS) is a kernel that runs the tools of all its agents. So you do not wrap a tool. You replace its tool manager.

AIOS needs Python 3.10 or 3.11, and the adapter needs 3.11. In the environment of AIOS, run:

```bash
python -m pip install <path>/packages/sdk-python <path>/packages/adapters
```

Save this as `guarded.py` in the folder of AIOS:

```python
from aios.hooks.modules import tool
from consent_layer_adapters.aios import GuardedToolManager

tool.ToolManager = GuardedToolManager

from runtime.launch import app
```

Start the kernel with `python -m uvicorn guarded:app` instead of `runtime.launch:app`.

The action of the tool `google/google_search` is `aios.tool/google/google_search`. Every tool asks, also one that only reads: AIOS downloads its code from a hub when an agent calls it for the first time, so its name says nothing. Consent Layer asks before the download. A name with a word such as `payments` or `delete` in it, also in the author's part, has risk 3. After the first result of a tool, such a call is denied. If you trust a tool, add an [alias](./policies.md#your-own-manifests) with this action and your own manifest, and confirm them.

A call never waits for you, because one thread runs the tools of all agents. The agent gets one of these errors, and the reason as the message:

| `error`            | `status_code` | What happened                                                                                       |
| ------------------ | ------------- | --------------------------------------------------------------------------------------------------- |
| `PENDING_APPROVAL` | 202           | You have to approve. The agent must make the same call again within 10 minutes after your approval. |
| `DENIED`           | 403           | A rule or you denied the call.                                                                      |
| `ERROR`            | 500           | Consent Layer gave no answer, or the tool failed.                                                   |

If a request has several calls, each one asks. The answer is then a JSON list with an entry for each call.

The kernel does not know when a user writes. After the first result, all later calls of that agent count as untrusted until the kernel stops or loads its configuration again.

At the commit that we tested, the kernel cannot run `call_tool()` of Cerebrum: the route answers with status 500 before any tool manager gets the call, also without this adapter. [Our fix for AIOS](../packages/adapters/upstream/aios-tool-manager.md) corrects that. Apply it first. Without it, only a model can call a tool (`action_type="call_tool"`). It chooses the parameters again each time, so your approval often does not match the next try.

## 3. Say when the user writes

Call `consent.user_turn()` for each new message of your user, before you give it to the agent. If the agent still works, wait until it ends (in the Claude Agent SDK, until its `ResultMessage`). No adapter does this by itself: in the Claude Agent SDK, a text that no user wrote also comes as a prompt, such as the result of a background task. Without it, all calls after the first result of a tool count as [untrusted](./provenance.md), and you are asked more often.

## Limits

- **An adapter covers only the tools that you give it.** Tools of an MCP server that the framework connects by itself are not covered, except in the Claude Agent SDK. Use the [gateway](./installer.md) for them.
- **You see what the model sent.** A default value in the code of a tool, or a value that the framework adds, is not in the question.
- **A tool that hides its error counts as done.** If a tool returns its error as a text, the audit log says that it ran. A `function_tool` of the OpenAI Agents SDK does this unless you set `failure_error_function=None`.
- **A saved agent has no adapter in it.** If you restore a crew or an AutoGen agent from a file, wrap its tools again. Until then, a wrapped tool fails and does not run.
- **AIOS: only calls that go to the kernel are covered.** An agent program that loads a tool and runs it by itself is not. An agent chooses its name, so do not trust it.
- **AIOS: you do not approve the code of a tool.** AIOS keeps the first version that it downloaded in `cerebrum_tools`, in the cache folder of its user, and runs it without a check. Every program of that user can change it.
- The other [limits of the SDKs](./sdks.md#limits-of-the-sdks) count too.

## Tests

`sh packages/adapters/test.sh` runs each example with its real framework and a fake `consent-layer` command: an answer that waits, one that denies, a strange one, and one that says "run". For AIOS, it downloads AIOS and Cerebrum at fixed commits, and runs the real tool manager with fake tools. We did not start a complete AIOS kernel with a model. For the Claude Agent SDK, it starts the program that comes with the SDK, with an empty home folder and a fake model on `localhost`. No test needs a key.
