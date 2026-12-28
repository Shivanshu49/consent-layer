"""Asks Consent Layer before a function of your AI agent runs.

    from consent_layer import Consent

    consent = Consent("invoice-agent")

    @consent("gmail.send_message", wait=300)
    def send(to: str, subject: str, body: str) -> None: ...

The user approves on a paired phone or in the terminal. This package cannot approve anything. If it
cannot get an answer, the function does not run.
"""

from __future__ import annotations

import asyncio
import dataclasses
import functools
import inspect
import json
import logging
import math
import os
import subprocess
import threading
import time
from collections import deque
from collections.abc import Awaitable, Callable, Collection, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from datetime import time as clock
from decimal import Decimal
from enum import Enum
from ipaddress import (
    IPv4Address,
    IPv4Interface,
    IPv4Network,
    IPv6Address,
    IPv6Interface,
    IPv6Network,
)
from pathlib import Path, PurePath
from typing import Any, Literal, ParamSpec, TypeVar, cast
from uuid import UUID, uuid4

from pydantic import AnyUrl, AwareDatetime, BaseModel, ConfigDict, ValidationError
from pydantic_core import PydanticSerializationError, to_jsonable_python

__all__ = ["Consent", "ConsentError", "Decision", "NotAllowed", "installed_command"]

P = ParamSpec("P")
R = TypeVar("R")
Reply = TypeVar("Reply", bound=BaseModel)
Provenance = Literal["agent", "untrusted_content"]
Risk = Literal[1, 2, 3]

# The command waits up to ten seconds for an approval, and then for the API.
_WAIT, _TIMEOUT = 10, 40.0
# From here on, JavaScript rounds a whole number. The command, the app and the API use it.
_EXACT = 2**53
_IP = (IPv4Address, IPv4Interface, IPv4Network, IPv6Address, IPv6Interface, IPv6Network)
_AS_TEXT = (date, clock, timedelta, Decimal, UUID, PurePath, AnyUrl, bytes, *_IP)
_log = logging.getLogger(__name__)


class ConsentError(Exception):
    """Consent Layer gave no answer, or the parameters cannot be shown. Nothing ran."""


