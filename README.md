<p align="center">
  <img src="assets/icon.png" alt="Antigravitly" width="96" height="96" />
</p>

<h1 align="center">Antigravitly</h1>

<p align="center">
  Multi-account Google Antigravity &amp; Gemini Web harness for <a href="https://paseo.sh">Paseo</a> — powered by <a href="https://github.com/iolmoapp/gem">Gem</a>, with native local tools, live per-account quotas, explicit opt-in <code>gem</code>, <code>agy</code> &amp; <code>pi</code> CLI setup, zero-clutter chat cleanup, and local gateway sync for Codex, Pi, and OpenCode.
</p>

![Antigravitly Hero](assets/hero.png)

## Features

- **Guided Opt-In CLI Setup & One-Click Updater (`agy`, `gem`, `pi`, `opencode`, `codex`):** Startup, health checks, and login checks are strictly read-only. The embedded Gem runtime powers Gemini Web out of the box; if optional CLIs (`gem`, Google's `agy`, or `pi`) are missing—including when initiating Antigravity login without `agy`—Antigravitly displays each missing tool and its exact installer source URL and waits for explicit approval before installing anything (declining leaves them uninstalled). A single-click **Update All** button in Settings runs each installed CLI's built-in updater (`agy update`, `gem update`, `pi update`, `opencode upgrade`, `codex update`) and re-syncs enabled harnesses.
- **Native `Gemini` Agent Harness (`antigravitly`):** Registers a first-class **Gemini** provider in Paseo with dynamically hydrated models, automatic 200k-character prompt compaction guardrails, Gemini's 3 thinking levels (`Low`, `Medium`, `High`, defaulting to `High`), local filesystem & shell tools (`read_file`, `edit_file`, `write_file`, `list_dir`, `search_files`, `run_command`), permission modes (`Chat only`, `Ask before edits`, `Full access`), MCP server support (compatible with **MCPsly**), skill loading (compatible with **SKILLsly**), and native session persistence (compatible with **Forkly**).
- **Per-Session Composer Account Switcher:** Switch Google accounts inline inside Paseo's composer across **Antigravity**, **Gemini**, **Codex**, **OpenCode**, and **Pi** (when using Gemini Web models), complete with a star default toggle and one-click login/cookie refresh right beside each account.
- **Bulletproof Multi-Account Isolation & Persistence:** Scans Chromium browsers (Chrome, Chrome Canary, Brave, Arc, Edge, Chromium, Vivaldi, Opera, Comet), probes every signed-in `authuser` slot (`u/0`, `u/1`, ...) with strict fallback rejection, rotates cookies every 12 minutes, silently recovers rotated cookies from Chrome's live SQLite WAL in ~39 ms, and uses `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so isolated Antigravity accounts never trigger macOS Keychain popups. Includes a 3-step Copy as cURL import for Windows Chrome v127+ App-Bound Encryption, Firefox, Safari, or locked keychains.
- **Single-Account Live Quota Tracking:** Tracks real-time 5-hour rolling and weekly limits strictly for the active selected account in both Paseo's Usage popover and Forkly's Context Window — keeping **Gemini** Web quota and **Antigravity** quota cleanly separated with zero cross-account leakage.
- **Speed-Oriented Native `gem` Engine & Zero-Clutter Chat Cleanup:** Pure TypeScript + Node 22 `node:sqlite` runtime (zero Python, zero `curl` subprocesses) with persistent TLS keepalive sockets, speed-tuned per-model routing (9.5× faster tool calls), and triple-pass `GzXR5e` ephemeral chat deletion (`0ms`, `3.5s`, `12s`) so agentic work leaves zero lingering chats in your Gemini app.
- **In-Process `gem` Gateway + Harness Sync:** Serves `/health`, `/v1/models`, `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` on `127.0.0.1:<port>` and non-destructively syncs **Codex**, **Pi**, and **OpenCode** with timestamped backups and aligned 3-tier reasoning levels (`Low`, `Medium`, `High`).

![Multi-Account Switching & Isolation](assets/accounts.png)

![Live Per-Account Quota Tracking](assets/quotas.png)

![Local Gem Gateway & Harness Sync](assets/gateway.png)

## Supported Harnesses & Integrations

| Harness / Plugin | Integration | Account Switcher | Live Single-Account Quota | Auto-Delete Chats |
| --- | --- | --- | --- | --- |
| **Gemini** (`antigravitly`) | Native Paseo provider (local tools, MCPsly, SKILLsly, Forkly) | Yes (per-session) | Yes (`Gemini` 5h & Weekly) | Yes (`0ms` + `3.5s` + `12s`) |
| **Antigravity** (`agy`) | Isolated multi-account homes (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`) | Yes (per-session) | Yes (`Antigravity` 5h & Weekly) | N/A |
| **Codex CLI** | `[profiles.gemini]` + `antigravitly-models.json` | Yes (per-session) | Yes (`Gemini` 5h & Weekly) | Yes |
| **Pi Coding Agent** | `~/.pi/agent/models.json` with 3-tier `thinkingLevelMap` | Yes (per-session) | Yes (`Gemini` 5h & Weekly) | Yes |
| **OpenCode** | `opencode.jsonc` / `opencode.json` (JSONC preserved) | Yes (per-session) | Yes (`Gemini` 5h & Weekly) | Yes |

## Requirements

- Paseo `>=0.22.2` (daemon & app)
- Node `>=22.5` on the daemon host (for built-in `node:sqlite`)

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/antigravitly
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/antigravitly
```

## Security & Privacy

- All account metadata, cookies, isolated Antigravity credentials, gateway keys, and session transcripts are stored privately on the Paseo daemon host under `$PASEO_HOME/plugin-data/antigravitly/` (`0700` directories, `0600` files on POSIX).
- Raw cookies, OAuth tokens, and gateway API keys are never logged and are never exposed in regular status RPCs.
- Ephemeral Gemini Web turns are automatically deleted (`GzXR5e`) immediately after completion with two late-commit sweeps (`3.5s` and `12s`).

## License

MIT — Copyright (c) 2026 Olmo Pallaroni. See [LICENSE](LICENSE).
