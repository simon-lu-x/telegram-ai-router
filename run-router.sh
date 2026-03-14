#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROUTER_HOME="${COCONUT_AI_HOME:-${TELEGRAM_AI_ROUTER_HOME:-$HOME/.coconut-ai}}"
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

if [[ "${COCONUT_AI_INSTALL:-${TELEGRAM_AI_ROUTER_INSTALL:-0}}" == "1" ]]; then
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
  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*$ ]] || [[ "$line" =~ ^[[:space:]]*# ]]; then
      continue
    fi
    if [[ ! "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      echo "Ignoring unsafe config line in ${file}: ${line}" >&2
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    if [[ "$value" =~ ^\"(.*)\"$ ]]; then
      value="${BASH_REMATCH[1]}"
    elif [[ "$value" =~ ^\'(.*)\'$ ]]; then
      value="${BASH_REMATCH[1]}"
    fi
    export "${key}=${value}"
  done < "$file"
}

write_env_assignment() {
  local key="$1"
  local value="${2//$'\n'/ }"
  value="${value//\'/\'\\\'\'}"
  printf "%s='%s'\n" "$key" "$value"
}

preserve_safe_env_lines() {
  local file="$1"
  local line
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*$ ]] || [[ "$line" =~ ^[[:space:]]*# ]]; then
      printf '%s\n' "$line"
      continue
    fi
    if [[ ! "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      continue
    fi
    case "${BASH_REMATCH[1]}" in
      TELEGRAM_BOT_TOKEN|TELEGRAM_ALLOWED_USER_ID|WORKDIR|DEFAULT_PROVIDER)
        continue
        ;;
    esac
    printf '%s\n' "$line"
  done < "$file"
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
  preserve_safe_env_lines "$INSTALLED_ENV_FILE" > "$tmp_file"

  {
    write_env_assignment "TELEGRAM_BOT_TOKEN" "$TELEGRAM_BOT_TOKEN"
    write_env_assignment "TELEGRAM_ALLOWED_USER_ID" "$TELEGRAM_ALLOWED_USER_ID"
    write_env_assignment "WORKDIR" "${WORKDIR:-~}"
    write_env_assignment "DEFAULT_PROVIDER" "${DEFAULT_PROVIDER:-codex}"
    cat "$tmp_file"
  } > "${tmp_file}.next"

  mv "${tmp_file}.next" "$INSTALLED_ENV_FILE"
  chmod 600 "$INSTALLED_ENV_FILE"
  rm -f "$tmp_file"
}

prompt_installed_credentials() {
  local token user_id

  echo "Coconut AI first-time setup"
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
    echo "launchctl kickstart -k gui/$UID/com.coconut-ai"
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

    echo "Coconut AI is installed but not configured yet." >&2
    echo "Run '${ROUTER_HOME}/bin/coconut-ai --foreground' once in Terminal to finish setup." >&2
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
export ATTACHMENTS_DIR="${ATTACHMENTS_DIR:-$ROUTER_HOME/attachments}"
export COCONUT_AI_HOME="${COCONUT_AI_HOME:-$ROUTER_HOME}"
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

export ENABLE_REAL_DEPLOY_FROM_BOT="${ENABLE_REAL_DEPLOY_FROM_BOT:-0}"
export BOT_DEPLOY_MODE="${BOT_DEPLOY_MODE:-suggest}"

require_node
ensure_credentials

cd "$SCRIPT_DIR"
if (( ${#PASSTHRU_ARGS[@]} > 0 )); then
  exec "$NODE_BIN" index.js "${PASSTHRU_ARGS[@]}"
fi
exec "$NODE_BIN" index.js
