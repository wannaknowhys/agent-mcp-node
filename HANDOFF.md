# Personal Agent MCP 交接记录

## 2026-12-26 | 当前状态（R2-12 文档/依赖/发布前清单，task 6c45ea6b）

> 本节为当前权威状态；下方各节是历史记录，其中“未合并/未部署/尚未实现/
> 默认开”等说法以本节及各节的“已被取代”标注为准，不要按旧节行动。

- 主分支 `feature/google-owner-oauth` HEAD `28a5d44`（UI-03），领先
  `origin/feature/google-owner-oauth` 3 个提交（PW-05 `59150c6`、
  `8c3ee18`、UI-03 `28a5d44`），工作区干净；未 push（本任务不 push）。
- 本任务 worktree 基线即 `28a5d44`；前置 R2-10（`4c21187`）与 R2-11
  （`460df21`，其分支已含 R2-10 的 cherry-pick `cee1e70`）未纳入基线，
  已在 worktree 内 cherry-pick 为 `1120e30`（R2-10）+ `0ffdea8`（R2-11），
  未合并主分支、未部署、未重启在线服务、未操作真实浏览器/profile。
- 在线服务实测（2026-12-26，health/list-tools 只读）：`agent-mcp-node`
  0.3.0、OAuth、**26 个工具含 `browser`**（browser enabled、idle、0
  session/tab），即浏览器工具已在在线进程中；REV-20 的“在线 25 工具、
  browser 未部署”前提已被取代。在线进程具体对应哪个提交无法由 health
  证明，可能早于 R2-10/R2-11/UI-03/PW-05 代码，重启后须重新核对
  tool-list 与行为，不要假定新代码已生效。
- 工具数口径（按配置）：health + 11 基础 + browser = 13，开启协作加
  13 个 `collab_*` = 26。所有获准客户端完整权限、无分级；危险命令确认
  默认关（代码与 example 均为 false）；普通浏览器 tab 跨客户端共享，
  任务绑定 tab 走租约校验；专用 Playwright profile，绝不用用户 profile。
- 看板 open 任务仅 UI-04（WebUI 受控写操作）+ 本任务 claimed；PW-05、
  UI-03 已完成并在主分支，R2-01..R2-11 已完成（R2-10/11 待集成进主分支，
  见上 cherry-pick）。
- 依赖锁定：MCP SDK `@modelcontextprotocol/node` 2.1.3 /
  `@modelcontextprotocol/server` 2.6.0 精确锁定（原 `latest` 已去除），
  playwright 1.66.1；`npm ci --ignore-scripts` 可复现。旧模板
  `secrets/auth.example.json`、`secrets/oauth-clients.example.json` 已
  作废标注，服务不读、不要填写。
- 发布前清单与 R2-10/R2-11 运维说明见 README.md / README.zh-CN.md
  “Operations notes / Pre-release checklist”及本文件末尾 R2-12 节；
  是否合并、push、重启部署、浏览器 channel/managed Chromium、
  headed/headless 均为需用户确认的部署决策，本任务只成文。

## 2026-12-26 | Optional CDP attach PW-05 (task 64df50fe)

> 历史记录：本节“not merged”已被取代——PW-05 已以 `59150c6`+`8c3ee18` 进入 `feature/google-owner-oauth`；是否已随在线进程部署未证实，见顶部当前状态。

- Baseline fast-forwarded inside isolated worktree `collab/64df50fe-4091-4d63-b740-0ff4cd6f3fc3` from `b48301b` to `33b4748` (`feature/google-owner-oauth`, includes PW-01..04 and R2-01..09). Not merged to `feature/google-owner-oauth` or `main`, not pushed, not deployed, live service not restarted, user's real browser/profile untouched.
- Added `src/browser/cdp.mjs` exporting `connectConfiguredChromium(endpoint, options)`, `resolveCdpEndpointConfig`, `validateLoopbackCdpUrl`, `validateCdpEndpointId`, `isLoopbackHostname`, and `sanitizeCdpUrl`. Enforces explicit loopback-only URLs (`127.0.0.1`, `localhost`, `::1`), rejects embedded credentials and non-loopback hosts, redacts `/devtools/browser/<guid>` and query/hash tokens, bounds connection timeouts, and returns an idempotent `disconnect()` that never closes external contexts or terminates external browser processes.
- Extended `src/browser/session.mjs` (`ownership: "owned" | "cdp"`, `endpointId`, `endpointUrl`, `disconnectFn`, `externalTabIds`) so closing/draining a CDP session only calls `disconnectFn()`, never `context.close()`/`browser.close()`.
- Extended `src/browser/manager.mjs` with `_connectCdpSession`, `_enrichTabSummary` (`external`, `ownership: "external" | "cdp-owned" | "owned"`), `capabilities.cdp`, and `dispatchLifecycle("connect", { endpointId, timeoutMs? })`. Pre-existing external tabs are protected: extra tabs above `maxTabsPerSession` are skipped without closing, and `close-tab` refuses pre-existing external tabs (`UNSUPPORTED`). Native `persistent`/`ephemeral` modes remain unaffected when CDP is unavailable or fails.
- Added `browser_cdp_endpoints` (default `{}`) and `browser_cdp_timeout_ms` (default `10000`) to `src/config.mjs` (plus `browser.cdpEndpoints` / `browser.cdpTimeoutMs` aliases and `BROWSER_CDP_ENDPOINTS` JSON env support) and `config/server.example.json`. Wired `op="connect"` in `src/tools/browser.mjs` (replacing the PW-04 `UNSUPPORTED` stub) and updated tool description + `README.md`/`README.zh-CN.md`.
- Real version limits documented: Chrome `159.0.8154.113` and Edge `159.0.4402.78` are installed locally (`playwright@1.66.1`; managed Chromium not installed). Chrome 136+ ignores `--remote-debugging-port` on the default user data directory, so users must pass a dedicated non-default `--user-data-dir`.
- Verification: `test/browser-cdp.test.mjs` 5/5 passed (including real local headless Chrome CDP fixture with temp `--user-data-dir`: connect, list external tab `external: true`, `snapshot`/`fill`/`click`/`extract`, `close-tab` refusal on external tab, `cdp-owned` tab open/close, disconnect leaves external Chrome process alive and original tab open, native headless Chrome launch still works). Targeted browser+config suite: 45/46 passed; the 1 failure is the stale PW-04 stub expectation in `test/browser-integration.test.mjs:235` (outside PW-05 `fileScope`), which expects `UNSUPPORTED` for `connect {}` instead of `INVALID_ARGUMENT` now that `connect` is implemented — integrator should update that assertion when merging.
- Unverified: Edge CDP live fixture (Edge `159.0.4402.78` installed but not launched in tests), managed Chromium (not installed), headed CDP attach on interactive desktop.

## 2026-12-26 | Playwright browser integration PW-04 (task 34d4e653)

> 历史记录：本节“not merged / connect UNSUPPORTED”已被取代——PW-01..04 已合入 `feature/google-owner-oauth`（见文末 Playwright merge 节），CDP `connect` 已由 PW-05 实现，在线已暴露 26 工具含 browser；部署版本对应关系见顶部当前状态。

- Integrated PW-01/02/03 into this isolated worktree by cherry-pick (base 202befb, design v1.0): PW-01 8c2ee1c -> dc104d2 (BrowserManager/session/tab-registry/lifecycle, playwright@1.66.1, install script), PW-02 73ade87 -> 564da42 (actions/snapshot/locator/refs/batch), PW-03 683bbcf -> 7e63d06 (artifacts/diagnostic/download/evaluate/trace). No conflicts. PW-04 integration commit is this branch's HEAD after those three; not merged to feature/google-owner-oauth, not pushed, not deployed, live service not restarted, user's real browser/profile untouched.
- Single `browser` MCP tool (`src/tools/browser.mjs`, Zod op/params): lifecycle via `dispatchLifecycle`, page ops via `dispatchPageAction` inside `manager.withTab` (explicit tabId, per-tab serial queue), artifact ops via `dispatchArtifactAction` with injected services. Structured `{ok,op,sessionId?,tabId?,generation?,result,durationMs}` / `{ok:false,code,message,retryable}` + media content; `connect` returns structured UNSUPPORTED (P1 CDP is PW-05). Gemini UA (`google`) screenshots reuse the computer tool's 1280px JPEG converter and return an embedded resource; other clients get PNG image blocks.
- One BrowserManager per HTTP server instance (`src/http/server.mjs`), shared across stateless MCP requests and both OAuth clients; construction/health/readyz never launch (readyz `components.browser`: disabled/idle/ready, idle is ready). Config `browser_*` in `src/config.mjs` + `config/server.example.json` (enabled default true, persistent/headed default, data dir `<dataDir>/browser`); disabled returns BROWSER_DISABLED and leaves other tools working. Managed Chromium is NOT installed on this machine (`scripts/install-browser.mjs --check`: chromium unavailable, chrome+msedge channels available); nothing was downloaded. Set `browser_channel=chrome|msedge` or run the explicit install script before first default launch.
- Identity: tab-bound collaboration tasks are verified server-side against the board (current owner actor, grant-family session, active lease, non-running state) inside the tab queue; client-supplied owner/generation is never trusted and lease generation is not returned. After a board handoff the old session gets SESSION_CONFLICT and the new owner operates (tab binding refreshes from the board). Ordinary tabs keep full-permission shared behaviour; OAuth/confirm policy unchanged (dangerous confirmation still default off).
- Files: upload paths resolve through Workspace; download/trace stage under `<browserDataDir>/staging`, register lease in-flight (`WorktreeWriteGuard.beginArtifact`) when landing in a task worktree (handoff/takeover/complete blocked until settle), verify size+sha256, revalidate binding/task ownership and land synchronously with no-overwrite link/copy. Destination redirect, commit mismatch, cancel/disconnect discard staging and never leave partial files. Audit entries are redacted and carry no page content, passwords, cookies or raw client ids (tabs store the actor hash).
- Drain/shutdown: HTTP and `src/index.mjs` coordinators count manager in-flight operations (including after MCP client disconnect); close waits for drain, persists bounded recovery metadata via PW-01, closes only owned sessions/contexts, never replays actions.
- Tests (DANGEROUS_CONFIRM=false, DANGEROUS_CONFIRM_POPUP=false): browser suite 56/56 (PW-01/02/03 unit + `test/browser-integration.test.mjs` 5 + `test/browser-e2e.test.mjs` 1). Real headless Chrome-channel e2e, local fixture, 2 OAuth clients/4 tabs: cold launch 579ms, warm navigate/snapshot p50 101ms, snapshot 464 chars/13 nodes, 56 MCP calls, health 21ms / readyz 22ms during concurrent tabs, same-tab serial 369ms vs cross-tab parallel 366ms for 350ms evaluates; snapshot/ref fill, password non-echo, select/check/submit, ambiguous/stale refs, shadow DOM, iframe, batch, upload, download sha256, screenshot + Gemini JPEG, trace zip, persistent-profile localStorage across relaunch. Restart suites 13/13. Full `npm test`: 220 total, 214 pass, 3 fail, 3 skipped; the 3 failures are the pre-existing collab usage assertions (`available` vs `unknown` in collab-integration/collab-fallback-recovery/collab-checkpoint-redaction HTTP tests, because this machine has a real Codex quota observation; same 3 in PW-02/PW-03 runs), unrelated to browser code, assertions not modified.
- Unverified: managed-Chromium default launch (not installed; channel launch verified), headed mode on the interactive desktop, real Gemini/ChatGPT/Muse client rendering of the new tool (needs deploy + client tool-list refresh, user decision), CDP connect (PW-05).



## 2026-12-25 | P1 review and integration (01 + 02 + 03)

- Reviewed the three board tasks (all done; clean task worktrees) against the P0 integration base f993536 on feature/google-owner-oauth. Source commits P1-01 0e044f5, P1-02 9abe707, P1-03 fa19785 were cherry-picked into integration/p1-20261225 as f8a5f36, a9e7a6e and f1042c6. Original worktrees retained. Resolved integration.mjs and lease-guard.mjs overlaps; all changes local, without routing coding through MCP.
- P1-01: content fingerprints include staged/working-tree evidence, incomplete inspections report unknown rather than false deletion/unchanged, special filenames are safe and token-like keys are redacted. Async recovery scans share a process snapshot and use bounded concurrency; cursor v2 uses immutable task IDs so heartbeats cannot move unvisited rows behind the cursor. Live changes still require a fresh scan.
- P1-02: quota recovery uses the Codex app-server authenticated account and ordinaryUsageAllowed observation, never reset timestamps/model catalog/credits alone, and retains quota gates on unknown readings. Ordinary app-server startup could not be verified against the actual local account in the restricted execution environment; RPC simulations and fallback regressions pass. Verify a real read-only observation in deployment environment before relying on auto-resume.
- P1-03: OAuth grant-family sessions bind leases; expired legacy unbound Web leases require owner approval when a new grant is presented. Cross-session Web takeover requires a short-lived, task/rev/generation/target-bound local approval file; in-flight operation or pending dispatch blocks takeover; old session cannot poll/cancel/reconcile the new queue. Canonical local approval path is checked; ordinary write/upload/explicit shell paths are protected. This is controlled MCP operation isolation, not OS-level isolation from unrestricted administrator shell access. Full-permission default and general dangerous confirmation policy unchanged.
- Integration fixes are included in f1042c6 and 399a9de. The latter also fixes conservative stop-proof classification, verifies worktree before takeover, and updates the same-session test fixture to bind the OAuth grant without weakening assertions. Additional regression tests cover unstable cursor order, incomplete checkpoint evidence, special filenames, old session queue operations, local approval path and legacy claims.
- Verification: final full npm test: 164 total, 161 passed, 3 failed, 0 skipped (45.6 s); the same pre-existing sandbox-only failures as P0: symlink creation EPERM in collab-inflight and collab-security, and real OS process creation-time unavailable via CIM in collab-security. All P1 tests pass; no assertion removed or skipped to conceal failures. New combined recovery/takeover targeted run 21/21. Synthetic recovery test: sync max event-loop lag 2248.7 ms vs async 47.6 ms; heartbeat timer latency 20.5 ms (not production HTTP latency). Three Windows failures still need a privileged isolated rerun.
- No push, deployment, live restart, or production binary replacement; existing P0 first-rollout constraints still apply.



