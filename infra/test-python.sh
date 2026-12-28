#!/bin/sh
# Lint, types and tests of each Python project given as an argument.
set -eu
for project in "$@"; do
  (
    cd "$project"
    uv run --locked ruff check .
    uv run --locked ruff format --check .
    uv run --locked mypy
    uv run --locked pytest -q
  )
done
