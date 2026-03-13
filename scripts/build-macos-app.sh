#!/usr/bin/env bash
# build-macos-app.sh — Build TelegramAIRouter.app and package as .dmg
# Usage: bash scripts/build-macos-app.sh
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
APP_NAME="TelegramAIRouter"
DMG_NAME="telegram-ai-router"
OUT_DIR="${REPO_ROOT}/public/downloads"
BUILD_DIR="${REPO_ROOT}/.build-macos"
APP_BUNDLE="${BUILD_DIR}/${APP_NAME}.app"
STAGING_DMG="${BUILD_DIR}/${DMG_NAME}.dmg"
FINAL_DMG="${OUT_DIR}/${DMG_NAME}.dmg"
HOSTED_DMG="${OUT_DIR}/${DMG_NAME}.dmg.bin"

echo "[build] Cleaning previous build..."
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

# ── 1. Install production dependencies into a temp dir ────────────────────────
echo "[build] Installing production dependencies..."
DEP_DIR="${BUILD_DIR}/deps"
mkdir -p "${DEP_DIR}"
cp "${REPO_ROOT}/package.json" "${DEP_DIR}/"
( cd "${DEP_DIR}" && npm install --omit=dev --silent )

# ── 2. Create .app bundle skeleton ────────────────────────────────────────────
echo "[build] Creating .app bundle..."
CONTENTS="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RESOURCES_DIR="${CONTENTS}/Resources"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

# ── 3. Copy app source into Resources ─────────────────────────────────────────
cp "${REPO_ROOT}/index.js"    "${RESOURCES_DIR}/"
cp "${REPO_ROOT}/package.json" "${RESOURCES_DIR}/"
cp -r "${DEP_DIR}/node_modules" "${RESOURCES_DIR}/"

# ── 4. Write Info.plist ───────────────────────────────────────────────────────
cat > "${CONTENTS}/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>TelegramAIRouter</string>
  <key>CFBundleDisplayName</key>
  <string>Telegram AI Router</string>
  <key>CFBundleIdentifier</key>
  <string>com.telegram-ai-router</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>11.0</string>
  <key>LSUIElement</key>
  <false/>
</dict>
</plist>
PLIST

# ── 5. Write launcher script ──────────────────────────────────────────────────
LAUNCHER="${MACOS_DIR}/launcher"
cat > "${LAUNCHER}" <<'LAUNCHER_EOF'
#!/bin/bash
# Telegram AI Router launcher
RESOURCES="$(cd "$(dirname "$0")/../Resources" && pwd)"
CONFIG="$HOME/.telegram-ai-router/env"

# ── Locate node ───────────────────────────────────────────────────────────────
find_node() {
  # 1. PATH (works if launched from terminal)
  if command -v node &>/dev/null; then
    echo "$(command -v node)"
    return
  fi
  # 2. Homebrew (Apple Silicon)
  if [ -x "/opt/homebrew/bin/node" ]; then
    echo "/opt/homebrew/bin/node"
    return
  fi
  # 3. Homebrew (Intel)
  if [ -x "/usr/local/bin/node" ]; then
    echo "/usr/local/bin/node"
    return
  fi
  # 4. nvm — pick latest installed version
  local nvm_node
  nvm_node="$(ls "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -1)"
  if [ -x "$nvm_node" ]; then
    echo "$nvm_node"
    return
  fi
  echo ""
}

NODE="$(find_node)"
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  osascript -e 'display alert "Telegram AI Router 需要 Node.js" message "请先安装 Node.js 18 或更高版本：\nhttps://nodejs.org" as critical'
  exit 1
fi

# ── First-time setup ──────────────────────────────────────────────────────────
if [ ! -f "$CONFIG" ]; then
  TOKEN=$(osascript -e 'text returned of (display dialog "请输入 Telegram Bot Token\n\n从 @BotFather 获取，格式如 123456:ABC-DEF..." default answer "" with title "Telegram AI Router — 初次配置" buttons {"取消", "继续"} default button "继续" cancel button "取消")')
  [ -z "$TOKEN" ] && exit 0

  UID_VAL=$(osascript -e 'text returned of (display dialog "请输入你的 Telegram 用户 ID（纯数字）\n\n在 @userinfobot 发送任意消息可获取" default answer "" with title "Telegram AI Router — 初次配置" buttons {"取消", "继续"} default button "继续" cancel button "取消")')
  [ -z "$UID_VAL" ] && exit 0

  mkdir -p "$(dirname "$CONFIG")"
  printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_ALLOWED_USER_ID=%s\n' "$TOKEN" "$UID_VAL" > "$CONFIG"

  osascript -e 'display notification "配置已保存，正在启动 bot…" with title "Telegram AI Router"'
fi

# ── Launch bot in a new Terminal window ───────────────────────────────────────
osascript <<APPLESCRIPT
tell application "Terminal"
  activate
  do script "source '$CONFIG' && '$NODE' '$RESOURCES/index.js'; echo; echo '--- Bot 已停止，可关闭此窗口 ---'"
end tell
APPLESCRIPT
LAUNCHER_EOF

chmod +x "${LAUNCHER}"

# ── 6. Build .dmg ─────────────────────────────────────────────────────────────
echo "[build] Packaging .dmg..."
mkdir -p "${OUT_DIR}"

# Remove old dmg if it exists (hdiutil won't overwrite)
rm -f "${FINAL_DMG}" "${STAGING_DMG}"

hdiutil create \
  -volname "Telegram AI Router" \
  -srcfolder "${APP_BUNDLE}" \
  -ov \
  -format UDZO \
  "${STAGING_DMG}" >/dev/null

mv "${STAGING_DMG}" "${FINAL_DMG}"
cp "${FINAL_DMG}" "${HOSTED_DMG}"

# ── 7. Cleanup build dir ──────────────────────────────────────────────────────
rm -rf "${BUILD_DIR}"

echo ""
echo "[build] Done: ${FINAL_DMG}"
echo "        $(du -sh "${FINAL_DMG}" | cut -f1)  telegram-ai-router.dmg"
echo "        $(du -sh "${HOSTED_DMG}" | cut -f1)  telegram-ai-router.dmg.bin"
