[English](README.md) | [简体中文](README.zh-CN.md)

# Unified Node.js MCP CLI Client (`mcp.mjs`)

Single-file, zero-dependency Streamable HTTP MCP client for Node.js 18+. Replaces the legacy multi-file Python wrapper (`mcp.sh` / `host.py` / `client.py` / `tools/*.py`).

## Configuration

Copy `mcp_config.example.json` to `mcp_config.json` (gitignored) next to `mcp.mjs`, or point `MCP_CONFIG` to it. Raw tokens in `headers.Authorization` without a `Bearer ` prefix are normalized automatically.

Environment fallback: `MCP_ENDPOINT_<TARGET>` / `AGENT_MCP_TOKEN_<TARGET>` (or `MCP_ENDPOINT` / `AGENT_MCP_TOKEN`).

## Usage

```sh
# Discover live server tools (source of truth)
node mcp.mjs dev tools
node mcp.mjs dev tools --schema

# Call any MCP tool directly with k=v, k:=json, or k=@file
node mcp.mjs dev health
node mcp.mjs dev read path=README.md offset=1 limit=50
node mcp.mjs dev write path=notes.txt content=@/tmp/notes.txt

# Zero-escaping stdin heredoc for shell / write / patch
node mcp.mjs dev shell 'workdir=F:\Dev' << 'EOF'
git status --short
EOF

# Desktop control & UI Automation (all ops pass through automatically)
node mcp.mjs dev computer uia-tree maxDepth=4 maxNodes=200
node mcp.mjs dev computer uia-find 'selector:={"name":"OK"}'
node mcp.mjs dev computer screenshot --out /tmp/shot.png

# Binary & recursive directory transfer (auto-creates folders + SHA-256 verified)
node mcp.mjs dev upload ./local.bin work/remote.bin
node mcp.mjs dev upload ./local-dir work/remote-dir --exclude .git,node_modules
node mcp.mjs dev download work/remote.bin ./local.bin
node mcp.mjs dev download work/remote-dir ./local-dir
```
