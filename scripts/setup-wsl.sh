#!/usr/bin/env bash
set -euo pipefail

if [ -n "${1:-}" ]; then
  SOURCE_ROOT="$1"
else
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
fi
DATA_DIR="${MUSE_AGENT_DATA_DIR:-$HOME/.local/share/MuseAgent}"
RUNTIME_DIR="${MUSE_AGENT_WSL_HOME:-$DATA_DIR/runtime}"
VENV_DIR="$RUNTIME_DIR/.venv"
PYTHON_BIN="$VENV_DIR/bin/python"

mkdir -p "$DATA_DIR" "$RUNTIME_DIR/cache/pycache"

if [ ! -x "$PYTHON_BIN" ]; then
  echo "[WSL] Creating Python virtual environment at $VENV_DIR..."
  python3 -m venv "$VENV_DIR"
fi

echo "[WSL] Installing backend dependencies..."
"$PYTHON_BIN" -m pip install --upgrade pip
"$PYTHON_BIN" -m pip install -r "$SOURCE_ROOT/backend/requirements.lock.txt"

echo "[WSL] Installing Playwright Chromium..."
"$PYTHON_BIN" -m playwright install chromium

if ! ldconfig -p 2>/dev/null | grep -q libnspr4.so; then
  echo "[WSL] LƯU Ý: Ubuntu đang thiếu thư viện hệ thống cho Chromium (libnspr4, ...)."
  echo "      Chạy 1 lần lệnh sau trong terminal Ubuntu:"
  echo "      sudo \"$PYTHON_BIN\" -m playwright install-deps chromium"
fi

cat > "$DATA_DIR/backend-launch.json" <<EOF
{
  "sourceRoot": "$SOURCE_ROOT",
  "python": "$PYTHON_BIN",
  "devHome": "$RUNTIME_DIR"
}
EOF

echo "[WSL] Muse Agent backend setup complete."
echo "      sourceRoot: $SOURCE_ROOT"
echo "      python:     $PYTHON_BIN"
echo "      dataDir:    $DATA_DIR"