## 2026-12-25 | P0 integration (01 + 02 + 04)

- Base a0c925a on feature/google-owner-oauth. All three tasks marked done; their worktrees were clean. Source commits: P0-01 718bb31 / 9df5328, P0-02 669aaa2, P0-04 1f97093. Cherry-picked to an isolated integration worktree before integrating into feature/google-owner-oauth. Overlaps in Board/HTTP server were reconciled so the directory lock precedes DB access, readiness follows recovery, and the same guard binds in-flight operations.
- Integration fixes: drain counts persisted direct/background Shell and upload operations as well as Codex jobs, saves real system checkpoints before stopping, and refuses on checkpoint failure. Readiness never starts a desktop controller; normal TCP probes only ping. Restart verifies the runtime process identity and matching successful drain acknowledgement; a blocked drain can be retried with a stop marker. Missing readiness components or wrong instances cannot report success. Build tests now correctly parse compiler argument paths containing exclamation marks, and native ping tests use the staged artifact.
- Verification: copied existing dependencies/upstream sources into the isolated worktree; real MSVC build-private.bat passed there. Full npm test: 140 total, 137 passed, 3 failed, 0 skipped; all 3 native controller tests ran. Remaining failures are the restricted Windows environment: CIM could not supply process creation time, and two tests failed at symlink creation with EPERM. No assertions removed or tests skipped to conceal failures. Attempt to re-run from the elevated MCP shell was denied by the task-root guard, so these three still need a privileged isolated rerun. Final restart Node suites 13/13 and PowerShell Restart-Mcp.test.ps1 passed. Three integration tests cover background work during drain, checkpoint failure, and readiness without spawning.
- Deployment not performed: no push, live restart or production binary replacement. The running legacy Node may have no runtime-instance.json or instance ID because its launcher did not supply --muse-instance; first rollout needs a verified graceful/manual stop of that old instance and start of new Node, after active work is checked. New restart script deliberately refuses unverified or unacknowledged stops. Future restarts use runtime metadata and /readyz. All AI full-permission defaults preserved.

## 2026-12-25 | Dangerous confirmation defaults off

- Owner decision stands: no dangerous-command confirmation. Online config/server.json already had dangerous_confirm/dangerous_confirm_popup=false, but code defaults were still true, so isolated test instances without server.json (e.g. worktree collab-security EncodedCommand fixture) popped real desktop confirm dialogs.
- Fix: src/config.mjs DEFAULT_CONFIG and parseBool fallbacks now false; config/server.example.json now false; src/tools/index.mjs enables guard/popup only when config value === true. Re-enable explicitly via config/env true if ever wanted.
- Tests: dangerous-confirm guard tests pass enabled:true explicitly (popup mocked/off, never a real desktop dialog); new regression test asserts defaults off without server.json.
## 2026-12-25 | 远程重启脚本 scripts/Restart-Mcp.ps1

- **用途**：供 Muse / ChatGPT / Gemini 在还能连上 MCP 时远程触发重启。脚本以隐藏独立进程脱离 MCP 进程树运行，服务停掉、连接断开后仍能自动把服务拉回来；触发方只需在 shell 工具执行一行：
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Coding\agent-mcp\src\agent-mcp-node\scripts\Restart-Mcp.ps1 -Detach`
  立即返回子进程 PID 与日志路径。触发后等约 30–90 秒再重连查 health；连不上就看本机日志定位失败步骤。
- **流程**：等 `-DelaySeconds`（默认 5，给触发方留返回时间）→ 按命令行精确识别并停止本仓库 node 服务（`src\index.mjs` + 启动器 cmd 父进程/8765 端口占用交叉确认，不杀其他 node，如 Codex 的）+ `Start-Muse-Desktop.bat` 的 cmd 父进程 + 桌面控制器 `controller-admin.exe` → 等 8765 端口释放 → 跑 `computer-use\build-private.bat` 重建控制器（UIA 新 exe 靠这一步替换；构建失败只记日志、仍用旧 exe 启动，不把服务留死；`-SkipBuild` 可跳过）→ `Start-ScheduledTask 'McpLin Node Autostart'` 最高权限启动（无 UAC）→ 轮询 `http://192.168.1.2:8765/healthz`（trial-host 从启动 bat 解析）最长 60 秒，失败则直接启动 bat 兜底再轮询 60 秒。
- **防并发与日志**：互斥锁 `data\restart.lock`（已有活进程持锁则退出说明，僵尸锁自动清除）；每步带时间戳写 `data\logs\restart-<yyyyMMdd-HHmmss>.log`。
- **验证（2026-12-25，未真重启）**：`-DryRun` 实跑正确识别 node 服务 PID 50168（parent cmd 33384）、启动器 cmd 33384、controller-admin.exe 50228、8765 占用者 50168，步骤顺序正确，health OK；`-Detach -DryRun` 立即返回隐藏子进程 PID 与日志路径，服务未受影响、无锁残留。真实重启（停服务→构建替换 UIA 控制器→计划任务拉起→health）待用户批准后首次实测。

## 2026-12-25 | UI Automation 集成合并（原生层子任务A + Node 层子任务B）

- **合并结果**：两子任务已 cherry-pick 到 `feature/google-owner-oauth` 线性历史：原生层 `b729f42`→`4ec2eda`，Node 层 `0a3888e`→`f67339d`（base 均为 `5ea8a77`，文件零重叠、无冲突）。**尚未部署/重启在线服务、尚未 push**（remote `wannaknowhys/agent-mcp-node` 对 `swaggyp7` 403，待协作者权限）；新控制器 exe 需随服务重启才生效，端到端实测（经 MCP 调五 op）待重启后做。
- **原生层（子任务A，任务 cafe9987）**：新增 `computer-use/uia.cpp`（742 行，C++ COM）+ `uia.h`，`private-main.c` 帧循环拦截 `uia-` 前缀转 `uia_handle_frame`（`MCP_PING_TEST` 仍只允许 ping），`build-private.bat` 加入 uia.cpp 并链接 `UIAutomationCore.lib`/`oleaut32.lib`、加 `/EHsc`；`upstream-v0.1.0/` 未改（构建哈希校验通过）。Codex 委派 3 秒 failed 后由 Muse 直接 MCP 实现。
- **五 op 共享契约**（Node 与原生同名 JSON-RPC method）：`uia-tree {hwnd?, windowTitle?, maxDepth 默认6, maxNodes 默认500}`→`{root, nodeCount, truncated}`；`uia-find {selector, maxResults 默认20}`→`{matches}`；`uia-invoke {selector}`→`{ok, method: invoke|toggle|select|expand-collapse, element}`；`uia-set-value {selector, value}`→`{ok, verified, element}`（密码框 verified=false 不回显）；`uia-focus {selector}`→`{ok, element}`。Selector `{name?, automationId?, controlType?, hwnd?, windowTitle?}` 至少 name/automationId 其一，name 精确不分大小写，多匹配报错不猜。Element 字段 name/controlType/automationId/className/rect/enabled/offscreen/focused/patterns/runtimeId/children?，文本截断 500 字符。
- **边界差异（已定案）**：`maxDepth` 以 Node 校验 **1..12** 为准（原生允许 0..12，0 经 MCP 不可达，无影响）；maxNodes 1..2000、maxResults 1..100 两层一致。
- **证据**：原生构建 `build-private.bat` exit=0；冒烟 uia-tree 读 Calculator 控件树、uia-find 按 automationId=num1Button 找到 One、uia-invoke 点 1/2 显示 12、多匹配/坏 hwnd 正确报错、自建测试窗 set-value verified=true 与 focus 成功；Node 层 mock 测试 `test/computer-uia.test.mjs` 7/7。合并后全量构建与 `npm test` 结果见集成提交记录。

## 2026-12-26 | UI Automation 子任务B（Node/MCP层，任务 98714d49）

- **范围与基线**：
  - 仅改动 `fileScope` 内文件：`src/tools/computer.mjs`、`src/tools/index.mjs`、`test/computer-uia.test.mjs`、`HANDOFF.md`。未改动 `computer-use/` 下任何文件；未合并、推送、部署或重启在线服务。
  - 在独立 Worktree 分支 `collab/98714d49-1c05-40f6-9b1d-7915933bfeb6`（基线 `5ea8a77`）上通过直接 MCP 完成实现、测试与提交。
- **接口与契约（仅 Node/MCP 层）**：
  - `src/tools/computer.mjs` 的 `COMPUTER_OPS` 新增五个 op：`uia-tree`、`uia-find`、`uia-invoke`、`uia-set-value`、`uia-focus`，JSON-RPC method 与 op 同名。
  - 在调用 `manager.ensure()` / `manager.rpc()` 之前先执行参数校验（非法 op、缺 `selector`、`name`/`automationId` 均为空、类型错误、超上限均直接报明确校验错误，不接触控制器）：
    - `uia-tree`：`{hwnd?, windowTitle?, maxDepth?(默认6,1..12), maxNodes?(默认500,1..2000)}` → `{root, nodeCount, truncated}`
    - `uia-find`：`{selector, maxResults?(默认20,1..100)}` → `{matches}`
    - `uia-invoke`：`{selector}` → `{ok: true, method, element}`（`ElementSummary`，去掉 `children`）
    - `uia-set-value`：`{selector, value}`（`value` 字符串上限 10000 字符）→ `{ok: true, verified, element}`
    - `uia-focus`：`{selector}` → `{ok: true, element}`
    - `Selector`：`{name?, automationId?, controlType?, hwnd?, windowTitle?}`，要求至少一个非空 `name` 或 `automationId`。
  - 结果防御性裁剪：`uia-tree` 按 `maxDepth`/`maxNodes` 裁剪并重算 `nodeCount` 与 `truncated`；`uia-find` 按 `maxResults` 截断 `matches`；`name`/`value`/`automationId`/`className` 文本截断至 500 字符；`uia-invoke`/`uia-set-value`/`uia-focus` 剥离 `children`。
  - 密码字段保护：`isPassword`/`IsPassword`/`password` 为 `true` 时剥离 `value`/`Value`/`text`/`Text`，`uia-set-value` 强制 `verified=false` 且不回显值或 `echo`。
  - 旧控制器兼容：识别 `unknown method` / `method not found` / `unsupported method` / `not implemented` / `-32601` 错误并转成提示升级桌面控制器的可读 `ControllerError`；其余控制器错误（如未找到/多匹配/无可用 pattern/窗口不存在）原样透传。
  - `src/tools/index.mjs` 更新 `computer` 工具描述，写清五个 `uia-*` op 用途与 `selector` 规则，并引导优先使用 UIA 找控件、`screenshot` 作为兜底。
- **测试证据**：
  - 在 Worktree 内离线安装依赖（`npm ci --offline --no-audit --no-fund`）后运行 `npm test`：**共 111 项，108 通过、0 失败、3 跳过**（3 项跳过为 `test/admin-controller.test.mjs` 既有 native ping-only 控制器构建用例）。
  - 新增 `test/computer-uia.test.mjs`（7 项全部通过）：覆盖 op 枚举、校验拒绝且不接触控制器、五 op 参数默认透传与返回、超大树/长文本/`matches` 裁剪、密码字段剥离与 `verified=false`、旧控制器 `unknown method` 升级提示、以及其他错误透传与 `index.mjs` 工具描述验证。
- **提交与依赖说明**：
  - 本子任务提交号见本分支最新提交（`git log -1 --oneline`）。
  - 端到端实测需等待并行子任务 A（`cafe9987-57c8-458a-89d1-3c8ffeff49fb`）实现原生控制器并由集成者合并双方分支。

## 2026-12-25 | 部署协作新版并关闭危险命令确认

- 用户决定关闭危险命令二次确认（电脑上没有重要资料、没时间审核）：`config/server.json`（gitignored 本地配置）设置 `dangerous_confirm: false`、`dangerous_confirm_popup: false`，确认代码保留，改回 true 即可恢复。
- 主分支 `feature/google-owner-oauth` 已包含全部协作任务与三项修复（HEAD `f91851d`，npm test 104/104），本次重启服务部署上线，预期工具数 18 → 25。
- push 尝试失败：remote `wannaknowhys/agent-mcp-node` 拒绝当前 GitHub 凭据 `swaggyp7`（403），需仓库所有者加协作者或改推用户自己的仓库。

