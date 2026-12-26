# Personal Agent MCP — Playwright 浏览器优化方案

版本 1.0 | 2026-12-25 | 基线 e951923（feature/google-owner-oauth）

## 0. 给所有 assignee 的必读约定

本文件是所有 Playwright 子任务的共同设计依据。**每位 assignee 在修改任何代码前，必须完整阅读本文件及 HANDOFF.md、当前看板任务说明，核对相关源码并理解整体方案、接口契约、相邻任务边界及验收标准。** 不允许只看自己负责的小节。

开始时在看板 progress 记录已阅读的文档版本/提交、自己对模块职责和共享契约的理解、预计修改文件和需要协调的接口。若发现契约与当前实现冲突，先在看板说明并协调，不能在自己的分支单方面修改公共契约。所有开发、测试和提交在分配的任务工作树中完成；不自动合并主分支、不推送、不部署、不重启在线 MCP、不改实际浏览器配置或用户现有标签页。完成时给出提交号、改动范围、逐项验收证据、测试结果、未验证事项及合并提示。看板 dependencies 只约束领取顺序，不会自动合并代码；集成工作树需要明确取得前置任务提交。

用户明确选择所有 AI 完整权限。保持现有 OAuth、全权限默认及危险命令确认策略；本方案的会话标识、标签页互斥、租约和工作树检查用于避免多 AI 无意冲突，不新增客户端权限分级或操作审批机制。浏览器调试接口仅本机使用，避免将服务以外的接口意外暴露到公网。遵循现有 MCP 文件操作与审计约定，不在日志、检查点或看板中保存凭据、Cookie、表单密码或完整敏感页面。

## 1. 现状、目标和取舍

当前项目使用 Node.js 24 / ESM / MCP Streamable HTTP、Google OAuth、stateless 请求、Windows 原生桌面控制器及 P0/P1 协作模块。现有工具包括 computer（UIA、截图、坐标）、webfetch（Defuddle、静态网页）、websearch、shell、transfer_issue、协作看板。当前没有 Playwright 浏览器依赖或浏览器工具。目标是增加独立的语义浏览器控制能力，保留原来的工具和行为，并与任务生命周期联动。

| 使用场景 | 首选 |
| --- | --- |
| 静态文章、纯文本、独立搜索 | webfetch / websearch |
| 动态网页、登录、表单、SPA、网页后台 | browser（Playwright） |
| 桌面应用、Windows 系统界面、浏览器不可见的原生界面 | computer（UIA） |
| 语义定位不可用的网页元素 | browser screenshot / 页面坐标；必要时 computer |

P0：原生 Playwright、持久化浏览器、无头模式、语义快照、表单交互、多标签页、文件操作、调试与集成。P1：通过 CDP 连接已启用调试的 Chromium 浏览器（独立可选的接入方式），不能因为 CDP 失败影响原生模式。性能优化先测基线，再衡量收益，不承诺未经实测的提速或 token 节省比例。

技术参考：
- https://playwright.dev/docs/api/class-browsertype
- https://playwright.dev/docs/locators
- https://playwright.dev/docs/actionability
- https://playwright.dev/docs/aria-snapshots
- https://playwright.dev/docs/browser-contexts
- https://developer.chrome.com/blog/remote-debugging-port

## 2. 架构与生命周期

```mermaid
flowchart TD
    A["OAuth MCP clients"] --> B["Stateless browser tool"]
    B --> C["Shared Browser Manager"]
    C --> D["Persistent context / headless"]
    C --> E["Tab registry / operation queue"]
    E --> F["Semantic actions / snapshots"]
    E --> G["Artifacts / diagnostics"]
    B --> H["Board / lease / audit"]
    C --> I["Readiness / shutdown"]
    C -.-> J["Optional CDP adapter"]
```

