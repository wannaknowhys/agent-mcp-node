[English](README.md) | [简体中文](README.zh-CN.md)

# agent-mcp-node

A lightweight, pure-ESM Node.js (>= 22) Streamable HTTP MCP server built on the official `@modelcontextprotocol/server` and `@modelcontextprotocol/node` v2 SDK.

## Highlights

- **Dual-track authentication**: Supports both static Bearer tokens (for CLI/script clients) and static OAuth 2.0 with PKCE `S256` (for web clients such as Gemini custom MCP connectors) on the same `/mcp` endpoint.
- **No Dynamic Client Registration (DCR)**: Explicit client allowlist (`secrets/oauth-clients.json`) to keep public-facing host tools locked down.
- **Zero-dependency crypto**: Uses built-in `node:crypto` (`scrypt` with random salt for admin login password, SHA-256 + `timingSafeEqual` for tokens).
- **Clean directory isolation**: `config/` (non-sensitive settings), `secrets/` (gitignored credentials), `data/` (gitignored runtime tokens and audit logs), and `temp/` (gitignored scratch space).

## Quick Start

1. Install dependencies:
   ```bash
   npm install
   ```
2. Generate local config and secrets:
   ```bash
   npm run init-config
   ```
   To import an existing Bearer token file (storing only its SHA-256 hash):
   ```bash
   node scripts/init-config.mjs --import-bearer-file /path/to/.token
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Run automated tests:
   ```bash
   npm test
   ```

## Desktop Control (Optional, Windows)

The `computer` tool delegates desktop automation to a standalone native Windows controller (`controller.exe`), which is not bundled in this repository.

1. Download the latest prebuilt binary from [win-computer-use Releases (latest)](https://github.com/wannaknowhys/win-computer-use/releases/latest) — direct links:
   - [controller.exe](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/controller.exe)
   - [SHA256SUMS.txt](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/SHA256SUMS.txt)
2. Verify the downloaded binary against `SHA256SUMS.txt` (e.g. `Get-FileHash controller.exe -Algorithm SHA256`) before placing it at `computer-use/controller.exe` inside the `agent-mcp-node` directory. When `computer_controller` is left empty, Windows startup auto-discovers this path and launches the controller on demand.
   - To use a custom path instead, set `computer_controller` in `config/server.json` (or pass `--computer-controller` / `COMPUTER_CONTROLLER`).
3. Note: `controller.exe` embeds a `requireAdministrator` manifest; launch the server via `run_uac.bat` if you want on-demand startup without UAC prompts.

See [docs/DESIGN.md](docs/DESIGN.md) for architecture and security details, and [TODO.md](TODO.md) for phased progress.
