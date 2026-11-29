#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${MUSE_AGENT_DATA_DIR:-$HOME/.local/share/MuseAgent}"
RUNTIME_DIR="${MUSE_AGENT_WSL_HOME:-$DATA_DIR/runtime}"
PYTHON_BIN="$RUNTIME_DIR/.venv/bin/python"

if [ ! -x "$PYTHON_BIN" ]; then
  echo "Chạy scripts/setup-wsl.sh trước." >&2
  exit 1
fi

export DISPLAY="${DISPLAY:-:0}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"
export PYTHONPYCACHEPREFIX="$RUNTIME_DIR/cache/pycache"
cd "$SOURCE_ROOT"
echo "Muse Agent WSL backend: http://127.0.0.1:${MUSE_AGENT_PORT:-8766} (Ctrl+C để dừng)"
exec "$PYTHON_BIN" -m backend
