import numpy as np
import pytest
from pydantic import ValidationError

from trust_ml.model import MAX_HISTORY, Call, Decision, Request, features, fit, predict

CALL = Call(
    same_tool=True,
    same_agent=True,
    risk=2,
    provenance="agent",
    known_target=0,
    own_domain=True,
    hour=11,
    recent_approval_rate=1.0,
)


def decision(approved: bool = True, **over: object) -> Decision:
    return Decision(**{**CALL.model_dump(), "approved": approved, **over})


def colleagues(count: int) -> list[Decision]:
    """Approvals in working hours, each second one of a new colleague."""
    return [
        decision(known_target=0 if i % 2 == 0 else i // 4, hour=9 + i % 9) for i in range(count)
    ]


def sure(history: list[Decision], **over: object) -> bool:
    """As the API uses the answer (TRUST_MODEL in core)."""
    call = Call(**{**CALL.model_dump(), **over})
    answer = predict(Request(history=history, call=call))
    return answer.p_approve > 0.95 and answer.uncertainty < 1.5


def test_knows_nothing_without_your_decisions() -> None:
    assert not sure([])
    assert not sure(colleagues(5))


def test_is_sure_after_many_approvals_of_new_colleagues() -> None:
    assert sure(colleagues(40))


@pytest.mark.parametrize(
    "other",
    [
        {"hour": 3},
        {"own_domain": False},
        {"same_tool": False},
        {"risk": 3},
        {"provenance": "untrusted_content"},
        {"provenance": "unknown"},
    ],
)
def test_is_not_sure_about_what_you_never_decided(other: dict[str, object]) -> None:
    assert not sure(colleagues(40), **other)


def test_one_denial_is_enough_to_ask_again() -> None:
    history = [*colleagues(40), decision(False)]
    assert not sure(history, recent_approval_rate=0.9)


def test_learns_what_you_deny() -> None:
    at_night = [decision(False, hour=2, recent_approval_rate=0.5) for _ in range(10)]
    history = [*at_night, *colleagues(30)]
    day = predict(Request(history=history, call=CALL))
    night = predict(Request(history=history, call=CALL.model_copy(update={"hour": 2})))
    assert night.p_approve < 0.5
    assert day.p_approve > night.p_approve + 0.2


def test_more_evidence_gives_less_uncertainty() -> None:
    answers = [predict(Request(history=colleagues(n), call=CALL)) for n in (0, 10, 40)]
    assert [a.uncertainty for a in answers] == sorted(
        (a.uncertainty for a in answers), reverse=True
    )
    assert [a.p_approve for a in answers] == sorted(a.p_approve for a in answers)


def test_always_settles() -> None:
    """Whatever the decisions are: random, all the same, contradictions."""
    random = np.random.default_rng(1)
    for count in (1, 50, MAX_HISTORY):
        for share in (0.0, 0.5, 1.0):
            history = [
                decision(
                    bool(random.random() < share),
                    same_tool=bool(random.random() < 0.5),
                    risk=int(random.integers(0, 4)),
                    known_target=int(random.integers(0, 1000)),
                    own_domain=bool(random.random() < 0.5),
                    hour=int(random.integers(0, 24)),
                    recent_approval_rate=float(random.random()),
                )
                for _ in range(count)
            ]
            weights = fit(history).weights
            assert np.isfinite(weights).all()
            answer = predict(Request(history=history, call=CALL))
            assert 0 <= answer.p_approve <= 1


def test_each_feature_is_small() -> None:
    call = CALL.model_copy(update={"known_target": 1000, "risk": 0, "recent_approval_rate": None})
    assert np.abs(features(call)).max() <= 2


@pytest.mark.parametrize(
    "wrong",
    [
        {"risk": 4},
        {"risk": "2"},
        {"hour": 24},
        {"recent_approval_rate": float("nan")},
        {"known_target": -1},
        {"provenance": "somebody"},
        {"target": "sam@example.com"},
    ],
)
def test_takes_only_what_it_knows(wrong: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        Call(**{**CALL.model_dump(), **wrong})


def test_takes_no_endless_history() -> None:
    with pytest.raises(ValidationError):
        Request(history=[decision()] * (MAX_HISTORY + 1), call=CALL)
