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
- [ ] `transfer_issue` + streamed `GET`/`POST /transfer/:tid/:fid` (temporary bearer, Range resume, SHA-256 staging & atomic commit, verified with `transfer_test.py`)
- [ ] `computer` tool over native `node:net` TCP JSON-RPC to local controller
- [ ] `webfetch` (SSRF + DNS pinning + `defuddle` Markdown extraction + PDF/image pass-through; test across major sites)
- [ ] `websearch` (DuckDuckGo compatibility)

## Phase 4: Production Cutover
- [ ] Full 11-tool regression pass across both static Bearer and OAuth 2.0 clients
- [ ] Windows launch scripts (`run.bat`, `run.ps1`, `run_uac.bat`)
- [ ] Cutover from legacy server port
