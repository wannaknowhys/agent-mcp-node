[English](README.md) | [简体中文](README.zh-CN.md)

# agent-mcp-node

基于官方 MCP v2 SDK（`@modelcontextprotocol/server`、`@modelcontextprotocol/node`）与 Node.js（>= 22）原生标准库构建的轻量级纯 ESM Streamable HTTP MCP 服务端。

## 特性

- **双轨鉴权**：同一个 `/mcp` 端点同时兼容**固定 Bearer Token**（面向 CLI/脚本客户端）与 **静态 OAuth 2.0 + PKCE `S256`**（面向 Gemini 网页端自定义连接器等 OAuth 客户端）。
- **关闭动态客户端注册（DCR）**：仅放行 `secrets/oauth-clients.json` 中显式配置的静态客户端与回调 URI 白名单，降低公网暴露面。
- **零第三方加密依赖**：使用 Node.js 内置 `node:crypto`（管理员登录密码使用随机盐 `scrypt` 哈希，令牌使用 SHA-256 与 `timingSafeEqual` 校验）。
- **目录严格隔离**：`config/`（非敏感配置）、`secrets/`（敏感凭证，已 `.gitignore`）、`data/`（运行时令牌哈希与审计日志，已 `.gitignore`）、`temp/`（临时实验目录，已 `.gitignore`）。

## 快速开始

1. 安装依赖：
   ```bash
   npm install
   ```
2. 运行交互式配置与密钥生成器：
   ```bash
   npm run init-config
   ```
   如需从已有 Bearer Token 文件导入（仅计算并保存其 SHA-256 哈希，不落明文）：
   ```bash
   node scripts/init-config.mjs --import-bearer-file /path/to/.token
   ```
3. 启动服务：
   ```bash
   npm start
   ```
4. 运行自动化测试：
   ```bash
   npm test
   ```

## 桌面控制（可选，仅 Windows）

`computer` 工具依赖独立的原生 Windows 控制器（`controller.exe`），该二进制不随本仓库分发。

1. 前往 [win-computer-use Releases（latest）](https://github.com/wannaknowhys/win-computer-use/releases/latest) 下载最新版本（直链）：
   - [controller.exe](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/controller.exe)
   - [SHA256SUMS.txt](https://github.com/wannaknowhys/win-computer-use/releases/latest/download/SHA256SUMS.txt)
2. 先对照 `SHA256SUMS.txt` 校验下载文件的哈希（如 `Get-FileHash controller.exe -Algorithm SHA256`），确认一致后再放置到 `agent-mcp-node` 目录下的 `computer-use/controller.exe`。当 `computer_controller` 留空时，Windows 下会自动发现该路径并在调用 `computer` 工具时按需拉起。
   - 如需指定其他路径，可在 `config/server.json` 中设置 `computer_controller`（或使用 `--computer-controller` / 环境变量 `COMPUTER_CONTROLLER`）。
3. 注意：`controller.exe` 内嵌 `requireAdministrator` 清单；若希望按需拉起时不弹出 UAC 确认框，请通过 `run_uac.bat` 以管理员身份启动服务端。

架构与安全设计见 [docs/DESIGN.md](docs/DESIGN.md)，分阶段进度见 [TODO.md](TODO.md)。
