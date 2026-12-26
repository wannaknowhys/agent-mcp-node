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
（`persistent`|`ephemeral`）、`browser_channel`（空 = 托管 Chromium）、
`browser_headless`、`browser_profile`、`browser_data_dir`（空 =
`<dataDir>/browser`，含 `profiles/`、`downloads/`、`sessions/`、`traces/`、
`staging/`）、会话/tab/在途上限与超时、`browser_max_download_bytes`
（0 = 继承 `transfer_max_file_bytes`）。上传/下载经工作区与协作
lease/in-flight 守卫，绝不覆盖已有目标文件。

可选 CDP 连接（`browser` `op="connect"`，PW-05）：在 `config/server.json` 中通过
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
