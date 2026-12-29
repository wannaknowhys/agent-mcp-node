[English](README.md) | [简体中文](README.zh-CN.md)

# 统一单文件 Node.js MCP 客户端（`mcp.mjs`）

零依赖、兼容 Node.js 18+ 的单文件 Streamable HTTP MCP 客户端，用于取代旧版多文件 Python 客户端（`mcp.sh` / `host.py` / `client.py` / `tools/*.py`）。

## 配置

将 `mcp_config.example.json` 复制为 `mcp_config.json`（已加入 `.gitignore`）放在 `mcp.mjs` 同目录。配置发现顺序：`--config <path>`、`MCP_CONFIG`、`mcp.mjs` 同目录的 `mcp_config.json`、当前目录的 `./mcp_config.json`。目标名可原样匹配或自动补 `mcp-` 前缀（`dev` 命中 `mcp-dev`）。若 `headers.Authorization` 中只填了裸 token，客户端会自动补全 `Bearer ` 前缀；URL 与 header 值中的 `${VAR}` 会从环境变量展开。

也支持环境变量回退：`MCP_ENDPOINT_<TARGET>` / `AGENT_MCP_TOKEN_<TARGET>`（或 `MCP_ENDPOINT` / `AGENT_MCP_TOKEN`）。可通过 `MCP_USER_AGENT` 覆盖默认 `agent-mcp-cli/1.0`。

## 常用示例

```sh
# 查看服务端实时工具清单（唯一真相源）
node mcp.mjs dev tools
node mcp.mjs dev tools --schema

# 直接调用任意 MCP 工具（k=v 自动类型、k==rawstr 强制字符串、k:=json、k=@file 逐字读本地文件作值）
# 工具路径（read/write/edit 等）在服务端解析，相对其 work_dir。
node mcp.mjs dev health
node mcp.mjs dev read path=README.md offset=1 limit=50
node mcp.mjs dev write path=notes.txt content=@./notes.txt
node mcp.mjs dev edit path=app.mjs oldString==1.20 newString==1.21

# shell 脚本：stdin heredoc，或本地脚本文件 command=@file。
# 没有 --cmd/--file/--ps1（那是旧 host.py 的 flag）。
# stdin 仅在 shell/write/patch 缺主字段时读取（200ms 首字节超时，不卡死），或显式 --stdin-json。
node mcp.mjs dev shell 'workdir=F:\Dev' << 'EOF'
git status --short
EOF
node mcp.mjs dev shell command=@./script.ps1

# 桌面控制与新 UIA（全部 op 透传，截屏自动落盘；--out 是客户端本地路径）
node mcp.mjs dev computer uia-tree maxDepth=4 maxNodes=200
node mcp.mjs dev computer uia-find 'selector:={"name":"OK"}'
node mcp.mjs dev computer screenshot --out ./shot.png

# 流式单文件与目录递归传输（默认全传，--exclude 过滤，有界并发默认 4）
# 自动建目录树 + 逐文件流式 SHA-256 校验 + 禁止重定向 + 截断报错 + 任一文件失败输出明细并 exit 1
# 远程路径在服务端解析，相对其 work_dir。
node mcp.mjs dev upload ./local.bin work/remote.bin
node mcp.mjs dev upload ./local-dir work/remote-dir --exclude .git,node_modules --concurrency 4
node mcp.mjs dev download work/remote.bin ./local.bin
node mcp.mjs dev download work/remote-dir ./local-dir --dir
```

## 选项

- `--config <path>` — 显式指定配置文件（发现顺序见上）
- `--timeout <sec>` — HTTP 超时，不自动重试（RPC 默认 45s，传输默认 120s；长任务自行调大）
- `--concurrency <n>` — 目录上传/下载的并行文件数（默认 4，上限 16）
- `--exclude <list>` — 目录传输时跳过的名称或相对路径，逗号分隔
- `--dir` — download 强制目录模式（省略时自动检测）
- `--out <path>` — 图片响应的本地落盘路径（如 computer screenshot）
- `--json '{...}'` — 原始 JSON 参数对象，与 k=v 参数合并
- `--stdin-json` — 从 stdin 读取并解析为 JSON 参数对象
- `--raw` — 输出原始 MCP 结果 JSON
- `--schema` — 与 `tools` 连用，输出完整 inputSchema

## 已知问题

- 通过 symlink 调用会静默 exit 0、无任何输出：入口 guard 用 `path.resolve(process.argv[1])` 与模块 URL 比较，未对 argv[1] 做 realpath，main 不执行。修复前请用真实路径调用。
