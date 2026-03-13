# telegram-ai-router

A Telegram bot that routes configured commands and returns status updates in chat.

## Quick start

### macOS installer

1. Install Node.js 18 or newer.
2. Run:
   - `curl -fsSL https://coconut-ai-router.web.app/install.sh | bash`
3. Finish first-run setup:
   - `~/.telegram-ai-router/bin/telegram-ai-router --foreground`
4. Start the background agent:
   - `launchctl kickstart -k gui/$UID/com.telegram-ai-router`

The installer downloads the latest zip, verifies SHA-256, installs into `~/.telegram-ai-router`, and registers a user LaunchAgent.

### Local development

1. Install dependencies:
   - `npm install`
2. Prepare env:
   - `cp .env.example .env.router`
   - Fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_ID`
3. Run:
   - `npm start`

## Product screenshots

![Desktop chat flow](assets/image.png)
![Mobile experience](assets/Screenshot%202026-03-05%20at%2017.38.03.png)

## Runtime note

- The bot is available while its runtime host is online.
- For better availability, run it on a stable server or always-on machine.
- The `.dmg` build is no longer the primary installation path; prefer the shell installer above on macOS.

## Release policy

- Publishing is performed by an agent, not manually.
- When a user explicitly asks to publish/push, the agent must run single-commit publish flow.
- The publish flow rewrites `main` into exactly one commit with message `Initial public snapshot`.

## Security notes

- Secrets must stay in local env files only.
- `.env*`, `logs/`, and `node_modules/` are excluded from git.
- This bot can execute local commands; run it only on trusted machines and trusted chats.

## Vulnerability reporting

Please report security issues through a private channel. See `SECURITY.md`.
