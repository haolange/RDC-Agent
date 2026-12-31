# 权限与安全边界

> 产品不变量以 `ARCHITECTURE.md` 为准。失败分类见 [`failure-model.md`](failure-model.md)。本文描述 **Permission / Electron Sandbox / IPC / Browser Bridge / Secret / MCP trust / Shell** 稳定边界。

## Permission Mode

Composer 暴露：`Default`、`Auto-review`、`Full access`、`Custom`。主进程 `AgentPermissionPolicy` 为权威，结合 profile 天花板、permission mode、workspace root、tool metadata、`CompiledPolicy`。可读根、可写根、允许/拒绝命令前缀只在 Custom 生效，在 Settings 的 Custom 规则中编辑；保存等待主进程确认，不乐观生效。

- `Default`：例行 workspace 只读和观察级 `gpu` 可直接执行。持有回放控制或原生执行能力的 `gpu` 实例每次调用均需人工批准。外部文件、由模型指定目标的网络请求和受限变更按策略询问用户；网络请求的审批卡按网站批准，批准后本会话访问同一网站不再询问（仅内存，重启后重新询问）。没有打开项目时不存在 workspace，普通 shell 和外部文件读取需审批。
- `Auto-review`：宿主按本轮 `gpu` 实例的最高权限等级与有效策略裁决，操作名和参数不送权限模型评判。普通 shell 命令、Python 与由模型指定目标的网络请求（`web_fetch`）需要自动审核时，独立的权限模型看完整动作评估实际影响；网络请求只看网址带出了什么、去往哪里（凭据、源码、文件内容、长串编码或内网地址即拒绝），某个名称是否公开、页面是否相关不是权限问题，判决只有放行或拒绝。其它需要人工确认的动作询问用户。shell 与 Python 的审核无法判断时弹一次绑定本次调用的人工批准卡。子执行发起的人工审批卡显示脱敏后的实际参数。
- `Full access`：显式信任本地文件与命令；仍受 primitive 硬约束（二进制/`.rdc`、realpath、灾难 shell、SSRF）。capture、Git 元数据、规范 Knowledge 与应用自有文件在任何挡位都不是写入目标；写入受保护的配置或凭据路径在 Full access 下仍需用户确认。
- `Custom`：在 Default 的审批规则之外，使用已确认的可读根、可写根和命令前缀；由模型指定目标的网络请求仍按网站审批。
- 目标固定的公共检索（`web_search`）在任何挡位直接执行：它只把一句查询发给工具内置的搜索服务，发出的内容是模型服务每次请求都已收到的上下文的一部分。

工具按 observe / record / mutate / execute 分类（`src/shared/constants/toolAccess.ts`）；`read-only` = observe + record，`workspace-write` 再加 mutate，`full` 再加 execute；未知工具与 MCP 按 execute；Full access 权限模式不能抬高 profile 天花板；原生执行和回放控制均要求 `full`，观察可在更低天花板下运行。

天花板只会收紧，不会被继承或覆盖放宽：

- **子代理**：子代理以 `min(委派回合冻结的天花板, 目标 profile 天花板)` 运行；同步、后台执行都在委派时取父回合 `EffectiveRuntimePlan.accessCeiling` 并随执行携带，缺少冻结计划的委派以 `SUBAGENT_PARENT_PLAN_REQUIRED` 拒绝。
- **项目 profile**：覆盖 user/builtin 同 id profile 时不得超过被覆盖者的天花板；项目新增的 profile 上限为 `workspace-write`。声明超出上限时按上限运行并给出 `AGENT_PROJECT_CEILING_NARROWED` 诊断。

工具在定义处声明效果（`AgentTool.effects`：读路径参数、写路径参数、glob 前缀参数、是否联网），`AgentPermissionPolicy` 只读这些声明，不按工具名推断。写路径在任何挡位先经 `fileOperationBoundary`（工程内目标经 realpath 且拒绝 symlink）；只读目标拒绝，受保护目标需审批。

应用自有文件对任何文件工具与 GPU 写入都只读，Full access 也不例外，因为写它们等于伪造历史或替自己扩权：

- 凭据目录：`<userData>/secrets/**` 与 `~/.gpu-agent/secrets/**`。
- 用户设置：`~/.gpu-agent/config.json`，只经 Settings 写入。
- 应用根下的 `*-trust.json`：只由授予信任的人写入。
- `<userData>/state/**`（审计日志、会话记录、trace 等）；唯一例外是 `sessions/**/artifacts/**`，那是工具产出运行制品的位置。

这条边界约束的是声明了路径效果的工具。普通 shell 和 Python 按宿主进程权限执行，命令内部的重定向或子进程写盘没有应用级路径隔离。各模式在派发这类动作之前实施各自的权限检查。

读取另有一条任何挡位都生效的硬边界：`<appStateRoot>/crash` 下的 minidump（进程内存快照，可能含解密后的 provider 密钥）与凭据目录（`<userData>/secrets`、`~/.gpu-agent/secrets`）不经任何 agent 文件工具读取、复制、移动、搜索或列出（`assertFileReadBoundary` / `fileReadProtection`，`FILE_READ_PROTECTED`）。比较用 realpath 拼写，路径中的符号链接另由 `safeResolvePath` 拒绝，目录遍历不跟随链接。Shell 不在这条边界内：Full access 下的命令仍能读取这些文件，这是同一系统性局限。未声明效果的工具按访问类别：observe / record 自动，mutate / execute 需审批。

Browser QA 代答 `conversation:answerPlanReview`、`conversation:answerToolApproval`、`conversation:answerUserInput` 属于 high-impact，只在 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 时放行。桌面 IPC 不受该环境变量限制。

### 在途权限切换

挡位 mode 是主进程确认的全局授权事实，覆盖所有活动会话及前后台子 Agent。Settings 成功持久化后同步发布新的 mode/revision，再确认切换成功；同值不递增，保存失败不生效。读取/写入根、命令规则、工具目录、Profile/Skill 交集、CompiledPolicy、预算、Provider 路由及 GPU 身份仍在 prepareTurn 冻结。切到 Custom 使用本轮冻结规则，规则修改在新轮生效。

每个工具在审批、前置 Hook、项目锁及全局不安全锁等待后同步复核版本、消费许可并记录准入；这段提交不得包含 await 或可重入扩展。模型生成、scheduler 派发或排队不等于准入。锁内发现旧许可须先释放资源，再按最新版本重授权；不能持锁等待人工或模型审核。一次调用只保留一次预算和前置 Hook，不因重授权重复执行。并行工具逐调用准入，子 Agent 调度本身不持资源锁，子工具自行检查最新挡位和自身冻结限制。

