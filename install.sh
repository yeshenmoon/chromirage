#!/bin/sh
# Local Chromium one-command installer (macOS / Linux).
#
#   sh install.sh            # install or repair, then verify
#   sh install.sh --check    # verify only, change nothing
#   sh install.sh --yes      # non-interactive (the installer never prompts)
#
# POSIX sh, not bash-only: tested with macOS /bin/sh (bash 3.2 in POSIX mode) and dash.
# All real work lives in scripts/lib/bootstrap.mjs so it can be tested; this file only finds Node.

set -eu

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' "ERROR: Node.js was not found on PATH." >&2
  printf '%s\n' "Install Node.js 20+ (22.12+ recommended): https://nodejs.org/en/download" >&2
  printf '%s\n' "macOS: brew install node | Debian/Ubuntu: sudo apt-get install -y nodejs npm" >&2
  printf '%s\n' "Then re-run: sh install.sh" >&2
  exit 1
fi

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')
case "$NODE_MAJOR" in
  ''|*[!0-9]*) NODE_MAJOR=0 ;;
esac
if [ "$NODE_MAJOR" -lt 20 ]; then
  NODE_VERSION=$(node --version 2>/dev/null || printf 'unknown')
  if [ "${LC_JSON:-}" = "1" ]; then
    printf '%s\n' '{"ok":false,"layout":null,"packageDir":null,"steps":[{"name":"node","ok":false,"skipped":false,"detail":"Node.js is too old; need Node.js >= 20 (22.12+ recommended)"}],"nextStep":"nvm install 22 && nvm use 22","reason":"Node.js too old"}'
  else
    printf '%s\n' "ERROR: Node.js $NODE_VERSION is too old; Local Chromium needs Node.js >= 20 (22.12+ recommended)." >&2
    printf '%s\n' "Fix: install Node.js 22 LTS from https://nodejs.org/en/download" >&2
    printf '%s\n' "     or: nvm install 22 && nvm use 22" >&2
    printf '%s\n' "Then re-run: sh install.sh" >&2
  fi
  exit 1
fi

exec node "$SCRIPT_DIR/scripts/lib/bootstrap.mjs" "$@"
