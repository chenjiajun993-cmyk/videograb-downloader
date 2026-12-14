#!/bin/bash
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.pyenv/shims:/usr/bin:/bin:$PATH"
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG_FILE="$HOME/.videograb-idm/host-stderr.log"
mkdir -p "$HOME/.videograb-idm" 2>/dev/null || true

# Record any startup stderr for instant diagnostics (never write to stdout — stdout is Chrome Native Messaging protocol!)
exec 2>>"$LOG_FILE"

# Prefer Python inside local venv if created by install-mac.command
if [ -x "$DIR/.venv/bin/python3" ]; then
  exec "$DIR/.venv/bin/python3" -u "$DIR/host.py"
fi

# Otherwise pick Homebrew / framework / pyenv / system python3
for py in \
  /opt/homebrew/bin/python3 \
  /usr/local/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/Current/bin/python3 \
  "$HOME/.pyenv/shims/python3" \
  /usr/bin/python3 \
  "$(command -v python3 2>/dev/null)"; do
  if [ -n "$py" ] && [ -x "$py" ]; then
    exec "$py" -u "$DIR/host.py"
  fi
done

echo "[VideoGrab host.sh] python3 not found in PATH=$PATH" >&2
exit 1