## 2026-12-26 | 统一共享记录脱敏与自动检查点恢复修复（任务 bbbd1c86）

- **基线与分支说明**：
  - 经用户明确授权，先将主仓库 `feature/google-owner-oauth` 快进合入至 `7c7b42a`（包含 `acd29f5`、`150f9db` 及 `7c7b42a` 全部前置修复，未推送、未重启在线服务）；随后在独立任务 Worktree `collab/bbbd1c86-f258-49b7-91c0-b5af13a2d5fe`（基线 `7c7b42a`）内通过直接 MCP 完成开发、测试与独立分支提交。仅改动 `fileScope` 内文件，未自动合并、推送、部署或重启服务。
- **审查问题复现与修复证据**：
  - **持久化前原始凭据写入风险**：原 `Board.save` 先将未脱敏的 `note` 写入 `events` 表、`title`/`spec`/`result` 写入 `tasks` 表，之后才由 Checkpoint 脱敏，导致 `events.note` 与 `tasks.body`（含 Codex `result` 与任务说明）存在原始凭据落盘风险；且旧历史记录在读取输出时缺少防御性脱敏。修复后在 `src/collab/checkpoint.mjs` 扩展并幂等化 `redactSecrets` / `redactSecretsWithCount`（覆盖 PEM 私钥、Bearer/Basic、JWT、常见云/模型/Git/npm/HF 令牌、URL 内嵌凭据、JSON 与环境变量/键值格式及 camelCase 敏感键，已脱敏的 `[REDACTED]` 不重复计数），并在以下位置统一落地：
    - 持久化前脱敏：`src/collab/board.mjs` 的 `Board.create`（`title`、`spec`）与 `Board.save`（`events.note`、`tasks.body` 中的 `title`/`spec`/`result`）；`src/collab/runner.mjs` 的 `reply` 与转发事件；`src/collab/fallback.mjs` 的 `transition` 诊断字段；`src/collab/checkpoint.mjs` 的 `CheckpointStore.save`。
    - 读取输出防御性脱敏：`Board.get`、`Board.inspect`（含 `history`）、`Board.list`、`CheckpointStore` 读取、`Fallback.status`、`CollabIntegration`（`summarizeTask`、`_readFallbackEntry`、`queue(list)`）以及 `src/collab/tools.mjs` 全部 13 个 `collab_*` 工具输出层兜底脱敏。
  - **Web AI 与 CLI 自动检查点覆盖、防编造与资源边界**：
    - `src/collab/checkpoint.mjs` 新增 `heartbeat`、`periodic` 触发类型，`MAX_CHECKPOINT_BYTES`（32 KiB）与 `MAX_WORKTREE_FILES`（200）大小上限（超限时裁剪冗长摘要/文件列表或拒绝），以及基于 SHA-256 状态指纹的自动保存**去重**、**节流**（默认 `throttleMs = 15000`）与单任务自动保存上限（`maxAutoPerTask = 200`）；显式/终态触发（`manual`/`progress`/`handoff`/`complete`/`interrupt`/`turn.completed`/`turn.failed`）不受节流阻断。
    - Web AI 路径：`src/collab/integration.mjs` 的 `heartbeat()` 接入 `checkpointHooks.onWebHeartbeat`，在显式汇报 `activity` 或只读工作树出现可观察变化时自动保存检查点，无变化时跳过（`no_observable_change`）；绝不编造 `completed`/`remaining`/`testResults`，无证据字段明确写入 `missingFields`。
    - CLI 路径：`src/collab/runner.mjs` 转发脱敏后的 `item.completed`（`agent_message`/`file_change`/`command_execution`）事件；`src/collab/board.mjs` 的 `Board.route` 新增有界周期定时器（`periodicCheckpointMs` 默认 60s、`maxPeriodicCheckpoints` 默认 30，调用 `unref()` 并在 `finish`/`abort` 清理）触发 `onCodexPeriodic`；`runnerHooks.onEvent` 同步校验 `state === "running" && owner === who && lease.generation === next.lease.generation`，防止旧持有人或过期执行器在接管/取消后伪造新进度。
- **风险与边界说明**：
  - 凭据脱敏基于模式与敏感键名规则，无法识别无固定格式且键名普通的自定义秘钥，调用方仍应遵守不在共享看板写入真实凭据的约束。
  - 自动检查点只读检查工作树，绝不执行 `git add`/`commit`/`reset`/`checkout` 或覆盖未提交代码；损坏检查点恢复时自动跳过损坏行并联合实时工作树状态输出差异与恢复指引。
- **测试证据**：
  - 新增 `test/collab-checkpoint-redaction.test.mjs` 5 项专项与综合回归测试全部通过，使用虚构凭据、独立临时 SQLite 库、临时 Git 仓库、模拟进程与双 OAuth 客户端本地回环（随机端口 `127.0.0.1:0`，未接触生产端口），覆盖：写入前与旧历史输出全链路脱敏（数据库、工具响应、受控审计日志零泄漏）、Web AI 心跳/文件变化自动检查点与去重/节流/大小限制/缺失标注、Codex CLI 阶段事件与有界周期自动保存、长执行断线/重启/损坏检查点跳过/只读工作树零改动联合恢复与旧持有人防伪造，以及全部 13 个 `collab_*` 工具（既有 6 项 + 新增 7 项）跨身份与旧任务兼容回归。
  - 完整 `npm test` 结果：**共 104 项，101 通过、0 失败、3 跳过**（3 项跳过为 `test/admin-controller.test.mjs` 既有 native ping-only 控制器构建用例，因 Worktree 未构建原生二进制）。
  - 本修复提交见本分支最新提交（`git log -1 --oneline`）。

## 2026-12-26 | Fallback 队列一致性与额度故障恢复修复（任务 c6a99982）

- **基线与分支说明**：
  - 在独立任务 Worktree `collab/c6a99982-680d-4e09-8c87-8ae351f0747a` 内开发，基于包含 `acd29f5` 与前置任务 1 修复（`150f9db`）的基线直接通过 MCP 完成开发、测试与提交（未走本地 Codex）。仅修改 `fileScope` 内文件，未自动合并至主分支、未推送、未部署或重启在线服务。
- **审查问题复现与修复证据**：
  - **无 prompt 轮询幽灵派发**：原 `src/collab/integration.mjs` 的 `queue(action="poll")` 先调用 `fallback.poll()` 将队列占位推进为 `running`，再判断 `args.prompt?.trim()`，导致无有效 prompt 时仍返回 `dispatched: true`、队列占满 `running` 槽位而实际 `board.jobs.size === 0`。修复后在调用 `fallback.poll()` 前先校验非空 `prompt`，无有效 prompt 直接返回 `{ dispatched: false, promptRequired: true, reason: "prompt_required_for_dispatch", fallback }`，不修改队列状态、不占用并发名额；仅在 `board.route()` 真实启动成功后返回 `dispatched: true`，启动失败自动以 `notStarted: true` 回收；若发生 `poll` 与 `route` 之间的进程崩溃导致孤儿 `running` 项，重启后可通过 `reconcile` 安全回收。
  - **已启动 CLI 额度耗尽恢复闭环**：原实现中真实已启动 CLI 遇到额度耗尽进入 `blocked` 后，`reconcile` 只能转 `stopped`，缺少受控恢复路径。修复后在 `src/collab/fallback.mjs` 与 `src/collab/tools.mjs` 中保留 `blocked` 时的 `retryAt`，并为 `collab_queue(action="reconcile")` 增加可选参数 `nextAction`（`"stop" | "wait" | "evaluate_mcp"`，默认 `"stop"` 保持向后兼容）：在确认停工（`executionStopped: true`）且检查工作树（`worktreeReviewed: true`）后，可重试类别（`quota`/`model_unavailable`/`timeout`/`network`）支持转入有界退避 `waiting`（等待权威新额度观测后经显式带 `prompt` 的 `poll` 恢复执行，绝不重复派发）或转 `evaluate_mcp`（严格遵守用户固定的 `execution`/`model`/`reasoningEffort` 限制，固定 `codex` 时回退 `stopped` + `user_restrictions`）。
  - **超时与用户取消分类分离**：原 `src/collab/board.mjs` 仅以 `controller.signal.aborted` 判定 `stopped`，导致运行超时被误判为 `cancelled`/`stopped`。修复后独立追踪 `timedOut` 标志并传递 `ExecutionFailure("timeout", { notStarted: false })`，超时统一落盘为任务状态 `failed` + 队列分类 `timeout`；用户主动取消运行任务传递 `ExecutionFailure("cancelled", { notStarted: false })`，明确区分 `timeout`、`cancelled`、`cli_unavailable`、`quota`、`model_unavailable`、`network`、`execution_failed` 七类异常。
  - **可验证 CLI 账号身份与真实额度绑定**：在 `src/collab/usage.mjs` 新增 `detectCodexAccountKey()`，从 `$CODEX_HOME/auth.json` 或 `~/.codex/auth.json` 中提取非敏感账号标识声明（`chatgpt_account_id`/`account_id`/`sub`/`email`）并生成确定性 SHA-256 指纹（`codex_acct_<24-hex>`），不暴露原始令牌或邮箱；缺失或不可核验时返回 `null`。移除 `integration.mjs` 中硬编码的 `"local-codex"`，无法核验账号时 `collab_usage` 明确返回 `status: "unknown", accountVerified: false`，复杂路由返回 `dispatched: false, fallback: { state: "unknown", reason: "cli_account_unverifiable" }`；不从模型目录伪造额度，发现账号变化直接拒绝且不自动切换账户。
  - **过期队列清理与并发名额一致性**：`src/collab/queue.mjs` 的 `active` 计数与 `integration.mjs` 的 `queue(list)`/`usage()` 统计均关联 `tasks` 表仅计入当前 `owner` 且非终态（`done`/`cancelled`/`open`）的活跃占位；`Board.save` 在 `complete`/`handoff`/`takeover`/`cancel` 事务内原子清理该任务的过期 `fallback_queue` 记录，防止已结束或已移交任务永久占用 3 个并发名额。
- **风险与边界说明**：
  - 本地 Codex CLI 无公开稳定的实时剩余额度查询接口时，`collab_usage` 与 `fallback` 严格保持 `unknown`，需由可信观测源写入 60 秒内同账号权威额度观测后方可恢复额度等待队列；不引入后台静默重跑或自动换号。
- **测试证据**：
  - 新增 `test/collab-fallback-recovery.test.mjs` 7 项专项测试全部通过，覆盖无 prompt 轮询不占位、并发轮询唯一派发、崩溃重启孤儿 `running` 协调、已启动 CLI 额度耗尽经 `reconcile(wait)` + 有界退避 + 权威新额度 `poll` 恢复、固定策略尊重、超时与取消精确分类、可验证 CLI 账号指纹与防自动换号、`complete`/`handoff`/`takeover`/`cancel` 自动清理并发槽位，以及双 OAuth 客户端 HTTP `/mcp` 回环验证。
  - 完整 `npm test` 结果：**共 99 项，96 通过、0 失败、3 跳过**（3 项跳过为 `test/admin-controller.test.mjs` 既有 native ping-only 控制器构建用例，因 Worktree 未构建原生二进制）。
  - 本修复提交见本分支最新提交（`git log -1 --oneline`）。

## 2026-12-26 | Lease 安全接管与任务目录写入保护修复（任务 5a10babf）

- **基线与分支说明**：
  - 在独立任务 Worktree `collab/5a10babf-7eee-486a-9d0d-f39f0a69b237` 内开发，经用户明确授权已将本任务分支快进合并至前置提交 `acd29f5`（`feat(collab): integrate lease, checkpoint, fallback and register 7 MCP tools`）；因本地 Codex 额度耗尽，经用户指示改由 MCP 直接完成开发、测试与提交。未自动合并至主分支、未推送、未部署或重启在线服务。
- **审查问题复现与修复证据**：
  - 原 `src/collab/integration.mjs` 中 `createServerStopVerifier` 将无内存记录视为已停工，导致三类绕过：① 网页 AI 租约过期后无本地进程记录即被其他客户端接管；② 服务重启丢失内存 `ProcessTracker` 后即使旧进程存活仍放行接管；③ 误调 `markExited` 删除内存项后即使目标 PID 仍在运行仍放行接管（原 `test/collab-integration.test.mjs` 甚至直接用存活的 `process.pid` + `markExited` 放行）。
  - 修复后在 `test/collab-security.test.mjs` 与 `test/collab-integration.test.mjs` 中均已新增负向测试，实证上述三种场景全部被 `Stop not verified` 拒绝，同时合法停工后的并发 CAS 接管、generation 换代及脏工作树/未跟踪文件保留均正常通过。