- Browser Manager 是每个 HTTP 服务实例唯一的长生命周期对象，由 HTTP server 构造并传入 createMcpServer/registerAllTools；不能在 stateless MCP 请求中重复创建。按需启动，不在 health/readyz 请求中自动启动。
- P0 采用 playwright（Node 官方包）锁定依赖版本，专用 Chromium 为默认；Chrome/Edge 可作为已安装 channel 选择。将浏览器安装写入明确的安装说明和脚本（例如 npx playwright install chromium）；正常服务启动不静默下载。不需要同时安装其他浏览器引擎。
- launchPersistentContext 使用独立的专用 profile 目录，默认 headed，支持显式 headless。普通无持久化任务可用 launch + newContext。不同启动模式、profile 不混用；复用已启动且参数兼容的 context，同一 profile 只允许一个持久化进程打开。
- 不复制个人默认浏览器 profile，不修改默认浏览器设置；用户可在专用 profile 中自行登录，登录状态由浏览器正常持久化。Windows 运行在已有互动桌面环境；确认浏览器能正常启动及使用 OS 沙箱。如果管理员 Node 启动受限，记录问题并采用明确的本机交互用户 worker 方案，不随意增加 --no-sandbox。
- 默认只关闭服务创建且拥有的进程、context 和 tab；断连、关闭或重启时不杀其他同名 Chrome/Edge 进程。P1 CDP 外部浏览器仅断开连接，不杀外部进程、不退出用户现有浏览器、不关闭未由工具创建的标签页。
- 浏览器与 MCP 短连接解耦，OAuth grant-family 会话身份沿用 P1；同一浏览器内不同 AI 的 tab 可并行，同 tab 操作必须串行。不得依赖当前激活标签或全局 selected page 解决写操作；调用明确 tabId。tab handoff 只涉及协调和已授权的协作租约，旧 generation 的 MCP 请求不得继续修改已移交任务 tab 或文件。
- 在服务 drain 期间拒绝新 browser 操作，等待在途请求和实际操作完成（不因客户端断开提前释放）；检查未完成下载和任务相关工作树写入，保存有限恢复元数据，关闭自有浏览器资源后再退出。没有可靠停止证明时报告，不伪造成功。只恢复可验证的 profile/session、URL 或现存 tab；不会保证原页面状态、表单数据或 JS 堆能恢复，禁止自动重放点击、表单提交、支付、下载等可能产生副作用的操作。
- 统一记录浏览器状态 disabled / idle / launching / ready / degraded / closing；配置关闭时其他工具正常工作。idle 表示可用但未启动，不能视作整个 MCP 不就绪。诊断不得输出 CDP token/URL 参数中凭据、用户目录敏感详情或 Cookie。

建议存储：
```
data/browser/
  profiles/<profile>/       # 独立持久化目录，不入 Git
  downloads/                # 默认受管理下载目录
  sessions/                 # 有界、非敏感的恢复元数据
  traces/                   # 显式开启、有保留上限的诊断
```
新文件及临时产物用现有 gitignore/data ignore 规则；禁止将用户数据、真实截图、真实登录信息或浏览器二进制加入 commit。

## 3. 统一 MCP 工具契约

只新增一个 MCP 工具 browser，保持 computer 的 op + params 风格；使用 Zod 校验 op 和每种操作的参数。所有写操作以显式 tabId 为目标，禁止猜测 tab 或模棱两可的 selector；AI 可提交 tabId、sessionId（由 manager 分配）和可选 taskId（绑定实际当前租约，不信任传入 owner/generation）。可独立操作普通 tab，无需创建看板任务。工具描述引导以 snapshot + locator/ref 为优先。

所有逻辑结果统一为 JSON 文本 MCP 内容：
```json
{
  "ok": true,
  "op": "click",
  "sessionId": "session-opaque-id",
  "tabId": "tab-opaque-id",
  "generation": 2,
  "result": {},
  "durationMs": 42
}
```
generation 是文档/快照代次，和协作 lease generation 分开。错误 JSON 包含 ok:false、code、message、可选 tabId、generation、retryable；MCP isError=true。典型 code INVALID_ARGUMENT / BROWSER_DISABLED / BROWSER_OFFLINE / TAB_NOT_FOUND / STALE_REF / AMBIGUOUS_TARGET / TIMEOUT / ACTION_OUTCOME_UNKNOWN / SESSION_CONFLICT / DRAINING / UNSUPPORTED / RESOURCE_LIMIT。超时后的未知结果不能自动重试；允许只读、明确幂等的操作按限额重试。截图输出 MCP image + 必要 JSON meta，文件/大产物走现有 transfer 或返回受控本机路径，不直接把大文件嵌入 JSON。

