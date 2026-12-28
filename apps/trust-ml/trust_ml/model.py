"""How sure is it that the user would approve this call?

A logistic regression per user, on top of one fixed prior for everybody. The prior says what we
expect before the user decided anything. Each decision moves the weights away from it. The Laplace
approximation gives how far the weights can still be from the truth, so a kind of call that the user
never decided about gets a high uncertainty.
"""

from dataclasses import dataclass
from math import cos, pi, sin
from typing import Annotated, Literal

import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel, ConfigDict, Field

type Vector = NDArray[np.float64]

MAX_HISTORY = 500


class Model(BaseModel):
    # Nothing is converted, and an unknown field is an error: the API must say what we expect.
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True, allow_inf_nan=False)


class Call(Model):
    """What the API tells about a call. Never an address, a name or a text."""

    same_tool: bool
    """The tool of the call to judge."""
    same_agent: bool
    risk: Annotated[int, Field(ge=0, le=3)]
    provenance: Literal["user", "agent", "unknown", "untrusted_content"]
    known_target: Annotated[int, Field(ge=0, le=1000)]
    """How often the user approved a call to exactly these targets before."""
    own_domain: bool
    """Everybody who gets it is in the user's own domains."""
    hour: Annotated[int, Field(ge=0, le=23)]
    recent_approval_rate: Annotated[float, Field(ge=0, le=1)] | None
    """Of the user's last ten decisions before this one. None: there are no decisions."""


class Decision(Call):
    approved: bool


class Request(Model):
    history: Annotated[list[Decision], Field(max_length=MAX_HISTORY)]
    """Oldest first."""
    call: Call


class Answer(Model):
    p_approve: Annotated[float, Field(ge=0, le=1)]
    uncertainty: Annotated[float, Field(ge=0)]
    """Standard deviation of the log odds."""


# One row for each weight: what it is for, the prior's mean and its standard deviation.
_PRIOR = (
    ("always", 0.0, 1.0),
    ("same tool", 0.0, 1.0),
    ("same agent", 0.0, 0.5),
    ("risk above 2", -2.0, 1.0),
    ("untrusted content", -3.0, 0.5),
    ("nobody knows the source", -0.5, 0.5),
    ("known target", 1.5, 1.0),
    ("own domain", 0.5, 1.0),
    ("other domain", -0.5, 1.0),
    ("time of day, sine", 0.0, 1.0),
    ("time of day, cosine", 0.0, 1.0),
    ("recent approvals", 1.0, 1.0),
)
_MEAN: Vector = np.array([mean for _, mean, _ in _PRIOR])
_PRECISION: Vector = np.diag([1 / deviation**2 for _, _, deviation in _PRIOR])


def features(call: Call) -> Vector:
    angle = 2 * pi * call.hour / 24
    rate = call.recent_approval_rate
    return np.array(
        [
            1.0,
            call.same_tool,
            call.same_agent,
            call.risk - 2,
            call.provenance == "untrusted_content",
            call.provenance == "unknown",
            min(call.known_target, 5) / 5,
            call.own_domain,
            not call.own_domain,
            sin(angle),
            cos(angle),
            0.0 if rate is None else 2 * rate - 1,
        ],
        dtype=np.float64,
    )


def _sigmoid(x: Vector) -> Vector:
    result: Vector = 1 / (1 + np.exp(-np.clip(x, -30, 30)))
    return result


@dataclass(frozen=True)
class Fitted:
    weights: Vector
    precision: Vector


def fit(history: list[Decision]) -> Fitted:
    """The most likely weights (Newton's method), and how sure each one is."""
    if not history:
        return Fitted(_MEAN, _PRECISION)
    x = np.stack([features(it) for it in history])
    y = np.array([it.approved for it in history], dtype=np.float64)
    weights = _MEAN.copy()
    precision = _PRECISION
    for _ in range(50):
        p = _sigmoid(x @ weights)
        gradient = x.T @ (y - p) - _PRECISION @ (weights - _MEAN)
        precision = (x.T * (p * (1 - p))) @ x + _PRECISION
        step = np.linalg.solve(precision, gradient)
        # The log posterior is concave, but a full Newton step can still jump over its top.
        weights = weights + step * min(1.0, 2.0 / max(float(np.abs(step).max()), 1e-12))
        if float(np.abs(step).max()) < 1e-8:
            return Fitted(weights, precision)
    raise ArithmeticError("the model did not settle")


def predict(request: Request) -> Answer:
    fitted = fit(request.history)
    x = features(request.call)
    mean = float(x @ fitted.weights)
    variance = float(x @ np.linalg.solve(fitted.precision, x))
    # The average over all weights that fit (MacKay): less sure than the best weights alone say.
    logit = mean / (1 + pi * variance / 8) ** 0.5
    return Answer(p_approve=float(_sigmoid(np.array(logit))), uncertainty=variance**0.5)
