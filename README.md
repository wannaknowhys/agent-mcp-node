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
(`persistent`|`ephemeral`, default `persistent`), `browser_channel` (empty =
managed Chromium; set `chrome` or `msedge` to use an installed browser),
`browser_headless` (default `false`), `browser_profile` (default `default`),
`browser_data_dir` (empty = `<dataDir>/browser`, holding `profiles/`,
`downloads/`, `sessions/`, `traces/`, `staging/`), session/tab/in-flight limits
and timeouts, and `browser_max_download_bytes` (0 = inherit
`transfer_max_file_bytes`). Downloads/uploads go through the workspace and
collaboration lease/in-flight guards and never overwrite an existing
destination.

Saved-account workflow (recommended default — native `persistent` mode):
1. Check usable browsers with `node scripts/install-browser.mjs --check`, and
   either set `browser_channel` to `chrome`/`msedge` or install managed Chromium
   explicitly via `node scripts/install-browser.mjs --install`.
2. Run the one-time headed login helper against a dedicated profile:
   `node scripts/browser-login.mjs --profile default --url https://example.com`
   (supports `--channel`, `--config`, `--data-dir`, and `--dry-run`; never
   touches your own browser profile). Sign in, then close the window cleanly
   (or press Ctrl+C) so the profile lock is released.
3. Let MCP launch and reuse that profile on demand via `browser`
   `op="launch"` with `mode="persistent"`. Use `browser` `op="status"` to
   inspect non-sensitive metadata (`defaultProfile`, `profilesDir`, and
   existing `profiles` names; cookie/browser data is never read). If another
   process or open login window still holds the profile lock, `launch` returns
   a structured `SESSION_CONFLICT` error telling you which profile to close.

Optional CDP attach fallback (`browser` `op="connect"`, PW-05 — only for an
already-running external loopback debugging session): configure explicit
loopback-only debugging endpoints in `config/server.json` via
`browser_cdp_endpoints` (e.g. `{"dev-chrome": "http://127.0.0.1:9222"}`) and
`browser_cdp_timeout_ms` (default `10000`). Only `127.0.0.1`, `localhost`, or
`::1` URLs without embedded credentials are accepted. The server never
auto-opens debugging ports, never reads/copies/modifies your default profile,
refuses `close-tab` on pre-existing external tabs, and disconnects cleanly on
`close`/shutdown without terminating the external browser or closing user tabs.
On Chrome 136+ (and Chromium-based Edge), `--remote-debugging-port` is ignored
on the default user data directory, so start the browser explicitly with a
dedicated non-default `--user-data-dir`, e.g.:
`chrome.exe --remote-debugging-port=9222 --user-data-dir=C:\temp\cdp-profile`.
If CDP is unavailable or fails to connect, native `persistent`/`ephemeral`
browser modes keep working normally. Verified locally with Chrome
`159.0.8154.113` (Edge `159.0.4402.78` installed; managed Chromium not
installed).

## Tools, dependencies, and legacy templates

Tool count depends on configuration: `health` + 11 base tools
(`read`/`write`/`edit`/`patch`/`glob`/`grep`/`shell`/`transfer_issue`/
`computer`/`webfetch`/`websearch`) + `browser` = 13; with collaboration
enabled the 13 `collab_*` tools bring the total to **26** (verified against
the live service by `list-tools`, 2026-12-26; `browser_enabled=false` keeps
the tool registered but returns `BROWSER_DISABLED`). All authorized clients
keep full permissions; there is no per-client tiering and dangerous-command
confirmation is off by default (`dangerous_confirm` /
`dangerous_confirm_popup` both `false` in code defaults and the example).

Dependencies are locked: `@modelcontextprotocol/node` **2.1.3** and
`@modelcontextprotocol/server` **2.6.0** are pinned exactly in
`package.json` and `package-lock.json` (no `latest`); `playwright` is pinned
to 1.66.1. Install reproducibly with `npm ci --ignore-scripts`; upgrade the
SDK only by an explicit commit that updates both files together.