- **核心接口与安全机制**：
  - 新增 `src/collab/lease-guard.mjs`：
    - `LeaseExecutionStore`：在共享 `board.sqlite` 新增 `lease_executions(task, generation, owner, executor_type, pid, process_start_time, process_identity, child_pids, ...)` 表，在 `Board.save` 事务内随 `claim`/`takeover`/`direct`/`delegate` 原子落盘，并在 `onSpawn`/`onActivity`/`onExit` 持久化 PID、OS 进程创建时间与子进程树快照；`markExited` 仅记咨询性元数据，绝不删除持久化记录或绕过 OS 核验。
    - `createOsProcessInspector()` / `verifyProcessRecordStopped()` / `createSecureStopVerifier()`：Windows 通过 `Win32_Process` CIM 快照采集 `ProcessId`/`ParentProcessId`/`CreationDate`（POSIX 通过 `ps`），服务重启后重新读取 SQLite 持久化记录并核实当前进程树；通过 `startTime` 区分原进程存活与 PID 复用，同时追踪孤儿子进程；OS 检查失败或缺少可验证进程身份时默认拒绝（fail-closed）；网页 AI 跨客户端接管默认拒绝，仅允许同一 OAuth 客户端在无本地运行进程时重连恢复自身过期租约。
    - `WorktreeWriteGuard` + `resolveCanonicalPath()`：在 `src/http/server.mjs` 将 `board` 透传至 `src/tools/index.mjs`，接入 `Workspace`、`writeTool`、`editTool`、`applyPatch`（逐项校验 `add`/`update`/`delete`/`moveTo` 源与目标路径，拒绝时原子零落盘）、`ShellRunner.run` 与 `transfer_issue(upload)`。统一规范化相对路径、大小写、符号链接/Junction 与 Windows 8.3 短路径（如 `ADMINI~1` vs `Administrator`），强制校验 OAuth 身份、当前 `owner`、有效 `active` 租约及非 `running`/`done`/`cancelled`/`interrupted` 状态。
- **风险与安全边界**：
  - **Shell 边界**：任务 Worktree 内禁止 `background: true`（分离进程无法绑定租约失效）；禁止引用 `.agent-mcp-tasks`/`.git/worktrees`/其他任务目录或父目录越界；开启协作且存在受保护任务目录时，禁止 `-EncodedCommand`/`FromBase64String`/`Invoke-Expression`/`mklink`/符号链接与 Junction 创建/`git worktree`/`subst` 等无法可靠静态约束的混淆或链接命令。普通非协作路径（以及 `collaboration=false` 时全部操作）与只读 `read` 保持向后兼容。
  - **边界说明**：进程树校验依赖宿主 OS 进程快照能力（失败默认拒绝）；对外部非协作目录执行的任意非混淆 shell 命令未施加 OS 级强制 ACL/独立系统用户隔离，如需绝对内核隔离应结合 OS 沙箱或独立系统账号。
- **测试证据**：
  - 在独立 Worktree 运行完整 `npm test`：**共 92 项，89 通过、0 失败、3 跳过**（3 项跳过为 `test/admin-controller.test.mjs` 中既有 native ping-only 控制器构建用例，因 Worktree 未构建原生二进制）。
  - 新增 `test/collab-security.test.mjs` 4 项专项测试全部通过，覆盖三类旧绕过负向证明、PID 复用、孤儿子进程存活、OS 检查失败 fail-closed、同客户端重连、真实 OS 子进程存活/退出核验，以及多 OAuth 客户端 HTTP `/mcp` 回环下的 `write`/`edit`/`patch`/`shell` 写入保护、路径别名（相对路径、大小写、Junction、8.3 短路径）、跨目录 patch、租约失效/移交后旧执行者阻断与普通非协作操作兼容。
  - 本修复提交见本分支最新提交（`git log -1 --oneline`）。

## 2026-12-25 | 七个协作工具与生命周期集成（任务 37674de7）

- **前置依赖核对与基线合并证据**：
  - 三个前置任务均已 `done` 并经用户授权 review 后合并至 `feature/google-owner-oauth` 基线 `f7b10e2`：Lease（`f18ff457`，提交 `1dfc7dc`，合并 `5dfa579`）、Checkpoint（`fbf61100`，提交 `4462660`，合并 `269db93`）、Fallback（`1b356420`，提交 `7fbe6fe`，合并 `f7b10e2`）。合并后主仓库运行 `npm test` 共 83 项全部通过（83 通过、0 失败、0 跳过）。
  - 本任务在基于 `f7b10e2` 的独立 worktree `collab/37674de7-b9b9-4286-80ed-1c657edeea77` 仅通过直接 MCP 完成（按用户要求未调用本地 Codex CLI）；仅修改 `fileScope` 内文件（`src/collab/integration.mjs`、`src/collab/board.mjs`、`src/collab/runner.mjs`、`src/collab/tools.mjs`、`test/collab-integration.test.mjs`、`HANDOFF.md`）；未自动合并、推送、部署或重启 8765 服务，未改写其他任务记录。
- **新增七个 MCP 工具与核心接口（保留既有六个 `collab_*` 工具，共 13 项）**：
  - `src/collab/integration.mjs`（`CollabIntegration` / `attachIntegration(board)` / `ProcessTracker` / `createServerStopVerifier`）：统一在共享 `board.sqlite` 上挂载 `CheckpointStore`、`createCheckpointHooks`、`Fallback` 与服务端停工核验器。
  - `collab_checkpoint`：当前 OAuth 持有人在有效租约内手动保存脱敏进度检查点，显式标注缺失字段，只读检查工作树且绝不提交或覆盖未提交代码。
  - `collab_resume`：从最新有效检查点（自动跳过损坏记录）合并全历史已完成步骤，并附带实时只读工作树差异、任务状态与当前持有人的队列摘要。
  - `collab_heartbeat`：校验当前 OAuth 持有人、精确 `rev` 与有效租约后续租并推进 `rev`；同时 `runner.mjs` 仅在收到真实 Codex JSONL 活动事件时按节流间隔自动续租。
  - `collab_recover`：只读巡检单个任务或全看板的异常状态（租约过期、`interrupted`/`failed`/`stopped`、脏工作树、缺失工作树、`fallback_blocked`/`fallback_waiting`）并给出恢复建议。
  - `collab_takeover`：仅在租约过期且无本地运行作业、且服务端 `verifyStopped` 确认原执行者与进程树均已停止后安全接管并复用原工作树（换代、清空旧路由、清理前任遗留队列项并附带恢复上下文），绝不采信客户端传入证明，不改动脏工作树。
  - `collab_queue`：支持 `list`/`status`/`poll`/`cancel`/`reconcile`，按 OAuth 身份隔离队列视图与操作；`reconcile` 拒绝在仍有本地运行任务时放行。
  - `collab_usage`：返回可获取的本机 Codex CLI 额度与并发/队列状态；缺乏 60 秒内同账号权威额度观测时严格返回 `status: "unknown"`，绝不从模型目录推断额度。
- **生命周期自动接线与失败/恢复边界**：
  - Web AI 路径：`Board.update` 的 `progress`/`handoff`（传入清理 `owner` 前的任务快照）/`complete`/`cancel` 自动保存检查点；取消运行中任务触发 `onInterrupt`。
  - Codex CLI 路径：`runner.mjs` 新增可选第 5 参数 `hooks`（保持既有 4 参签名与返回字符串契约兼容），在 `turn.completed`/`turn.failed` 与任务结束（`review`/`failed`/`stopped`）自动写检查点；服务重启将 `running` 转 `interrupted` 时自动补记 `system` 中断检查点且不重跑。
  - 受限降级与防重复执行：`collab_route` 的复杂任务委派经 `Fallback.start` 领取唯一执行租约，重复调用不会二次启动；额度耗尽进入 `waiting`，CLI 不可用且规则允许时返回 `evaluate_mcp`，启动后异常进入 `blocked` 需人工确认停工与检查工作树后 `reconcile`。
- **测试证据**：
  - 在独立 worktree 运行 `npm test`：共 88 项，**85 通过、0 失败、3 跳过**（跳过项为 `test/admin-controller.test.mjs` 中原有的 3 个 native ping-only 控制器构建用例，因 worktree 未构建原生二进制）。
  - 新增 `test/collab-integration.test.mjs` 5 项专项测试全部通过，覆盖无状态 HTTP `/mcp` 双 OAuth 客户端发现与调用全部 13 个 `collab_*` 工具、跨身份权限与参数校验、双路径自动检查点与重启中断恢复、并发接管唯一胜者与服务端停工核验、受限降级/队列/额度 `unknown`/防重复执行/`reconcile`，以及旧版无 `spec`/无 `lease` 数据兼容回归。

## 2026-12-25｜智能降级机制（Fallback）

- 集成入口为 `new Fallback(board.db)`（`src/collab/fallback.mjs`），在同一 SQLite 库新增 `fallback_queue`，旧任务行无需迁移。调用方从现有 OAuth 验证结果传入 `auth = {mode, clientId}`，每个任务操作带当前 `{id, rev}`。队列在写事务内校验领取人、修订号和执行占位。无 `spec` 的旧记录使用自动路由默认值，旧版运行、失败、停止或中断记录视为原执行状态不明。
- `start(auth, {...task, complexity, difficulty, model, effort}, context)` 建立一次复杂任务执行。每次仅在返回 `dispatch = {lease, model, effort}` 时启动 CLI。调用 `finish(auth, {...task, lease, outcome, error?})` 记录结果，`outcome` 为 `success` 或 `failure`。`status(auth, task)` 返回状态，`ready(auth, limit?)` 按到期时间列出当前领取人的等待任务。集成方用 `poll(auth, task, context)` 领取到期重试，用 `cancel(auth, task)` 取消等待。重复调用不会再次发放执行租约。队列表不保存提示词、原始诊断、OAuth 令牌或 CLI 凭据。
- `context = {accountKey?, cli, models?, usage?}` 由集成方从可信本机信息构造。CLI 状态可为 `available`、`unavailable` 或 `unknown`。CLI 派发需要已验证、稳定的非密钥账号标识 `accountKey`，集成方须在启动时核对同一登录，队列拒绝已绑定任务的账号变化。确认 CLI 不可用时可以省略该字段并进入人工评估。模型候选需要当前账号实际可用的 `available: true`、ID 和支持的 `efforts`，可提供 `efficient` 或 `strong` 能力等级。标准工作优先中等推理与高效模型，高难度优先高推理与强模型，并遵守固定模型和强度。目录只提供 ID 与强度能力。额度需同账号、60 秒内的权威 `{source: "quota", accountKey, observedAt, status, resetAt?}`，时间为 Unix 毫秒。缺失、过期或仅有目录数据时 `quotaStatus` 返回 `unknown`。
- 能确认原执行未开始时，额度耗尽进入等待，耗尽后须有新的可用额度观测才恢复。模型不可用时排除该模型并等待可用备选，固定模型不可用则停止。超时和网络异常使用指数退避，默认从 1 秒起、上限 30 秒，初次执行后最多重试 2 次。权威重试时间可延后下次检查。普通失败或取消停止。CLI 已启动而无法证明任务未执行时，分类仅用于诊断，队列进入 `blocked`。服务重启不会重发租约；领取人确认原执行已停止并检查工作树后，可用 `reconcile(auth, {...task, executionStopped: true, worktreeReviewed: true})` 关闭该执行记录。活动与未解决的占位共同计入 3 个并发名额。
- CLI 不可用且执行方式、模型和推理限制允许时，`evaluate_mcp` 供同一领取人的网页 AI 评估 MCP 是否有权限和能力继续。集成方负责呈现评估请求、核对工作树和接管锁，并统一约束旧派单与任务交接路径。一条队列记录覆盖一次任务生命周期。当前模块没有后台派发、额度探测、自动接管或 MCP 工具注册，现有任务板尚未接入此接口。
- 在独立工作树中运行 `node --test test/collab-fallback.test.mjs`，14 项全部通过，涵盖五类异常、等待与停止、额度证据、模型限制、OAuth 身份与任务所有权、租约、双 SQLite 连接并发、恢复、旧任务行，以及模拟 CLI 的错误和成功契约。`npm test` 为 31 通过、6 个既有测试文件因缺少 `zod` 未加载、3 个原生控制器构建测试跳过。离线安装依赖时访问 npm 缓存遭拒。真实 OAuth 回环、CLI 额度和网页接管未验证。

## 2026-12-25 | 任务检查点模块（Checkpoint，任务 fbf61100）

- **交付文件**：仅改动 `src/collab/checkpoint.mjs`、`test/collab-checkpoint.test.mjs` 与本小节，开发在独立 worktree `collab/fbf61100-b2ca-4bf2-8786-c03149246ea4`（基线 `41619ee`）完成；未自动合并、推送、部署或重启服务，未改写其他任务记录。
- **核心接口（供集成任务接线）**：
  - `CheckpointStore({ db | dataDir | dbPath })`：复用现有 `board.sqlite`（新增独立 `checkpoints` 表与索引，不动既有 `tasks`/`events` 表），支持 `save()`、`list()`、`latestValid(taskId)`、`recover()`、`close()`。并发写入通过 `BEGIN IMMEDIATE` 原子分配递增 `seq` 并在锁竞争时重试。
  - `createCheckpointHooks(store, { throwOnError })`：为两条执行路径提供容错隔离的事件接入点——`onWebUpdate`（接入 `Board.update` 的 `progress`/`handoff`/`complete`/`cancel`，注意 `handoff` 需传入清理 `owner` 前的 task 快照）、`onCodexEvent`（接入 `runner.mjs` JSONL 的 `turn.completed`/`turn.failed`）、`onCodexFinish`（接入 `Board.route` 结束回调 `review`/`failed`/`stopped`/`interrupted`）、`onInterrupt`（接入服务重启恢复或中断信号，支持内部 `who="system", source="system"`）。
  - `checkpointToolSchemas`（`save`/`list`/`recover` 的 Zod schema）、`inspectWorktree(directory)`、`redactSecrets(input)` / `redactSecretsWithCount(input)`、`authorizeCheckpointAccess()`、`extractStructuredHints(text)`。
