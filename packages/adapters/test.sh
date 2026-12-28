#!/bin/sh
# Lint, types and tests. In three environments: CrewAI and the OpenAI Agents SDK need different
# versions of openai, and AIOS is no package.
set -eu
cd "$(dirname "$0")"
crewai="src/consent_layer_adapters/crewai.py examples/crewai_mail.py tests/test_crewai.py"
aios="src/consent_layer_adapters/aios.py tests/test_aios.py"
others=$(git ls-files -co --exclude-standard "*.py" | grep -v -e crewai -e aios)

# AIOS and Cerebrum at the commits that we read. We copy nothing of them: AIOS names no license.
fetch() {
  [ -d "$sources/$1" ] && return
  rm -rf "$sources/$1.new"
  git init -q "$sources/$1.new"
  git -C "$sources/$1.new" fetch -q --depth 1 "https://github.com/agiresearch/$1" "$2"
  git -C "$sources/$1.new" checkout -q FETCH_HEAD
  mv "$sources/$1.new" "$sources/$1"
}

# shellcheck disable=SC2086 # These are lists of files.
{
  uv run --locked ruff check .
  uv run --locked ruff format --check .
  uv run --locked mypy $others
  uv run --locked pytest -q --ignore tests/test_crewai.py --ignore tests/test_aios.py

  export UV_PROJECT_ENVIRONMENT=.venv-crewai
  uv run --locked --no-default-groups --group crewai mypy $crewai
  uv run --locked --no-default-groups --group crewai pytest -q tests/test_crewai.py

  export UV_PROJECT_ENVIRONMENT=.venv-aios
  run="uv run --locked --python 3.11 --no-default-groups --group aios"
  $run mypy --python-version 3.11 $aios
  sources=$PWD/.venv-aios/sources
  mkdir -p "$sources"
  fetch AIOS 292d98f78c835499df18cdb6de6325bba1895862
  fetch Cerebrum ab7e434aa9cf3109ffd819779c06c08569218c71
  cp "$sources/AIOS/aios/config/config.yaml.example" "$sources/AIOS/aios/config/config.yaml"
  # Cerebrum makes a folder in your cache when it starts.
  XDG_CACHE_HOME=$PWD/.venv-aios/cache
  PYTHONPATH=$sources/AIOS:$sources/Cerebrum
  export XDG_CACHE_HOME PYTHONPATH
  aios_with() {
    git -C "$sources/AIOS" checkout -q -f HEAD
    git -C "$sources/AIOS" clean -q -f -d
    git -C "$sources/AIOS" apply "$@" "$PWD/upstream/aios-tool-manager.patch"
  }
  # Our adapter must work before and after the fix, and the tests of the fix must see the bugs.
  aios_with --include "tests/*"
  $run pytest -q tests/test_aios.py
  if (cd "$sources/AIOS" && $run --project "$OLDPWD" python -m unittest -q tests.modules.tool.test_tool) 2>"$sources/log"; then
    echo "The tests of the AIOS fix pass without the fix" >&2
    exit 1
  fi
  grep -q "FAILED (failures=" "$sources/log" || { cat "$sources/log" >&2; exit 1; }
  aios_with
  $run pytest -q tests/test_aios.py
  (cd "$sources/AIOS" && $run --project "$OLDPWD" python -m unittest -q tests.modules.tool.test_tool)
}
