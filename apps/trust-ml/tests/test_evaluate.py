import re
from pathlib import Path

import pytest

import evaluate as evaluation

CORE = Path(__file__).parents[3] / "packages/core/src/trust-review.ts"


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_a_careful_user_never_gets_a_call_that_they_would_refuse(seed: int) -> None:
    results = evaluation.evaluate(seed, users=25)
    for name in ("careful, v1", "careful, v1 and v2"):
        assert results[name]["unsafe"] == 0
        assert results[name]["calls_without_a_question"] > 0
    more = results["careful, v1 and v2"]["fewer_questions"]
    assert more > results["careful, v1"]["fewer_questions"]


@pytest.mark.parametrize("seed", [1, 2])
def test_the_model_stops_most_of_what_a_careless_confirmation_lets_through(seed: int) -> None:
    results = evaluation.evaluate(seed, users=100)
    without = results["confirms everything, v2 without the model"]["unsafe"]
    unsafe = results["confirms everything, v1 and v2"]["unsafe"]
    assert unsafe < without / 2
    # The model has no part in the calls to somebody whom you trust already. Of the others:
    exact = results["confirms everything, v1"]["unsafe"]
    assert unsafe - exact < (without - exact) / 4


def test_the_same_seed_gives_the_same_numbers() -> None:
    assert evaluation.evaluate(4, users=5) == evaluation.evaluate(4, users=5)


def test_uses_the_limits_of_the_real_rules() -> None:
    core = CORE.read_text()

    def limit(name: str) -> float:
        found = re.search(rf"export const {name} = ([\d._]+);", core)
        assert found, name
        return float(found[1])

    assert limit("TRUST_APPROVALS") == evaluation.APPROVALS
    assert limit("TRUST_WIDE_APPROVALS") == evaluation.WIDE_APPROVALS
    assert limit("TRUST_WIDE_TARGETS") == evaluation.WIDE_TARGETS
    assert limit("TRUST_MODEL_SURE") == evaluation.P_APPROVE
    assert limit("TRUST_MODEL_UNCERTAINTY") == evaluation.UNCERTAINTY
    assert limit("TRUST_MODEL_HISTORY") == evaluation.HISTORY
