# agent-mcp-node — Architecture & Security Design

## 1. Goals & Non-Goals

`agent-mcp-node` is a lightweight, pure-ESM Node.js (>= 22) Streamable HTTP
Model Context Protocol (MCP) server built directly on the official MCP v2 SDK
(`@modelcontextprotocol/server`, `@modelcontextprotocol/node`) and Node.js
standard libraries.

Goals:
- **Dual-track authentication**: Seamlessly accept both existing static Bearer
  clients and OAuth 2.0 MCP clients (such as Gemini Web custom connectors) on
  the same `/mcp` endpoint.
- **Public-repo hygiene**: Strict isolation between tracked code/docs,
  gitignored credentials (`secrets/`), runtime state (`data/`), and scratch
  artifacts (`temp/`).
- **Zero unnecessary dependencies**: Native `node:http`, `node:crypto`
  (`scrypt`, `SHA-256`, `timingSafeEqual`), `node:net`, `node:fs`, and
  `node:child_process`.
- **Fail-closed security**: Never silently downgrade to unauthenticated mode;
  never log credentials or raw tokens.

Non-goals:
- Dynamic Client Registration (DCR / `/register`) is intentionally disabled.
  Exposing a host shell over the public internet requires an explicit
  operator-approved client allowlist.

## 2. Directory Isolation

```
agent-mcp-node/
  docs/DESIGN.md                 # Permanent architecture decisions (public)
  TODO.md                        # Phased implementation roadmap (public)
  README.md / README.zh-CN.md    # Dual-language documentation (public)
  config/
    server.example.json          # Tracked non-sensitive defaults
    server.json                  # Gitignored per-machine settings
  secrets/                       # Gitignored sensitive directory
    auth.example.json            # Tracked schema template
    oauth-clients.example.json   # Tracked schema template
    auth.json                    # Live hashed password & hashed static bearers
    oauth-clients.json           # Live static OAuth clients (client_id, client_secret, redirect_uris)
  data/                          # Gitignored runtime state
    oauth-tokens.json            # Persisted hashed OAuth access/refresh tokens
    logs/audit.jsonl             # Append-only redacted tool audit log
  temp/                          # Gitignored scratch / experimental workspace
  scripts/init-config.mjs        # Interactive + CLI config & secret generator
  src/                           # Pure ESM server source code
  test/                          # Node built-in test runner suites
```

## 3. Authentication Architecture

### 3.1 Credential Storage Policy
- **Admin login password (`secrets/auth.json`)**: Stored only as a salted
  `crypto.scrypt` digest (`scrypt$N=16384,r=8,p=1$<salt_b64>$<dk_b64>`).
  Verified with `crypto.timingSafeEqual`.
- **Static Bearer tokens (`secrets/auth.json`)**: Stored only as SHA-256 hex
  digests (`sha256$<hex>`). Existing client tokens can be imported via
  `scripts/init-config.mjs --import-bearer-file <path>` without rewriting
  existing clients or storing plaintext on disk.
- **Static OAuth clients (`secrets/oauth-clients.json`)**: Stored in the
  gitignored `secrets/` directory with plaintext `client_secret` for easy
  operator reference when configuring clients, compared via `timingSafeEqual`,
  and never logged.
- **Issued OAuth tokens (`data/oauth-tokens.json`)**: Stored only as SHA-256
  hashes (atomic temp-file + rename persistence) so server restarts do not
  invalidate active OAuth sessions, while leaking the file yields no usable
  bearer tokens.

### 3.2 Dual-Track `/mcp` Middleware
Every request to `/mcp` extracts `Authorization: Bearer <token>`:
1. Compute `SHA-256(token)` and check against `static_bearer_hashes`.
2. If not matched, check against active non-expired OAuth `access_token` hashes.
3. If neither matches, respond `401 Unauthorized` with
   `WWW-Authenticate: Bearer resource_metadata="<public_url>/.well-known/oauth-protected-resource"`
   (both `/.well-known/oauth-protected-resource` and
   `/.well-known/oauth-protected-resource/mcp` are served).

### 3.3 Static OAuth 2.0 Endpoints (DCR Disabled)
- `GET /.well-known/oauth-protected-resource` and
  `GET /.well-known/oauth-protected-resource/mcp`: RFC 9728 metadata pointing
  to `public_url` as the authorization server.
- `GET /.well-known/oauth-authorization-server`: RFC 8414 metadata advertising
  `authorization_endpoint`, `token_endpoint`, `response_types_supported: ["code"]`,
  `grant_types_supported: ["authorization_code", "refresh_token"]`, and
  `code_challenge_methods_supported: ["S256"]`. No `registration_endpoint`.
