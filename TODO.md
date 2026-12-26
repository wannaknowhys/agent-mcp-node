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
- [x] User-controlled cutover from legacy server port (when ready)

## Phase 5: Audit Findings & Hardening
- [x] Fix `run.bat` / `run.ps1` trailing-backslash quoting bug (`%~dp0` -> `-InstallDir "path\"` parsed as escaped quote) and align Node.js >= 22 check message
- [x] Harden `/authorize` rate limiting: add `trusted_proxies` config so `X-Forwarded-For` is not blindly trusted, and prune expired entries in `AuthStore.ipFailures`
- [x] Harden SSRF IPv6 private IP check in `src/tools/web.mjs` with canonical 128-bit/hextet parsing (blocks `0::1`, `0:0:0:0:0:ffff:127.0.0.1`, NAT64 `64:ff9b::`, site-local `fec0::`, etc.)
- [x] Fix `Content-Disposition` header in `src/tools/transfer.mjs` for non-ASCII filenames (ASCII fallback + RFC 5987 `filename*=UTF-8''`)
- [x] Reject concurrent uploads to the same `fileId` (`409 Conflict` when `grant.status === "in_progress"`)
- [x] Fix `shell` output buffering in `src/tools/shell.mjs` to preserve true head + true tail via rolling tail buffer when output exceeds 8 MB
- [x] Tighten default CORS policy in `src/http/server.mjs` (allow loopback, `public_url`, and registered OAuth client origins instead of all `https:` origins when `allowed_origins` is empty)
- [x] Allow validated `redirectHost` in `/authorize` CSP `form-action` header to prevent cross-browser 302 redirect blocks
- [x] Use random hex suffix for `oauth-tokens.json` atomic temp file in `src/auth/store.mjs` to avoid same-millisecond collisions
- [x] Skip `IGNORED_DIRS` in `globTool` (`src/tools/search.mjs`) to match `grepTool` and prevent timeouts on large multi-project workspaces
- [x] Add best-effort disk rollback on partial commit failure in `applyPatch` and avoid swallowing inter-section blank lines into hunks (`src/tools/patch.mjs`)
- [x] Sync `package.json` version with `SERVER_VERSION` (`0.3.0`)
- [x] Auto-discover local `computer-use/controller.exe` when `computer_controller` is empty (parity with legacy Python launcher)
- [x] Add size & daily UTC rotation with retention pruning to `data/logs/audit.jsonl` (`audit_max_bytes`, `audit_rotate_daily`, `audit_max_files`)

## Phase 6: Deep Audit Hardening & Robustness
- [x] Guard `spawn` `error` events in `src/tools/computer.mjs` and `src/tools/shell.mjs` (plus post-kill timeout settle guard) so spawn/elevation failures never crash the server
- [x] Harden audit logging in `src/audit.mjs` / `src/mcp/server.mjs`: summarize `write`/`edit`/`patch` body args (bytes + SHA-256 prefix) instead of raw content, and apply lightweight pattern redaction to `shell.command`
- [x] Harden `src/tools/web.mjs`: enforce `maxOutputLength` on decompression, block legacy IPv4-compatible (`::/96`), 6to4 (`2002::/16`), and Teredo (`2001:0::/32`) in `isPrivateIp`, and add total request timeout
- [x] Bound Myers diff memory in `src/tools/workspace.mjs` (strip common prefix/suffix + cap max edit distance) and fix `Workspace.isWithin` for `..foo` filenames
- [x] Reject non-UTF-8 (`latin1` fallback) files in `edit` and `patch` to prevent silent GBK/encoding corruption, and preserve POSIX file mode in `atomicWrite`
- [x] Reject duplicate target paths in `src/tools/patch.mjs` and fix move rollback when `unlinkSync(source)` fails after writing `target`
- [x] Harden `src/tools/transfer.mjs`: atomic temp+rename on `EXDEV` cross-device commit, stream/staging cleanup on abrupt client disconnect, and startup orphan staging cleanup
- [x] Harden OAuth surface: cap `pendingCsrf` size (256), rate-limit `GET /authorize`, enforce RFC 7636 PKCE charset in `verifyPkceS256`, and accept case-insensitive `Basic` auth scheme
- [x] Validate all numeric config fields in `src/config.mjs` (prevent `NaN` fail-open), use `StringDecoder` in `runRipgrep` (`src/tools/search.mjs`), and check Node >= 22 in `run.ps1`
- [x] Sync `docs/DESIGN.md` (host-shell trust boundary, Phase 5/6 decisions, aligned `WWW-Authenticate` metadata URL) and add `test/phase6.test.mjs`
- [x] Reserve OAuth `/authorize` login/scrypt concurrency slots before hashing, rate-limit `/token`, and drop unauthenticated `application/json` parsing in `readFormBody`
- [x] Add `webfetch` HTML parser size cap (2 MiB, mitigates `domutils` nested-HTML DoS), restricted non-HTTP port blocklist, and `glob` scan entry cap (50,000 entries)
- [x] Final audit cleanup: reject non-UTF-8 (`latin1`) overwrite in `writeTool`, redact `webfetch.url` / `websearch.query` / punctuated `Bearer` / error strings, cap rate-limit Maps (`<= 1024`), harden `transfer` EXDEV cleanup & download stream errors, and polish `run.ps1` / `server.example.json` / `DESIGN.md`
- [x] Isolate `webfetch` `parseHTML` / `Defuddle` extraction inside `src/tools/html-worker.mjs` (`worker_threads`) with hard timeout termination to mitigate `domutils` nested-HTML DoS

## Phase 7: Desktop & Operational Enhancements
- [x] **7.1 Gemini screenshot compatibility (UA-gated)**: Pass request `User-Agent` into `computer` tool (never audited); when `User-Agent` matches `google` (trimmed, case-insensitive), scale controller PNG to max 1280px width JPEG (Q70) via Windows `System.Drawing` (zero npm deps), return coordinate-scaling text + MCP `EmbeddedResource` (`image/jpeg`), and fail closed on conversion error; preserve raw PNG `ImageContent` for non-Gemini clients (e.g. Muse, `host.py`)
- [x] **7.2 Native Windows UI Automation (`uia-tree`, `uia-find`, `uia-invoke`, `uia-set-value`, `uia-focus`)**: Implement native COM UIA ops in upstream `win-computer-use` (`F:\Dev\computer-use`) and release a new `controller.exe`; add Node/MCP validation, defensive tree/text clipping, password-field redaction, and legacy-controller error mapping in `agent-mcp-node`
- [x] **7.3 Private Named Pipe controller transport**: Add `--pipe <name> --parent-pid <pid>` private Named Pipe transport (current-user SID DACL, `PIPE_REJECT_REMOTE_CLIENTS`, parent `node.exe` PID/session verification, auto-exit on parent death/disconnect) in `win-computer-use`, and integrate it into `agent-mcp-node` while keeping TCP fallback for older binaries
- [x] **7.4 Detached remote restart script (`scripts/Restart-Mcp.ps1`)**: Generic, config-driven detached restart script (no hardcoded machine paths or task names) with lock file, precise repo-scoped + port-verified Node/controller shutdown, direct detached `node.exe` relaunch (no persistent shell wrapper), and `/healthz` readiness polling
- [x] **7.5 Launcher simplification**: Move `TEMP`/`TMP` isolation and Node >= 22 check into `src/index.mjs`, remove `run.ps1`, simplify `run.bat` and `run_uac.bat` (`fltmc` + single-line PowerShell `RunAs` -> direct `node`)