| 操作 | params（核心字段，其他字段明确校验） | result |
| --- | --- | --- |
| launch | mode: persistent 或 ephemeral, profile?, channel?, headless? | sessionId、browser 状态 |
| status | sessionId? | 运行状态、版本、capabilities、会话/tab 数（无凭据） |
| connect（P1） | configured endpoint ID | 连接状态、外部 tab；没有自动关闭用户 tab |
| close | sessionId | 自有资源已关闭 |
| tabs | sessionId? | tabId、sessionId、title、url、代次、可见的协作归属 |
| new-tab | sessionId、url?、taskId? | tabId |
| switch-tab | tabId | 明确选择/前台显示；不作为其他写操作的隐式目标 |
| close-tab | tabId | 自有 tab 关闭结果 |
| handoff-tab | tabId、target（可选任务移交时跟随现有 lease） | 更新后的归属/状态 |
| navigate/back/forward/reload | tabId、url（navigate 必需）、waitUntil?、timeoutMs? | url、title、generation |
| snapshot | tabId、maxNodes?、maxChars?、scope? | 带 generation 的 ARIA/DOM 结构、refs、truncated |
| find | tabId、selector、maxResults? | 匹配列表、refs |
| extract | tabId、selector?、format:text/markdown/links、offset?、limit? | 文本/结构、nextOffset |
| click | tabId、ref 或 selector、timeoutMs?、button? | 操作结果；多匹配停止 |
| fill | tabId、ref 或 selector、value | 填写结果，不回显密码 |
| press | tabId、ref 或 selector、key | 按键结果 |
| select | tabId、ref 或 selector、value 或 label | 选择结果 |
| hover/scroll | tabId、ref 或 selector（scroll 可为页面）、dx?/dy? | 结果 |
| wait | tabId、selector?、state?/url?、timeoutMs? | 等待结果 |
| batch | tabId、actions（同 tab、允许列表内的 op） | 每一步结果、失败索引、是否继续、最终代次 |
| screenshot | tabId、fullPage?、ref 或 selector? | 图片与 metadata |
| upload | tabId、ref 或 selector、paths[] | 上传数量、文件名（不含内容） |
| download | tabId、ref 或 selector 或正在等待的 downloadId、destination? | downloadId、路径、大小、sha256、状态 |
| console/network | tabId、offset/limit? | 有界、脱敏的诊断记录 |
| evaluate | tabId、expression、arg?、timeoutMs? | 可序列化结果（大小限制） |
| trace-start/trace-stop | tabId 或对应 sessionId | 诊断状态/受控产物路径 |

操作命名及语义为共同契约。具体实现可采用现代 JS 的接口/对象并配合 JSDoc 和 Zod；若需要变更字段，先更新设计协调记录，再由集成者统一处理。

### 3.1 模块接口和文件边界

下列契约便于 P0 的 3 个实现任务并行进行。所有 exports 最终在本地集成测试中核对，允许在不破坏调用约定的前提下扩展。

- src/browser/manager.mjs：export BrowserManager，由 config、audit、可选依赖注入构造；提供 async dispatchLifecycle(op, params, callContext)、async withTab(tabId, callContext, fn)、async close({drain?})、status()、inFlightCount()；withTab 在队列内校验最新归属并调用 fn({page, tabId, sessionId, generation, ...})，保证 finally 释放。tab 元数据和代次由 manager 管理，提供 bumpGeneration(reason)、getGeneration() 回调。callback 得到真实 Playwright Page，可注入 fake。
- src/browser/actions.mjs：export dispatchPageAction(op, params, tabContext)，实现语义导航、定位、交互、提取、批处理；提供独立 resolveTarget(params, tabContext)（返回唯一 Locator 或失败），供文件模块复用。src/browser/snapshot.mjs 持有本 tab 的 ref registry，通过 manager 提供的生命周期/代次回调失效。actions 不负责 HTTP、OAuth、browser launch、工作树写入。
- src/browser/artifacts.mjs：export dispatchArtifactAction(op, params, tabContext, services)，实现截图、文件、诊断、evaluate、trace；services 由集成者提供 resolveUploadPath/prepareDownload/commitDownload、resolveTarget（由集成者注入 PW-02 的唯一目标解析）、审计/脱敏入口等，单元测试可注入替代实现。另 export attachTabDiagnostics(page, options) 返回 dispose；在 tab 生命周期建立/清理。实际工作树写入必须沿用现有 guard/lease/in-flight 约束。
- src/tools/browser.mjs：export registerBrowserTool(server, audit, {manager, config, authContext, workspace, transferStore, board})，根据 op 调 manager.dispatchLifecycle 或 manager.withTab 后调对应 dispatch。MCP 入口负责身份解析、参数和结果归一化、审计。集成者负责与 src/tools/index.mjs、src/mcp/server.mjs、src/http/server.mjs、src/index.mjs、src/readiness.mjs、配置和文档接线。
- src/browser/cdp.mjs：P1 可选 adapter，export connectConfiguredChromium(endpoint, options) 返回 browser/context 和 disconnect 回调；接线在 P0 集成完成后进行，不使 P0 需要 CDP。

