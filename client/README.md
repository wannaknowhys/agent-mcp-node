[English](README.md) | [简体中文](README.zh-CN.md)

# Unified Node.js MCP CLI Client (`mcp.mjs`)

Single-file, zero-dependency Streamable HTTP MCP client for Node.js 18+. Replaces the legacy multi-file Python wrapper (`mcp.sh` / `host.py` / `client.py` / `tools/*.py`).

## Configuration

Copy `mcp_config.example.json` to `mcp_config.json` (gitignored) next to `mcp.mjs`, or point `MCP_CONFIG` to it. Raw tokens in `headers.Authorization` without a `Bearer ` prefix are normalized automatically.

Environment fallback: `MCP_ENDPOINT_<TARGET>` / `AGENT_MCP_TOKEN_<TARGET>` (or `MCP_ENDPOINT` / `AGENT_MCP_TOKEN`). Optional `MCP_USER_AGENT` overrides the default `agent-mcp-cli/1.0` User-Agent header.

## Usage

```sh
# Discover live server tools (source of truth)
node mcp.mjs dev tools
node mcp.mjs dev tools --schema

# Call any MCP tool directly with k=v, k==rawstr, k:=json, or k=@file
node mcp.mjs dev health
node mcp.mjs dev read path=README.md offset=1 limit=50
node mcp.mjs dev write path=notes.txt content=@/tmp/notes.txt
node mcp.mjs dev edit path=app.mjs oldString==1.20 newString==1.21

# Zero-escaping stdin heredoc (shell -> command, write -> content, patch -> patchText)
# Other tools never touch stdin unless --stdin-json is passed (safe in open-pipe harnesses)
node mcp.mjs dev shell 'workdir=F:\Dev' << 'EOF'
git status --short
EOF

# Desktop control & UI Automation (all ops pass through automatically)
node mcp.mjs dev computer uia-tree maxDepth=4 maxNodes=200
node mcp.mjs dev computer uia-find 'selector:={"name":"OK"}'
node mcp.mjs dev computer screenshot --out /tmp/shot.png

# Streamed binary & recursive directory transfer (default: transfer all; bounded concurrency=4)
# Auto-creates folders, verifies SHA-256 per file, rejects redirects & truncated listings,
# and exits non-zero with exact per-file failure details if any file fails.
node mcp.mjs dev upload ./local.bin work/remote.bin
node mcp.mjs dev upload ./local-dir work/remote-dir --exclude .git,node_modules --concurrency 4
node mcp.mjs dev download work/remote.bin ./local.bin
node mcp.mjs dev download work/remote-dir ./local-dir --dir
```
