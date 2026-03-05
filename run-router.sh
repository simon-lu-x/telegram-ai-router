#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env.router"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  source "$ENV_FILE"
  set +a
fi

: "${TELEGRAM_BOT_TOKEN:?Missing TELEGRAM_BOT_TOKEN}"
: "${TELEGRAM_ALLOWED_USER_ID:?Missing TELEGRAM_ALLOWED_USER_ID}"

export WORKDIR="${WORKDIR:-~}"
export DEFAULT_PROVIDER="${DEFAULT_PROVIDER:-codex}"

# Ensure launchd-started process can discover nvm-installed CLIs.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck disable=SC1090
  source "$NVM_DIR/nvm.sh"
fi

if [[ -d "$NVM_DIR/versions/node" ]]; then
  setopt local_options null_glob
  for node_bin_dir in "$NVM_DIR"/versions/node/*/bin; do
    if [[ -d "$node_bin_dir" ]]; then
      export PATH="$node_bin_dir:$PATH"
    fi
  done
fi

if [[ -z "${FIREBASE_BIN:-}" ]]; then
  FIREBASE_CANDIDATE="$(command -v firebase || true)"
  if [[ -n "$FIREBASE_CANDIDATE" ]]; then
    export FIREBASE_BIN="$FIREBASE_CANDIDATE"
  fi
fi

export ENABLE_REAL_DEPLOY_FROM_BOT="${ENABLE_REAL_DEPLOY_FROM_BOT:-1}"
export BOT_DEPLOY_MODE="${BOT_DEPLOY_MODE:-execute}"

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
: "${NODE_BIN:?Node.js is required in PATH or set NODE_BIN explicitly}"

cd "$SCRIPT_DIR"
exec "$NODE_BIN" index.js