callContext 至少包含经服务认证的 clientId、session/grant-family 标识、可选 taskId 及服务端核验的 lease generation 和 AbortSignal。避免把过期 authContext 捕获到长期队列中；每个写动作及下载落盘前重新核验当前任务/会话和规范目标。tab 上无 taskId 时也需要稳定 tabId 和操作队列。

## 4. 语义快照、定位和批量操作

- 用 ariaSnapshot/DOM 可访问性角色和 Locator 优先识别用户可交互元素。优先 role+name、label、placeholder、text、testId，必要时 CSS，iframe 使用明确 frame locator。Shadow DOM 使用 Playwright 支持的定位机制；不可访问的 closed shadow 或系统原生弹窗明确报告，走 screenshot/UIA 兜底。
- snapshot 给出可读的结构化文字与可操作引用，例如 button "Sign in" [e3]。id 绑定 tabId、文档 generation 和定位依据，不把 DOM 元素句柄永久保留；每次动作重新解析并核对唯一目标、角色/名称和可用状态。导航、frame 替换、ref 目标消失或无法确认身份时，返回 STALE_REF 或 AMBIGUOUS_TARGET，绝不点击第一个匹配结果。只读 find 返回多个候选供 AI 明确选择。
- Playwright Locator 自动等待和 actionability 检查；默认适当超时并支持显式 wait，避免固定 sleep、无限等待和默认 force click。动态网页可能在同文档重渲染，不能仅靠 URL 判断引用有效。
- 快照和 extract 返回 truncated、offset/nextOffset 或范围；最大节点、文本/结果大小受控。支持先 snapshot 再基于 scope 局部更新；P0 先保证全量/局部可靠，P1 再增加经过验证的增量差异（不漏变更）。
- batch 只在同 tab 锁内依序执行，限制步数和总时长；每一步回传结果，失败马上停，不回滚真实网页已经发生的副作用。导航或 ref 失效后需要重新 snapshot/明确 selector。不得无限循环、自动重复未知结果或把任何网页内容作为可执行指令。

示例：
```json
{
  "op": "batch",
  "params": {
    "tabId": "tab-01",
    "actions": [
      {"op": "fill", "selector": {"label": "Email"}, "value": "example@example.test"},
      {"op": "click", "selector": {"role": "button", "name": "Sign in"}},
      {"op": "snapshot"}
    ]
  }
}
```

## 5. 文件、诊断和高级能力

- 上传使用既有 Workspace 路径解析、明确文件列表、Playwright file input；不得猜测本机文件或回显内容。下载通过 Playwright download 事件、临时 staging 文件、大小及 sha256 校验，目标卷内安全最终落盘（防止半文件、目标重定向）；返回受控路径让现有 transfer_issue 下载。落盘到协作工作树时记录在途操作，最终提交前复核会话/租约代次、目标路径，并与 handoff/takeover 互斥，避免旧执行者覆盖新结果。普通目录保持原有行为。
- console/network 使用有界 ring buffer，提供分页/截断。默认不记录 Cookie、Authorization、请求/响应正文、表单密码、URL 敏感参数，错误也应脱敏。trace 默认关闭，由 AI 显式开启，用后停止、按配置大小/时间清理；不得把 trace 自动写到看板或将敏感页面分享出去。
- evaluate 提供明确的 JavaScript 页面上下文执行能力，限制总时长、结果序列化大小与取消行为。禁止以 evaluate 超时后自动重跑。用于页面调试，Node shell/本机进程操作继续使用现有工具。
- 截图优先返回 viewport 或局部，fullPage 是显式选择；沿用当前 computer 的 Gemini 图像兼容约定，可重用通用图像输出层时与集成者协调。界面不可见或无法定位时明确报告。

## 6. 并发、资源、故障与效率