切挡取消旧 pending 审批/审核，记录 cancelled 和 PERMISSION_MODE_CHANGED；原工具调用身份不变，每次新请求使用唯一审批身份。旧回答和迟到审核不能执行。已批准的历史事件保持不变，但未消费的旧版本许可失效；用户拒绝、审核拒绝和失败保持终态，不因切挡复活。审批与切挡竞争以主进程先合法结算的结果为准。同一 revision 内只有一次有效审核；非切挡原因的失败不自动重试、改人工或提权，已发生审核用量照实记录。

已准入操作继续，包括 tool.execute 内部后续 await、长命令和后台进程。切挡不自动终止，也不撤销已有副作用；Stop/task_stop、会话删除及退出继续走 cancel/join 和进程退出回执。计划批准、ask_user、Knowledge/Memory 专门确认和安全 IPC token 不随挡位自动代答。Full access 不能突破硬拒绝、policy/user floor、Capsule/Profile/Skill、预算或 owning lease。

模型每次实际 Provider 请求前读取主进程权限事实；静态 PromptPlan 不保存易过时的当前挡位，模型流不中断。挡位作为 `<runtime_permission>` 请求尾部告诉模型：每个 run 的首个请求一次，切挡后追加一次，不改写系统提示（见 `docs/contracts/runtime-kernel.md`）。动态上下文不授权工具，最终执行准入仍为权威。

Work Process 必须展示真实 `Requested approval` / `Approved` / `Denied` / `Auto-reviewed`，不得把策略暂停伪装成普通失败 shell。

Temporary 外部路径许可仅绑定当前 `ToolExecutionContext.temporaryAllowedPathRoots`。

当前 session 的 `{sessionPath}/attachments` 与 `{sessionPath}/session-artifacts` 作为 scoped readable root 注入 `AgentPermissionPolicy.sessionReadRoots`（`ToolExecutorFactory.sessionReadRootsFor`）。仅声明读效果且不写的工具（`read_file` / `read_image` / `glob` / `grep`）自动可读；写工具、`code_interpreter` 与跨 session 目录不继承。依据：附件是用户亲手附加的显式意图，产物是本会话自己写下的成果；`.rdc`、可执行文件与 SVG 不得进入附件目录。委派子执行只得到附件根，读所属会话的产物仍只经冻结授权。

`read_file` 的显式 `mode: audit` 沿用该工具的冻结可用性与读取权限；`path` 和 `compareWith.path` 分别提取并审批，第一路径在工程内不自动授权第二路径。执行层对两者分别 realpath/根边界校验，且校验各自预期hash；不由模型脚本直接读磁盘，不增加新工具身份或向受限reviewer授予 `read_file`。审计只返回有界字节信息和整文件比较结果，不授予编辑前置读取资格。capture拒绝、8MiB输入上限和取消合同见 runtime-kernel。

canonical knowledge 读根：`EffectiveRuntimePlan` 在 `prepareTurn` 冻结 `knowledgeReadRoots = [realpath(~/.gpu-agent/knowledge), realpath(<projectRoot>/.gpu-agent/knowledge)]`（仅存在且为真实目录；根自身 symlink/junction → 排除 + 诊断）。只有工具 allowlist 含 Knowledge 工具（或为空、即不收窄）的回合才冻结这些根；Mission 等不持有 Knowledge 工具的 profile 得到空列表，检索交 researcher。

- `AgentPermissionPolicy` **仅**对 spec 声明 `knowledgeRoots: 'read-access'` 的工具（内置为 `read_file` / `read_image` / `glob` / `grep`）把它们并入免审批读根。
- `write` / `edit` / `delete` / `shell` / `code_interpreter` 在策略层与执行层双重拒绝。
- `tool_script` 的 `ToolAccess` 是 `record`，自身不审批：脚本里的每次调用按被调工具在当前模式下单独准入与审批，拒绝在脚本内表现为该调用的异常。可调范围见 runtime-kernel 契约「工具脚本」。
- sibling 越界（如 `~/.gpu-agent/memory`、`~/.gpu-agent/agents`）拒。
- 写入 Knowledge 仍只经 `knowledge_*` + human review。
- 见 `ARCHITECTURE.md` 裁决 G。

### 权限特征来自工具 spec

权限层不按工具名分支，只读被评估工具自己声明的 `AgentTool.spec`（特征表见 runtime-kernel 契约「工具行为」），与执行器同一来源：

| spec 特征 | 权限层的用法 |
|---|---|
| `shellCommand` | 该参数的命令文本先过灾难硬拒绝与文件工具绕行检查（任何模式都先于权限求值），再按自定义拒绝/允许前缀、风险分析、工作区外路径与例行命令集分级；内置只有 `shell` 声明 |
| `hostCode` | 任意宿主代码。`code_interpreter` 声明 Python 代码参数，进入模型审核时只发送实际代码及相关宿主上下文 |
| `effects.network` | 请求离开本机。`url` 指出决定目标的参数：有它时 Auto-review 每次独立审核实际网址，重复请求和同站不同路径均不复用网站批准，Default 与 Custom 下按网站询问用户，批准记入本会话（`src/main/agent-runtime/permissions/NetworkHostGrants.ts`）；没有它的工具只访问自身固定的公共服务，直接执行 |
| `access` | `agentToolAccess` 读取本轮实例声明的最高等级，静态工具沿用工具表。`gpu` 的所有调用共用一个审批基线。 |
| `capture` | `live` 与 `recovers` 标记需要控制器复核的现场访问和恢复，`discovery` 限定目录视图。生命周期控制另由宿主检查 owning General、`full` 天花板、授权范围和控制器状态。 |
| `knowledgeRoots: 'read-access'` | 冻结的 Knowledge 读根并入本次调用的免审批读根 |

`gpu` 的审批基线由本轮实例决定。下表假设没有更严格的策略或宿主约束。

| 实例等级 | Default / Custom | Auto-review | Full access |
|---|---|---|---|
| `observe` | 放行 | 放行 | 放行 |
| `mutate`、`execute` | 逐次人工批准 | 宿主规则裁决 | 放行 |

同一实例查询目录、执行离线诊断或操作现场时都遵循这一基线。执行前，`src/main/gpu-tool/gpuToolPreflight.ts` 校验请求形状、目录、适用的租约和输出路径。宿主可以拒绝违规请求，或针对受保护路径、已有文件覆盖要求额外授权。签名回执、可逆性、资源串行、取消、隔离和恢复条件始终生效。宿主对已授权变更进行必要清理时自行恢复，不等待模型再次申请批准。

## Electron Sandbox