- **安全与边界**：
  - **脱敏**：持久化入库和读取共享前均执行 `redactSecretsWithCount`，过滤 Bearer/Basic、JWT、常见云/模型/GitHub/Google/AWS/Slack Token、PEM 私钥、URL 内嵌凭据、JSON 与键值格式密码/密钥及敏感对象键，并记录 `redactions` 计数（绝不存原值）。
  - **只读工作树**：`inspectWorktree` 仅执行只读 `git rev-parse`、`git branch --show-current`、`git status --porcelain=v1 -z`，绝不自动 `add`/`commit`/`reset`/`checkout` 或覆盖任何未提交代码。
  - **鉴权与兼容**：写操作强制校验 OAuth 身份与当前任务 `owner`（仅 `onInterrupt` 显式允许 `system`）；读/恢复要求合法 OAuth 身份并支持 `requireOwner: true`；支持旧版无 `spec` 任务行及无检查点历史的任务。
- **恢复与失败行为**：
  - 每次保存显式标注 `missingFields`（如缺少 `progress.summary`/`completed`/`remaining`/`modifiedFiles`/`testResults` 时不静默猜测）。
  - `recover()` 从最新有效记录恢复（自动跳过最新位置损坏的 JSON 或 `valid=0` 记录并上报 `skippedInvalid`），合并全历史有效 `completedSteps` 并从 `remainingSteps` 中剔除已完成项避免重复开发，同时对比检查点文件列表与实时工作树生成 `worktreeDiff`（`addedSinceCheckpoint`/`removedSinceCheckpoint`/`unchanged`）及 `resumeGuidance`；无有效检查点时返回 `status: "no_checkpoint"` 与实时工作树状态。
  - 事件钩子默认捕获异常返回 `{ ok: false, error }`，不会因检查点失败拖垮主流程。
- **测试证据**：在独立 worktree 内运行 `npm test`（63 项：60 通过、0 失败、3 跳过；跳过项为 `test/admin-controller.test.mjs` 中原有的 3 个 native ping-only 构建用例）。新增 `test/collab-checkpoint.test.mjs` 6 项专项测试全部通过，覆盖双路径自动采集与缺失标注、损坏记录跳过与工作树恢复、敏感信息脱敏、双句柄 20 并发写入、中断前后工作树零改动验证、OAuth/所有权/参数校验与旧版表行兼容。

## 2026-12-25 | Lease 内部接口（f18ff457）

- Board 领取时持久化 lease.generation、heartbeatAt、expiresAt（Unix 毫秒），默认 10 分钟，可用构造选项 leaseMs 调整。list/inspect 返回 leaseState，过期不释放目录。重启按原期限判断，旧版已领取任务首次启动补一次租约并推进 rev，running 转 interrupted，禁止直接重跑。
- 集成时从 OAuth clientId 派生 who。Board.heartbeat(who,{id,rev}) 需要当前持有人和有效租约，返回新 rev。网页与 CLI 需要定期报告真实活动，不能仅凭进程存在续租。过期后停止写入，先核实状态。运行中的取消仍可用于停止作业。
- await Board.takeover(who,{id,rev}) 仅接受过期且无本地运行作业的任务。集成方在服务端注入 verifyStopped(task) 回调，按任务 ID、rev、generation 和目录核实原执行者及其进程树均已停止，返回 {executorStopped:true,processTreeStopped:true}。不得从请求透传证明。默认拒绝，异常或证据不全也拒绝。成功后复用原工作树，换代并清空路由，先检查 git status、diff 及未跟踪文件。旧 shell/write 不受协作锁隔离。
- 未注册 MCP 工具，留给集成任务。隔离测试使用临时 Git 仓库、可控时钟和模拟执行器及停工证明。npm test 共 63 项，60 通过，0 失败，3 项原生 ping-only 控制器用例跳过。6 项租约测试覆盖续租、过期竞态、并发接管、脏目录、重启恢复及旧任务迁移。

## 2026-12-25 | 统一启动入口

- 用户已手动启动新版 8765 服务，清理开始时监听 PID 43924。只保留根目录 `Start-Muse-Desktop.bat`，它仍是现有 `McpLin Node Autostart` 提权计划任务的目标。未改动计划任务、配置、数据或 FRP。已运行的服务不需要为本次清理重启。
- 移除九个旧根目录包装 BAT：`Check-Muse-Consent.bat`、`Check-Muse-Local.bat`、`Check-Muse-Public.bat`、`run_uac.bat`、`run.bat`、`Start-Muse-8765.bat`、`Start-Muse-Background.bat`、`Stop-Muse-Background.bat`、`Start-Muse-Local.bat`。保留底层 PS1/Node 脚本与 `computer-use/build-private.bat`（构建用途）。历史记录提到的旧 BAT 不再是有效入口。
- 日常启动使用现有计划任务，诊断直接执行 README 中的 Node/PowerShell 命令。通用安装可直接使用 `run.ps1`，本地试运行后台管理可直接使用 `scripts/Muse-Background.ps1 -Action Start/Stop`（分别传入 Start 或 Stop）。需要回退旧包装 BAT 可从父提交 d0b97f7 恢复。
- 独立 worktree 中 `npm ci --offline --ignore-scripts` 与 `npm test` 验证通过（57 项：54 通过、0 失败、3 跳过）。本次仅清理入口；队列、断点、配额识别、故障接管四项开发任务尚未创建。

## 2026-12-25｜任务定义扩展（基线 e353ea3）

本次用户指定本地合并后不重启，由用户手动重启后生效。不推送。没有创建队列、检查点、额度识别、故障接管这四项实际任务。仅批准 agent-mcp-node，其他项目必须先问用户。服务重启后各网页客户端需刷新工具列表，检查 collab_create 是否有 description 等字段；未刷新前勿用旧参数创建需要完整说明的任务。

- collab_create 保留 project、title、requestId 三个必填项。新增可选 description、acceptanceCriteria（字符串数组）、dependencies（已存在的任务 UUID 数组）、fileScope（仓库相对路径或 glob 数组）、priority（urgent/high/normal/low，默认 normal）、execution（auto/mcp/codex）、model、reasoningEffort。后三项默认 auto。重复请求必须复用同一个 requestId 和同样的任务要求。旧行读取时自动补默认值，无需迁移数据库。
- 先查 collab_board 的 blockedBy 和文件范围摘要，再用 collab_status(id) 读取完整 spec、事件和交接说明。前置任务全部 done 才能 claim，不会自动合入依赖分支。若依赖被取消，应另建更正任务。优先级只影响列表顺序；fileScope 用于分工和提醒，不是操作系统隔离。完成前按验收条件逐项验证，在 complete 的 note 中记录证据。
- 创建者默认不指定执行方式。由领取者（含交接后的新领取者）决定复杂度、模型和思考强度。用户明确指定时才能锁定。execution=mcp 禁用本任务的 Codex 委派，即使 complexity=complex 也省略 prompt/model/effort；execution=codex 仅接受 complex。auto 下固定模型或强度只约束实际委派。调用 collab_route 时固定项可省略、不得冲突，未固定项由领取者查 collab_models 自选；创建时 reasoningEffort 对应派单时 effort。模型与强度在实际派单时验证，完整 spec 与实际执行记录分开保存。
- src/collab/spec.mjs 定义参数和路由约束。实际 Codex 输入包含描述、验收条件、文件范围、依赖 ID 和领取者的 prompt。任务详情在所有获授权的客户端之间共享，不要写入敏感信息。
- 独立工作树 npm test 共 57 项，54 通过，0 失败，3 项原生控制器测试跳过。双 OAuth 回环已验证工具列表和任务交接字段。Codex 派单使用模拟执行器，未消耗真实模型额度。

## 2026-12-25 最新交接 | Multi-Agent Collaboration

**Muse、Gemini、ChatGPT 接手必读。用户只批准 agent-mcp-node。每个新项目必须先询问用户，未经逐项批准不得扩展范围、改项目根或借 shell 代为派单。** 不自动合并、推送、部署或重启。用户特批本次功能测试通过后本地合并和重启 8765，不是长期发布许可。任何本项目改动都要同步更新 HANDOFF.md 并一同提交。下方旧日志是历史背景。

### 上线复核（2026-12-25 17:48 CST）

- 功能提交 5376e50 已快进合并至本机 feature/google-owner-oauth，未推送。回退分支 backup/pre-collab-5376e50，原配置备份 data/pre-collab-5376e50.json（本机私有，严禁输出或提交）。已启用 collaboration。再次部署时不要依赖 MCP 自身后台 shell 在停止宿主后完成重启，本次曾遇到 502，由用户在本机启动原计划任务后恢复。
- ChatGPT 通过现有生产 OAuth 验证 health 返回 collaboration=agent-mcp-node，8765 正常监听，控制器 private-pipe ping=pong，任务库已创建。独立回环 OAuth 实例 tools/list 共 18 项，6 项 collab_*，collab_board 和 collab_models 可调用，CLI 目录返回 9 个模型。原聊天的工具列表仍是旧版，需要在各客户端刷新连接并新开会话。不能视为三个网页已联调成功。
- 两个不同分支若都要修改本文件，各自在顶部写独立交接小节，集成时保留双方记录。不要把任务正文、凭据、私有配置写入 Git。

### 网页 AI 工作流程

1. 单次查询、截图、普通非开发任务直接用 MCP。开发先读 collab_board，查看自己的 you 标识和重叠任务。默认每页 25 条，用 offset 翻页。请勿同时直接编辑生产目录。任务板按 OAuth client_id 派生身份区分，不能把 User-Agent 当作身份。不同网页共用同一 OAuth 客户端时视为同一领取人。
2. collab_create(project="agent-mcp-node", title, requestId) 建任务，重试用原 requestId。collab_update(id,rev,action="claim") 原子领取，首次从已提交 HEAD 新建 ../.agent-mcp-tasks/<id>、分支 collab/<id>。只在响应的 directory 内改动。未提交改动、依赖、本机配置、密钥不会复制。独立测试库和端口，不使用生产 8765。每次更新带最新 rev，过期先查 collab_status(id)。
3. 由当前网页 AI 自行判断。小改动调用 collab_route(id,rev,complexity="simple",reason) 后直接用 MCP。复杂跨模块修改、困难排错、多轮构建测试先查 collab_models，按返回的 id/efforts 和难度自行选模型、推理强度，传 collab_route(id,rev,complexity="complex",model,effort,reason,prompt)。可优先考虑高效编程模型 medium，复杂架构或高不确定性任务选更强模型 high 或更高。禁止假设固定型号或静默重试。三个网页 AI 共用本机 ChatGPT 额度，目录不保证账户有调用资格。没有另收 API Key。不要把私密材料放进任务或结果。
4. running 时禁止人工或其他 AI 并发编辑该任务。用 collab_status 查看结果，必要时由领取人 collab_update(action="cancel")。30 分钟超时，进程最多同时执行 3 个任务。review 是等待检查，不表示测试通过。核对 git status、diff、未跟踪文件并测试。失败、停止或服务重启中断后先核查残留进程和部分改动，不自动重跑。任务目录保留，完成后不自动删除。未经用户同意不得自行集成。
5. collab_update 的 progress、handoff、complete 需要 note，交接说明已做事项、待办和测试；handoff 可选 target（对方的 you），不填则开放认领。接手者重新 claim 原目录。结果、最近 20 条事件及说明在板上共享；不会主动唤醒另一个网页。原 read/write/shell 仍有全盘权限，协作锁只约束新接口，不能隔离旧工具。其他网页须刷新工具列表才能发现 6 个 collab_* 工具。

### 实现及运维

- T3 Code 源码参考 pingdotgg/t3code @ 5a2a89d296ce9ed8266a592267574938a593a042 的 apps/server/src/mcp/WorktreeMcpService.ts、mcp/delegatedTaskModes.ts、provider/codexModelCatalog.ts。借鉴任务隔离、权限上限和模型发现，未安装 T3 或引入其依赖。
- src/collab/{board,catalog,routing,runner,tools}.mjs。独立 SQLite data/collaboration/board.sqlite，每个生产服务一个实例。禁止另一实例同时打开同一板。config/server.json 的 collaboration=true 启用，默认关闭。预检不打开生产板。登录用户的 npm 全局 Codex CLI 0.180.0，app-server stdio model/list，exec --ephemeral --ignore-user-config、workspace-write、禁用审批提升、限制网络。Windows elevated 是沙箱实现方式。不要启用全盘写模式。任务输入通过 stdin 发送；任务标题、说明和最终回复会保存到本机共享板。
- 新功能开发基线 d7d35e7。原服务分支 feature/google-owner-oauth，开发分支 feature/multi-agent-collaboration。回退优先把 collaboration 设为 false 并按原计划任务重启；必要时从保留的基线回退代码，不删用户数据、任务库或工作目录。不开第二个生产实例，不改 FRP、Nginx 和 OAuth。
- 实测：此前 ChatGPT 网页已通过 OAuth/health/截图/桌面文件写入读取，Muse、Gemini 见旧记录。本次 npm test 共 53 项，50 通过、0 失败、3 个 native ping-only 构建用例跳过。新增测试覆盖双 OAuth 客户端、并发认领和委派、工作目录隔离、交接、取消、重启、模型参数校验。临时 Git 仓库的真实 CLI 已完成任务目录写入回读、主目录无相同文件、状态 review。未做越界写入。三家网页新工具端到端使用及重启状态需按实际复核，不能用模拟测试代替。