- `GET /authorize`: Validates `response_type=code`, registered `client_id`,
  exact-match `redirect_uri`, and mandatory `code_challenge_method=S256`.
  Renders a minimal HTML password form with a single-use CSRF token bound to
  the pending authorization request.
- `POST /authorize`: Enforces sliding-window rate limiting on failed password
  attempts, verifies `admin_password_hash` via `scrypt`, issues a single-use
  60-second authorization code in memory, and redirects (`302`) to
  `redirect_uri?code=...&state=...`.
- `POST /token`:
  - `grant_type=authorization_code`: Validates client credentials (HTTP Basic
    or form body), exact `redirect_uri`, single-use `code`, and PKCE `S256`
    `code_verifier`. Issues an `access_token` (1 hour TTL) and a
    `refresh_token` (30 days TTL).
  - `grant_type=refresh_token`: Validates client credentials and `refresh_token`
    hash. Issues a fresh `access_token` and **returns the same `refresh_token`**
    (no forced rotation) for compatibility with clients such as Gemini Web that
    expect stable refresh tokens.

## 4. Failure Modes, Trust Boundary & Dispositions

- **Host-shell trust boundary**: `agent-mcp-node` is an authenticated personal
  host-operations MCP server. `work_dir` / `allow_outside_root: false` acts as
  a guardrail against accidental file-tool mistakes, **not** an OS sandbox—the
  `shell` tool executes commands as the server OS user with full host access.
  The real security boundary is the TLS reverse proxy + Bearer/OAuth
  authentication layer.
- **Missing or invalid config/secrets at startup**: Abort immediately with an
  actionable message directing the operator to run `npm run init-config`.
  Numeric config fields are strictly validated (never silently coerced to `NaN`).
  Never start in an unauthenticated state.
- **Brute-force & flood attempts on `/authorize`**: Sliding-window rate limiter
  on both `GET /authorize` and failed `POST /authorize` attempts (per client IP
  resolved via `trusted_proxies`, plus global cap and bounded `pendingCsrf`
  map); returns `429 Too Many Requests` with `Retry-After`.
- **Audit logging**: Logs timestamp, auth mode (`static_bearer` vs `oauth`),
  client id, tool name, best-effort redacted arguments (keys matching `token`,
  `bearer`, `secret`, `password`, `authorization`, `key`; body summaries for
  `write`/`edit`/`patch`/`key-type`/`clipboard-set`; URL userinfo & sensitive
  query parameter redaction for `webfetch`; inline secret pattern redaction for
  `shell.command`, `websearch.query`, and error strings), duration, and outcome.
  Supports size + daily UTC rotation with retention pruning (`audit_max_bytes`,
  `audit_rotate_daily`, `audit_max_files`). Never logs tool output bytes.

## 5. Phased Delivery Plan

- **Phase 1**: Repo setup, `scripts/init-config.mjs`, dual-track auth, static
  OAuth 2.0, audit log, MCP Streamable HTTP skeleton, automated test suite.
- **Phase 2**: Core tools (`read`, `write`, `edit`, `patch`, `glob`, `grep`,
  `shell`) with workspace boundary enforcement and process-tree cleanup.
- **Phase 3**: Binary transfer (`transfer_issue` + streamed `/transfer/:tid/:fid`
  with per-session temporary bearer), `computer` (TCP JSON-RPC to local desktop
  controller), `webfetch` (`defuddle` + SSRF protection), and `websearch`.
- **Phase 4**: Full regression verification on isolated test port and
  production cutover.
- **Phase 5**: Security & operational hardening (`trusted_proxies`, tightened
  default CORS & CSP `form-action`, canonical IPv6 SSRF checks, RFC 5987
  `Content-Disposition`, rolling head+tail shell collector, `controller.exe`
  auto-discovery, and size/daily audit log rotation).
- **Phase 6**: Deep audit robustness (spawn error guards, audit body summaries
  & inline secret redaction, `webfetch` decompression cap + legacy/tunnel IPv6
  SSRF + total timeout + `worker_threads` HTML/Defuddle isolation with hard
  termination timeout, bounded Myers diff, non-UTF-8 edit/write rejection,
  patch duplicate-path check & move rollback fix, atomic `EXDEV` transfer commit
  & disconnect cleanup, `GET /authorize` rate limit & `pendingCsrf` cap, strict
  numeric config validation).
- **Phase 7**: Desktop & operational enhancements — UA-gated Gemini screenshot
  compatibility (`EmbeddedResource` + 1280px JPEG Q70 + coordinate scaling text,
  keeping raw PNG `ImageContent` for non-Gemini clients), native Windows UI
  Automation (`uia-*`) and private Named Pipe transport built in upstream
  `win-computer-use` and consumed cleanly by `agent-mcp-node`, plus a generic
  detached remote restart script (`scripts/Restart-Mcp.ps1`).
