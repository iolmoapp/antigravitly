Antigravitly connects multiple Google Antigravity and Google Gemini Web accounts to Paseo using an embedded, speed-oriented native TypeScript runtime powered by Gem. It registers the Gemini agent harness, adds a per-session composer account switcher with default star and one-click refresh, tracks single-account 5-hour and weekly quotas, deletes ephemeral Gemini Web chats automatically after each turn, and runs a local loopback gateway for Codex, Pi, and OpenCode.

## How it works

Browser profile discovery, cookie decryption, OAuth isolation, quota queries, ephemeral chat cleanup, local gateway serving, and harness config synchronization all run directly inside the Paseo daemon host with zero Python or `curl` subprocesses. Antigravitly reads Chromium `Local State` and `Cookies` WAL snapshots through Node 22 `node:sqlite`, streams Gemini Web responses over persistent TLS keepalive sockets, deletes each ephemeral chat via `GzXR5e` immediately after completion with 3.5-second and 12-second late-commit sweeps, and exposes `/v1/models`, `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` on `127.0.0.1`.

Isolated Google Antigravity logins run inside dedicated account directories under `$PASEO_HOME/plugin-data/antigravitly/agy-homes/` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, avoiding macOS Keychain prompts while merging cleanly with SKILLsly and MCPsly session configs.

## Setup

1. Enable Antigravitly in Paseo. On startup, the plugin automatically checks for and installs the standalone `gem` CLI from `https://github.com/iolmoapp/gem` (`~/.local/bin/gem` on macOS and Linux, `%USERPROFILE%\.local\bin\gem.cmd` on Windows), Google's Antigravity CLI (`agy`), and Pi (`pi` from `https://pi.dev`, default engine for the Gemini harness) if any are missing.
2. Open Settings > Plugins > Antigravitly and verify `gem`, `agy`, and `pi` all report Ready.
3. Click Add Account to scan Chromium browser profiles for signed-in Google `authuser` slots (`u/0`, `u/1`, ...) or use Import via Copy as cURL on Windows Chrome v127+ App-Bound Encryption, locked keychains, Firefox, or Safari.
4. Optional: connect isolated Antigravity logins per account and sync Codex, Pi, or OpenCode in the Agentic Workflow Harnesses section.

Supported daemon operating systems: macOS, Linux, and Windows.
Supported Paseo clients: Desktop, Web, iOS, and Android.
Minimum Paseo version: 0.22.2.

## Capabilities, data, and limits

- Registers the `Gemini` provider (`antigravitly`) with dynamically hydrated models, streaming output, reasoning blocks, 4 Google thinking levels (`Low`, `Medium`, `High`, `Extra`), permission modes (`Chat only`, `Ask before edits`, `Full access`), local file and shell tools (`read_file`, `edit_file`, `write_file`, `list_dir`, `search_files`, `run_command`), MCP server execution (`MCPSLY_GEMINI_MCP_CONFIG`), skill discovery (`SKILLSLY_SKILLS_DIR`), usage reporting, cancellation, and local session persistence.
- Adds a composer account picker across Antigravity, Gemini, and Codex, Pi, and OpenCode sessions targeting Gemini Web models, with per-account default starring and inline cookie or OAuth refresh.
- Registers single-account usage sources for Gemini Web (`antigravitly-gemini-web`) and isolated Antigravity logins, scoped strictly to the selected account and synchronized with Forkly's warm-cache countdown.
- Runs an in-process local Gem gateway on loopback (`127.0.0.1`) and non-destructively merges or removes `gemini` provider entries in Codex (`config.toml` and `.env`), Pi (`models.json`), and OpenCode (`opencode.jsonc` / `opencode.json`) with timestamped backups.
- Stores account metadata, cookies, isolated Antigravity tokens, gateway keys, and session transcripts privately under `$PASEO_HOME/plugin-data/antigravitly/` with owner-only `0700` directory and `0600` file permissions on POSIX. Raw cookies, tokens, and gateway keys are never logged.
- Sends prompts, chat cleanup requests, and quota checks only to Google Gemini Web (`gemini.google.com`), Google Antigravity endpoints (`antigravity.google`), and the local loopback gateway. Automatically downloads `gem` from `github.com/iolmoapp/gem`, `agy` from `antigravity.google/cli`, and `pi` from `pi.dev` only when those binaries are absent.