`secrets/auth.example.json` and `secrets/oauth-clients.example.json` are
**void legacy templates** (static bearer / admin password / static OAuth
clients). The server never reads them; do not fill them in. The only secret
material is the Google-owner `owner_file` (prefer
`web.client_secret_dpapi`, Windows CurrentUser DPAPI; a plaintext
`web.client_secret` still loads with a startup warning and should be
migrated to DPAPI, after which the plaintext value must be removed — DPAPI
is authoritative and never downgrades to plaintext) plus the SQLite stores
under `data/`.

## Operations notes (R2-10 / R2-11)

- **Board pagination/retention:** `collab_board` pages 25 by default
  (`limit` 1-100, `state` filter incl. `active`=claimed+running) and returns
  `total`/`hasMore`/`nextOffset`/`nextCursor`; following `nextCursor` walks a
  frozen id snapshot (bounded, 10-minute TTL) so updates/new tasks do not
  drift the scan, while task fields stay live; an expired cursor fails
  explicitly — restart from page one. Retention (startup prune, best-effort)
  deletes only proven-terminal records older than 90 days, keeping the newest
  10 checkpoints / 20 events per terminal task and the latest valid
  checkpoint, max 1000 deletions per table; tasks, active and unverified
  records are never pruned. Policy is a Board option, not a config key.
- **OAuth lifecycle CLI (local only, no HTTP route):**
  `node src/auth/manage.mjs status|list|revoke-client <client_id>|revoke-family <family_id>|cleanup [--dry-run] [--older-than-days N] [--json]`
  (options `--database`/`--owner-file`/`--public-url`). Metadata only — never
  prints secrets or token hashes; `client_name` is self-reported and
  unverified, always revoke by exact id. Revocation takes effect immediately
  without restart; sibling clients/families survive. Cleanup removes only
  registrations with no live family (never-used after 1 day, used after
  `--older-than-days`, default 30, since last grant). WebUI session cookies
  are separate in-memory state and survive client/family revocation (the
  session still gets 401 on `/mcp`).
- **Refresh-token recovery:** there is deliberately no grace pair/window —
  a network retry is indistinguishable from replay, so reuse of a spent
  refresh token revokes the whole family (fail-closed, audited as
  `refresh_replay_family_revoked`). Recovery is a fresh Google-owner
  authorization in that client; if leakage is suspected, also run
  `revoke-client` for the exact `client_id`.
- **JWKS stale grace:** Google signing keys are cached per `Cache-Control`
  max-age (clamped 30s-1h, default 300s, single-flight with 15s retry
  throttle). On fetch failure/malformed response the cache is used only for a
  known `kid` within a 15-minute stale grace past fresh expiry; unknown
  `kid` or older cache fails closed. A successful fetch replaces the key set;
  claim validation is unchanged.

## Pre-release checklist (do not skip; deployment is a user decision)

1. Confirm branch/HEAD and what is actually running (`health` +
   `list-tools`); a merged-but-not-restarted service still runs old code.
2. `npm ci --ignore-scripts` from the committed lockfile, then full
   `npm test` with `DANGEROUS_CONFIRM=false DANGEROUS_CONFIRM_POPUP=false`.
3. Browser: decide channel vs managed Chromium (`browser_channel` empty =
   managed; run `node scripts/install-browser.mjs --check`, install only via
   `--install` or set `chrome`/`msedge`), headed vs headless
   (`browser_headless`, default headed), and the dedicated profile/data dir
   (`browser_profile`/`browser_data_dir`) — never the user's own profile;
   ordinary tabs stay shared across clients, task-bound tabs keep lease
   checks. CDP attach stays opt-in loopback-only with a dedicated
   non-default `--user-data-dir`.
4. Review `config/server.json` against `config/server.example.json`
   (unknown keys now fail startup); keep dangerous confirmation off unless
   the owner explicitly re-enables it.
5. Restart only via `scripts/Restart-Mcp.ps1` (`-DryRun` first, then
   `-Detach`); on failure read `data/logs/restart-*.log` and roll back by
   restoring the previous commit/config and restarting the same way — never
   kill unrelated processes or start a second instance.
6. After restart, refresh each client's tool list (reconnect / re-list in
   Muse, Gemini, ChatGPT) and verify with real clients: `health`, tool
   count, a `browser` launch/snapshot on the dedicated profile, screenshot
   rendering, and one collaboration claim/heartbeat.
7. Record what remains unverified (e.g. managed-Chromium launch, headed CDP,
   real Google outage, live client rendering) instead of assuming it works.

