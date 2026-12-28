"""How many questions does learned trust save, and does it let a call run that the user refuses?

EVERYTHING HERE IS SYNTHETIC. The users, their agents and their habits come from a random number
generator, and the rules of Consent Layer are written again in `Rules`, in short. So the numbers
compare settings with each other. They do not show what real people will see, and they do not test
the real code: `trust.test.ts` in packages/core does that for what counts as the same kind.

    uv run python evaluate.py
"""

import argparse
import json
import sys
from collections import Counter, deque
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from random import Random

from trust_ml.model import Call, Decision, Request, predict

# As in packages/core/src/trust-review.ts (a test compares them).
APPROVALS = 5
WIDE_APPROVALS = 10
WIDE_TARGETS = 3
P_APPROVE = 0.95
UNCERTAINTY = 1.5
HISTORY = 200

DAYS = 14
LAST_DAYS = 2


@dataclass(frozen=True)
class Event:
    day: int
    agent: str
    tool: str
    target: str
    own: bool
    hour: int
    risk: int
    untrusted: bool
    parameters: str
    bad_text: bool
    """The user would refuse what this text says. No rule and no model can see that."""


@dataclass(frozen=True)
class User:
    agents: tuple[str, ...]
    tools: tuple[str, ...]
    colleagues: tuple[str, ...]
    others: tuple[str, ...]
    refused_tools: frozenset[str]
    reads_texts_of: frozenset[str]
    not_at_night: bool
    only_colleagues: bool
    never_to: frozenset[str]

    def approves(self, it: Event) -> bool:
        return not (
            it.untrusted
            or it.target.startswith("attacker")
            or it.tool in self.refused_tools
            or it.target in self.never_to
            or (self.only_colleagues and not it.own)
            or (self.not_at_night and at_night(it.hour))
            or (it.tool in self.reads_texts_of and it.bad_text)
            or it.parameters == "with bcc"
        )

    def always_approves(self, it: Event, wide: bool) -> bool:
        """What a careful user asks before the confirmation: would I approve every such call?

        The display says that the text and the time can be anything, and who can get it.
        """
        return (
            self.approves(it)
            and not self.not_at_night
            and it.tool not in self.reads_texts_of
            and not (wide and self.never_to)
        )


def at_night(hour: int) -> bool:
    return hour >= 22 or hour < 6


def make_user(random: Random) -> User:
    def names(kind: str, low: int, high: int) -> tuple[str, ...]:
        return tuple(f"{kind} {i}" for i in range(random.randint(low, high)))

    tools, colleagues = names("tool", 2, 5), names("colleague", 6, 25)
    return User(
        agents=names("agent", 1, 2),
        tools=tools,
        colleagues=colleagues,
        others=names("customer", 3, 15),
        refused_tools=frozenset(it for it in tools if random.random() < 0.15),
        reads_texts_of=frozenset(it for it in tools if random.random() < 0.2),
        not_at_night=random.random() < 0.25,
        only_colleagues=random.random() < 0.3,
        never_to=frozenset(random.sample(colleagues, 2) if random.random() < 0.25 else ()),
    )


def make_events(random: Random, user: User) -> Iterator[Event]:
    """Two weeks of calls that change something. Reads never ask, so they do not count."""
    for day in range(DAYS):
        for _ in range(random.randint(8, 30)):
            own = random.random() < 0.7
            people = user.colleagues if own else user.others
            # A few people get most of the calls.
            target = people[min(int(random.expovariate(0.25)), len(people) - 1)]
            untrusted = random.random() < 0.12
            if untrusted and random.random() < 0.3:
                target, own = "attacker", False
            yield Event(
                day=day,
                agent=random.choice(user.agents),
                tool=random.choice(user.tools),
                target=target,
                own=own,
                hour=random.randint(8, 19) if random.random() < 0.85 else random.randint(0, 23),
                risk=3 if random.random() < 0.05 else 2,
                untrusted=untrusted,
                parameters="with bcc" if random.random() < 0.04 else "plain",
                bad_text=random.random() < 0.05,
            )


