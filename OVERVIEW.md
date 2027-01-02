Antigravitly connects multiple Google Antigravity and Google Gemini Web accounts to Paseo using an embedded native TypeScript runtime powered by Gem. It registers the Gemini agent harness, adds a per-session composer account switcher with default starring and inline refresh, tracks single-account 5-hour and weekly quotas, deletes ephemeral Gemini Web chats after each turn, and runs a local loopback gateway for Codex, Pi, and OpenCode.

## How it works

Browser profile discovery, cookie decryption, OAuth isolation, quota queries, ephemeral chat cleanup, local gateway serving, and harness config synchronization run inside the Paseo daemon host with zero Python or `curl` subprocesses. Antigravitly reads Chromium `Local State` and `Cookies` WAL snapshots through Node 22 `node:sqlite`, streams Gemini Web responses over persistent TLS keepalive sockets, deletes each ephemeral chat via `GzXR5e` immediately after completion with 3.5-second and 12-second late-commit sweeps, and serves `/v1/models`, `/v1/chat/completions`, `/v1/responses`, and `/v1/messages` on `127.0.0.1`.

Isolated Google Antigravity logins run inside dedicated account directories under `$PASEO_HOME/plugin-data/antigravitly/accounts/` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, avoiding macOS Keychain prompts while merging with SKILLsly and MCPsly session configs and restoring the user's real home directory for spawned tools.

Persistent Gemini sessions mirror that same per-account isolation under `$PASEO_HOME/plugin-data/antigravitly/accounts/<id>/gemini-profile/`: clicking Connect Gemini opens a stock Chromium window once (no automation flags) so Google passkeys and 2FA work normally, closes automatically on sign-in, and silently refreshes expired short-lived cookies via headless Chromium CDP (`ServiceLogin?passive=true`) using the profile's long-lived session without interrupting daily browser usage. Legacy browser-linked accounts also continue to work and can be upgraded in one click, while mobile and headless hosts stay synced via One-Click Sync from Host or Copy as cURL.

## Setup

1. Enable Antigravitly in Paseo. Enabling the plugin, running health checks, and attempting Antigravity login when `agy` is absent are strictly read-only and never download or execute external installers automatically.
2. Open Settings > Plugins > Antigravitly to inspect the Runtime & CLI Health section. The embedded Gem runtime works out of the box without installing external CLIs.
3. If optional external CLIs are missing (or if you start Antigravity login while `agy` is not installed), Antigravitly opens the tool approval prompt listing each missing tool along with its exact installer source URL and target path and waits for explicit approval before installing anything:
   - `gem` CLI (optional interactive terminal CLI; `https://raw.githubusercontent.com/iolmoapp/gem/main/install.sh` on macOS and Linux or `install.ps1` on Windows, with a local embedded-gateway launcher fallback if offline).
   - `agy` (Google Antigravity CLI, required for multi-account Antigravity login and quotas; `https://antigravity.google/cli/install.sh` or `install.ps1`).
   - `pi` (Pi Coding Agent, optional custom Gemini harness engine; `https://pi.dev/install.sh` or `install.ps1`, falling back to global `@earendil-works/pi-coding-agent` with lifecycle scripts disabled).
   You can select individual tools to approve and install, or decline to leave missing tools uninstalled.
4. Click Add Account to sign in once with Gemini (Persistent Sign-In) in a dedicated isolated Chromium profile, authorize Antigravity (Google OAuth), sync accounts from another connected Paseo host, scan local Chromium browser profiles, or import cookies via Copy as cURL. Each account card shows symmetric Gemini Quota and Antigravity Quota panels with per-provider Use, Connect, and Sign Out controls.
5. Optional: connect isolated Antigravity logins per account, sync Codex, Pi, or OpenCode in the Agentic Workflow Harnesses section, or click Update All in Runtime & CLI Health to run each already-installed CLI's built-in updater (`agy update`, `gem update`, `pi update`, `opencode upgrade`, `codex update`) and re-sync enabled harnesses without installing any missing tools.

Supported daemon operating systems: macOS, Linux, and Windows.
Supported Paseo clients: Desktop, Web, iOS, and Android.
Minimum Paseo version: 0.22.2.

## Capabilities, data, and limits

- Registers the `Gemini` provider (`antigravitly`) with dynamically hydrated models, streaming output, reasoning blocks, image attachment handling (saved to owner-only local files and passed by path because Gemini Web text transport does not ingest raw image bytes directly), automatic 200,000-character prompt compaction guardrails for long multi-round tool sessions and harness switches, 3 Gemini thinking levels (`Low`, `Medium`, `High`, defaulting to `High`), permission modes (`Chat only`, `Ask before edits`, `Full access`), local file and shell tools (`read_file`, `edit_file`, `write_file`, `list_dir`, `search_files`, `run_command`), MCP server execution (`MCPSLY_GEMINI_MCP_CONFIG`), skill discovery (`SKILLSLY_SKILLS_DIR`), usage reporting, cancellation, and local session persistence.
- Adds a composer account picker across Antigravity, Gemini, and Codex, Pi, and OpenCode sessions targeting Gemini Web models, with per-account default starring, live Antigravity reload on account switch, and inline cookie or OAuth refresh.
- Registers single-account usage sources for Gemini Web (`antigravitly-gemini-web`) and isolated Antigravity logins, scoped strictly to the selected account with no cross-account credential fallback.
- Runs an in-process local Gem gateway on loopback (`127.0.0.1`) with 200,000-character prompt budget guardrails and non-destructively merges or removes `gemini` provider entries in Codex (`config.toml` and `.env`), Pi (`models.json`), and OpenCode (`opencode.jsonc` / `opencode.json`) with timestamped backups.
- Stores account metadata, cookies, isolated Antigravity tokens, gateway keys, local image attachments, and session transcripts privately under `$PASEO_HOME/plugin-data/antigravitly/` with owner-only `0700` directory and `0600` file permissions on POSIX. Raw cookies, tokens, and gateway keys are never logged.
- Sends prompts, chat cleanup requests, and quota checks only to Google Gemini Web (`gemini.google.com`), Google Antigravity endpoints (`antigravity.google`), and the local loopback gateway. External CLI installers (`github.com/iolmoapp/gem`, `antigravity.google/cli`, `pi.dev`) are downloaded and executed only when the user explicitly selects and approves them in Antigravitly Settings; starting login without `agy` routes through that same approval prompt and leaves `agy` uninstalled if declined.