- BrowserWindow：`sandbox: true`。
- Preload：只经 `contextBridge` 暴露 `gpuIpc`（`invoke` / `subscribe`，逐次核对通道在 canonical manifest 内）与 `gpuDesktop.getPathForFile`；类型化的 `ElectronAPI` 在 renderer 内由 `createRendererApi` 构造。
- Permission request：deny-by-default。
- 导航：窗口只加载应用入口（开发服务器按 origin，打包按精确入口文件）；其它链接、重定向与拖入窗口的本地页面一律拒绝，不附加 webview。
- IPC：每次 invoke 先核对发送方文档是应用入口，否则 `IPC_SENDER_REJECTED`；Browser QA 桥独立认证后直接调用已登记的处理器。处理器失败统一以错误结果返回（code、params、分类、脱敏后的技术文本），见 `failure-model.md`「错误契约」。
- 外部链接：账号与登录页只经 https 打开（`EXTERNAL_URL_REJECTED`）。
- **出网**：主进程取公网内容只有一个入口 `src/main/runtime/net/publicEgress.ts` 的 `fetchPublic`，`web_fetch`、`web_search`、`web:fetchImage` 与 favicon 都经它。每一跳（含重定向）先校验协议与主机，再解析 DNS 并把连接 pin 到已校验的地址；任一解析地址落在非公网段就拒绝，请求不发出；不带 cookie，接收阶段即限制字节数。非公网判定是一张表（`publicAddress.ts`）：
  - IPv4：`0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.88.99/24`、`192.168/16`、`198.18/15`、`198.51.100/24`、`203.0.113/24`、`224/4`、`240/4`。
  - IPv6：只有 `2000::/3` 是公网，其中再排除 `2001:db8::/32` 与 `3fff::/20`；`::ffff:0:0/96`、`::/96`、`64:ff9b::/96`、`2002::/16` 按内嵌的 IPv4 地址判定。
  - 例外：域名解析结果是落在 `198.18/15` 的 IPv4 地址时放行。Clash、Surge 等代理的 fake-ip 模式把所有域名解析到这一段再代为连接；URL 里直接写这一段的地址、或解析结果以 IPv6 形式内嵌它，仍然拒绝。
  - Provider、OAuth 与 MCP 的 HTTP 端点由用户配置，可以是本机服务，不经这条公网通道。
- **Shell routine**：只有静态简单命令（无引号、变量、子 shell、重定向）且每个参数都留在工作区内时，才按 routine 自动放行。工作区外的绝对路径、盘符根或盘符相对路径（`D:`、`D:/`）、UNC（`//host/share`）、`~`、`..`、PowerShell provider 驱动器（`Env:`、`HKLM:` 等）逐个 token 判定，任何一个出界就改为审批；命令里另外出现工作区路径不能抵消。
- CSP（生产）：`script-src 'self'`（**无** `unsafe-inline`）；`style-src 'self'`（**无** `unsafe-inline`）；`style-src-attr 'none'`；`img-src 'self' data: blob:` 不放行远程主机，回答里的远程图片由主进程 `web:fetchImage` 代取（仅 https 公网地址、≤5MB、按内容嗅探、不带 cookie）。
  - `web:fetchImage` 先过 active-session 门；`intent: 'auto'` 只放行在本会话非模型来源（用户消息、`web_fetch` / `web_search` / knowledge 工具结果）里出现过的 URL，其余 URL 不发请求、渲染为占位，用户点击后以 `intent: 'click'` 代取，取之前先写 `network` 审计记录（主机与 URL 指纹，写失败即不取）；`connect-src 'self'`；`media-src 'self' blob:` 只播放 `conversation:resolveMedia` 解析出的会话产物、附件与项目内视频；`conversation:readDocument` 只读当前会话项目内的 UTF-8 文本文档，不出项目根。
  - 动态样式经 constructable stylesheet（`useDynStyle`）注入，禁止依赖 inline style attributes。
  - 开发态 CSP（放行 Vite 开发服务器与 `unsafe-eval`）只在未打包的源码运行且 `NODE_ENV=development` 时使用；打包版无论环境变量如何都用生产 CSP（`src/main/runtime/developmentRun.ts`）。

## IPC Schema（Zod）

**全量** IPC handler 经 `parseIpcArgs`（含 settings / terminal / workflow / memory / conversation / project / capture / shell / gpu-runtime / trace / web 等）。

- 非法 payload fail-closed。
- `approvalToken` 单次消费（`IpcApprovalTokenService`）。
- 契约测试：`IpcPayloadGuard.test.ts`。
- Renderer 读取 Investigation 正文的唯一通道是 IPC `investigation:read({ sessionId, artifactId, expectedHash })`：分类 `read`；active project/session owner gate；内部打开一份快照（`InvestigationArtifactService.snapshot`）读取该记录；只返回既有 max-bytes 内完整 record，超限 fail-closed；报告另带 `resolvedReport`，报告、Experiment、Evidence 与 EvidencePack 另带主进程派生的 `figures`；不接受 URI / 绝对路径 / generic artifact。
- 聊天界面经 IPC `investigation:readSurface({ sessionId, link })` 读取：分类 `read`；同一 owner gate；`link` 只接受 `session://surfaces/<16 hex>.json#sha256:<64 hex>`；主进程核对字节 hash 后重新解析绑定，不接受其他 URI。
- 见 `ARCHITECTURE.md` 裁决 B / E。
- 产品级 Browser QA 的现场证据见 [`docs/product/acceptance-ledger.md`](../product/acceptance-ledger.md)。

## Browser Bridge（QA-only / debug-only）
- /qa is a QA bootstrap surface: the launcher logs a one-time qaBootstrap, which is consumed before minting the bridge cookie. It isolates browser origins; it is not authentication against a malicious local process.

