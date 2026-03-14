#!/usr/bin/env bash
# build-macos-app.sh — Build Coconut AI.app and package as .dmg
# Usage: bash scripts/build-macos-app.sh
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
APP_NAME="Coconut AI"
DMG_NAME="coconut-ai"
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
cp "${REPO_ROOT}/package-lock.json" "${DEP_DIR}/"
( cd "${DEP_DIR}" && npm ci --omit=dev --ignore-scripts --silent )

# ── 2. Create .app bundle skeleton ────────────────────────────────────────────
echo "[build] Creating .app bundle..."
CONTENTS="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RESOURCES_DIR="${CONTENTS}/Resources"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

# ── 3. Copy app source into Resources ─────────────────────────────────────────
cp "${REPO_ROOT}/index.js"    "${RESOURCES_DIR}/"
cp "${REPO_ROOT}/package.json" "${RESOURCES_DIR}/"
cp "${REPO_ROOT}/package-lock.json" "${RESOURCES_DIR}/"
cp "${REPO_ROOT}/run-router.sh" "${RESOURCES_DIR}/"
cp -r "${DEP_DIR}/node_modules" "${RESOURCES_DIR}/"

# ── 4. Write Info.plist ───────────────────────────────────────────────────────
cat > "${CONTENTS}/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Coconut AI</string>
  <key>CFBundleDisplayName</key>
  <string>Coconut AI</string>
  <key>CFBundleIdentifier</key>
  <string>com.coconut-ai</string>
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
# Coconut AI launcher
RESOURCES="$(cd "$(dirname "$0")/../Resources" && pwd)"
ROUTER_HOME="$HOME/.coconut-ai"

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
  osascript -e 'display alert "Coconut AI 需要 Node.js" message "请先安装 Node.js 18 或更高版本：\nhttps://nodejs.org" as critical'
  exit 1
fi

# ── Launch bot in a new Terminal window ───────────────────────────────────────
osascript <<APPLESCRIPT
tell application "Terminal"
  activate
  do script "export COCONUT_AI_INSTALL=1; export COCONUT_AI_HOME='$ROUTER_HOME'; export NODE_BIN='$NODE'; '$RESOURCES/run-router.sh' --foreground; echo; echo '--- Bot 已停止，可关闭此窗口 ---'"
end tell
APPLESCRIPT
LAUNCHER_EOF

chmod +x "${LAUNCHER}"
chmod +x "${RESOURCES_DIR}/run-router.sh"

# ── 6. Build .dmg ─────────────────────────────────────────────────────────────
echo "[build] Packaging .dmg..."
mkdir -p "${OUT_DIR}"

# Remove old dmg if it exists (hdiutil won't overwrite)
rm -f "${FINAL_DMG}" "${STAGING_DMG}"

hdiutil create \
  -volname "Coconut AI" \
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
echo "        $(du -sh "${FINAL_DMG}" | cut -f1)  coconut-ai.dmg"
echo "        $(du -sh "${HOSTED_DMG}" | cut -f1)  coconut-ai.dmg.bin"
