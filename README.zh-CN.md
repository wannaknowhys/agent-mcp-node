[English](README.md) | [简体中文](README.zh-CN.md)

# agent-mcp-node

本分支使用 Node.js 22.13+ 和 MCP v2 SDK，提供 Streamable HTTP 接口。当前工作和本机状态见 [HANDOFF.md](HANDOFF.md)。

## 授权方式

只接受指定 Google 账号确认后签发的 OAuth 访问令牌。`/register` 按回调白名单动态注册客户端，授权码要求 S256 PKCE。访问令牌最多 15 分钟，刷新令牌每次轮换，授权最长 30 天。旧版管理员密码、固定 Bearer、静态客户端示例和旧令牌文件均不生效。

## 初始化

已有初始化记录的安装只需 `node scripts/init-config.mjs --check`。新环境按下面的顺序准备。

1. 按 `config/server.example.json` 创建 `config/server.json`，设置 HTTPS 源 `public_url` 和独立工作目录。`owner_file` 指向 Git 忽略的账号配置，沿用 Python 的 `owner_email` 和 `web` 结构。Google Web 客户端须登记相同源下的 `/oauth/google/callback`。Windows DPAPI 凭据必须使用原 Windows 用户。
2. 从 Python 迁移时设置 `require_pin` 为 true，首次执行 `node scripts/init-config.mjs --from-python <原授权库路径>`。仅导入账号绑定和客户端注册。新安装没有原库时可用 `npm run init-config`，首次验证指定邮箱后固定账号标识。初始化完成后保护好 `data/owner.sqlite`，不要重复导入。
3. 使用 `npm run test:auth` 运行无需第三方依赖的测试。运行 `npm ci --ignore-scripts` 安装依赖，再用 `npm test` 验证完整套件。`npm start` 会启动服务，切换前先隔离测试。

## 桌面控制（可选，仅 Windows）

`computer` 工具依赖独立的原生 Windows 控制器（`controller.exe`），该二进制不随本仓库分发。

