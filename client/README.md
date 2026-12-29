[English](README.md) | [简体中文](README.zh-CN.md)

# Unified Node.js MCP CLI Client (`mcp.mjs`)

Single-file, zero-dependency Streamable HTTP MCP client for Node.js 18+. Replaces the legacy multi-file Python wrapper (`mcp.sh` / `host.py` / `client.py` / `tools/*.py`).

## Configuration

Copy `mcp_config.example.json` to `mcp_config.json` (gitignored) next to `mcp.mjs`. Config discovery order: `--config <path>`, then `MCP_CONFIG`, then `mcp_config.json` next to `mcp.mjs`, then `./mcp_config.json` in the current directory. Target names resolve as-is or with the `mcp-` prefix (`dev` finds `mcp-dev`). Raw tokens in `headers.Authorization` without a `Bearer ` prefix are normalized automatically; `${VAR}` in URLs and header values expands from the environment.

Environment fallback: `MCP_ENDPOINT_<TARGET>` / `AGENT_MCP_TOKEN_<TARGET>` (or `MCP_ENDPOINT` / `AGENT_MCP_TOKEN`). Optional `MCP_USER_AGENT` overrides the default `agent-mcp-cli/1.0` User-Agent header.

## Usage

```sh
# Discover live server tools (source of truth)
node mcp.mjs dev tools
node mcp.mjs dev tools --schema

# Call any MCP tool directly with k=v, k==rawstr, k:=json, or k=@file
# (k=v coerces numbers/booleans/null/JSON; k== forces a raw string;
#  k=@file reads a local file verbatim as the value)
# Tool paths (read/write/edit/...) resolve on the server, relative to its work_dir.
node mcp.mjs dev health
node mcp.mjs dev read path=README.md offset=1 limit=50
node mcp.mjs dev write path=notes.txt content=@./notes.txt
node mcp.mjs dev edit path=app.mjs oldString==1.20 newString==1.21

# Shell scripts: stdin heredoc, or a local script file via command=@file.
# There are no --cmd/--file/--ps1 flags (those belonged to the legacy host.py).
# Stdin is read only for shell/write/patch when the primary field is omitted
# (200ms first-byte timeout, safe in open-pipe harnesses), or with --stdin-json.
node mcp.mjs dev shell 'workdir=F:\Dev' << 'EOF'
git status --short
EOF
node mcp.mjs dev shell command=@./script.ps1

# Desktop control & UI Automation (all ops pass through automatically)
# --out is a client-local path for image responses.
node mcp.mjs dev computer uia-tree maxDepth=4 maxNodes=200
node mcp.mjs dev computer uia-find 'selector:={"name":"OK"}'
node mcp.mjs dev computer screenshot --out ./shot.png

# Streamed binary & recursive directory transfer (default: transfer all; bounded concurrency=4)
# Auto-creates folders, verifies SHA-256 per file, rejects redirects & truncated listings,
# and exits non-zero with exact per-file failure details if any file fails.
# Remote paths resolve on the server, relative to its work_dir.
node mcp.mjs dev upload ./local.bin work/remote.bin
node mcp.mjs dev upload ./local-dir work/remote-dir --exclude .git,node_modules --concurrency 4
node mcp.mjs dev download work/remote.bin ./local.bin
node mcp.mjs dev download work/remote-dir ./local-dir --dir
```

## Options

- `--config <path>` — explicit config file (see discovery order above)
- `--timeout <sec>` — HTTP timeout, no auto-retry (default 45s for RPC, 120s for transfer; raise it for long-running calls)
- `--concurrency <n>` — parallel file transfers for directory upload/download (default 4, max 16)
- `--exclude <list>` — comma-separated names or relative paths to skip during directory upload/download
- `--dir` — force directory mode for `download` (auto-detected if omitted)
- `--out <path>` — local file path for image responses (e.g. computer screenshot)
- `--json '{...}'` — raw JSON arguments object, merged with any k=v arguments
- `--stdin-json` — read stdin and parse it as the JSON arguments object
- `--raw` — print raw MCP result JSON
- `--schema` — with `tools`, print full inputSchema

## Known issues

- Invoking through a symlink silently exits 0 with no output: the entry guard compares `path.resolve(process.argv[1])` with the module URL without realpathing argv[1], so `main` never runs. Invoke the real path until this is fixed.
