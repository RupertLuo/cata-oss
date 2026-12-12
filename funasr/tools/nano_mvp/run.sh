#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VENV="$ROOT/.deps/funasr-nano-mvp/venv"

if [[ ! -x "$VENV/bin/python" ]]; then
  "$ROOT/tools/nano_mvp/bootstrap.sh"
fi

exec "$VENV/bin/python" "$ROOT/tools/nano_mvp/nano_file_mvp.py" "$@"