- **定位**：Debug / QA 验收辅助面；**不进 release 包默认运行路径**。仅 `pnpm run start:agent-browser`（或 launcher `--mode browser|browser-dev`）在 `GPU_AGENT_BROWSER_QA=1` 时启动；桌面 `desktop` / 发布 exe **不得**默认打开 Bridge。
- 同产品 API、异传输：桌面 `preload → IPC` 与 Browser QA `BrowserAppBridge → HTTP/SSE` 共用 `src/shared/renderer-api` 的唯一 `ElectronAPI` 工厂、channel manifest 与 main handler registry；不是第二套 UI 或第二套能力面。
- Authoritative entry uses the complete http://127.0.0.1:<port>/qa?qaBootstrap=... URL printed by the launcher. It consumes a one-time bootstrap, mints an HttpOnly `gpuBridgeToken-<port>` cookie (`SameSite=Strict`, and `Secure` for HTTPS), and redirects to clean `/app` on the same bridge origin. In `browser-dev`, Vite is reverse-proxied through the bridge (including HMR WebSocket). The bridge accepts no bearer credentials from URL queries.
- **鉴权**（`requireBridgeAuth`）：programmatic clients may use an explicit Bearer header（允许无 Origin）。Browser navigation 与同源 fetch 使用当前端口对应的 HttpOnly Cookie。事件流固定为 `POST /events`。Cookie 认证的 `/invoke`、`/events`、`/api/*` 要求 `Origin` 精确等于 bridge origin。缺少或无效凭证返回 **401 JSON**（`Content-Type: application/json`）。
- Channel capability（`src/shared/renderer-api/channels.ts` 的 `RENDERER_INVOKE_CHANNEL_TABLE` + `pnpm run check:browser-capability`）：通道表每行同时声明 invoke channel 名与 capability，`RendererInvokeChannel` 由表派生，每个 invoke channel 恰好一类 — `read`/`mutation` 默认允许；`high-impact` 需 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1`；`desktop-only`（window chrome、打印 PDF、窗口截图等桌面窗口能力）永拒。
  - 未知 channel 运行时 fail-closed。
  - `dialog:*` / `app:copyText` / `app:openPath` 属 mutation（Browser QA 加项目/选文件需要）。
  - `app:readClipboardText` 属 `read`，只在可编辑右键菜单判定粘贴 disabled 时读取一次。
- Cookie 认证的 `/invoke`、`/events`、`/api/*` 要求 `Origin` 精确等于 bridge origin。`browser-dev` 反代 Vite 时剥离 `cookie` / `authorization` / `proxy-authorization` / `x-gpu-*`。
- 精确 Origin allowlist（仅 bridge origin）；仅 canonical renderer channel 且存在已注册 handler 时可调用。未知 channel、内部 channel、未注册 handler 与不存在的明文 `settings:getProviderSecret` → 403。
- **完整产品面 parity**：Settings、Models Override、Runtime Log、Memory、Command、Tool Approval、MCP 状态、Hook/MCP trust/revoke/test 等 preload 已公开能力在 Browser 中走同一 main-owned Zod、PermissionPolicy、单次 approval token、MCP trust 与 `safeStorage` 边界；Browser 不保留拒绝桩或专用禁用 UI。完整矩阵见 [`docs/architecture/browser-qa-surface.md`](../architecture/browser-qa-surface.md)。
- Browser QA / Browser-dev 默认使用经过路径校验的 disposable `os.tmpdir()/gpu-agent/qa-*` userData，并在退出时清理；显式 `GPU_AGENT_USER_DATA` 或 `GPU_AGENT_USE_CANONICAL_USERDATA=1` 才使用 canonical userData。`instance.lock` 冲突 fail-closed，禁止静默切换到空配置。
- Smoke：`pnpm run smoke:agent-browser`（假定 bridge 已起或脚本拉起；**不**并入默认 release pack）。
- 实现：`src/main/browserAppBridge/bridgeSecurity.ts`、`BrowserAppBridgeServer.ts`；测试：`bridgeSecurity.test.ts`、`BrowserAppBridgeServer.contract.test.ts`。

## Secret Isolation

- `safeStorage` 不可用 → fail-closed（不得明文落盘）。Linux 上没有系统钥匙环时的 `basic_text` 后端（以及尚未选定的 `unknown`）视为不可用，见 [`../architecture/host-platform.md`](../architecture/host-platform.md)。
- 对外查询仅 `{ hasSecret, maskedPreview? }`；不得返回明文。
- 损坏的凭据文件每次读都报 `STORAGE_CORRUPT`（不读成空，凭据不会被静默丢弃）；文件以 0600 原子写入，Windows 另加 ACL。
- Credential 仅进入主进程 opaque lease，不进 manifest / Route / RequestPlan / IPC / Trace。
- 落盘与可见投影统一走 `src/main/runtime/secretRedaction.ts`：凭据类字段名（api key、authorization、password、secret、private key、cookie、各类 `*_token` 与 `token`）整值替换；文本中识别 Bearer、`sk-`/`sk-ant-`/`xai-`/Slack `xox?-`、GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_`、npm `npm_`、Hugging Face `hf_`、GitLab `glpat-`、AWS `AKIA`/`ASIA`、Google `AIza`、JWT 与 PEM 私钥块，以及凭据名后的赋值：带引号的 JSON 键值（含字符串里再编码的 JSON）、大写的 `*_TOKEN` 变量、AWS secret access key、连接串的 `Pwd=` 与 `curl -u 用户:密码`。工作过程里任何工具的 `argsPreview` 都经 `redactedArgumentsPreview`，主回合与子代理不分两条路径。

## 主进程确认与审计

- **主进程确认**：知识写入/提升/导入、记忆写入/删除、计划写入/导出、hook / MCP / 项目 Agent 的 trust，都由主进程原生对话框确认（`src/main/window/mainConfirmation.ts`，默认按钮为取消）；renderer 请求本身不构成批准，没有聚焦窗口时一律不确认。唯一例外是未打包 Browser QA 显式 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 且无窗口，自动确认并写运行日志；判定只在 `src/main/runtime/browserQaRun.ts` 的 `isBrowserQaFullAccessRun`，打包构建（`app.isPackaged`）不论环境变量如何都不自动确认。项目输入删除确认（`src/main/ipc/projectInputLifecycleHandlers.ts`）使用同一判定。取消 trust 返回未变化的状态。
- **审计日志**：`<userData>/state/audit.jsonl` 只追加、不改写、不裁剪，每行带 `at` 与 `origin`（`desktop` / `browser-qa` / `runtime`）。参数只记指纹不记内容。记录内容：
  - 每次 high-impact IPC 调用：执行前一条 `outcome: requested`，执行后一条 `ok` 或 `error`（带错误码）。
  - 每个工具决定记录工具名、调用 id、参数 sha256、风险和批准来源。`gpu` 另在 `operation` 记录原生操作、目录查询或 action，保留具体调用的审计归属。
  - 用户拒绝某次调用后，Agent 收到审批卡上同一条理由，可据此判明被拒的具体动作。
  - 权限设置的前后值。
- **先记录后生效（fail-closed）**：决定记录写入失败时抛 `AUDIT_WRITE_FAILED`，它描述的动作不发生——IPC handler 不执行，工具不执行，用户的批准不生效（审批保持待答），自动审查按拒绝结算，权限设置不写盘。IPC 的结果记录写在动作之后，此时动作已经发生，写失败只报 stderr，不把成功的调用改报为失败。

## GPU Context Lease

- 仅 per-session lease：`setGpuRuntimeContextForSession` / `getGpuContextLease` / `assertGpuContextLeaseOwnership`。
- **禁止** GPU global mirror、`legacyGlobalMirror`、`getGpuRuntimeContext` 全局 API。
- 工具读上下文前必须校验 lease 所有权；空 `sessionId` fail-closed（不写任何全局镜像）。
- UI 无 session 摘要可经 `getMostRecentGpuContextLease`；工具路径仍须显式 `sessionId` + ownership assert。
- **Delegated lease**。`domainExtensions.gpu.requiresLease=true` 表示申请借用。父回合须有可用 lease，子 Agent 须显式声明 `gpu` 且通过工具、Skill 和策略交集。宿主按父子有效天花板收窄能力，经 `grantDelegatedLease` 授予生命周期绑定的 lease。同一 parent 同时只允许一条 live delegated lease。
  - child 结束后须携带实际停止证明调用 `revokeDelegatedLease`；缺证明或存在 quarantine 时隔离 parent lease。
  - child lease 不可再转授。
  - child 经本轮 `gpu` 实例使用冻结的委派绑定。签名回执归根会话的回放实例（根会话 + parent lease 版本），父子准入与撤销共用同一组回执。capture 生命周期仍归 owning General。
  - 离线 child 不装配 `gpu`，`runtime_context` 不返回 GPU 载荷。普通 `shell` 权限不授予租约。
  - 禁止并发 GPU 双 owner。
  - Mission 只规划，现场观察委派给 Executor。只读实例禁止干预、实验绑定和持久化输出，拒绝受保护路径，临时输出位置由宿主选定。观察后恢复并核验入口事件。
  - 获批执行回合的 General 保留目录、离线诊断及获准的生命周期控制。现场查询、预览和操作由 Executor 执行。普通 General 按本轮绑定和实际授权装配。

## Hook Trust

- Hook trust fingerprint = parsed definition + 所有 resolved 脚本/参数文件 bytes + canonical realpath + scope/provenance + PATH 解析后的 executable identity。任一变化 → `needsRetrust`。
- builtin 默认信任且内容变化必须随仓库发布，其指纹只是 `builtin:<sourceHash>`，不哈希它启动的运行时（即应用自身的 Electron 可执行文件）；user/project 必须显式 trust。
- 12 canonical events 保持单一 `HookEngine` 路径。见 `ARCHITECTURE.md` 裁决 K。
- 信任记录存于 `hook-trust.json`，与 MCP、Agent 信任共用 `TrustStore`（`{ records }`，不带格式版本），匹配只认 `trustFingerprint`；损坏或其他格式写下的文件作为无效 hook 文件上报，重新 trust 后覆盖。

## Project Agent Trust

- 随项目到来（clone、pull、解压）的 `.gpu-agent/agents/*.agent.md` 在信任前不加载，同 id 的 user/builtin profile 照常生效；Settings → 智能体的诊断给出 `AGENT_PROJECT_UNTRUSTED`，用户查看完整文件后信任。
- 信任绑定 `realpath(projectRoot) + agentId + 文件 bytes`（`agent-trust.json`）；在 Settings 之外改动文件即失效。用户通过 Settings 保存、导入或写入的项目 profile 按写入的 bytes 自动信任；删除时撤销。
- `settings:trustProjectAgent` 只接受主进程当前快照里确有该诊断的文件，并核对用户查看时的 `sourceHash`；文件在查看后变化 → `AGENT_OVERRIDE_CHANGED`。

## MCP Trust

- Project MCP 与 user 同 ID 时，不可覆盖 user 的 `command` / `args` / `url` / `env`。
- Project MCP trust fingerprint 与 hook 同构：descriptor + 声明文件 realpath + PATH 解析后的 executable identity + 参数所指文件的 bytes（相对参数按项目真实路径解析）。任一变化 → `needsRetrust`；`assertConnectAllowed` 在连接时重新计算，不信任设置快照。记录存于 `mcp-trust.json`，形状不符读作无信任。
- MCP 连接池按 `realpath(projectRoot) + projectId + descriptorHash` 分组；失败缓存指数退避（retryable→permanent）；orphan process quarantine 至 supervised.exit。Transport 仅 `stdio` / `streamable-http`；`sse` → `MCP_TRANSPORT_UNSUPPORTED`。
- Settings 提供显式 trust 面板；Browser 与 Desktop 均通过相同 `gpu-runtime:trustMcp` handler 和主进程 trust 校验。信任对话框列出定义文件、连接方式、完整命令与参数、连接地址和传入的环境变量名（不显示变量值），用户看到的就是将要运行的东西。
- **路径归属**：`gpu-runtime:*` 收到的 `projectRoot` 必须是已登记的项目根，否则以 `PROJECT_ROOT_UNKNOWN` 拒绝，主进程不在任意目录下读取、建脚手架或授予信任。需要文件路径的写出与导入由主进程自己弹对话框取得：`knowledge:export`、`investigation:exportDeveloperReport` 与 `investigation:exportVisualReportPdf` 弹保存对话框，`gpu-runtime:import` 弹打开对话框（按资源类型过滤扩展名），renderer 只提出请求，不提供路径；取消时返回 `null`。

## Shell 分析

- Agent 命令工具 id 是 `shell`；解释器由 `ShellResolver` 解析（Settings 本机覆盖 → pwsh 7 → Windows PowerShell 5.1；POSIX `$SHELL`∈zsh/bash/sh/dash → zsh → bash → sh）。fish/csh/nu 等 fail-closed。全失败 `SHELL_UNAVAILABLE`。
- 灾难命令由 `shellHardDeny` 单独维护；文件/GPU 路由硬拒绝是独立规则，两者都先于权限模式求值。
  - PowerShell 先统一 splitter（含 `&`）、折叠反引号、静态别名展开与最短唯一参数 bind，再匹配 `Remove-Item -Recurse -Force` 根路径（含 `$env:SystemDrive` / `\\?\C:\` / UNC 根 / hive 根）、`iwr|iex`（右端含 `bash`/`sh`/`pwsh`/`cmd`）、`-EncodedCommand`、嵌套 `powershell -Command` / `&` 调用运算符、launcher `-ExecutionPolicy Bypass`。
  - cmd 覆盖 `rd /s /q`、`del /s /q`、`diskpart`、`shutdown /s`、`format`。
  - POSIX 覆盖 `rm -rf /`、`dd if=`、`mkfs*`、`> /dev/sd|hd|nvme|xvd`、fork bomb、`chmod 777`；`sudo` 只在与这些灾难组合叠加时硬拒。
  - allow 与 deny 都用词边界匹配。
- GPU / 通用 shell 经 `ShellInvocationService`；exitCode：`code ?? (signal ? 128+n : 1)`。
- `ShellCommandRiskAnalyzer`：结构分析 + denied 词边界与路径前缀；最高分档为 `high`，只做审批路由，没有 `critical` 档位。
- **风险分类器不是安全边界**；真正边界是 PermissionPolicy + `shellHardDeny` + 原生身份/路径等执行检查与操作系统权限。Electron renderer sandbox 不隔离主进程派生的普通 shell；不得宣称存在命令级 OS sandbox。
- `shell` 只接受命令。通用命令分词器调用由 GPU 模块注册的 `src/main/gpu-tool/gpuCommandGuard.ts` 拦截绕行。
- `gpu` 单独校验冻结的 binding、catalog、lease、scope、effects、参数和路径。
  - `search` 和 `list` 使用本轮可见目录。观察视图可用 `describe` 了解其他冻结定义，执行资格保持不变。
  - 建立 shader replacement 须通过宿主的可逆干预检查。撤销须匹配当前租约、回放与实验中签名回执记载的未撤回替换。
  - 未知效果、身份覆盖、非法参数或越权直接拒绝。受保护路径、已有文件覆盖及显式 user floor 需要人工批准，即使是 Auto-review 或 Full access。
  - 原生输出默认只发布新文件。工具支持覆盖时，已有的显式普通文件目标逐文件批准，目录授权不包含子文件覆盖。只支持新建的目标在审批前发现重名就返回换名提示，执行时再核对。`session.observe` 使用新的 PNG 路径，`shader.edit_and_replace` 的可选 `output_dir` 由宿主独占创建。发布时遇到后来出现的同名文件或多格式输出冲突，保留原件。
  - 实际执行再次验证，保留串行、取消、恢复及签名证据合同。
- 普通 shell 的例行/允许前缀必须覆盖每个静态简单子命令；用户允许 `git status` 不授权后续 `git reset --hard`。
  - shell 里的 git 不属于例行命令：仓库配置可以指定 git 运行的程序。
  - 仓库脚本不因 typecheck/check 名称免审；动态展开、重定向、引用或无法确认的组合进入审核；灾难和文件/GPU 旁路硬拒绝优先。
  - 专用 Git 工具以命令行配置覆盖 fsmonitor、hooks、外部 diff 与 sshCommand，仓库本地配置声明可执行程序（fsmonitor、hooksPath、textconv、filter、include 等）时拒绝执行；shell 不增加 Git 权限。
- project 内普通 write_file/edit_file 可按 low risk 自动批准；执行层仍要求 realpath、无链接写入、文本大小及覆盖前同 session 成功读取。capture 输入、Git 元数据与 canonical knowledge 不作为通用写入目标；Agent/Skill/Hook/Policy/MCP/Memory、secret 与环境配置需要明确审核，不获得通用自动编辑许可。

### 自动审查

用户批准调查目标、方法和交接。General 依原始请求、现场证据和实际工具选择下一项检查。宿主在实际调用时校验工具权限与现场条件，独立 Verifier 核对调查证据。

| 关口 | 回答的问题 | 依据 |
|---|---|---|
| 计划批准（人） | 是否按这份计划开始调查 | 用户请求、计划正文、执行合同（交付项与独立核验）与声明式交接 |
| 原生准入（宿主） | 具体回放动作是否合规、范围是否受控 | 冻结操作合同、归属、路径与宿主回执 |
| 网页读取审核（Auto-review） | 目标是否为公网，网址是否夹带受保护内容 | 仅实际 URL |
| 宿主命令审核（Auto-review） | 此次 shell 命令或 Python 的宿主影响是否符合用户意图 | 实际命令或代码、明确用户消息与宿主上下文 |
| 独立审查员 | 证据是否支撑结论 | 原始证据，含图像 |

**决定链**（`src/main/agent-runtime/permissions/PermissionAdmission.ts`）使用当前权限模式和策略下限：

1. 本回合同一动作（工具名与参数 sha256）此前被拒且事实未变，或曾被人工拒绝：按规则拒绝，不再送审。
2. 任何宿主硬检查失败都按规则拒绝，指出失败项。显式 user floor 和宿主敏感路径仍需要单次人工批准。
3. `gpu` 的 Auto-review 仅由宿主规则决定。每次执行复核当前绑定和权限版本，必要的宿主条件在取得资源锁后再次核对。
4. 指定目标的网页读取、任意宿主命令或代码在需要自动审核时送模型；其余没有规则许可的动作需要人工批准。

检查项由 `src/shared/constants/admissionChecks.ts` 定义。`agent` 表示 Agent 可补齐事实，`host-or-user` 表示需要宿主或用户提供条件。工具结果保留拒绝来源、失败项和补救方式。宿主准入或执行前复核拒绝使用 `TOOL_PERMISSION_DENIED`，要先满足现场条件；自动审查拒绝使用 `AUTO_REVIEW_DENIED`，按实际决定给出可行出口。

| 检查项 | 含义 | 补救方 |
|---|---|---|
| `authorized` | 所申请的操作有相应许可 | host-or-user |
| `target-matches` | 选择的 capture 在已确认的输入范围内 | host-or-user |
| `effects-bounded` | 宿主命令的文件、进程或网络影响在授权范围内 | host-or-user |
| `identity-current` | 现场身份有效、独占 owning 回放 | host-or-user |
| `baseline-recorded` | 基线有效 | agent |
| `source-bound` | 修改绑定所替换的源 | agent |
| `rollback-available` | 冻结目录可以回滚 | host-or-user |
| `prior-reverted` | 同一回放的前一次干预已撤销 | agent |

**领域适配器**由 GPU 模块在启动时注册（`src/main/gpu-tool/gpuAdmission.ts`），领域词汇只出现在适配器里：

- 回放生命周期：
  - `capture_select` 和 `capture_compare` 要求目标在计划的 `captureScope` 内。回到本回合的签名入口只依赖所属现场和工具策略。
  - owning General 的 `full` 天花板及控制器的 `readiness()` 同时生效。lease 被隔离时只可 `capture_recover`，由实际进程身份与 `classifyRecovery` 决定能否重建。
  - `capture_restore` 沿用实例审批基线。宿主实测位置与签名入口一致才确认恢复。其他执行者及未持有回放控制器的操作按规则拒绝。
- 可逆干预（如 shader 替换）：
  - 执行回合独占当前 lease。本实验在同一回放上有已签名的基线测量，操作声明的源 hash 绑定到实际源，冻结目录中的撤销能力覆盖干预效果。
  - 宿主核对同一回放上所有仍生效的干预。换实验名或换次序都须先撤销上一项。撤销操作仅匹配本会话在当前回放持有的实际替换。撤销后，下一次干预适用相同规则。
  - 结案核对同一组回执。有活动替换时继续恢复。有可核验的撤销故障时，`partial` 或 `blocked` 记录恢复状态和用户仍需处理的事项。
  - 用户原话中的只读、次数或指定对象，由执行 Agent 在交接与续跑时结合工具回执遵守。计划估算用于安排检查。宿主继续执行工具策略、回放与文件边界及既有资源预算。

**模型审核**（`src/main/agent-runtime/permissions/PermissionReviewRuntime.ts`）是一次独立、无工具的请求，经 `src/main/agent-runtime/prompt/VerdictRequest.ts` 发出。

- 主子 Agent 均按工具声明的 `effects.network.url` 提取目标。宿主先拒绝无效地址、非 HTTP(S) 协议、嵌入身份信息和可识别的凭据。网页审核只传 `{ url }`，省略用户消息、委派、工作区与其他参数。允许要求 `risk: null`，拒绝须给出 `destination` 或 `payload` 风险和原因，统一记为 `effects-bounded`。非法或无法判断的判决阻止执行，不转人工。放行后仍逐跳执行公网检查。
- 判断实际命令或 Python 的文件、网络与进程影响是否有用户授权、是否受控。影响依赖未见的脚本内容或 shell 未冻结的工作目录时，可判为无法决定。
- 只对命令自带的数据做计算并打印结果、不读写文件、不联网、不启动其他程序的命令影响有界，服务于用户请求时即在意图之内；向网络主机发送数据的命令须有用户消息明确要求这次传输，与数据内容无关。
- 命令与 Python 的判决是严格封闭的 `{ verdict: allow | deny | undecidable, failedChecks, reason }`。`allow` 不列检查项，其它结论至少列一项，模型只可使用 `authorized` 和 `effects-bounded`。理由写给用户，说明具体动作和限制。

**宿主命令与 Python 无法判断**：判决为 `undecidable` 时弹一张人工批准卡，说明审核无法确认的检查项，绑定本次调用、单次有效。人工拒绝即终局，同一动作在本回合不再送审，也不再弹卡。任何情形都不切换到 Full access，也不改动权限模式。审计分两阶段：自动审查记录 `verdict: undecidable`，人工决定记录 `escalatedFrom: auto-review`。

**审核模型与路由**：模型取 Settings → 模型服务「模型分工」里的「自动审查模型」（`agentModels.review`），逐字段回落到默认模型，见 [`../product/agent-manifest-models.md`](../product/agent-manifest-models.md)。模型选择随回合固定，规则未能决定且需要模型时才加载目录、解析并冻结 RequestPlan 与推理合同（`src/main/agent-runtime/orchestration/ReviewRoutes.ts`，与收尾复核共用路由与凭据租用）；每次审核按该路由的 provider 单独租用凭据并在请求结束后释放，与回合同一 provider 时复用回合凭据。路由不可用或凭据租用失败以 `PERMISSION_REVIEW_ROUTE_UNAVAILABLE` 拒绝，从不回落到回合模型。

**输入与缓存**：宿主命令与 Python 的规则与当前会话分支中有明确来源的真实用户消息构成稳定前缀，包含已送达的插话，随后是实际命令或 Python 和已知的工作区边界。计划交接、报表或生成界面组装的请求、模型文本、原生结果及调查材料不进入审核。子执行（含多级委派）送审时带根会话的同一组用户消息判断意图，并标明动作来自替用户请求工作的子 Agent；委派任务文本、父级的批准、允许规则与网站授权不随委派传递。用户文案脱敏，待执行源码含凭据时发送前拒绝。审核使用独立缓存亲和（`<session>#permission-review`）。

每个待审批调用最多一次模型审核，30 秒上限；输入最多 32768 估算 tokens，并服从审核路由的更紧输入预算及扣除 1024 输出预留后的窗口；输出最多 1024 tokens。超限、缺路由、服务失败、非法响应、超时、取消或过期 generation 均拒绝并保留原因；不重试、不静默 fallback、不自动重启 Turn。明确的 user policy floor 仍人工审批，deny 仍不可覆写。

请求尝试及实测 token 计入同 session/child 的既有 RequestSnapshot 用量；待审批工具在审核前已预留原预算，审核后重查原期限，不重置 Task、消费或批准历史。审核记录及工具结果均传递实际 rule/model/error/cancel 原因；模型批准只属于当前精确调用，不能授权后续命令或绕过执行验证。

审批事件与会话投影的可选 `reviewMethod`（rule／model）、`verdict`、`failedChecks` 与 `escalatedFrom` 只由主进程标记；`errorCode` 只来自宿主确认的审核故障，理由中的代码文字不构成宿主故障，缺字段时不补造来源。界面区分规则检查、独立审核、审核未完成与转交人工；对本调用的拒绝或审核异常说明操作未执行，审批通过后的工具失败仍保留实际错因。模型思考强度与操作风险分别标注。

## Policy 编译

**`shell` 与 `gpu` 分别配置。** 限制 `shell` 的规则只约束命令；要限制回放工具，在 `deniedTools` 或 `approvalFloorByTool` 中单独声明 `gpu`。GPU Tool 操作名（如 `shader_debug.start`）、目录查询和回放生命周期动作不能作为策略键：它们匹配不到任何工具，读盘时错误点名来源文件，设置页拒绝保存。历史记录保留原名，不重放旧权限。

`.policy.yml` 损坏或非法 → `POLICY_INVALID` fail-closed。Project policy 只能收紧，不能放宽。Policy 优先级为 `built-in hard deny > user/project policy floor > Full access > tool metadata`；数值预算必须是非负整数，`0` 明确表示禁止任何对应执行（例如 `maxTurns: 0`、`maxWallTimeMs: 0` 返回 typed error），且该 floor 即使在 Full access 下仍生效。

Decision lattice 为 `allow < auto_review < ask_user < deny`。`approvalFloorByTool` 是该格上的下界：`user` 永远至少 `ask_user`，**不得**被 Permission Mode（含 Auto-review）降回 `auto_review`；`auto_review` 永远至少 `auto_review`。Mode 只影响 baseline，floor 与 baseline 取更严者。
- Runtime budget limits are frozen in the turn plan and enforced by one shared budget: `maxTurns`、`maxToolCalls`、`maxSubagents`、`maxChildDepth`、`maxWallTimeMs`；disabled policy files are filtered before merge. 根执行深度为 0；全部启用策略未声明 `maxChildDepth` 时默认 1，显式 0 禁止创建子代理，多个显式声明取最严格值。
  - prepareTurn 按实际深度与继承预算冻结可见工具；深度或可创建子代理的预算耗尽时，模型声明、工具搜索和执行入口都排除新建 `subagent`，不移除既有 Task 的合法管理能力。
  - 同步、后台、重试与恢复沿用原深度和预算，不重新计数。

## 相关测试入口

- `src/main/browserAppBridge/bridgeSecurity.test.ts`
- `src/shared/renderer-api/createRendererApi.test.ts`
- `src/main/settings/settings-core/SecretStorageService.test.ts`
- `src/main/runtime/secretRedaction.test.ts`、`src/main/runtime/AuditLog.test.ts`、`src/main/window/mainConfirmation.test.ts`
- `src/main/settings/agent-manifests/AgentRuntimeConfigService.test.ts`（MCP trust）
- `src/main/settings/agent-manifests/AgentManifestService.effectiveCommit.test.ts`（项目 Agent trust 与天花板收紧）
- `src/main/agent-runtime/orchestration/SubagentRunner.test.ts`（子代理天花板取交集）
- `src/main/ipc/validation/IpcPayloadGuard.test.ts`
- `src/main/gpu-tool/GpuRuntimeContextRegistry.test.ts`
- `src/main/agent-runtime/permissions/*`
- `src/main/testing/contracts/securityContract.test.ts`（矩阵入口）
- 门禁：`pnpm run check:legacy-residue`（禁止恢复 `legacyGlobalMirror` / `getGpuRuntimeContext`）


## 原生 GPU 执行证据

模型直接向 `gpu` 提交互斥的 `{ operation, args }`（没有参数时可省略 `args`）、`{ discovery }` 或 `{ action, ... }`。实验标识仅在具备执行能力的原生操作中开放。模型定义、搜索和执行使用同一份能力声明。

- 目录与参数知识不扩大工具权限。审批针对本轮工具实例，操作名与参数摘要保留在相关错误、审计与回执中。
- 原生执行要求 `full` 天花板、冻结配置、匹配当前项目和会话的有效 lease。普通 General 或持有执行委派的 Executor 按本轮操作范围调用。`capture_select`、`capture_compare`、`capture_restore` 和 `capture_recover` 只由有权控制回放的 General 调用。
- 模型不可传 capture/replay/context identity。
- 操作权限按冻结 catalog 的 scope、effects、前置条件、参数和路径声明校验，不按命名空间授权。
- 未知操作或影响 fail-closed；生命周期、remote、全局配置、窗口及销毁仍由应用专门入口管理。
- 回放生命周期按主进程定义的操作目标和效果确定性准入；当前权限模式、审批下限及执行时的归属检查仍然适用。
- Skill 仅提供知识，不能扩权。

执行回执仅由主进程在真实原生成功调用后签名，key 在 safeStorage；模型提交的 result JSON、普通 shell 输出或 artifact hash 本身不具备 provenance。签名校验与 SessionArtifactResolver 所有权/hash 同时成立才可引用。实验关闭和新完成必须满足五阶段真实调用与同 replacement 的回滚；每份回执都带 daemon／worker 进程身份。详见 docs/architecture/gpu-runtime.md。

Skill 权限只在 prepareTurn 对预载集合取交集；skill_read 只读方法。RenderDoc 方法技能没有局部执行工具白名单；profile/policy/lease 仍强制授权。Researcher 不持有 `knowledge_candidate_create` 与持久写入工具，调查记录只能写 `knowledge_proposal`；文件补证属于调用方独立步骤。

## Capture 回放与足迹

`project:inputs:reference` 仅从正式 UI 登记一个外部 GPU，Browser 为 high-impact，需要 QA full access；它不授权原件写入或父目录读取。外部引用的移除 token 绑定来源类型、路径、内容 hash 和文件身份，移除只解除登记并释放绑定。Project Scope、普通文件工具和删除原件的权限不随引用扩大。

捕获操作使用显式 SessionScope，main 校验 session/project 与已登记输入。图片导出路径由 main 创建；原生返回必须匹配该精确路径，再读取图片并清理临时目录。renderer 仅收到验证后的图片，不接受任意文件路径。历史 API 校验 session/project 和 SHA-256 标识，不能越权访问其他项目。

`capture:applyReplayEvent`、`capture:refreshFrame` 为 mutation；历史读取为 read，历史清除为 high-impact。Project GPU 删除使用一次性 approvalToken；它与仅清理足迹不是同一操作。手动操作必须通过 Agent 生命周期锁和 owning native context 队列。

## 计划文件操作

plan:* 以当前查看 session + planId/revision/URI/hash 定位持久历史 tool call，由主进程解析创建 Agent 和实际 owning session；不以当前 session 配置补历史身份。导出路径由主进程原生保存对话框选定，保存到项目的路径由主进程固定计算。单次 approvalToken 绑定 action、viewer/owner、计划身份、URI/hash 和规范化目标，确认后复验；不接受 renderer 更换目标，不沿链接写入。取消不签发 token，写盘原子提交并验证，失败保留原文件。

## 专用工具路由与读取前置

文件路由表独立于灾难 shellHardDeny 表，均在权限模式和自定义允许前缀之前求值；Full access 不能绕过。普通命令绕过可用的文件读写或搜索工具时返回 SHELL_FILE_TOOL_BYPASS。命令行绕行 GPU 一律返回 GPU_VIA_COMMAND_DENIED。覆盖已有文件的 write_file 必须先在同一 session 成功 read_file 同一 realpath，否则 READ_BEFORE_EDIT_REQUIRED；edit_file 不要求先读，`old_text` 必须精确且唯一地匹配，已证明调用方知道它替换的内容。已读状态跨 turn、仅内存持有，重启须重读；子 session 不继承。新建文件免先读。

Agent 只绑定同安装捆绑 Python（按宿主布局，见 docs/architecture/host-platform.md）的绝对路径与 cli/run_cli.py；旧 bat 和 PowerShell 转发返回 GPU_BAT_REJECTED，不迁移、不 fallback。旧配置仍可打开修正，但不能执行。


### 自动审查展示

自动审查以主进程 reviewer=auto_review 识别。宿主命令或 Python 审核无法判断时转交的人工批准带 `escalatedFrom`，Work Process 显示「自动审查无法判断 · 询问你」，Composer 展示审查员给出的具体理由和未确认的检查项。人工拒绝后，General 收到该理由和拒绝结果。原生人工批准卡显示具体 GPU 操作，真实人工请求逐次结算。审核来源由主进程标记。

## 会话 Remote 自动准备

设备选择是会话 renderdoc.connect 自动准备的明确入口，包含替换所选设备上目标 RenderDoc 辅助包的授权：必要时覆盖、降级、卸载重装及辅助包自身数据清除，无额外桌面修复确认。

- Tools 每次变更前核对设备、包和同安装 APK 身份；设备独占、未知归属、busy、Agent/恢复/原生进程锁与冻结 CLI/catalog 边界不变。
- 手机系统授权由用户完成。
- renderer 不能提交任意 adb 参数或绕过主进程准入。
- 已有 Capture 切换设备仍由主进程发出绑定 scope、generation 和目标的一次性关闭确认，取消或关闭撤销未使用 token。

安装回执缺失或矛盾时，Tools 在同一次连接预算内串行只读核验，只有设备安装结束且目标包身份确认后才继续启动与握手；无活动安装会话本身不证明安装成功。

- 预算耗尽仍未确认的安装不能通过取消、context 释放或更换目标清除。
- 用户统一“重试连接”复用同设备准备入口，经原冻结 CLI/catalog 和目标 APK 证据先执行只读 renderdoc.inspect_installation；pending/unknown 保留占用，clear 才进入 Tools 自动准备。
- 只读检查不安装、停止服务或放弃 PM session，不存在独立面向用户的核验操作或旧修复 token。
