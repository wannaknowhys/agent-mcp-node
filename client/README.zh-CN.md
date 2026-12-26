[English](README.md) | [简体中文](README.zh-CN.md)

# 统一单文件 Node.js MCP 客户端（`mcp.mjs`）

零依赖、兼容 Node.js 18+ 的单文件 Streamable HTTP MCP 客户端，用于取代旧版多文件 Python 客户端（`mcp.sh` / `host.py` / `client.py` / `tools/*.py`）。

## 配置

将 `mcp_config.example.json` 复制为 `mcp_config.json`（已加入 `.gitignore`）放在 `mcp.mjs` 同目录，或通过 `MCP_CONFIG` 指定路径。若 `headers.Authorization` 中只填了裸 token，客户端会自动补全 `Bearer ` 前缀。

也支持环境变量回退：`MCP_ENDPOINT_<TARGET>` / `AGENT_MCP_TOKEN_<TARGET>`（或 `MCP_ENDPOINT` / `AGENT_MCP_TOKEN`）。可通过 `MCP_USER_AGENT` 覆盖默认 `agent-mcp-cli/1.0`。

## 常用示例

```sh
# 查看服务端实时工具清单（唯一真相源）
node mcp.mjs dev tools
node mcp.mjs dev tools --schema

# 直接调用任意 MCP 工具（k=v 自动类型、k==rawstr 强制字符串、k:=json、k=@file）
node mcp.mjs dev health
node mcp.mjs dev read path=README.md offset=1 limit=50
node mcp.mjs dev write path=notes.txt content=@/tmp/notes.txt
node mcp.mjs dev edit path=app.mjs oldString==1.20 newString==1.21

# 零转义 stdin heredoc（仅 shell/write/patch 缺主字段时读取，200ms 首字节超时，不卡死）
node mcp.mjs dev shell 'workdir=F:\Dev' << 'EOF'
git status --short
EOF

# 桌面控制与新 UIA（全部 op 透传，截屏自动落盘）
node mcp.mjs dev computer uia-tree maxDepth=4 maxNodes=200
node mcp.mjs dev computer uia-find 'selector:={"name":"OK"}'
node mcp.mjs dev computer screenshot --out /tmp/shot.png

# 流式单文件与目录递归传输（默认全传，--exclude 过滤，有界并发默认 4）
# 自动建目录树 + 逐文件流式 SHA-256 校验 + 禁止重定向 + 截断报错 + 任一文件失败输出明细并 exit 1
node mcp.mjs dev upload ./local.bin work/remote.bin
node mcp.mjs dev upload ./local-dir work/remote-dir --exclude .git,node_modules --concurrency 4
node mcp.mjs dev download work/remote.bin ./local.bin
node mcp.mjs dev download work/remote-dir ./local-dir --dir
```
