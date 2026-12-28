#!/bin/sh
# Lint, types and tests. Twice, because CrewAI and the OpenAI Agents SDK need different versions of
# openai.
set -eu
cd "$(dirname "$0")"
crewai="src/consent_layer_adapters/crewai.py examples/crewai_mail.py tests/test_crewai.py"
others=$(git ls-files -co --exclude-standard "*.py" | grep -v crewai)

# shellcheck disable=SC2086 # These are lists of files.
{
  uv run --locked ruff check .
  uv run --locked ruff format --check .
  uv run --locked mypy $others
  uv run --locked pytest -q --ignore tests/test_crewai.py

  export UV_PROJECT_ENVIRONMENT=.venv-crewai
  uv run --locked --no-default-groups --group crewai mypy $crewai
  uv run --locked --no-default-groups --group crewai pytest -q tests/test_crewai.py
}
