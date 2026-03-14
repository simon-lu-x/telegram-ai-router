#!/usr/bin/env bash
set -euo pipefail

REMOTE="${REMOTE:-origin}"
TARGET_BRANCH="${TARGET_BRANCH:-main}"
COMMIT_MSG="${1:-Initial public snapshot}"
DOWNLOAD_DIR="public/downloads"
DOWNLOAD_ZIP="${DOWNLOAD_DIR}/coconut-ai-latest.zip"
DOWNLOAD_COMMIT_FILE="${DOWNLOAD_DIR}/coconut-ai-latest.commit"
DOWNLOAD_SHA_FILE="${DOWNLOAD_DIR}/coconut-ai-latest.sha256"

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$REPO_ROOT" ]]; then
  echo "Not inside a git repository." >&2
  exit 1
fi

cd "$REPO_ROOT"

refresh_download_package() {
  local head_sha tmpdir
  head_sha="$(git rev-parse HEAD)"
  tmpdir="$(mktemp -d)"

  # Export tracked files from HEAD into a temp tree, then remove local-only/packaging artifacts.
  git checkout-index -a --prefix="${tmpdir}/"
  rm -rf "${tmpdir}/.vscode" \
         "${tmpdir}/.firebase" \
         "${tmpdir}/.github" \
         "${tmpdir}/assets" \
         "${tmpdir}/scripts" \
         "${tmpdir}/firebase.json" \
         "${tmpdir}/.firebaserc" \
         "${tmpdir}/public" \
         "${tmpdir}/AGENTS.md" \
         "${tmpdir}/${DOWNLOAD_ZIP}" \
         "${tmpdir}/${DOWNLOAD_COMMIT_FILE}" \
         "${tmpdir}/${DOWNLOAD_SHA_FILE}"
  # Exclude binary installers (e.g. .dmg) — too large to bundle inside the zip
  find "${tmpdir}/public/downloads" -name "*.dmg" -delete 2>/dev/null || true

  if [[ -f "${tmpdir}/package.json" && -f "${tmpdir}/package-lock.json" ]]; then
    (
      cd "$tmpdir"
      npm ci --omit=dev --ignore-scripts --no-fund --no-audit --silent
    )
  fi

  mkdir -p "${DOWNLOAD_DIR}"
  (
    cd "$tmpdir"
    zip -qr "${REPO_ROOT}/${DOWNLOAD_ZIP}" .
  )

  printf '%s\n' "$head_sha" > "${DOWNLOAD_COMMIT_FILE}"
  (
    cd "${DOWNLOAD_DIR}"
    shasum -a 256 "$(basename "$DOWNLOAD_ZIP")" > "$(basename "$DOWNLOAD_SHA_FILE")"
  )

  rm -rf "$tmpdir"
  echo "[package] refreshed ${DOWNLOAD_ZIP} from HEAD ${head_sha}"
}

CURRENT_BRANCH="$(git branch --show-current)"
if [[ "$CURRENT_BRANCH" != "$TARGET_BRANCH" ]]; then
  echo "Refusing to publish from branch '$CURRENT_BRANCH'. Switch to '$TARGET_BRANCH' first." >&2
  exit 1
fi

if ! git remote get-url "$REMOTE" >/dev/null 2>&1; then
  echo "Remote '$REMOTE' not found." >&2
  exit 1
fi

refresh_download_package

echo "[precheck] git status --short"
git status --short

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_TAG="backup/pre-single-commit-${STAMP}"
if git rev-parse "$BACKUP_TAG" >/dev/null 2>&1; then
  BACKUP_TAG="${BACKUP_TAG}-$$"
fi

git tag "$BACKUP_TAG"

TMP_BRANCH="codex/single-commit-${STAMP}"
git checkout --orphan "$TMP_BRANCH"

# Keep local editor settings out of public history.
git add -A . ':(exclude).vscode'
git rm -q --cached --ignore-unmatch AGENTS.md

if git diff --cached --quiet; then
  echo "No files staged. Abort." >&2
  exit 1
fi

git commit -m "$COMMIT_MSG"
git branch -M "$TARGET_BRANCH"
git push --force-with-lease "$REMOTE" "$TARGET_BRANCH"

NEW_LOCAL_SHA="$(git rev-parse HEAD)"
REMOTE_MAIN_SHA="$(git ls-remote --heads "$REMOTE" "$TARGET_BRANCH" | awk '{print $1}')"

echo "Done. '$TARGET_BRANCH' now has a single commit."
echo "Local commit: $NEW_LOCAL_SHA"
echo "Remote $REMOTE/$TARGET_BRANCH: $REMOTE_MAIN_SHA"
echo "Backup tag: $BACKUP_TAG"