## 旧版交接记录（截至 d7d35e7，以下“最新状态”属于旧版）

更新于 2026-12-25。**当前状态：Node 版已接管 8765 并经原 FRP 对外提供服务；`McpLin Node Autostart` 在登录后延迟 30 秒以最高权限启动 Node，桌面控制器随之以管理员权限启动，不再弹 UAC。Muse 已完成 OAuth、工具调用、令牌刷新、控制器 ping 与截图验证。Gemini 截图兼容已实现并部署；用户首次在 Gemini 端实测授权时发现 consent 后跨源 303 不被跟随（第一次点击无反应、第二次 403），已把同源中转 handoff 推广到所有已注册客户端并重新部署，等待用户在 Gemini 端重新发起授权实测（旧页面不可复用）。** 接手前先运行 `git status -sb` 和 `git diff --stat`。当前记录以「最新状态」为准，历史问题仅供排障参考。

> **固定规矩：今后每次修改本 MCP（代码、配置、启动方式、部署状态或待办变化），都必须同步更新本 `HANDOFF.md`，并与该次改动一起 commit。不得只改代码不更新交接记录。**

## 最新状态：Gemini 授权回调修复，同源中转推广到所有客户端

- 2026-12-25 用户首次在 Gemini 端接入实测：Google 登录成功后点击第一次确认授权无反应，第二次直接 access denied。审计日志（22:44Z）为 `/authorize` 302 → `/oauth/google/callback` 303 → `/oauth/review` 200 → POST `/oauth/consent` 303 outcome=approved → 6 秒后第二次 POST 403 outcome=unknown_or_spent，无 `/token`。原因与此前 Muse 遇到的问题相同：同源中转页（return ticket + `/oauth/continue` 一次性 handoff + 重复点击重显）此前只对 Muse 的 redirect 生效，Gemini 的 `oauth-redirect.googleusercontent.com` 回调走 consent POST 直接 303 跨源跳转，弹窗没有跟过去，表单已被消耗，第二次点击即 403。
- 修复（`src/auth/oauth.mjs`）：所有已注册 redirect 一律走同源中转。consent POST 验证后存 60 秒一次性 return ticket 并返回 200 中转页（meta refresh 到 `/oauth/continue` + 手动链接）；`/oauth/continue` 接受任何仍在客户端注册表中的 redirect；重复点击同一决策在 ticket 有效期内重显中转页，不重复签发、不延长有效期；拒绝路径同样走中转。安全校验不变：同浏览器 cookie、CSRF、Origin、一次性、code 只在最终 302 时签发，中转页 HTML 不含 code/state/回调地址。中转页文案按 redirect 显示客户端名（Muse / Gemini / ChatGPT / 通用「客户端」）。consent 页 CSP `form-action` 收紧为仅 `'self'`。
- 测试：`test/owner-fixture.mjs` 的 codeGrant 改为所有客户端都经 200 中转页 + `/oauth/continue` 302；`test/phase1.test.mjs` 新增 Gemini 风格 redirect 完整流程测试（consent 200 中转、重复 POST 重显、continue 302 带 code+state+iss、/token 换令牌成功、拒绝路径同样中转且不签发 code）。`npm test` 38/38 通过。
- 部署：分离脚本停 8765 Node 并运行 `McpLin Node Autostart` 重启，无 UAC。用户需在 Gemini 端重新发起授权（旧授权页面和已消耗表单不可复用），再验证工具列表、health 与截图。Gemini 真实客户端仍待这次实测确认；ChatGPT 端也尚未实测。

## 最新状态：Gemini 截图兼容已部署，等待 Gemini 端实测

- 分支仍为 `feature/google-owner-oauth`，未 push、未合并。此前 7 个本地提交已把 Google owner OAuth、管理员桌面控制器、启动脚本、测试、文档和 Node 整体管理员自启写入分支；最近的已提交基线为 `f2f7a3f`。本次 Gemini 截图兼容与本 HANDOFF 更新在同一个新提交中，提交哈希以 `git log -1 --oneline` 为准。
- 当前生产服务是 Node 版，监听 `192.168.1.2:8765`，继续使用原 FRP/Nginx 入口。旧 Python 自启任务 `McpLin Autostart` 已删除；新任务 `McpLin Node Autostart` 为登录触发、延迟 30 秒、最高权限、最小化窗口运行 `Start-Muse-Desktop.bat`，失败重启 3 次/间隔 1 分钟。Node 整体以管理员权限运行，因此 shell、文件工具和桌面控制器均为管理员权限；开机登录后不再需要手动批准 UAC。
- Muse 已通过全新 OAuth 连接实测：12 个工具可见，health、shell、computer ping 和截图可用；控制器版本 0.1.0、elevated=true、private-pipe。access token 超过 15 分钟后仍可调用，刷新轮换已实测。非 Gemini 客户端截图保持原行为，仍返回 2560x1440 PNG ImageContent。
- Gemini 截图兼容已实现：HTTP 层把 `User-Agent` 经 `req.auth.extra` / authContext 传到 computer 工具，但不写审计日志。UA 去空白并小写后精确等于 `google` 时，控制器 PNG 会经 Windows PowerShell 5.1 + System.Drawing 缩放到最大宽度 1280（等比、不放大）并转 JPEG quality 70；不新增 npm 依赖。返回顺序为 text 坐标说明 + `EmbeddedResource`（`urn:agent-mcp:screenshot:<uuid>`、`image/jpeg`、base64 blob）。全屏说明包含缩放尺寸、原始屏幕尺寸和坐标倍数；region 说明包含原始区域、屏幕偏移及 `screenX/screenY` 换算公式。转换使用随机临时目录、30 秒超时并清理临时文件；转换失败会明确报错，绝不回退返回 Gemini 难以消费且可能超限的原 PNG。
- 新增 `test/gemini-screenshot.test.mjs`，并在 Phase 3 集成测试中以精确 `User-Agent: Google` 验证 HTTP 到工具层的传递和 EmbeddedResource 返回。覆盖 UA 精确匹配、2560x1440 转 1280x720 JPEG、JPEG 魔数与大小、region 不放大与偏移公式、非 Google UA 原 PNG 不变、转换失败不回退。`npm test` 结果为 37/37 通过。
- 本次部署已用分离脚本停掉旧 Node（确认其为本仓库 `src\index.mjs --verify-muse --trial-host=192.168.1.2 --admin-controller`）并运行 `McpLin Node Autostart`。2026-12-25 16:41 CST 重启成功，新 Node 监听 8765，healthz 正常，公网 OAuth discovery 返回 200，全程无 UAC；日志在 `%USERPROFILE%\McpLin-Gemini-Restart.log`。重启后 Muse computer ping 返回 pong，截图仍为 2560x1440 PNG。
- 下一步由用户在 Gemini 端连接/重连同一 MCP URL 并实测：OAuth 授权、工具列表、health、computer screenshot 是否能看到缩放 JPEG，以及按坐标说明点击是否准确。Gemini 真实客户端尚未验证，不能把服务端测试等同于 Gemini 端已通。ChatGPT 端也尚未实测。

## 范围和现场（历史背景，当前状态以上节为准）

- Windows 开发目录 `D:\Coding\agent-mcp\src\agent-mcp-node`，分支 `feature/google-owner-oauth`，起点 `245e0858f7748090b6b95b983bfe6b7100a50b19`。用户要求改代码前先开分支，已完成。不要推送、合并或替换现有服务。
- 最初授权第一阶段 Google 单账号、OAuth 动态注册、刷新令牌轮换、禁用远程固定令牌。后续用户明确要求更新控制器并给控制器管理员权限，其他服务权限不变。用户要求在本文件持续记录方案、进度、决策依据及待办。
- 历史上服务曾由外层 `D:\Coding\agent-mcp\run.bat` 和 `run.ps1` 启动 Python；现在 8765 已由 Node 版接管，旧 Python 自启任务已删除，FRP 转发保持不变。Python 源码仍在相邻的 `..\agent-mcp\src\agent_mcp`，仅作历史/回退参考，不要误以为它仍是生产服务。
- 外层 `..\..\config\owner.json` 是带 CurrentUser DPAPI 的 Google Web 凭据，`..\..\data\oauth.json` 存有绑定和注册。严禁打印、提交或上传其内容。核对时已确认指定邮箱、Google 回调、已有 sub 和绑定摘要相符，注册有 Google 和 Muse 各一条，访问和刷新令牌各零条。注册成功不代表发放过令牌。
- Node v24.12.0，npm 11.6.2。当前环境终端不能解析 GitHub / npm 域名，使用 GitHub 连接器取回原始对象构建了完整仓库，8 次提交，git fsck 已通过。npm 离线缓存缺 23/34 个依赖。改动前 Python 80 项通过，Node 23 个模块语法通过，完整套件因缺 @modelcontextprotocol/node 无法加载。不要把这当成改动后的测试结果。

## 方案与取舍