1. 前往 [win-computer-use Releases（latest）](https://github.com/wannaknowhys/win-computer-use/releases/latest) 下载最新版本（直链）：
   - [controller.exe](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/controller.exe)
   - [SHA256SUMS.txt](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/SHA256SUMS.txt)
2. 将其放置到 `agent-mcp-node` 目录下的 `computer-use/controller.exe`。当 `computer_controller` 留空时，Windows 下会自动发现该路径并在调用 `computer` 工具时按需拉起。
   - 如需指定其他路径，可在 `config/server.json` 中设置 `computer_controller`（或使用 `--computer-controller` / 环境变量 `COMPUTER_CONTROLLER`）。
3. 注意：`controller.exe` 内嵌 `requireAdministrator` 清单。通用 Windows 安装可通过 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\run.ps1 -Uac true` 提权启动服务端后使用控制器。

## 本机 Muse 生产启动入口

根目录唯一 BAT 启动入口为 `Start-Muse-Desktop.bat`。现有提权计划任务 `McpLin Node Autostart` 使用它启动 8765 生产服务；日常通过该任务启动，或在服务已停止时从管理员命令行运行该 BAT。不要重复启动。旧试运行和诊断 BAT 已移除，底层脚本仍保留。

- 启动前检查：`node scripts/muse-check.mjs --preflight`
- 本地试运行检查（8766）：`node scripts/muse-check.mjs --local`
- 公网检查：`node scripts/muse-check.mjs --public`
- 授权页检查：`node scripts/check-consent.mjs`
- FRP 目标检查：`powershell.exe -NoProfile -File scripts/Show-FrpTarget.ps1`

架构与安全设计见 [docs/DESIGN.md](docs/DESIGN.md)，分阶段进度见 [TODO.md](TODO.md)。

## 浏览器自动化（Playwright，可选）

单个 `browser` MCP 工具驱动专用 Playwright Chromium profile（绝不使用用户
自己的浏览器/profile），提供语义快照/ref 操作：`launch`/`new-tab` 返回显式
`sessionId`/`tabId`；页面与产物操作（`snapshot`、`click`、`fill`、
`screenshot`、`upload`、`download`、`console`、`network`、`evaluate`、
`trace-start`/`trace-stop`、`batch` 等）必须显式传 `tabId`。结果为结构化
JSON，写目标必须唯一解析。契约见 [PLAYWRIGHT_DESIGN.md](PLAYWRIGHT_DESIGN.md)。

安装：`npm ci --ignore-scripts` 只装锁定的 `playwright` 包、不下载浏览器。
用 `node scripts/install-browser.mjs --check` 查看可用浏览器；托管 Chromium
需显式运行 `node scripts/install-browser.mjs --install`，或把
`browser_channel` 设为 `chrome`/`msedge` 使用已装浏览器。服务绝不静默下载，
health/readyz 也绝不启动浏览器，按需启动。

配置（`config/server.json`，见 `config/server.example.json`）：
`browser_enabled`（默认 true）、`browser_mode`
（`persistent`|`ephemeral`，默认 `persistent`）、`browser_channel`（空 = 托管
Chromium；设为 `chrome`/`msedge` 使用已安装浏览器）、`browser_headless`
（默认 `false`）、`browser_profile`（默认 `default`）、`browser_data_dir`
（空 = `<dataDir>/browser`，含 `profiles/`、`downloads/`、`sessions/`、
`traces/`、`staging/`）、会话/tab/在途上限与超时、`browser_max_download_bytes`
（0 = 继承 `transfer_max_file_bytes`）。上传/下载经工作区与协作
lease/in-flight 守卫，绝不覆盖已有目标文件。

已登录账号复用流程（默认推荐——原生 `persistent` 模式）：
1. 运行 `node scripts/install-browser.mjs --check` 查看可用浏览器；可将
   `browser_channel` 设为 `chrome`/`msedge`，或显式运行
   `node scripts/install-browser.mjs --install` 安装托管 Chromium。
2. 运行一次性 headed 登录辅助脚本：
   `node scripts/browser-login.mjs --profile default --url https://example.com`
   （支持 `--channel`、`--config`、`--data-dir`、`--dry-run`；绝不触碰用户
   自己的默认浏览器 profile）。在弹出的窗口中完成登录，然后干净关闭窗口
   （或按 Ctrl+C）以释放 profile 锁。
3. 后续由 MCP 通过 `browser` `op="launch"`（`mode="persistent"`）按需启动并
   复用该专用 profile。调用 `browser` `op="status"` 可查看非敏感元数据
   （`defaultProfile`、`profilesDir` 及磁盘已有 `profiles` 名称列表，不读取
   cookie 或浏览器数据）。若登录窗口或残留进程仍占用该 profile，`launch`
   会返回结构化 `SESSION_CONFLICT` 错误并提示关闭占用进程。

可选 CDP 连接兼容方案（`browser` `op="connect"`，PW-05——仅在确有外部
loopback 调试会话时使用）：在 `config/server.json` 中通过
`browser_cdp_endpoints`（例如 `{"dev-chrome": "http://127.0.0.1:9222"}`）和
`browser_cdp_timeout_ms`（默认 `10000`）显式配置本机 loopback 调试端点。仅接受
`127.0.0.1`、`localhost` 或 `::1` 且不含内嵌凭据的 URL。服务绝不自动开启调试端口，
绝不读取/复制/修改用户默认 profile，拒绝用 `close-tab` 关闭外部已有标签页，且在
`close`/服务关闭时仅断开 CDP 连接，绝不终止外部浏览器或关闭用户标签页。Chrome 136+
（及基于 Chromium 的 Edge）会忽略默认 user data directory 上的
`--remote-debugging-port`，因此必须显式指定独立的非默认 `--user-data-dir`，例如：
`chrome.exe --remote-debugging-port=9222 --user-data-dir=C:\temp\cdp-profile`。
CDP 不可用或连接失败时，原生 `persistent`/`ephemeral` 模式仍正常工作。本机已验证
Chrome `159.0.8154.113`（Edge `159.0.4402.78` 已安装；托管 Chromium 未安装）。

## 工具数、依赖锁定与旧模板

工具数随配置变化：`health` + 11 个基础工具
（`read`/`write`/`edit`/`patch`/`glob`/`grep`/`shell`/`transfer_issue`/
`computer`/`webfetch`/`websearch`）+ `browser` = 13；开启协作后 13 个
`collab_*` 工具使总数为 **26**（2026-12-26 已对在线服务 `list-tools`
实测；`browser_enabled=false` 时工具仍注册但返回 `BROWSER_DISABLED`）。
所有获准客户端保持完整权限，无客户端分级；危险命令确认默认关闭
（代码默认值与示例中 `dangerous_confirm`/`dangerous_confirm_popup` 均为
`false`）。

依赖已锁定：`@modelcontextprotocol/node` **2.1.3** 与
`@modelcontextprotocol/server` **2.6.0** 在 `package.json` 与
`package-lock.json` 中精确锁定（不再用 `latest`）；`playwright` 锁定
1.66.1。用 `npm ci --ignore-scripts` 可复现安装；升级 SDK 只能通过同时
更新两个文件的显式提交。

`secrets/auth.example.json` 与 `secrets/oauth-clients.example.json` 是
**已作废的旧模板**（静态 Bearer/管理员密码/静态 OAuth 客户端），服务从不
读取，不要填写。真正的密钥材料只有 Google owner 的 `owner_file`（优先
`web.client_secret_dpapi`，Windows CurrentUser DPAPI；明文
`web.client_secret` 仍可加载但启动时警告，应迁到 DPAPI 后删除明文——
DPAPI 为权威值，绝不降级到明文）以及 `data/` 下的 SQLite 库。

## 运维说明（R2-10 / R2-11）

- **看板分页/保留：** `collab_board` 默认每页 25（`limit` 1-100，`state`
  过滤含 `active`=claimed+running），返回
  `total`/`hasMore`/`nextOffset`/`nextCursor`；跟随 `nextCursor` 走冻结的
  id 快照（有界、10 分钟 TTL），更新/新任务不使扫描漂移，任务字段仍为
  实时值；cursor 过期明确报错，从第一页重来。保留策略（启动时清理、
  尽力而为）只删 90 天前已证实终结的记录，每终结任务保留最新 10 个
  checkpoint / 20 个 event 及最新有效 checkpoint，每表最多删 1000 条；
  任务本身、活跃与未证实记录永不清理。该策略是 Board 选项，不是配置键。
- **OAuth 生命周期 CLI（仅本地，无 HTTP 路由）：**
  `node src/auth/manage.mjs status|list|revoke-client <client_id>|revoke-family <family_id>|cleanup [--dry-run] [--older-than-days N] [--json]`
  （选项 `--database`/`--owner-file`/`--public-url`）。只输出元数据，永不
  打印密钥或令牌哈希；`client_name` 为自报、未经验证，撤销必须按精确 id。
  撤销立即生效、无需重启，其他 client/family 不受影响。cleanup 只删无
  活跃 family 的登记（从未使用 1 天后、已使用按 `--older-than-days`，
  默认 30 天，自最后授权起）。WebUI session cookie 是独立内存状态，
  client/family 撤销后仍存在（但访问 `/mcp` 仍 401）。
- **Refresh 恢复：** 故意不设宽限 pair/窗口——网络重试与重放无法区分，
  已花费 refresh token 再用即撤销整个 family（fail-closed，审计记
  `refresh_replay_family_revoked`）。恢复方式是在该客户端重新走
  Google-owner 授权；疑似泄露时另对精确 `client_id` 执行
  `revoke-client`。
- **JWKS stale grace：** Google 签名密钥按 `Cache-Control` max-age 缓存
  （钳制 30s-1h，默认 300s，single-flight、15s 重试节流）。抓取失败/响应
  畸形时，仅当 `kid` 已知且在新鲜期过期后 15 分钟 stale grace 内才用
  缓存；未知 `kid` 或缓存更旧则 fail-closed。抓取成功即替换密钥集，
  claim 校验不变。

## 发布前清单（部署须用户确认，勿跳过）

1. 确认分支/HEAD 与实际运行进程（`health` + `list-tools`）；已合并未
   重启的服务仍跑旧代码。
2. 按提交的 lockfile `npm ci --ignore-scripts`，再以
   `DANGEROUS_CONFIRM=false DANGEROUS_CONFIRM_POPUP=false` 跑全量
   `npm test`。
3. 浏览器：决定 channel 还是托管 Chromium（`browser_channel` 为空=托管；
   先 `node scripts/install-browser.mjs --check`，只经 `--install` 安装或
   设 `chrome`/`msedge`）、headed/headless（`browser_headless`，默认
   headed）、专用 profile/数据目录（`browser_profile`/`browser_data_dir`）
   ——绝不用用户自己的 profile；普通 tab 仍跨客户端共享，任务绑定 tab
   保持租约校验。CDP 连接保持 opt-in、仅 loopback、专用非默认
   `--user-data-dir`。
4. 对照 `config/server.example.json` 检查 `config/server.json`（未知键
   现在会使启动失败）；除非 owner 明确要求，危险确认保持关闭。
5. 只用 `scripts/Restart-Mcp.ps1` 重启（先 `-DryRun`，再 `-Detach`）；
   失败看 `data/logs/restart-*.log`，回滚为恢复上一提交/配置后同法重启
   ——不要杀无关进程、不要起第二实例。
6. 重启后刷新各客户端工具列表（Muse、Gemini、ChatGPT 重连/重新列举），
   并用真实客户端验证：`health`、工具数、专用 profile 上 `browser`
   launch/snapshot、截图渲染、一次协作 claim/heartbeat。
7. 明确记录未验证项（如托管 Chromium 启动、headed CDP、真实 Google
   故障、真实客户端渲染），不要假定可用。

