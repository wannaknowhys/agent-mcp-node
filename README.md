[English](README.md) | [简体中文](README.zh-CN.md)

# agent-mcp-node

This branch uses Node.js 22.13+ and the v2 MCP SDK with Streamable HTTP. See [HANDOFF.md](HANDOFF.md) for migration status.

## Google owner authorization

Only the configured Google user can approve a connection. Dynamic registration at `/register` checks an allowlist of redirect URIs. Authorization requires S256 PKCE. Access tokens last up to 15 minutes. Refresh tokens rotate on each use and expire within 30 days of the original grant. Legacy passwords, static bearer credentials and static client templates are ignored.

## Setup

For an initialized installation run `node scripts/init-config.mjs --check`. For a new installation follow these steps.

1. Create `config/server.json` from the example. Set an exact HTTPS origin, a separate work directory and an ignored `owner_file` in Python owner format (`owner_email` and `web`). Register `/oauth/google/callback` on that origin in the Google Web client. Use the original Windows account for CurrentUser DPAPI credentials.
2. For migration set `require_pin` to true and run `node scripts/init-config.mjs --from-python <path-to-oauth.json>` once. Only the owner pin and client registrations are imported. A fresh installation without an existing pin can use `npm run init-config` and pin the account after the first verified login. Protect `data/owner.sqlite`.
3. Use `npm run test:auth` for dependency-free tests. Run `npm ci --ignore-scripts` and `npm test` before starting the service with `npm start` in an isolated environment.

## Desktop Control (Optional, Windows)

The `computer` tool delegates desktop automation to a standalone native Windows controller (`controller.exe`), which is not bundled in this repository.

1. Download the latest prebuilt binary from [win-computer-use Releases (latest)](https://github.com/wannaknowhys/win-computer-use/releases/latest) — direct links:
   - [controller.exe](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/controller.exe)
   - [SHA256SUMS.txt](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/SHA256SUMS.txt)
2. Place it at `computer-use/controller.exe` inside the `agent-mcp-node` directory. When `computer_controller` is left empty, Windows startup auto-discovers this path and launches the controller on demand.
   - To use a custom path instead, set `computer_controller` in `config/server.json` (or pass `--computer-controller` / `COMPUTER_CONTROLLER`).
3. Note: `controller.exe` embeds a `requireAdministrator` manifest. For a generic Windows installation, use `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\run.ps1 -Uac true` to elevate the server before using the controller.

## Muse production launcher (this PC)

The only root BAT launcher is `Start-Muse-Desktop.bat`. The existing elevated `McpLin Node Autostart` scheduled task uses it to start the production listener on port 8765; use that task for normal startup, or run the BAT from an elevated console if the service is stopped. Do not launch a second instance. The old local/diagnostic BAT wrappers were removed; their underlying scripts remain.

- Preflight: `node scripts/muse-check.mjs --preflight`
- Local trial check (8766): `node scripts/muse-check.mjs --local`
- Public check: `node scripts/muse-check.mjs --public`
- Consent check: `node scripts/check-consent.mjs`
- FRP target: `powershell.exe -NoProfile -File scripts/Show-FrpTarget.ps1`

See [docs/DESIGN.md](docs/DESIGN.md) for architecture and security details, and [TODO.md](TODO.md) for phased progress.

## Browser automation (Playwright, optional)

The single `browser` MCP tool drives a dedicated Playwright Chromium profile
(never your own browser/profile) with semantic snapshot/ref actions:
`launch`/`new-tab` return explicit `sessionId`/`tabId`; page and artifact ops
(`snapshot`, `click`, `fill`, `screenshot`, `upload`, `download`, `console`,
`network`, `evaluate`, `trace-start`/`trace-stop`, `batch`, ...) require an
explicit `tabId`. Results are structured JSON; write targets must resolve
uniquely. See [PLAYWRIGHT_DESIGN.md](PLAYWRIGHT_DESIGN.md) for the contract.

Setup: `npm ci --ignore-scripts` installs the pinned `playwright` package
without downloading a browser. Check what is usable with
`node scripts/install-browser.mjs --check`; install the managed Chromium
explicitly with `node scripts/install-browser.mjs --install`, or set
`browser_channel` to `chrome`/`msedge` to use an installed browser. The
server never downloads a browser silently and never launches one for
health/readyz; launch is on demand.

Configuration (`config/server.json`, see `config/server.example.json`):
`browser_enabled` (default true), `browser_mode`
(`persistent`|`ephemeral`), `browser_channel` (empty = managed Chromium),
`browser_headless`, `browser_profile`, `browser_data_dir` (empty =
`<dataDir>/browser`, holding `profiles/`, `downloads/`, `sessions/`,
`traces/`, `staging/`), session/tab/in-flight limits and timeouts, and
`browser_max_download_bytes` (0 = inherit `transfer_max_file_bytes`).
Downloads/uploads go through the workspace and collaboration lease/in-flight
guards and never overwrite an existing destination.