1. 只使用配置的 HTTPS 源，Google Web 客户端回调固定为 `/oauth/google/callback`。用已有 DPAPI 凭据，验证签名、签发者、受众、时间、nonce、已验证邮箱和 Google sub。首次关联与后续登录分开。浏览器会话绑定，显式同意后才签发一次性授权码。账号锁限制授权人，无法证明每条命令来自哪个第三方平台账号。
2. 沿用 Python 回调白名单。Muse 当前注册使用 none，仍须 S256 PKCE。支持 client_secret_post 和 client_secret_basic。旧版 Node 明确把 `POST /register` 拒绝为 403，不能只补回调。此前 `/oauth/consent` 的 403 是另一阶段，未经公网复测，不能认定迁移已解决。
3. HTTP 包括经代理的回环连接都拒绝永久固定 Token，移除密码授权入口。单次文件传输凭证范围受限，不作为 MCP 登录凭证。访问令牌 15 分钟，刷新轮换，授权最长 30 天，旧令牌重用撤销对应授权链。
4. 新建独立 Node SQLite 库，事务串行化刷新，避免并发交换时重复发放。仅从绑定匹配的 Python 库一次性导入身份和注册，不导入旧授权、密码、访问令牌或刷新令牌。只在忽略的目录放本机配置和数据库。
5. 参考 [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect)、[OAuth 安全实践](https://www.rfc-editor.org/rfc/rfc9700)、[MCP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)。

## 接手顺序和进度

- [x] 创建分支，核对 Python 工作树和已有配置。新增 `src/auth/owner.mjs`，实现配置读取、Google 登录和验签，已接入启动入口。
- [x] 实现存储、动态注册、授权端点、登录确认、轮换与重放处理。
- [x] 接入 HTTP、启动和配置。检查文件传输认证、错误日志、CORS 与固定令牌入口。
- [x] 替换旧双模式测试，使用离线 Google 模拟和独立临时目录。验证错误账号、PKCE、Origin、重放、重启和注册兼容。更新文档和测试结果。

## 历史检查点（已被上方最新状态取代）

以下为第一阶段完成时的检查点，仅供排障参考；其中“未提交”“待启用”“不要动 8765/计划任务”等说法均已被后续提交、Node 接管 8765 和管理员自启取代。不要重新执行首次导入。

- 本机已执行一次 `node scripts/init-config.mjs --from-python ../../data/oauth.json`。随后 `node scripts/init-config.mjs --check` 返回 Pinned=true 和 clients=2。数据库 `data/owner.sqlite` 通过 integrity_check，2 个注册、0 个授权链、0 个令牌。原 Python 授权库导入前后哈希相同。Node 库与 Python 库不自动同步。初始化后若 Python 注册有变化，应重新评估切换时需要保留的注册。
- `config/server.json` 和 `data/owner.sqlite` 均在 .gitignore 范围内，当前 Windows 账户可解密原配置。新机器仅靠拉取代码不能复现本地凭据。`require_pin=true` 防止缺失绑定时重新自动认领。旧版 secrets 中的静态模板只是上游历史文件，服务端不加载它们。不要切换回旧版双模式认证。
- `scripts/init-config.mjs` 负责独立库初始化与预检。`src/auth/owner.mjs` 读取账号、调用 Google 并验证令牌。`src/auth/oauth.mjs` 处理发现、DCR、PKCE、Cookie 和确认。`src/auth/store.mjs` 处理 SQLite 事务、令牌摘要、轮换与授权链撤销。`src/auth/crypto.mjs` 只保留随机值、定时安全比较和 PKCE。数据库内不保存 Google 密钥。登录中间态和授权码只存进程内存，重启会使未完成的登录失效，初期保持单进程。
- `src/config.mjs`、`src/index.mjs`、`run.ps1`、`run.bat`、`config/server.example.json` 及包元数据已适配新入口。`src/http/server.mjs` 只接受 owner 的 OAuth 访问令牌。`src/mcp/server.mjs` 不记录命令、剪贴板文本或原始参数。`src/tools/index.mjs` 和 `src/tools/transfer.mjs` 让临时文件凭证跟随授权链撤销。`src/version.mjs` 使认证测试可独立加载。两份 README 已更新。上游历史设计和 TODO 中冲突的认证段落不再适用。
- 最新 `npm run test:auth` 使用 `test/owner-fixture.mjs` 和 `test/phase1.test.mjs`。10 项均通过，含签名和声明、Google 密钥获取模拟、绑定、白名单和客户端认证、登录确认、PKCE、并发重放、持久化、文件凭证撤销、旧登录拒绝、限流。模拟场景使用随机回环端口和临时库，未访问真实 Google。26 个 Node 模块的 node --check 通过，PowerShell 脚本解析通过，git diff --check 通过。
- 早期未安装依赖时的 `npm test` 结果为 10 项通过，phase2 至 phase5 四个文件加载失败，缺少 @modelcontextprotocol/server 和 linkedom 等依赖。`npm ping` 报 ENOTFOUND registry.npmjs.org。现已安装依赖，复测通过，见下方记录。若配置问题导致预检失败，先核对当前 Windows 用户、Google 回调、已绑定的 SQLite 文件和配置路径，不要输出任何密钥或删除已有库。
- `POST /register` 与 `GET /authorize` 按直接来源地址每分钟分别限 20 和 60 次，无条件忽略 X-Forwarded-For。代理可能共享配额。未完成注册最多 128 条，超过一天的未使用记录会清理。登录请求及确认合计 5 分钟。回调页 403 可核对本地日志固定路径和状态、来源、Cookie 和超时，代理层另查。避免记录查询参数或请求体。

### 接手后先运行

在 Node 仓库的 PowerShell 中逐条运行。依赖已安装，无需重装。不要重复启动已经在运行的服务。

```powershell
git status --short --branch
git diff --check
node scripts/init-config.mjs --check
npm run test:auth
npm test
```

## 历史状态：管理员桌面入口准备阶段（已被整体管理员自启取代）

- 保留现有工作分支，用户明确授权更新控制器并给管理员权限，FRP 不动。原 8765 进程没有被停止，原 Python、普通启动脚本、OAuth 数据库、旧控制器仓库、Nginx 与计划任务均未修改。本次不需要重绑 Muse。
- 由用户在原 8765 终端按 Ctrl+C，普通双击 `Start-Muse-Desktop.bat`。只确认本项目 `computer-use\controller-admin.exe` 的 UAC，发布者可能显示未知。不要以管理员启动整个 Node。需同一 Windows 账户的普通会话和管理员令牌，不能换账户。每次启动都要本机批准。取消 UAC 后 Node 继续运行，桌面功能关闭。回退时停止新窗口，普通双击 `Start-Muse-8765.bat`。
- 等待 `ADMIN CONTROLLER READY` 后让 Muse 只调用 `computer {"op":"ping"}`，检查 `result=pong`、`controller.elevated=true` 和版本 0.1.0。随后可由用户决定是否验证截图和输入。所有获准访问此 MCP 的客户端共享同一桌面能力，没有按 Muse、Gemini、ChatGPT 单独隔离。管理员桌面操作可影响高权限应用。不要批准非预期的 UAC，勿把管理员程序放在不可信的目录中。Google 授权限制的是授权者，并不能证明每条指令都由本人输入。
- 从 https://github.com/wannaknowhys/win-computer-use/releases/tag/v0.1.0 获取 13 个原始操作与协议源文件，已逐项核对 Git blob。`computer-use/sources.json` 固定来源和校验值。重新构建须从该标签的 controller 目录取清单列出的原始字节到 `computer-use/upstream-v0.1.0`，在 x64 MSVC 环境运行 `computer-use/build-private.bat`。源文件副本、exe、校验文件和测试二进制均在本机，Git 忽略。这里的专用版本不是上游发行二进制。本次本机生成的 controller-admin.exe SHA-256 为 `af04244d34faf5f9c337421bb71686459c2e6c89fcf9562e354cd21c1087d091`。同目录校验值可发现损坏，不能防止具备目录写权限的人同时替换两份文件。
- `computer-use/private-main.c` 取代上游 TCP 入口，不启动 31002。单实例随机命名管道拒绝远端，生产版要求提权、用户 SID、相同会话、指定且仍存活的 node.exe 进程。断开或 Node 退出即终止。`src/tools/admin-controller.mjs` 由 `src/index.mjs` 的显式本机启动参数注入，在本机路由检查后仅一次请求 UAC，校验版本、PID、提权标志和 ping，拒绝回退 TCP。不要把此 exe 设置成普通 computer_controller 的 TCP 路径。
- `npm test` 31/31 通过，包括模拟管道身份、拒绝非提权响应、错误帧及序列化调用。原生测试仅运行 asInvoker 且仅支持 ping 的构建，确认 ping、错误客户端 PID、断开、父进程退出。低完整性环境无法创建中完整性标签，测试构建仅用当前令牌默认安全描述符。正式版要求 requireAdministrator、uiAccess=false，已核对清单和校验值，已做 5 项临时本地 HTTP 预检。未在用户桌面提权、截图、模拟输入或实测正式版管道 ACL。待验证 UAC、Muse ping 和令牌刷新。

## 历史状态：Muse V3 初次连接

2026-12-25 22:06 UTC 的 Node 审计记录依次为 /register 201、/authorize 302、/oauth/google/callback 303、/oauth/review 200、/oauth/consent 200 approved、/oauth/continue 302 approved_return、/token 200、health 成功、computer 失败、shell 成功。后两项成功调用的认证方式为 oauth。SQLite 中有 1 条有效授权链。用户提供的 Muse 界面显示 12 个工具，computer controller is not configured。无需重新注册，无需再改 Nginx 或 FRP。15 分钟后的真实刷新暂未确认。

本机找到了 D:\Coding\win-computer-use 仓库（f680c5f），旧 controller.exe 未签名，清单要求管理员，回环 TCP 默认 127.0.0.2:31002，旧版缺少 window_info、window_find、window_move、window_minimize、window_maximize、window_restore、window_close 七个方法。GitHub 上 v0.1.0 版本新增了部分窗口操作。不要为此把整个 MCP 提权。现有 C:\BuildTools 有 MSVC 工具链。尚未运行控制器、截图或操作键鼠。

## 历史问题及修复：Muse 确认后未跳转

- 原始尝试 21:51 UTC 进入 Nginx 403。用户转述代理管理员已补充 /oauth/.+ 路径、重载并设置 Referrer-Policy 为 same-origin。FRP 没动，后续也不要动。21:57 为空表单等诊断，勿与真实登录混淆。
- 后一次真实流程于 21:58:40 UTC 注册 201，21:58:41 authorize 302，21:58:44 Google callback 200，21:58:45.557 consent 303，21:58:48.253 consent 403。用户确认第一次页面未动再次点击。旧代码第一次使用后消耗表单，第二次会拒绝。303 不能区分允许或拒绝，也不能保证浏览器已到回调。没见 /token，检查时授权链数量为零。没有证据断言浏览器具体拦截原因。
- src/auth/oauth.mjs 对授权浏览器路由统一 same-origin 策略，Google 回调先跳转不含查询串的 /oauth/review，再显示表单，避免把 Google 参数带进同源 Referer。Muse 的同源提交返回 200 中转页，自动导航和手动链接均指向 /oauth/continue。只有提交被验证的同浏览器一次性表单后才会有短期返回凭据，最多 60 秒。用过或过期后不能重用。重复点击相同决策仅在凭据有效时重新显示中转页，不延长有效期，不额外签发授权码。客户端目标来自已注册白名单，授权码仅在最终 302 时签发。OAuth 发现和 token 等端点不变。保留 Google 身份、PKCE、浏览器 Cookie、Origin、CSRF 和一次性码验证。
- 重新加载方法：用户在桌面关闭原先的 8765 前台窗口，重新双击 Start-Muse-8765.bat，识别启动标志 `Muse return  : same-origin review + one-time handoff`。不要误停 8766 或复用旧页面。用户需从 Muse 新建授权流程，在同一浏览器确认，若没自动跳转，点新页面的「返回 Muse」。没有远程重启用户窗口。
- 成功路径应当出现 GET /authorize 302，GET /oauth/google/callback 303，GET /oauth/review 200，POST /oauth/consent 200 outcome=approved，GET /oauth/continue 302 outcome=approved_return，POST /token 200，最后由 Muse 调用 health 得到正确的 echo 和 auth_mode=oauth。只有完成后才能确认连接。若 /continue 已 302 而没有 /token，排查客户端返回及会话状态，不能凭 302 断言已获授权。
- 新版 src/http/server.mjs 与 src/auth/oauth.mjs 为入口、同源和表单失败记录固定原因。Check-Muse-Consent.bat 是不带 Cookie 和 CSRF 的拒绝对照测试，预期 403，不应用来判定登录成功。不要记录或分享回调地址参数、Cookie、令牌或密钥。
- 更新 test/owner-fixture.mjs 和 test/phase1.test.mjs。npm test 26/26 通过，覆盖同源中转、返回绑定、重复提交、超时、拒绝、换码、刷新和三个客户端模拟流程，未验证真实浏览器自动跳转。原有运行记录以本节为准。

## 保留原转发，试用原端口

新增原端口试用配置和来源限制测试后，npm test 22/22 通过。五项临时回环 HTTP 预检成功。此为较早的试用准备记录，实际进度见「最新状态」。

用户明确要求跳过 FRP。不要修改或重启 frpc、frps、Nginx，不需要重复确认配置路径。既有目标为 `192.168.1.2:8765`。日志已出现后台服务 `127.0.0.1:8766` 成功启动后的独立复查记录。该端口仅用于本机试验，公网域名没有指向它。

1. 在用户 Windows 桌面普通双击 `Start-Muse-8765.bat`。预检读取原账号锁并在随机回环端口测试。`src/index.mjs` 仅在 `--verify-muse --trial-host=192.168.1.2` 模式临时覆盖监听地址，`src/http/trial.mjs` 验证地址已分配、本机来源和配置前提。`src/http/server.mjs` 在此模式仅接受本机 IP 和回环来源，仍需 OAuth。原 8766 配置和启动任务不变。
2. 若看到 PORT 8765 IN USE，占用者未被终止。仅在确认原 Python MCP 窗口身份后，用户可用 Ctrl+C 停止原服务并回到试用窗口按 R。按 N 取消。切换影响共用入口的全部客户端，不能只切 Muse。若找不到原窗口，先核实原进程身份，不能按端口杀进程。
3. 看到 NODE READY ON 192.168.1.2:8765 后保持窗口开启。自动公网检查或 `Check-Muse-Public.bat` 显示 PUBLIC ROUTES OK 后，在原连接发起新 OAuth 并验证 health。真实授权须通过确认和换令牌，不能用旧的 403 页面。不要启动第二个 8765 实例。
4. 回退时 Ctrl+C 停掉试用 Node，等释放端口后，若此前停了 Python，运行外层 `D:\Coding\agent-mcp\run.bat` 恢复。原定时任务和旧授权库未更改。此为前台试用，不会开机自动接管 8765，手动切换尚未执行。

## 本机检查与授权参考（早期记录，以上方要求为准）

本机有两个双击脚本。此次只加入验证和前台启动功能，没有改 FRP、朋友的 Nginx、Google、计划任务或正在使用的 Python。切换前确认 frpc 所在机器和配置。先检查 `git status` 中所有新文件是否仍在，尤其是 `scripts/muse-check.mjs`。

1. 在此仓库运行 `Start-Muse-Local.bat`，执行 `node scripts/muse-check.mjs --preflight`、认证测试、首次依赖安装和完整测试。只有通过后才执行 `node src/index.mjs --verify-muse`，固定读取本地 config/server.json，要求 127.0.0.1:8766、require_pin、工作区限制。看到 `NODE READY ON 127.0.0.1:8766` 再接隧道。前台窗口需保持打开，Ctrl+C 停止。若仅有残缺的 node_modules，先确认这是本项目生成的依赖，再在可联网的环境按锁文件执行 `npm ci --ignore-scripts --no-audit --no-fund`。
2. 当前验证环境已跑通临时回环端口的 5 项 HTTP 自检与 10 项离线认证测试。真实配置的身份绑定由预检单独验证。临时端口使用内存空库，不签发真实令牌。当前环境无法解析 npm 仓库和公网 MCP 域名，`--public` 返回 ENOTFOUND，不能据此判定代理故障。新的本机启动和完整测试结果见下方，线上代理和 Muse 连接仍需验证。
3. 沿用已有公网域名和 8765 入口，按上面的试用方式操作。\n4. 全部注册、发现、登录、确认、换令牌、MCP 路径需要进入同一 Node 实例。GET /healthz 用于识别版本，GET /.well-known/oauth-authorization-server、/.well-known/oauth-protected-resource 和 /.well-known/oauth-protected-resource/mcp 用于发现。POST /register、GET /authorize、GET /oauth/google/callback、GET /oauth/review、POST /oauth/consent、GET /oauth/continue、POST /token、POST /mcp 必须正确转发。保持 Host、Origin、Cookie、Authorization、Set-Cookie、重定向、查询参数和请求体。禁止记录敏感请求内容。后续如果需要文件传输，再验证 /transfer 路由。
5. `Check-Muse-Public.bat` 仅用无凭据请求检查公网 5 项，期待 `PUBLIC ROUTES OK`。这不测试真实授权或隧道以外的连接。Muse 在原 Mcp Lin 中重新连接，选择 OAuth 模式，地址 https://mcp-lin.wannaknow.win/mcp。使用已绑定 Google 用户登录，核对 Muse 回调地址后 5 分钟内确认。旧 403 页面不可复用。若 invalid_client 可新建 OAuth 连接，保留旧连接供回退。
6. 在 Muse 明确要求它只调用 health 工具，传入本次随机 echo 字符串。检查回显、status=ok、server=agent-mcp-node、auth_mode=oauth。15 分钟后再检查一次以覆盖刷新。若出错，只核对本机 data/logs/audit.jsonl 的路径和状态。最新状态码顺序见「最新状态」。不要分享 Cookie、验证码、令牌、密钥或带参数回调链接。

### 历史记录：用户曾在 Windows 上启动本机测试节点

用户截图和本机审计日志均显示 Node v0.3.0 已在 127.0.0.1:8766 启动，5 条路由通过，依赖已就绪。再次执行 `npm test` 完整套件 21/21 通过，包括真实 SDK 与模拟 OAuth、桌面控制器。当前执行环境单独访问 127.0.0.1:8766 得到 ECONNREFUSED，同时不能读取 Windows 进程命令行，不能据此断定宿主机上仍在运行或已经退出。新增 `Check-Muse-Local.bat`，在用户终端检查现有实例和实际 frpc 配置路径，只读，不安装、不重启、不修改隧道。下一步先确认 `LOCAL NODE OK` 和激活的 FRP 配置，再安排切换。尚未改动 FRP、Nginx 或 Python，未完成真实授权。

### 2026-12-25 本机端口历史记录

- 最新管理员检查截图确认 frpc PID 当时为 12268，实际配置 `C:\Program Files\frp\frpc.toml`，remotePort 8765 仍指向 192.168.1.2:8765。用户目录的同名副本不是当前配置，不能改错。检查时 127.0.0.1:8766 的所有请求都返回 ECONNREFUSED。只有启动日志，无法确定原前台进程停止的具体原因。
- 现在优先让用户普通双击 `Start-Muse-Background.bat`，无需再次安装。`scripts/Muse-Background.ps1` 启动独立隐藏进程，等就绪后另起进程核对 5 条路由，重复运行会检查既有实例。看到 `LOCAL NODE OK` 和 `BACKGROUND READY` 可关启动窗口。若显示 `ALREADY RUNNING`，保持原服务窗口开启。`Stop-Muse-Background.bat` 用每次启动独立的本机标记通知 Node 退出，不杀其他 PID。未安装开机自启任务。启动和诊断日志在 Node 的 data/logs/muse-*.log 内，勿发送敏感值。
- 在同一隔离测试会话内验证了启动器退出、独立路由复测、重复运行保持同一 PID、停止脚本正常退出。测试进程已停止。不同终端隔离会话之间不能用回环结果代替桌面复测。后台验证进度见顶部。尚未改任何代理或原服务。

## 第一阶段之后再安排

- [x] Gemini 截图兼容：已实现 Google User-Agent 精确判断、1280 宽 JPEG quality 70、EmbeddedResource、坐标说明、region 偏移换算和转换失败明确报错；已部署并重启。旧 `computer_screenshot` / `computer_use` 工具名别名未实现，如未来客户端需要再单独评估。
- [ ] 用户在 Gemini 端实测 OAuth 接入、工具列表、health、截图可见性和坐标点击；之后再实测 ChatGPT 端。
- [ ] 按授权范围实测中文输入、拖拽、剪贴板和窗口操作。控制器 ping 与截图已实测。
- [ ] 实际调用后检查工具日志是否只保留参数数量，避免命令、文本、路径或剪贴板内容落盘。工作目录独立，限制文件路径不能代替对 shell 的操作系统权限控制；当前 Node 整体管理员运行，权限范围需在后续权限分级时收紧。
- [x] 权限分级：按 owner 决定不做——所有获准客户端保持完整权限，不按 Muse/Gemini/ChatGPT 分 scope（已被取代，勿再推进分级）。危险操作二次确认曾实现，现默认关闭（见顶部与 Dangerous confirmation 节）。
- [x] UI Automation 与 Playwright 浏览器均已实现并合入（已被取代）；专用系统状态监控仍只有 health，未单独实现。

- 2026-12-25 Gemini 端实测通过：OAuth 授权（中转页）、health、截图（1280x720 JPEG、坐标缩放 2 倍、画面清晰）、screen-info、foreground、shell echo、文件路径隔离均正常。ChatGPT/Claude 待测。


- 2026-12-25 用户决定打开 allow_outside_root：config/server.json 已设 true，verify/trial/preflight 校验不再要求其为 false；文件工具全盘可达，与 shell 管理员权限一致，不再做工作区路径隔离。


- 2026-12-25 危险操作二次确认已实现（用户选「两种都要」）：shell 工具新增 `src/tools/confirm.mjs` 守卫。危险命令（删除、格式化/磁盘、关机重启、注册表、杀进程、计划任务、用户/权限、git 破坏性、编码/下载执行、服务、防火墙等类别，按命令位置匹配并剥离引号内容降低误报）第一次调用不执行，返回一次性确认码（绑定 client_id+命令哈希，5 分钟过期，AI 须先向用户展示摘要取得批准再带 `confirm_code` 重调，批准只执行一次）；同时桌面弹 WinForms 置顶确认框（是/否，120 秒超时自动否），弹窗批准后重调同一命令（可不带码）执行，否/超时作废记录。任一渠道批准即可。审计只记类别与 client_id，不记命令原文。配置开关 `dangerous_confirm` / `dangerous_confirm_popup`（默认开，见 server.example.json）。注意：守卫在进程内存中，服务重启后待确认记录失效。（历史记录：其中“默认开”已被取代，现代码与 example 默认均为 false，见顶部当前状态。）

- 2026-12-25 危险确认改进：用户口头批准（确认码路径执行）后自动关闭桌面确认弹窗。弹窗启动时记录 PID/启动时间到待确认记录，确认码批准、错误码作废、记录过期时只终止自己启动的那个弹窗进程（child 身份校验，不按进程名杀）；弹窗点「是」批准后确认码立即作废。测试 47/47。



## 2026-12-26 Playwright merge to main branch

- PW-01/02/03/04 chain cherry-picked onto feature/google-owner-oauth above WebUI integration b48301b: eafaa4c, 8a2e821, 1b916fa, 3ed7e48. Only conflict was the import block in src/http/server.mjs; resolved keeping both handleWebUiRequest and createBrowserRuntime.
- npm install with PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 (playwright 1.66.1). Full npm test: 223 tests, 220 pass / 3 fail / 0 skipped. The 3 failures are pre-existing collab usage available-vs-unknown assertions (real Codex quota observation on this machine), unrelated to the Playwright merge; assertions not changed.
- PW-05 was still open in board.sqlite; it was hidden because the board returns only the latest 25 tasks. Claim+handoff refreshed it back into view; still open, PW-04 dependency satisfied.
- Merge only: not deployed, not restarted, not pushed. Deployment needs a service restart to load the browser tool plus browser config and real-client rendering checks.

## 2026-12-26 R2 review fixes integrated and pushed

- Full read-only review (REV series, reorganized as R2-01..R2-12) completed; R2-01..R2-09 all done. R2-01/04/05 were already on feature/google-owner-oauth (HEAD 590baf0); R2-09 integration chain fast-forwarded onto it: 6222ad3 (R2-02 browser lease/tab queue), 1628a74 (R2-03 browser bounded timeouts), 4bd0c4e (R2-06 Restart-Mcp truthful status/rollback), 78a0296 (R2-07 webfetch/search bounds), a337df6 (R2-08 transfer integrity/audit/redaction), f002cfa (R2-09 deterministic tests).
- Key fixes: R2-04 strict config validation (NaN/range/bool/unknown keys, no value echo) and dangerous-command confirmation fully off by default with per-instance policy and tool descriptions generated from real config; R2-06 restart build/promotion failures never report SUCCESS, instance freshness verification, rollback recovery, no killing unrelated processes; R2-08 transfer same-family binding, content/hash verification at commit, bounded audit, bare amcp credential redaction across board/audit/WebUI, full permissions unchanged (no read-only scope); R2-09 quota HTTP tests inject deterministic observation (no real Codex spawn), phase2 cleanup and heartbeat fixture fixed without loosening assertions.
- Full npm test after integration: 316 tests, 313 pass / 0 fail / 3 skipped (native ping-only controller). Restart PowerShell suite and node restart tests pass; isolated browser e2e passes.
- Deployment state at merge time: live service exposes 26 tools including browser (measured via list-tools); this merge was not deployed or restarted as part of the merge/push step, so the running process may predate the R2-02/03/06/07/08/09 code until the next restart. Verify tool list and behavior after any restart.
- Remaining open board tasks at that time: R2-10, R2-11, R2-12, PW-05, UI-03, UI-04. (Superseded: PW-05/UI-03 done and on the branch, R2-10/R2-11 done pending integration, R2-12 is this task; only UI-04 remains open — see top current-status section.)

## 2026-12-26 | R2-12 文档、依赖锁定与发布前清单（task 6c45ea6b，不部署）

- 范围：只改 fileScope 内文档/依赖（HANDOFF、README 双语、package.json、
  package-lock.json、secrets/*.example.json、src/tools/index.mjs 注释）；
  config/server.example.json 经核对与 src/config.mjs 默认值一致
  （browser_*、dangerous_confirm=false、collaboration=false 为通用安装
  默认），无需改动。未合并主分支、未 push、未部署、未重启、未操作真实
  浏览器/profile；example 只用占位符，无真实凭据。
- 工具数：health+11 基础+browser=13，协作开启 +13 collab_* =26，在线
  list-tools 实测 26。SDK 精确锁定 node 2.1.3 / server 2.6.0（去 latest），
  playwright 1.66.1，npm ci --ignore-scripts 隔离验证。旧 secrets 模板
  作废标注，服务不读。
- R2-10 运维：collab_board 分页 limit 1-100 默认 25、state 过滤、
  total/hasMore/nextOffset/nextCursor，cursor 走冻结 id 快照（有界、
  10 分钟 TTL，字段实时，过期明确报错重扫）；retention 启动清理只删
  90 天前已证实终结记录，保留每终结任务最新 10 checkpoint/20 event 与
  最新有效 checkpoint，每表上限 1000，任务/活跃/未证实永不删（Board
  选项，非配置键）。
- R2-11 运维：本地 CLI `node src/auth/manage.mjs
  status|list|revoke-client <id>|revoke-family <id>|cleanup
  [--dry-run] [--older-than-days N] [--json]`（--database/--owner-file/
  --public-url），仅元数据、client_name 自报未验证、按精确 id 撤销、
  立即生效无需重启、cleanup 只删无活跃 family 登记（从未用 1 天/已用
  默认 30 天），WebUI cookie 独立内存状态。Refresh 无宽限 pair/窗口，
  重用已花费 token 撤销整个 family，恢复=重新 Google-owner 授权，
  疑似泄露另 revoke-client。JWKS max-age 钳制 30s-1h 默认 300s，
  失败仅已知 kid 且 15 分钟 stale grace 内用缓存，未知 kid/更旧
  fail-closed。owner_file 明文 client_secret 迁 DPAPI：
  web.client_secret_dpapi（CurrentUser）为权威、绝不降级，明文仍加载
  但警告，迁移后必须删除明文。
- 发布前清单（部署决策需用户确认）：①确认 HEAD 与在线进程对应关系
  （health/list-tools；合并未重启=旧代码）；②npm ci + 全量 npm test
  （DANGEROUS_CONFIRM=false POPUP=false）；③浏览器 channel
  （chrome/msedge）vs 托管 Chromium（install-browser --check/--install，
  本机托管未装、Chrome 已验证）、headed（默认）vs headless、专用
  profile/data_dir（绝不用用户 profile，普通 tab 共享不变，CDP 仅
  loopback+专用 user-data-dir）；④config/server.json 对照 example
  （未知键启动失败）、危险确认保持关；⑤只用 Restart-Mcp.ps1
  （-DryRun 后 -Detach），失败看 data/logs/restart-*.log，回滚=恢复
  上一提交/配置同法重启，不杀无关进程、不起第二实例；⑥重启后各
  客户端刷新 tool-list（重连/重新列举）并真实验证 health、工具数、
  browser launch/snapshot、截图、协作 claim/heartbeat；⑦记录未验证项。
- 未验证：托管 Chromium 启动、headed CDP、Edge CDP 实机、真实 Google
  故障下 JWKS、真实 DPAPI 迁移、真实客户端（Gemini/ChatGPT/Muse）
  重连渲染、在线进程与提交的对应关系。以上均需用户批准部署后验证。




## 2026-12-26 R2-10/11/12 merged to main branch and pushed

- R2-10 board pagination (total/hasMore/nextCursor, stable snapshot), incremental checkpoint recovery, bounded retention: b8d9328.
- R2-11 OAuth lifecycle: local manage CLI (list/revoke client/family, no secret output), JWKS stale grace, explicit secret source: 7024a72.
- R2-12 docs: current status, SDK exact pin, legacy examples voided, release checklist: a3d3359.
- Cherry-picked onto 28a5d44 (PW-05 CDP + UI-03) with zero conflicts; PW-05/UI-03 preserved.
- Remaining open board tasks: COMP-01 (claimed), UI-04.
- Live service exposes 26 tools including browser; merged R2-10/11/12 code takes effect on next restart. Not deployed/restarted by this merge.