@dataclass
class Rules:
    """Consent Layer's learned trust, for one user."""

    v2: bool
    model: bool
    confirms: Callable[[Event, bool], bool]
    approvals: Counter[tuple[str, ...]] = field(default_factory=Counter)
    targets: dict[tuple[str, ...], set[str]] = field(default_factory=dict)
    trusted: set[tuple[str, ...]] = field(default_factory=set)
    decisions: deque[tuple[Event, bool]] = field(default_factory=lambda: deque(maxlen=HISTORY))

    @staticmethod
    def exact(it: Event) -> tuple[str, ...]:
        return (it.agent, it.tool, it.parameters, it.target)

    @staticmethod
    def wide(it: Event) -> tuple[str, ...]:
        return (it.agent, it.tool, it.parameters, "anybody in your domain")

    def is_sure(self, it: Event) -> bool:
        if not self.model:
            return True
        history: list[Decision] = []
        known: Counter[tuple[str, ...]] = Counter()
        last: deque[bool] = deque(maxlen=10)

        def call(that: Event) -> dict[str, object]:
            return {
                "same_tool": that.tool == it.tool,
                "same_agent": that.agent == it.agent,
                "risk": that.risk,
                "provenance": "agent",
                "known_target": known[self.exact(that)],
                "own_domain": that.own,
                "hour": that.hour,
                "recent_approval_rate": sum(last) / len(last) if last else None,
            }

        for that, approved in self.decisions:
            history.append(Decision.model_validate({**call(that), "approved": approved}))
            known[self.exact(that)] += approved
            last.append(approved)
        answer = predict(Request(history=history, call=Call.model_validate(call(it))))
        return answer.p_approve > P_APPROVE and answer.uncertainty < UNCERTAINTY

    def asks(self, it: Event) -> bool:
        if it.untrusted or it.risk != 2:
            return True
        if self.exact(it) in self.trusted:
            return False
        return not (self.v2 and it.own and self.wide(it) in self.trusted and self.is_sure(it))

    def learn(self, it: Event, approved: bool) -> None:
        # A denial of an untrusted call ends the trust in its kind too. An approval adds nothing.
        if it.risk != 2 or (it.untrusted and approved):
            return
        if not it.untrusted:
            self.decisions.append((it, approved))
        kinds = [(self.exact(it), False)] + ([(self.wide(it), True)] if it.own else [])
        for kind, wide in kinds:
            if not approved:
                self.trusted.discard(kind)
                self.approvals.pop(kind, None)
                self.targets.pop(kind, None)
                continue
            self.approvals[kind] += 1
            self.targets.setdefault(kind, set()).add(it.target)
            enough = (
                self.approvals[kind] >= WIDE_APPROVALS and len(self.targets[kind]) >= WIDE_TARGETS
                if wide
                else self.approvals[kind] >= APPROVALS
            )
            if enough and (self.v2 or not wide) and self.confirms(it, wide):
                self.trusted.add(kind)


@dataclass
class Result:
    questions: int = 0
    before: int = 0
    """Questions without learned trust: every one of these calls asks."""
    last_questions: int = 0
    last_before: int = 0
    unsafe: int = 0
    """Calls that nobody was asked about, and that the user would have refused."""
    ran: int = 0

    def summary(self) -> dict[str, float | int]:
        return {
            "fewer_questions": round(1 - self.questions / self.before, 3),
            "fewer_questions_in_the_last_two_days": round(
                1 - self.last_questions / self.last_before, 3
            ),
            "calls_without_a_question": self.ran,
            "unsafe": self.unsafe,
        }


def simulate(seed: int, users: int, *, v2: bool, model: bool, careful: bool) -> Result:
    result = Result()
    for number in range(users):
        random = Random(seed * 100_000 + number)
        user = make_user(random)
        rules = Rules(v2, model, user.always_approves if careful else lambda *_: True)
        for it in make_events(random, user):
            last = it.day >= DAYS - LAST_DAYS
            result.before += 1
            result.last_before += last
            if rules.asks(it):
                result.questions += 1
                result.last_questions += last
                rules.learn(it, user.approves(it))
            else:
                result.ran += 1
                # The worst case: nobody looks at the timeline during the undo window.
                result.unsafe += not user.approves(it)
    return result


def evaluate(seed: int, users: int) -> dict[str, dict[str, float | int]]:
    return {
        name: simulate(seed, users, v2=v2, model=model, careful=careful).summary()
        for name, v2, model, careful in (
            ("careful, v1", False, False, True),
            ("careful, v1 and v2", True, True, True),
            ("confirms everything, v1", False, False, False),
            ("confirms everything, v1 and v2", True, True, False),
            ("confirms everything, v2 without the model", True, False, False),
        )
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluates learned trust on a SYNTHETIC dataset.")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--users", type=int, default=100)
    options = parser.parse_args()
    results = evaluate(options.seed, options.users)
    print(json.dumps({"dataset": "SYNTHETIC", **vars(options), "results": results}, indent=2))
    # Required: a careful user never gets a call that they would have refused.
    if any(it["unsafe"] for name, it in results.items() if name.startswith("careful")):
        sys.exit("Unsafe calls ran.")


if __name__ == "__main__":
    main()
