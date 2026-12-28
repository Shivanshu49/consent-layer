"""AIOS: a tool manager that asks before each tool call of an agent.

Start the kernel with this file instead of `runtime.launch`:

    from aios.hooks.modules import tool
    from consent_layer_adapters.aios import GuardedToolManager

    tool.ToolManager = GuardedToolManager

    from runtime.launch import app
"""

import json
from collections.abc import Mapping
from typing import Any

from aios.tool.manager import ToolManager
from cerebrum.tool.apis import ToolResponse
from consent_layer import Consent, NotAllowed

__all__ = ["GuardedToolManager"]


class GuardedToolManager(ToolManager):  # type: ignore[misc] # AIOS has no types.
    """The action of the tool `google/google_search` is `aios.tool/google/google_search`.

    AIOS downloads a tool and imports it when an agent calls it. So this asks before that, not only
    before the tool runs.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # ponytail: one small object for each name, until the kernel stops. An agent chooses its
        # name, so limit them if strangers can reach the kernel.
        self._agents: dict[str, Consent] = {}

    def consent_for(self, agent: str) -> Consent:
        """Override it for another command. One thread runs all tools, so never let a call wait."""
        return Consent(f"aios/{agent}", wait=0)

    def address_request(self, syscall: Any) -> ToolResponse:
        calls = syscall.query.tool_calls
        if not calls:
            return super().address_request(syscall)
        agent = syscall.agent_name
        if agent not in self._agents:
            self._agents[agent] = self.consent_for(agent)
        answers = [self._answer(self._agents[agent], call) for call in calls]
        if len(answers) == 1:
            return answers[0]
        finished = all(it.finished for it in answers)
        # The form that Cerebrum describes for several calls.
        return ToolResponse(
            response_message=json.dumps(
                [
                    {"status": "success", "data": it.response_message}
                    if it.finished
                    else {"status": it.error, "message": it.response_message}
                    for it in answers
                ]
            ),
            finished=finished,
            status_code=200 if finished else 207,
        )

    def _answer(self, consent: Consent, call: Mapping[str, Any]) -> ToolResponse:
        def no(error: Exception, name: str, status: int) -> ToolResponse:
            return ToolResponse(response_message=str(error), error=name, status_code=status)

        try:
            name, params = call["name"], call["parameters"]
            # The first word gives the risk. With "tool/", the author "get" does not make a read.
            result = consent.run(
                f"aios.tool/{name}",
                params,
                lambda: self.load_tool_instance(name).run(params=params),
            )
        except NotAllowed as error:
            if error.decision.decision == "wait":
                return no(error, "PENDING_APPROVAL", 202)
            return no(error, "DENIED", 403)
        except Exception as error:
            return no(error, "ERROR", 500)
        # ToolResponse takes only text. An error here would make the agent call the tool again.
        text = result if isinstance(result, str) else json.dumps(result, default=str)
        return ToolResponse(response_message=text, finished=True)
