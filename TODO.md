# TODO — agent-mcp-node

## Phase 1: Foundation, Config Generator & Dual-Track Auth
- [x] Initialize pure-ESM Node.js repository with strict `.gitignore` (`secrets/`, `data/`, `temp/`)
- [x] Author `docs/DESIGN.md`, `README.md`, `README.zh-CN.md`, and `*.example.json` templates
- [x] Build `scripts/init-config.mjs` (salted `scrypt` password hash, bearer token hash import, static OAuth client generator)
- [x] Implement dual-track `/mcp` authentication (static Bearer hash + OAuth 2.0 access token hash)
- [x] Implement static OAuth 2.0 endpoints (`/.well-known/*`, `/authorize` with CSRF & rate limiting, `/token` with PKCE `S256` & stable refresh token)
- [x] Implement redacted JSONL audit logger (`data/logs/audit.jsonl`)
- [x] Verify with automated tests (`npm test`) and isolated port `8766` checks

## Phase 2: Core Development Tools
- [x] `read`, `write`, `edit`, `patch` (with `work_dir` / `allow_outside_root` enforcement, encoding/BOM/newline preservation, and atomic writes)
- [x] `glob`, `grep` (with brace expansion, mtime sorting, ripgrep + pure-JS fallback, and ignore rules)
- [x] `shell` (sync timeout with process-tree termination + background PID/log mode)
- [x] Automated end-to-end MCP regression tests (`test/phase2.test.mjs`)

## Phase 3: Transfer, Desktop Control & Web Tools
- [x] `transfer_issue` + streamed `GET`/`POST /transfer/:tid/:fid` (temporary bearer + MCP bearer dual-pass, Range resume, SHA-256 staging & atomic commit)
- [x] `computer` tool over native `node:net` TCP JSON-RPC to local controller
- [x] `webfetch` (SSRF + DNS pinning + `defuddle` Markdown extraction + PDF/image pass-through + multi-site real-world verification)
- [x] `websearch` (DuckDuckGo HTML/Lite compatibility, zero extra dependencies)
- [x] Automated end-to-end regression tests (`test/phase3.test.mjs`)

## Phase 4: Production Cutover Preparation
- [x] Full 11-tool regression pass across both static Bearer and OAuth 2.0 PKCE clients (`test/phase4.test.mjs`)
- [x] Windows launch scripts (`run.bat`, `run.ps1`, `run_uac.bat`)
- [x] Live `host.py` client compatibility verification on isolated test port
- [ ] User-controlled cutover from legacy server port (when ready)
