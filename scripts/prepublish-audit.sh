#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/5] Git status"
git status --short

echo "[2/5] Ignore rules sanity check"
git check-ignore -v .env.example .env.router logs node_modules || true

echo "[3/5] Working tree secret pattern scan"
rg -n --hidden -S "(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-|BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY|api[_-]?key|password|passwd|secret|token)" . -g '!.git' || true

echo "[4/5] Git history high-risk pattern scan"
for c in $(git rev-list --all); do
  git grep -n -I -E "(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-|BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY|TELEGRAM_BOT_TOKEN\s*=\s*[A-Za-z0-9:_-]{20,})" "$c" -- . || true
done

echo "[5/5] Personal absolute path scan"
for c in $(git rev-list --all); do
  git grep -n -I -E "(/Users/|/home/[A-Za-z0-9._-]+/)" "$c" -- . || true
done

echo "Audit finished. Review output above before setting repository visibility to public."
