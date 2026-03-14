#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${INSTALL_BASE_URL:-https://coconut-ai-router.web.app}"
INSTALL_ROOT="${COCONUT_AI_HOME:-${TELEGRAM_AI_ROUTER_HOME:-$HOME/.coconut-ai}}"
RELEASES_DIR="${INSTALL_ROOT}/releases"
CURRENT_LINK="${INSTALL_ROOT}/current"
BIN_DIR="${INSTALL_ROOT}/bin"
LOG_DIR="${INSTALL_ROOT}/logs"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
SERVICE_ID="com.coconut-ai"
LEGACY_SERVICE_ID="com.telegram-ai-router"
PLIST_PATH="${LAUNCH_AGENTS_DIR}/${SERVICE_ID}.plist"
LEGACY_PLIST_PATH="${LAUNCH_AGENTS_DIR}/${LEGACY_SERVICE_ID}.plist"
ZIP_URL="${BASE_URL}/downloads/coconut-ai-latest.zip"
SHA_URL="${BASE_URL}/downloads/coconut-ai-latest.sha256"
COMMIT_URL="${BASE_URL}/downloads/coconut-ai-latest.commit"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

echo_step() {
  printf '\n==> %s\n' "$1"
}

require_macos() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "This installer currently supports macOS only." >&2
    exit 1
  fi
}

require_node() {
  local node_bin major
  node_bin="$(command -v node || true)"
  if [[ -z "$node_bin" ]]; then
    echo "Node.js 18+ is required before installing Coconut AI." >&2
    echo "Install Node from https://nodejs.org and run this command again." >&2
    exit 1
  fi

  major="$("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  if [[ ! "$major" =~ ^[0-9]+$ ]] || (( major < 18 )); then
    echo "Node.js 18+ is required. Current version: $("$node_bin" -v 2>/dev/null || echo unknown)." >&2
    exit 1
  fi
}

verify_release_contents() {
  echo_step "Checking bundled dependencies"
  if [[ ! -f "${release_dir}/index.js" ]]; then
    echo "Release is missing index.js." >&2
    exit 1
  fi
  if [[ ! -f "${release_dir}/run-router.sh" ]]; then
    echo "Release is missing run-router.sh." >&2
    exit 1
  fi
  if [[ ! -d "${release_dir}/node_modules/node-telegram-bot-api" ]]; then
    echo "Release is missing bundled production dependencies." >&2
    echo "Rebuild the release package before distributing it." >&2
    exit 1
  fi
}

download_release() {
  echo_step "Downloading latest release"
  curl -fsSL "$ZIP_URL" -o "${TMP_DIR}/coconut-ai-latest.zip"
  curl -fsSL "$SHA_URL" -o "${TMP_DIR}/coconut-ai-latest.sha256"
  curl -fsSL "$COMMIT_URL" -o "${TMP_DIR}/coconut-ai-latest.commit"
}

verify_release() {
  echo_step "Verifying checksum"
  (
    cd "$TMP_DIR"
    shasum -a 256 -c coconut-ai-latest.sha256
  )
}

install_release_tree() {
  local release_id release_dir
  release_id="$(tr -d '\r\n' < "${TMP_DIR}/coconut-ai-latest.commit")"
  if [[ -z "$release_id" ]]; then
    echo "Failed to resolve release version from ${COMMIT_URL}" >&2
    exit 1
  fi

  release_dir="${RELEASES_DIR}/${release_id}"
  echo_step "Installing release ${release_id}"
  mkdir -p "$RELEASES_DIR" "$BIN_DIR" "$LOG_DIR"
  rm -rf "$release_dir"
  mkdir -p "$release_dir"

  unzip -q "${TMP_DIR}/coconut-ai-latest.zip" -d "$release_dir"
  verify_release_contents

  ln -sfn "$release_dir" "$CURRENT_LINK"
}

write_wrapper() {
  echo_step "Writing launcher"
  cat > "${BIN_DIR}/coconut-ai" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export COCONUT_AI_INSTALL=1
export COCONUT_AI_HOME="${INSTALL_ROOT}"
exec "${CURRENT_LINK}/run-router.sh" "\$@"
EOF
  chmod +x "${BIN_DIR}/coconut-ai"
}

write_launch_agent() {
  echo_step "Registering launch agent"
  mkdir -p "$LAUNCH_AGENTS_DIR"
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_DIR}/coconut-ai</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${CURRENT_LINK}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

  launchctl bootout "gui/${UID}/${LEGACY_SERVICE_ID}" >/dev/null 2>&1 || true
  launchctl bootout "gui/${UID}" "$LEGACY_PLIST_PATH" >/dev/null 2>&1 || true
  launchctl bootout "gui/${UID}" "$PLIST_PATH" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${UID}" "$PLIST_PATH"
  launchctl enable "gui/${UID}/${SERVICE_ID}" >/dev/null 2>&1 || true
  launchctl kickstart -k "gui/${UID}/${SERVICE_ID}" >/dev/null 2>&1 || true
}

print_summary() {
  cat <<EOF

Coconut AI is installed.

Install root: ${INSTALL_ROOT}
Command: ${BIN_DIR}/coconut-ai
LaunchAgent: ${PLIST_PATH}

Next steps:
1. Run ${BIN_DIR}/coconut-ai --foreground
2. Enter your Telegram Bot Token and numeric User ID
3. Keep that foreground session open, or start the background agent with:
   launchctl kickstart -k gui/\$UID/${SERVICE_ID}

Logs:
- ${LOG_DIR}/stdout.log
- ${LOG_DIR}/stderr.log
EOF
}

require_macos
need_cmd curl
need_cmd unzip
need_cmd shasum
need_cmd launchctl
require_node
download_release
verify_release
install_release_tree
write_wrapper
write_launch_agent
print_summary