class Decision(BaseModel):
    """What Consent Layer says about one call. If it is `allowed`, run exactly this call, once."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    decision: Literal["run", "wait", "deny"]
    reason: str = ""
    id: str | None = None
    """The action, as in the app and in `consent-layer approve <id>`."""
    retry_at: AwareDatetime | None = None
    """When it is worth asking again."""

    @property
    def allowed(self) -> bool:
        return self.decision == "run"


class NotAllowed(ConsentError):
    """The user has not approved the call, or it is denied. Nothing ran."""

    def __init__(self, decision: Decision) -> None:
        super().__init__(decision.reason)
        self.decision = decision


class _Done(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ok: Literal[True]


def installed_command() -> list[str]:
    """What `consent-layer up` installs, in the key directory."""
    base = os.environ.get("XDG_CONFIG_HOME", "")
    config = Path(base) if base.startswith("/") else Path.home() / ".config"
    if not config.is_absolute():
        # Or a program in the current folder could give the answers.
        raise ConsentError("HOME is no full path, so the installed command cannot be found.")
    return [str(config / "consent-layer" / "bin" / "consent-layer"), "guard"]


def _must(decision: Decision) -> None:
    if not decision.allowed:
        raise NotAllowed(decision)


def _same(params: Mapping[str, object], shown: dict[str, Any]) -> None:
    """A list can change while the user reads it."""
    if _plain(params) != shown:
        raise ConsentError("The parameters changed after the question. Nothing ran.")


def _plain(params: Mapping[str, object]) -> dict[str, Any]:
    """The parameters as JSON has them. The user sees exactly these."""
    try:
        shown = _json(params)
        if not isinstance(shown, dict):
            raise TypeError("they have no names")
        return cast(dict[str, Any], shown)
    except (PydanticSerializationError, TypeError, ValueError, RecursionError) as error:
        raise ConsentError(f"The user cannot see these parameters: {error}") from None


def _nothing_else(value: object, shown: Collection[str] = ()) -> None:
    """Refuses an attribute that JSON would leave out: a function can use it."""
    slots = [it.__dict__.get("__slots__", ()) for it in type(value).__mro__]
    names = {name for it in slots for name in ([it] if isinstance(it, str) else it)}
    for name in {*getattr(value, "__dict__", ()), *names} - {"__dict__", "__weakref__", *shown}:
        raise TypeError(f"{type(value).__name__} has {name!r}, which is no field")


def _json(value: Any) -> Any:
    """Never leaves something out: what the user cannot see is refused."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, Enum):
        return _json(value.value)
    if isinstance(value, str):
        _nothing_else(value)
        return str.__str__(value)
    if isinstance(value, int):
        _nothing_else(value)
        return int(value) if abs(value) < _EXACT else int.__repr__(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("JSON has no NaN and no infinite number")
        _nothing_else(value)
        return float(value)
    if isinstance(value, _AS_TEXT):
        if set(getattr(value, "__dict__", ())) - {"_url"}:
            raise TypeError(f"{type(value).__name__} has attributes of its own")
        return to_jsonable_python(value)
    if isinstance(value, BaseModel):
        if value.__pydantic_private__:
            raise TypeError(f"{type(value).__name__} has private attributes")
        # All that it has, also what its class or a serializer hides.
        return _json({**value.__dict__, **(value.__pydantic_extra__ or {})})
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        names = [it.name for it in dataclasses.fields(value)]
        _nothing_else(value, names)
        return {name: _json(getattr(value, name)) for name in names}
    if isinstance(value, Mapping):
        _nothing_else(value)
        if not all(isinstance(key, str) for key in value):
            raise TypeError("a name in it is no text")
        return {str.__str__(key): _json(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, deque)):
        _nothing_else(value)
        return [_json(item) for item in value]
    if isinstance(value, (set, frozenset)):
        _nothing_else(value)
        return sorted((_json(item) for item in value), key=json.dumps)
    raise TypeError(f"{type(value).__name__} cannot be shown")


def _ended(result: R) -> R:
    if inspect.iscoroutine(result):
        result.close()
    elif not (inspect.isgenerator(result) or inspect.isasyncgen(result)):
        return result
    # It would run later, after the report that it ended.
    raise TypeError(
        "The function ran, but it returned something that runs later. That part did not run."
    )


class Consent:
    """One conversation of one agent.

    Make a new object for each conversation, and keep it: it remembers that a tool returned
    something. After that, what the agent does can be the idea of whoever wrote that text, and
    Consent Layer asks about more calls. Call `user_turn()` when the user writes something.
    """

    def __init__(
        self,
        agent: str,
        *,
        session: str | None = None,
        wait: float = 10,
        command: Sequence[str] | None = None,
    ) -> None:
        self.agent = agent
        self.session = session or uuid4().hex
        self.wait = wait
        # The command knows this too. If a report gets lost, only this object does.
        self._read = False
        self._command = list(command) if command is not None else installed_command()

    def guard(
        self,
        action: str,
        params: Mapping[str, object],
        provenance: Provenance = "agent",
        *,
        call: str | None = None,
        risk: Risk | None = None,
        wait: float | None = None,
    ) -> Decision:
        """Asks if this call can run now.

        `action` is `<server>.<tool>`, such as `gmail.send_message`. `call` is a new name for each
        call: give the same one to `finished()` afterwards. `provenance` and `risk` can only make
        the decision stricter. `wait` is how many seconds you wait for the user. After that, the
        answer is `wait`: ask again later with the same parameters.
        """
        return self._until(threading.Event(), action, params, provenance, call, risk, wait)

    def _until(
        self,
        given_up: threading.Event,
        action: str,
        params: Mapping[str, object],
        provenance: Provenance,
        call: str | None,
        risk: Risk | None,
        wait: float | None,
    ) -> Decision:
        until = time.monotonic() + (self.wait if wait is None else wait)
        event: dict[str, object] = {
            "event": "call",
            "session": self.session,
            "call": call or uuid4().hex,
            "agent": self.agent,
            "action": action,
            "params": _plain(params),
            "cwd": os.getcwd(),
            "provenance": "untrusted_content" if self._read else provenance,
            **({} if risk is None else {"risk": risk}),
        }
        while True:
            event["wait_ms"] = round(1000 * min(max(until - time.monotonic(), 0), _WAIT))
            decision = self._ask(event, Decision)
            retry = decision.retry_at
            due = (retry - datetime.now(UTC)).total_seconds() if retry else 0.0
            left = until - time.monotonic()
            # No sense in waiting for a delay that is over later.
            if decision.decision != "wait" or left <= max(due, 0) or given_up.is_set():
                return decision
            event["waiting_for"] = decision.id
            if given_up.wait(min(max(due, 1), left)):
                return decision

    def finished(self, action: str, call: str, ok: bool = True) -> None:
        """Say how a call ended. Always do this: what it returned can now be behind the next call.

        It never fails: the function ran, and an error here must not make anybody run it again.
        """
        self._read = True
        event = {"event": "result", "session": self.session, "call": call, "action": action}
        try:
            self._ask({**event, "ok": ok}, _Done)
        except ConsentError:
            _log.warning("Consent Layer did not hear how %s ended.", action)

    def user_turn(self) -> None:
        """The user wrote something. Never call it for a text that a tool returned."""
        # Before the question: a tool can return something while it is on its way.
        before, self._read = self._read, False
        try:
            self._ask({"event": "user_turn", "session": self.session}, _Done)
        except ConsentError:
            self._read = self._read or before
            raise

    def run(
        self,
        action: str,
        params: Mapping[str, object],
        function: Callable[[], R],
        *,
        provenance: Provenance = "agent",
        risk: Risk | None = None,
        wait: float | None = None,
    ) -> R:
        """Runs `function` if the user agrees to `params`. Raises `NotAllowed` if not."""
        call, shown = uuid4().hex, _plain(params)
        _must(self.guard(action, shown, provenance, call=call, risk=risk, wait=wait))
        ok = False
        try:
            _same(params, shown)
            result = _ended(function())
            ok = True
            return result
        finally:
            self.finished(action, call, ok)

    async def run_async(
        self,
        action: str,
        params: Mapping[str, object],
        function: Callable[[], Awaitable[R]],
        *,
        provenance: Provenance = "agent",
        risk: Risk | None = None,
        wait: float | None = None,
    ) -> R:
        """`run` for a function that returns something to await."""
        call, shown = uuid4().hex, _plain(params)
        _must(await self.guard_async(action, shown, provenance, call=call, risk=risk, wait=wait))
        ok = False
        try:
            _same(params, shown)
            result = _ended(await function())
            ok = True
            return result
        finally:
            # Also if somebody cancels this task: the report still goes out.
            await asyncio.shield(asyncio.to_thread(self.finished, action, call, ok))

    async def guard_async(
        self,
        action: str,
        params: Mapping[str, object],
        provenance: Provenance = "agent",
        *,
        call: str,
        risk: Risk | None = None,
        wait: float | None = None,
    ) -> Decision:
        """`guard` in a thread. If somebody cancels it, it stops asking and reports a late "run"."""
        given_up, first = threading.Event(), threading.Lock()
        said: list[Decision] = []

        def ask() -> Decision:
            said.append(self._until(given_up, action, params, provenance, call, risk, wait))
            # Whoever comes second reports it: this thread or the cancelled task.
            if not first.acquire(blocking=False) and said[0].allowed:
                self.finished(action, call, False)
            return said[0]

        try:
            return await asyncio.to_thread(ask)
        except asyncio.CancelledError:
            given_up.set()
            if not first.acquire(blocking=False) and said[0].allowed:
                await asyncio.shield(asyncio.to_thread(self.finished, action, call, False))
            raise

    def __call__(
        self, action: str, *, risk: Risk | None = None, wait: float | None = None
    ) -> Callable[[Callable[P, R]], Callable[P, R]]:
        """A decorator: each call of the function asks first, with its arguments."""

        def decorate(function: Callable[P, R]) -> Callable[P, R]:
            if inspect.isgeneratorfunction(function) or inspect.isasyncgenfunction(function):
                # It would run later, after the report that it ended.
                raise TypeError("A generator cannot ask first. Return a list instead.")
            signature = inspect.signature(function)

            def named(*args: P.args, **kwargs: P.kwargs) -> dict[str, object]:
                bound = signature.bind(*args, **kwargs)
                # What a default does is shown too.
                bound.apply_defaults()
                return dict(bound.arguments)

            if inspect.iscoroutinefunction(function):

                @functools.wraps(function)
                async def later(*args: P.args, **kwargs: P.kwargs) -> Any:
                    return await self.run_async(
                        action,
                        named(*args, **kwargs),
                        lambda: function(*args, **kwargs),
                        risk=risk,
                        wait=wait,
                    )

                return cast(Callable[P, R], later)

            @functools.wraps(function)
            def now(*args: P.args, **kwargs: P.kwargs) -> R:
                return self.run(
                    action,
                    named(*args, **kwargs),
                    lambda: function(*args, **kwargs),
                    risk=risk,
                    wait=wait,
                )

            return now

        return decorate

    def _ask(self, event: Mapping[str, object], reply: type[Reply]) -> Reply:
        try:
            done = subprocess.run(
                self._command,
                input=json.dumps(event).encode(),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=_TIMEOUT,
                check=True,
            )
            return reply.model_validate_json(done.stdout)
        except FileNotFoundError:
            raise ConsentError(
                f"{self._command[0]} is not there. Start Consent Layer with npx consent-layer up."
            ) from None
        except (OSError, subprocess.SubprocessError, ValidationError):
            raise ConsentError("Consent Layer gave no answer. Nothing ran.") from None