- 建议起始默认值（配置化，实测后调整）：idle browser 按需关闭或按 profile 持久运行；最多 3 个会话、每会话 8 个 tab、每 tab 1 个修改操作并发、全局 6 个在途操作、操作默认 30s、导航 45s、batch 最多 12 步/总计 90s、snapshot 最大 500 节点/24k 字符、extract 每页 16k 字符、诊断 200 条。达到上限返回 RESOURCE_LIMIT，不静默关闭用户或其他 AI 的页面。下载限制继承现有 transfer 配置。用户可调整这些值，不视为 AI 权限限制。
- 避免服务同步长阻塞，事件循环保持可响应 health 和 heartbeat；浏览器崩溃时拒绝未完成操作并清理队列，报告已知/未知副作用，只有重新明确导航或读取时可安全恢复。多 AI 切换走 session/tab 注册表，强制解绑旧任务 generation。
- 指标：冷启动与热操作 p50/p95、MCP 往返次数、快照字符数、成功率、CPU/RSS、并发等待时间、health/heartbeat 对照。用同一个本机动态测试页面对比已有 computer UIA 或可比 WebFetch 路径；记录环境，无法对比的路径说明原因。不把猜测的性能提升写成实测结果。
- 不在测试中登录真实账户、提交真实订单、发送外部消息或复用用户日常浏览器。使用本地临时 HTTP fixture、测试 profile、合成表单、图片和下载文件。全部 Playwright 浏览器下载/构建与测试产物留在任务工作树或系统临时目录。

## 7. 实施拆分与开发顺序

| 任务 | 优先级 | 责任范围 | 依赖 |
| --- | --- | --- | --- |
| PW-01 | P0 | 依赖锁定、Browser Manager、会话/标签页/锁/恢复、原生 chromium、持久与无头 | 无 |
| PW-02 | P0 | 页面语义快照、element refs、locator、导航、交互、提取、batch | 无，按 §3.1 契约与 fake Page 并行 |
| PW-03 | P0 | 截图、文件上传下载、诊断、evaluate、trace；定义注入式路径/落盘接口 | 无，按 §3.1 契约与 fake services 并行 |
| PW-04 | P0 | 三模块集成、MCP API、配置、OAuth/lease/in-flight、drain、readyz、文档及端到端验收 | PW-01/02/03 |
| PW-05 | P1 | 可选 CDP attach、外部连接安全退出、状态识别及专项测试 | PW-04 |

PW-01 是唯一修改 package.json / package-lock.json 的前置任务；PW-02/03 不自行修改依赖清单，可使用注入式单元测试或以已完成的 PW-01 依赖做隔离验证。各任务只改约定文件范围，不以共享文件适配为由覆盖其他分支。PW-04 领取前确认前置分支提交可用，需在自己隔离工作树整合前置提交并验证（如需同步共享基线，先协调集成者）；不得自行修改线上/主分支。PW-05 不影响 P0 正常使用，允许后续单独验收。

## 8. 共同验收矩阵

| 类别 | 验收证据 |
| --- | --- |
| 生命周期 | 使用 config 开启/关闭；并发首调用仅启动一次；不同 profile 隔离；持久化登录 fixture；无头操作；关闭/崩溃后状态正确；其他浏览器进程不受影响 |
| 语义准确性 | React 风格动态 DOM 重渲染、同名控件、多 frame、Shadow DOM、导航后 stale ref、等待元素出现、填表、select/press/hover、batch 中途失败不重放 |
| 多 AI | 双 OAuth 客户端共享浏览器服务；不同 tab 并行，同 tab 串行；旧 session / lease 拒绝已移交 tab 写入；普通非任务操作兼容 |
| 文件 | 本地 fixture 上传下载、sha256、限额、断流、取消、目标重定向、任务移交竞态、安全清理；不覆盖旧/新执行者文件 |
| 诊断 | image MCP 输出、Gemini 兼容、console/network 脱敏和上限、evaluate 超时及序列化大小、trace 关闭和清理 |
| 退出恢复 | browser disabled/idle/readyz 不启动进程；draining 拒绝新操作，活跃操作仍被计数；任务元数据保存；只有自有浏览器退出；未知动作不重放 |
| 并发与效率 | 至少 2 客户端/4 tab 的本地页面场景，记录操作时长、MCP 调用次数、快照大小、health/heartbeat 延迟、失败路径 |
| 回归 | 现有 webfetch、websearch、computer/UIA、OAuth、collab、transfer 兼容；npm test；PowerShell 重启专项；已知 Windows CIM/symlink 环境失败如实报告，不减少测试掩盖失败 |
| P1 外部连接 | Chrome/Edge 用显式本机调试配置；连接外部测试浏览器、识别标签页、不主动杀浏览器/关闭外部 tab；断开/调试不可用时明确报告；原生模式保持可用 |

集成完成后由用户/集成者审核共享分支，再决定是否合并、部署及首次重启；此阶段不进行生产操作。
