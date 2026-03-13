#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROUTER_HOME="${TELEGRAM_AI_ROUTER_HOME:-$HOME/.telegram-ai-router}"
LOCAL_ENV_FILE="${SCRIPT_DIR}/.env.router"
INSTALLED_ENV_FILE="${ROUTER_HOME}/env"
IS_INSTALLED_MODE=0
FOREGROUND_MODE=0
PASSTHRU_ARGS=()

for arg in "$@"; do
  case "$arg" in
    --foreground)
      FOREGROUND_MODE=1
      ;;
    *)
      PASSTHRU_ARGS+=("$arg")
      ;;
  esac
done

if [[ "${TELEGRAM_AI_ROUTER_INSTALL:-0}" == "1" ]]; then
  IS_INSTALLED_MODE=1
fi

CONFIG_FILE="$LOCAL_ENV_FILE"
if (( IS_INSTALLED_MODE )); then
  CONFIG_FILE="$INSTALLED_ENV_FILE"
elif [[ ! -f "$CONFIG_FILE" && -f "$INSTALLED_ENV_FILE" ]]; then
  CONFIG_FILE="$INSTALLED_ENV_FILE"
fi

load_env_file() {
  local file="$1"
  set -a
  # shellcheck disable=SC1090
  source "$file"
  set +a
}

has_tty() {
  [[ -t 0 && -t 1 ]]
}

require_node() {
  local node_bin major

  if [[ -n "${NODE_BIN:-}" && -x "${NODE_BIN}" ]]; then
    node_bin="${NODE_BIN}"
  else
    node_bin="$(command -v node || true)"
  fi

  if [[ -z "$node_bin" ]]; then
    echo "Node.js 18+ is required. Install it from https://nodejs.org and run again." >&2
    exit 1
  fi

  major="$("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  if [[ ! "$major" =~ ^[0-9]+$ ]] || (( major < 18 )); then
    echo "Node.js 18+ is required. Current version: $("$node_bin" -v 2>/dev/null || echo unknown)." >&2
    exit 1
  fi

  export NODE_BIN="$node_bin"
}

save_installed_env() {
  local tmp_file
  tmp_file="$(mktemp)"

  mkdir -p "$ROUTER_HOME"
  if [[ -f "$INSTALLED_ENV_FILE" ]]; then
    grep -Ev '^(TELEGRAM_BOT_TOKEN|TELEGRAM_ALLOWED_USER_ID|WORKDIR|DEFAULT_PROVIDER)=' "$INSTALLED_ENV_FILE" > "$tmp_file" || true
  fi

  {
    printf 'TELEGRAM_BOT_TOKEN=%s\n' "$TELEGRAM_BOT_TOKEN"
    printf 'TELEGRAM_ALLOWED_USER_ID=%s\n' "$TELEGRAM_ALLOWED_USER_ID"
    printf 'WORKDIR=%s\n' "${WORKDIR:-~}"
    printf 'DEFAULT_PROVIDER=%s\n' "${DEFAULT_PROVIDER:-codex}"
    cat "$tmp_file"
  } > "${tmp_file}.next"

  mv "${tmp_file}.next" "$INSTALLED_ENV_FILE"
  chmod 600 "$INSTALLED_ENV_FILE"
  rm -f "$tmp_file"
}

prompt_installed_credentials() {
  local token user_id

  echo "Telegram AI Router first-time setup"
  echo "Get your Bot Token from @BotFather and your numeric User ID from @userinfobot."
  echo

  token="${TELEGRAM_BOT_TOKEN:-}"
  while [[ -z "$token" ]]; do
    printf 'Telegram Bot Token: '
    IFS= read -r token
  done

  user_id="${TELEGRAM_ALLOWED_USER_ID:-}"
  while [[ ! "$user_id" =~ ^[0-9]+$ ]]; do
    printf 'Telegram User ID (numbers only): '
    IFS= read -r user_id
  done

  export TELEGRAM_BOT_TOKEN="$token"
  export TELEGRAM_ALLOWED_USER_ID="$user_id"
  save_installed_env

  echo
  echo "Saved configuration to ${INSTALLED_ENV_FILE}"
  if (( FOREGROUND_MODE )); then
    echo "When you want the background agent immediately, run:"
    echo "launchctl kickstart -k gui/$UID/com.telegram-ai-router"
    echo
  fi
}

ensure_credentials() {
  if [[ -n "${TELEGRAM_BOT_TOKEN:-}" && -n "${TELEGRAM_ALLOWED_USER_ID:-}" ]]; then
    return
  fi

  if (( IS_INSTALLED_MODE )); then
    if has_tty; then
      prompt_installed_credentials
      return
    fi

    echo "Telegram AI Router is installed but not configured yet." >&2
    echo "Run '${ROUTER_HOME}/bin/telegram-ai-router --foreground' once in Terminal to finish setup." >&2
    exit 0
  fi

  if [[ -z "${TELEGRAM_BOT_TOKEN:-}" ]]; then
    echo "Missing TELEGRAM_BOT_TOKEN. Create ${LOCAL_ENV_FILE} first." >&2
  fi
  if [[ -z "${TELEGRAM_ALLOWED_USER_ID:-}" ]]; then
    echo "Missing TELEGRAM_ALLOWED_USER_ID. Create ${LOCAL_ENV_FILE} first." >&2
  fi
  exit 1
}

if [[ -f "$CONFIG_FILE" ]]; then
  load_env_file "$CONFIG_FILE"
fi

export WORKDIR="${WORKDIR:-~}"
export DEFAULT_PROVIDER="${DEFAULT_PROVIDER:-codex}"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck disable=SC1090
  source "$NVM_DIR/nvm.sh"
fi

if [[ -d "$NVM_DIR/versions/node" ]]; then
  while IFS= read -r -d '' node_bin_dir; do
    export PATH="${node_bin_dir}:$PATH"
  done < <(find "$NVM_DIR/versions/node" -type d -path '*/bin' -print0 2>/dev/null)
fi

if [[ -z "${FIREBASE_BIN:-}" ]]; then
  FIREBASE_CANDIDATE="$(command -v firebase || true)"
  if [[ -n "$FIREBASE_CANDIDATE" ]]; then
    export FIREBASE_BIN="$FIREBASE_CANDIDATE"
  fi
fi

export ENABLE_REAL_DEPLOY_FROM_BOT="${ENABLE_REAL_DEPLOY_FROM_BOT:-1}"
export BOT_DEPLOY_MODE="${BOT_DEPLOY_MODE:-execute}"

require_node
ensure_credentials

cd "$SCRIPT_DIR"
exec "$NODE_BIN" index.js "${PASSTHRU_ARGS[@]}"
