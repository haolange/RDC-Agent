# GPU Runtime

GPU Runtime 是 GPU Agent 的资源解析、Prompt 构建与运行期可观测性边界。产品与工程决策以根目录 `ARCHITECTURE.md` 为 SSOT；本文描述对应的稳定实现契约。

## 原生 CLI 配置与输出边界

- GPU Tool CLI 安装位置、参数前缀、工作目录、环境与无进展等待是 User/Device 配置，Project 资源不能覆盖本机执行入口。
- 桌面调用原生 CLI 时，若 Settings `env` 未写 `GPU_TOOL_INTERMEDIATE_ROOT`，主进程注入用户资源根下的 `gpu-tool-intermediate`。
  - Settings 已写则原样使用。
  - CLI 可执行文件仍只来自 Settings，不探测安装包或源码树，不把 Tools 默认 `intermediate` 当作产品 fallback。
  - 关闭本会话 lease 必须先 `session.clear_context` / `context clear`，再对该 `gpu-<uuid>` 执行 `daemon stop`；clear 不代替 stop。
  - 限额以 Tools 的活占用为准。
  - 启动与退出只收割 App 中间根下已确认归属的 `gpu-*`，不扫安装目录 `intermediate`，不碰 `default` 或其他 context。

GPU Tool 的 canonical JSON 对原生非有限浮点值使用字符串 `"NaN"`、`"Infinity"`、`"-Infinity"`，保留其异常事实而不伪造 0；有限数值仍为 JSON number。主进程严格解析 JSON，缺失、非法输出和截断分别报错并隔离不确定的 replay/context。字符串标记不能当作有效数值参与因果或性能结论。

原生 controller 发生 fatal 错误后可能继续返回默认零值或空对象。Tool 在非生命周期操作实际访问 controller 时及结果发布前检查 `GetFatalErrorStatus`；语义参数校验仍先于原生访问，生命周期清理入口保留。`replay_fatal_error` 与无法核验健康的 `replay_health_unavailable` 都不是有效测量或恢复证明，主进程把它们与 `daemon_owner_unavailable` 同列为基础设施失败，纯读操作也隔离 owning lease，不发布成功证据。健康控制器的合法零值不受此规则影响；瞬时健康回执也不保证之后的连接或实验恢复。

`daemon_owner_unavailable` 属于 runtime 基础设施失败。主进程将有长度限制的单行 `reason` 和 `recovery_hint` 附到原生错误提示；可交付的 details 按下方原生失败合同提供，凭据和私有 owner 路径不对外暴露。没有可核验的无效果和恢复证明时，仍按未知结果规则隔离 owning lease。准备阶段清理未确认时保留首次 issue、错误码、恢复信息和原始 native error，附加清理诊断，并保留设备 reservation 与 owning context，直至清理得到确认。

管线 `sections` 的资格只覆盖实际请求并返回的字段。未采集 section 的模型默认空值不能降级已返回的 bindings，也不能据此声称已核验被省略的 shader 或输出状态；真实请求字段缺失仍保留对应降级原因。

管线 stage 拒绝与其他操作共用同一无效果证明判定；主进程不按错误 category 或错误码推断保全。它仍须核对 canonical 结果种类、冻结 owning lease 的版本、context、capture 和 replay 身份；缺失证明、取消或身份漂移仍隔离，失败不产生实验回执。

### 何时隔离 owning lease

隔离只用于回放状态真正不确定的情形。判定集中在 `src/main/gpu-tool/gpuQuarantineDecision.ts` 的 `gpuFailureQuarantines`，依据是调用所处的阶段和冻结目录声明的效果，不看错误 category。

- **不隔离**：
  - 纯读操作（效果只有 `artifact_write`）收到同一操作的 canonical 原生错误；
  - 只有位置类效果（`replay_position`、`replay_position_temporary`、`artifact_write`）的操作在原生阶段收到同一操作的 canonical 错误，且不带 GPU Tool 的还原声明：主进程重读现场，lease 归属、进程身份与替换集合不变，当前事件等于调用前（只读观察先切回入口事件并确认）。`session.observe` 与 `capture.set_frame` 改变的状态不在比对范围内，不适用；
  - 操作开始之前的位置预读收到 canonical 错误；
  - 调用被取消，GPU Tool 以未终止 worker 的回执结束，并且被取消的是预读或纯读；
  - 结果已证明回放状态之后，主进程自身的校验、回执或观测失败；
  - `tools` worker 执行的操作（`artifact.*` 与配置、日志、发现类 `system.*`，见 `src/main/gpu-tool/gpuWorkers.ts`）遇到自身 worker 卡住、丢失、无法启动，或取消回执指明终止的是 `tools`：该进程不加载 RenderDoc，不持有回放。
- **隔离**：
  - 进程类失败（`renderdoc` worker 卡住或丢失、daemon 丢失或不应答、取消），以及基础设施错误码 `daemon_owner_unavailable`、`replay_fatal_error`、`replay_health_unavailable`；
  - 会改变位置或 shader 的操作缺少结果或恢复证明；
  - 结果身份不符；
  - shader 替换成功，但主进程没能签成回执（这个替换无法经回执回滚）。
- `replay_position_temporary` 操作须证明回到原事件。结果带 `replay_state_restored` 与 `restored_event_id` 的，主进程核对声明并重读事件；`graph.*` 与 `shader.get_fingerprint` 不带声明，主进程重读事件、进程身份与替换集合，三者与调用前一致才接受。
- 保留 lease 的失败在 `mainValidation.basis` 写明依据：`pure-read`、`operation-not-run`、`result-proven` 或 `position-verified`。下文的无效果证明与恢复证明规则继续适用。
- 隔离之后由宿主自动恢复，见「回放隔离与恢复投影」。

## runtime_context 与宿主控制事实

`runtime_context` 在确认 owning lease 后，按同一 project/session（合法委托使用父 session）核对主进程已打开的 context、captureFileId 和 replaySessionId，并返回 `captureContentSha256`。

- 其来源是打开前后验证一致的实际 capture 文件字节哈希；不匹配、未打开或缺少验证哈希时返回 `null`，不采用 handle 的派生摘要或模型传入值。
- 打开时的原始响应不会作为实时事件或目标暴露；实时位置须另行查询。
- 它只暴露现有主进程身份事实，不授予 capture 生命周期操作权限，也不证明实验已经回滚。

Mission 使用 `plan_artifact.captureScope` 冻结调查中允许切换的已登记输入和设备。

- 正文提及抓帧不生成该合同。
- 普通 General 与 Mission 交接后的 General 共用回放恢复机制。仅使用已打开的回放时，在第一次触及现场前用 owning 租约和回合独占锁观察、签名入口事件、目标和替换集合。纯聊天和目录发现不会打开回放或采集基线。跨 capture 计划在执行前采集基线。
- 拥有者以相同 session、project、turn 和 full ceiling 读取 `captureRestoration` 的原始位置及回执 URI/hash。没有计划的回执按 turn 归属。选择其他输入需要冻结范围；当前输入的恢复只使用签名位置和已验证的现场身份。
- 空位置是已验证的空基线，不等于初始化失败；这份冻结基线不随 capture 切换更新，也不是当前现场。
- 离线子执行和其他 scope 不获得该基线。
- `turn_complete` 发现位置不一致时，持有回放的 `full` General 由宿主经同一控制器恢复并核验入口。这项必要清理独立于模型调用审批。若未能恢复，反馈保留签名基线、当次观察或具体失败，按阻塞出口处理。只有实际核验和终态签名才能闭合恢复。
- 普通 General 和 Mission 交接均在结案时核对当前回放的签名干预与撤销回执。仍有活动替换时先撤销。租约丢失、`gpu` 被禁或针对该替换的实际撤销失败时，部分交付应写明真实失败与剩余恢复操作。

同一响应的 `hostControls` 提供宿主的可复查控制事实。

- `artifactCapacity` 来自现有 SessionArtifactResolver quota ledger，包含磁盘用量、在途预留、实际单文件/图像/session/文件数上限及扣除在途预留后的当前余量；`measuredAt` 标明读取时间，`isReservation=false`。
- 它不是整批未来空间预留、物理磁盘剩余量或未来写入成功保证；每次写入仍走既有原子预留、限额和事务。
- 计划据此核算保守材料预算，实际失败时保留已发生效果并按恢复合同处理，不把一个 baseline 导出成功当后续容量证明。

`operationBudget` 只在执行上下文与当前 session/project/context/lease version 的冻结绑定一致、CLI 已启用时提供冻结的 `noProgressTimeoutMs`，不序列化 executable、argv、cwd 或环境。

- 它是每个 GPU 操作的无进展耐心（`rule: no-progress`、`scope: each-gpu-operation`），不是进程墙钟：持续报告进展的操作没有总时长，静默超过它的操作被判定卡住，worker 被停止，owning context 被隔离（`stuckOutcome`）。
- `wholeOperationDeadline=false`；主进程的前置核验和调用后 replay observation 可能另调用 CLI，排队、模型、存储和后续恢复须另计，不将这个数冒充整个实验的上界。
- 缺失、漂移和读取失败显式 unavailable，不补默认零值。
- 结果不确定依旧隔离 owning context；没有 close/error 回执不能认定子进程退出。

GPU Tool 的 daemon 按 backend 各有一个 worker：`renderdoc` 持有回放，`tools` 执行不加载厂商库的操作。本文与主进程里的“回放 worker”指 `renderdoc`；`context status` 的 `workers`、`worker_lifecycle` 的 `worker` 字段按名称读取，`tools` 的退出不解释也不否定回放的身份链。

真实进程连续性使用同一受控 CLI 的 `session.get_context.data.process_identity` 和每次 canonical 结果的 `meta.process_identity`。

- Tool 仅在实际 daemon child 中读取自身与父 daemon 的 OS 进程出生标识，分别返回 `pid + start_generation`；Windows 为进程创建 FILETIME，Linux 为 boot ID 与进程启动 tick。
- 父身份不符、读取失败或平台不支持时明确 unavailable，不用持久逻辑 ID、缓存或零值替代。
- 每个实验阶段须比较完整 daemon/worker 身份，PID 复用或任一世代变化使连续性失效；该字段进入既有主进程签名结果，不自动证明因果、恢复或设备呈现，不增加生命周期权限。
- `parseGpuNativeResult` 是所有结果的唯一解析处：成功结果若能确定所属 daemon context（期望值或结果自报的 `context_id`），其 `meta.process_identity` 记为该 context 最近一次完成工作的进程（`observedGpuProcessIdentity`；`tools` worker 的结果报告的是它自己，不记录）；获批 capture 控制器的 `lastVerified` 在恢复时取这个最新身份，而不是回合开始时的快照。生命周期回执里的 `processIdentity` 按 `GpuProcessIdentitySchema` 严格校验。
- 恢复判断只读 `gpu-tool context status`（`readGpuContextStatus`，经控制命令路径而非 `call`，严格校验 `gpu_tool.context.status` 信封）：它从不启动 daemon 或 worker，也不写状态。已删除的 `readGpuRecoverySnapshot` 用 `session.get_context` 观察隔离 lease，会拉起新 worker 并改变要核对的身份。

状态控制的实现语义随共享 CLI 方法分发，不能要求每次 capture 调查访问上游源码仓库。

- GPU Tool 的 shader 编辑、活动 patch 枚举和撤销共用 PatchEngine 的 session 活动集合；元数据是同一集合的投影，`shaderReplacement` / `patchStack` 不代表两个独立变更接口。
- 对照权威实现为上游 `gpu_tool/server_runtime.py` 的 `_list_replacement_payloads` / `_store_replacement_payload` 及 shader dispatch、`gpu_tool/core/patch_engine.py` 的 `list_patches`；这些位置用于工程核对，不是用户运行前提。
- 实际三状态枚举、冻结身份和五阶段签名仍必需。
- 数据写入控制只在完整冻结目录和有效权限确实没有该可达路径时限定为不适用；关键词空搜索、未知效果或查询失败不能证明无状态，也不能声明外部修改不存在。
- `gpu` 的 `{"discovery":{"kind":"list"}}` 从同一冻结定义有界分页，游标绑定目录指纹，提供完整静态准入汇总及同源 scope/effects/prerequisites 策略；参数、路径、身份、审批和运行期检查仍由既有执行路径完成。
- 目录汇总不授予权限，也不是 live 原生状态观察。
- 工具安装语义与方法合同冲突时保存实际反证，回到所属计划或工程修复，不放宽安全门。

## Prompt 与请求管线

```text
Scoped Runtime Resolution
  -> PromptPlanBuilder
  -> Context / Message Transformation
  -> RequestEnvelopeBuilder
  -> Provider Adapter
  -> Provider Wire Request
```

`PromptPlan` 的每个 segment 都保存 kind、scope、path、hash、precedence、content 与 token estimate。`RequestEnvelopeBuilder` 负责 provider-neutral 的完整合并；Provider Adapter 只映射 wire protocol。

每次 `llm_turn` 保存脱敏 `RequestEnvelopeSnapshot`，包含 effective instructions、messages、tools、resource provenance、provider/model/protocol、usage 与 redaction metadata。

- Credential、capture binary 和 provider protected payload 不落盘；protected payload 只保留 hash 与脱敏原因。
- 快照经 `RequestSnapshotStore` 落盘，另带 `composition`：本次未发送的延迟加载工具（名称、来源、定义字符数）与 `subagent` 可委派的 Agent。
- 快照按内容寻址存放，见下文「请求快照存储」。
- 渲染层不读取快照。上下文面板经 `workflow:getContextComposition` 取得逐项构成（主进程按会话所有权读取快照并即时组装，预览截断、图片只给尺寸），经 `workflow:getContextNodeText` 按页取单项全文；构成规则见 `docs/product/scoped-runtime-resources.md` 的 Context Usage 节。
- 快照是 provider-neutral 脱敏信封，不是 Work Process loop meta，也不是 Terminal runtime log。

### 请求快照存储

一次请求的历史消息在之后的每次请求里原样重发，整份落盘会让一个会话的快照总量随请求数平方增长。`RequestSnapshotStore` 因此把大块内容拆成按 sha256 命名的 part，每次请求只写新出现的 part 和一份 manifest：

- 每个 scope 目录 `<state>/llm-calls/<scope>/` 下有 `.blobs/<sha256>.json`：每条消息、segments、systemPrompt、tools、requestPlan 与 controls 各是一个 part，文件名是 part JSON 的 sha256。
- 每次请求写一份 `<turn>/NNN-<requestId>.json` manifest，内含上述 part 的引用和小字段（route、reasoning、cache、mailbox 投递、redactions、composition、序号与时间）；完成后另写 `NNN-<requestId>.completion.meta`。turn 目录的 `prompt-segments.meta` 只在 segments 变化时重写，`NNN-<requestId>.mailbox.meta` 每次照写，供下一次请求的 mailbox 投递读取。
- 脱敏逐条消息进行，结果按源消息对象记忆，redaction 路径相对于该消息、读回时补成 `messages[i]…`；同一轮各次请求重复传入的历史消息只脱敏、编码、求 hash 一次。
- part 直接写入，不经临时文件改名：本进程已写过的 part 跳过；文件已存在且大小相同的跳过，否则重写，撕裂的写入因此在下次出现同一内容时被修复。读回时校验 sha256，不符或缺失报 `STORAGE_CORRUPT`。
- 旧格式的整份快照不符合 manifest schema，读取报 `STORAGE_SCHEMA` 点名该文件，原件保留，不迁移。
- 上下文构成按 `(模型, part hash)` 缓存每条消息的计量结果（`src/main/agent-runtime/context/contextCompositionPieces.ts`），发送时的账本分类与上下文面板回读共用这份缓存，回读一次请求只需读取未命中的 part。
- 快照不会自动删除。删除会话时删除它的 scope；「设置 › 常规 › 诊断与存储 › 请求快照」显示总占用（`app:getRequestSnapshotUsage`），「清理」（`app:clearRequestSnapshots`）在有回合或后台执行运行时以 `REQUEST_SNAPSHOTS_BUSY` 拒绝，否则先把所有 scope 同步移入 `.cleared/` 再异步删除，同时清空各项内存缓存。

## 受控 API

`gpuRuntime` preload domain 提供：

- scoped resource overview / validate / upsert / delete / reveal
- Hook trust / revoke / test
- MCP trust / revoke

Memory 与 Knowledge 使用独立 scoped preload domain（`memory` / `knowledge`）。Renderer 不获得任意 tool execute、任意 shell、Secret 或 provider protected payload 接口。

## 原生 CLI、能力与执行回执

`GpuCliInvokerService` 和 session service 是软件固定对接边界。

- 安装验证读取同一 CLI 的版本与完整 catalog，校验 canonical envelope、catalog schema、内容指纹和软件必需操作的参数契约。
- 生命周期代码生成确定 argv，覆盖本地/远端打开、连接、context 查询、清理关闭、daemon 状态、完整事件索引与原子观察。
- 目录不从独立文件配置读取，机器调用统一 canonical JSON；不匹配时明确升级，不回退旧命令。
- 安装必须在 `version --json` 里报告自己提供的 catalog（`catalog.fingerprint` / `tool_count`，GPU Tool 1.1.3 起），该报告须与 `tools list` 实际提供的 catalog 一致，且须等于本构建随包的 `resources/agent-runtime/gpu-tool-catalog-identity.json`（由 `scripts/generate-gpu-tool-guides.mjs` 与 skill 指南一同生成）；未报告为 `GPU_UPGRADE_REQUIRED`，不一致为 `GPU_CATALOG_MISMATCH`，错误写明双方指纹。

Settings 持久化保留 executable、argsPrefix、cwd、env 和 `noProgressTimeoutMs`，用户通过安装根目录选择配置前三项。main 解析真实路径，检测只访问已配置目录和 Tools 默认安装目录；验证草稿时读取同安装版本/catalog，成功后走既有 Settings 保存。选择取消、验证失败不覆盖原值。高级面保留启用、无进展等待与 env。四个生命周期命令模板、模板变量、catalogPath 和 JSON 模式配置已移除。接口匹配根据软件所需契约判定，不把工具总数或包版本作为权限条件。

正式安装来源按发布资产 SHA-256、`RELEASE_MANIFEST.json` / `SBOM.json` 的版本与 `source_revision`、安装文件哈希逐层核对，再通过实际主进程的运行摘要、catalog 和安装验证入口确认同安装绑定。升级使用已验证的正式包，不向安装目录混拷开发源码或重写发行清单；包版本用于来源诊断，不能替代实际能力校验。历史发行记录保留其当时版本和验证边界。

GPU 操作不受固定时长约束，只受无进展预算约束（GPU Tool 公共契约的「执行预算、进度与取消」）。Settings `tooling.gpuCli.noProgressTimeoutMs`（默认 300000，范围 30000–3600000，界面以秒编辑）是 GPU 操作的无进展耐心：操作多久没有报告进展就判定卡住；持续报告进展的操作没有总时长。

- `prepareTurn` 把它冻结在 turn binding 中；`freezeGpuTurnBinding` 按冻结目录每个操作 `execution_budget` 的最小、最大值校验，超出为 `GPU_NO_PROGRESS_TIMEOUT_UNSUPPORTED`，错误写明可接受的秒数范围。
- 设置文件严格校验范围；保存越界值报 `IPC_VALIDATION_ERROR`，不钳制、不迁移。
- 不执行操作的控制命令（daemon start/stop/status、context clear/status、version、tools list、doctor）使用固定的 `GPU_CONTROL_TIMEOUT_MS`，覆盖 GPU Tool 30 秒 daemon 启动锁、就绪与确认停止；安装验证同样使用它，不借用用户的无进展耐心。CLI 的只读快捷查询（event、pipeline、resource、vfs、session preview）不能输出帧，以冻结的无进展耐心为进程墙。

`GpuCliInvokerService.executeCLI('call')` 是所有 GPU 操作的唯一入口，内置操作监视器 `GpuOperationWatcher`（调用方不变）：

- 追加 `--no-progress-ms <冻结值> --request-id gpu-agent-<uuid> --progress-stream`，进程不设墙钟：静默的原生工作由 GPU Tool 看门狗按冻结预算终止，以 `worker_stuck` 等规范错误返回。
- stderr 的 NDJSON 帧（heartbeat、progress、native_call）经 zod 严格解析后交给 `onProgress`；声称是帧却不合规或属于别的 request id 记为 `GPU_CLI_PROTOCOL`（结果未知），普通 stderr 文本原样保留。
- 首帧之前 CLI 在做控制工作（连接或启动 daemon），受 `GPU_CONTROL_TIMEOUT_MS` 约束；之后帧间隔超过 20 秒（`GPU_HEARTBEAT_GAP_MS`，daemon 每 2 秒心跳、CLI 自身 15 秒报 `daemon_unresponsive`）判为 `GPU_DAEMON_UNRESPONSIVE` 并终止 CLI，结果未知。
- 中止不直接杀 CLI：先 `daemon cancel --request-id`（控制期限 `GPU_CANCEL_TIMEOUT_MS` 30 秒），等回执，再给 exec CLI 至多 5 秒输出信封并退出，仍未退出才终止；回执（cancelled、completed、terminated、not_found 或不可用原因）随结果返回，`GpuCall` 在需要隔离时将其写入记录。
- 帧还驱动 Working 行的进度：`gpu` 把帧折叠成当前状态（每秒至多一次）作为工具的部分结果，`AgentEventBridge` 只把这种部分结果转成临时事件 `tool.progress`，经会话流送到渲染端，不进入持久化消息、委派轨迹或模型可见结果。
- `GpuNativeProtocol` 把进程级失败映射为各自的码并解析 details（`processFailure`）：`worker_stuck` → `GPU_OPERATION_STUCK`，`worker_lost` / `worker_request_failed` → `GPU_WORKER_LOST`，`worker_unavailable` → `GPU_WORKER_UNAVAILABLE`（未执行），`operation_cancelled` → `GPU_OPERATION_CANCELLED`，`daemon_lost` → `GPU_DAEMON_LOST`，`daemon_unresponsive` → `GPU_DAEMON_UNRESPONSIVE`；其余原生失败仍为 `GPU_NATIVE_FAILURE`。
- Remote 准备没有自己的时长参数，和其它操作一样只受请求的无进展预算约束（见下文 Remote 准备预算）。

### 按回合装配的 gpu

`prepareTurn` 冻结 CLI 配置、完整操作定义及其指纹、owning session/context/replay lease 身份。在途 Settings 变化不影响该轮。`src/main/gpu-tool/GpuToolCapabilities.ts` 根据有效权限上限、角色、委派与现场状态确定能力，`src/main/agent-runtime/orchestration/GpuTool.ts` 的 `createGpuTool` 据此声明唯一的 `gpu` 工具。模型定义、`tool_search`、本地参数校验与调用使用同一份能力。审批后仍校验权限修订与租约，切换或重建后重新装配。通用 `shell` 只接收命令和可选超时，不能借用 GPU 租约，也不能用命令绕过专用工具。

| 身份和条件 | 可以请求的能力 |
|---|---|
| Mission、未获 lease 的子执行、未声明该工具的 Profile | 不装配 `gpu`。Skill 只提供方法，`requiresLease` 只表达申请 |
| 受委派的 Executor | 父子上限取交集。低于 `full` 时为只读观察，`full` 时允许执行与实验。两种情况下都可读预览状态，都不掌管 Capture 生命周期 |
| 获批计划的 General | 保留离线诊断和获准的生命周期控制。持有获批 Capture 范围的 full General 在离线或隔离时也冻结目录、切换、回到入口和重建权限。目录只在成功打开或恢复并绑定健康 lease 后可查，隔离期间现场控制只放行 `capture_recover`。现场查询、预览和实验交给 Executor |
| 普通 General | 依上限和现场状态装配诊断、观察或执行。切换需要获批输入范围。隔离时只保留离线诊断和具备权限的受控恢复 |

每次调用只选一种请求。业务操作直接传 `{"operation":"pipeline.get_state","args":{"event_id":42,"detail":"summary","sections":["output_targets","depth_stencil"]}}`，需要签名时另传顶层 `experimentId`。目录查询传 `{"discovery":{"kind":"describe","operation":"texture.get_pixel_history"}}`。诊断或控制传 `{"action":"doctor"}`、`{"action":"capture_select","inputId":"…"}` 等当前实例声明的动作。模型无法选择执行模式、权限或借用身份。目录仅按需返回匹配项、单个契约或一页定义。

普通执行先校验当前身份、定义的 scope、effects、参数 schema、前置条件和路径。

- 未知操作（拒绝信息列出名称最接近的已知操作）、未知影响、模型给出与 lease 不一致的 session/context 身份、既非 owning General 也非其委派 lease 持有者、Mission 直接执行、越界路径均在执行前拒绝。
- replay 操作才注入 replay session_id；daemon context 始终由主进程指定。模型在 args 里写出的身份键（`session_id`、`capture_file_id`、`context_id`、`daemon_context`、`target_context_id`、`owner_session_id`）与 lease 的值相同则接受，不同则拒绝，信息写明键、给出的值与实际使用的值；没有可复述值的身份键（`owner_lease_id`、`runtime_owner`、`remote_id`）一律拒绝。
- 参数校验的拒绝信息点名缺失的键、列出允许的取值与可接受的形状（`oneOf` 各分支的必填与可选键），不只说“不合法”。
- 绑定过期（owning lease 已重建或被替换，而本轮冻结的 binding 还指向旧版本）时，拒绝信息说明运行时会在重建完成后自行重新准备 binding：等待后重复该调用；仍不可用时由 owning General 用 `gpu` 的 `capture_recover` 请求受控恢复。
- context 更新只允许用户字段，VFS 只允许当前会话的受限结构化路径。
- 生命周期、remote 控制、全局配置、桌面窗口、清理销毁由应用专门入口管理，目录和 Skill 不能自行授予权限。
- `gpu` 独立审批。realpath 路径边界、取消、串行 lease 和未知结果隔离继续生效。

`system.get_capabilities` 的 summary 与普通 Context 读取不恢复或探测 replay controller；full 通过既有恢复路径只核验当前选中 session，并在原生 replay 线程读取能力。

- `current_session_probe` 区分已核验、未探测与获取失败；持久 endpoint 登记、延迟加载或探测异常不能当作连接有效或后端不支持的证明。
- full 的数量是当前进程已加载对象数量。
- remote matrix 按当前 active event 观察事件绑定能力；Present 等无 shader 的事件返回 `not_currently_probed`，不能替代目标 draw 的 shader/disassembly 与 `edit_plan` 回执，也不能凭原始调试源码缺失断言所有可编辑输入不可用。
- 真正的后端不支持、目标事件操作失败与主进程执行拒绝继续分别按各自回执处理。

长反汇编由会话制品保存完整原文并给出 URI/hash；模型可见的有界主进程摘要同时保留已核对身份、目标事件、shader、格式及该次 `edit_plan` 的编辑/构建/替换能力与输入形式。

- 成功结果的 `available_targets` 来自原生目标枚举，`available_targets_status` 区分 complete（含合法空列表）、unavailable（查询失败）和 unsupported（原生接口缺失），异常原因单列；不能据空值猜测 GPU ISA 支持。
- 原生列表与 Tool 的 raw ASM fallback 分别解释，不把派生输入冒充原生 ISA。
- 字段缺失或超过摘要边界须标为未核验，摘要不能授予权限，也不能替代读取完整 ASM 或实验恢复回执。

raw SPIR-V 格式必须同时有匹配的构建编码与实际 opcode 行；注释头、诊断文字、目标名称或编码提示不能单独建立 raw ASM 或可替换性。原生外部视图返回的原文保留供核验，不据其非空就当作 GPU 指令；显式 raw target 与外部 raw fallback 同样校验指令内容。格式识别不替代编译器验证、原生执行或设备数值证据。

区域原生读值按已应用事件、subresource、rect、stride 与 as_type 解释。`get_region_values` 在采样转换后不超过 256 标量时直接返回完整嵌套 `values`；超限为 null／`omitted_limit`，不能据省略判断没有数据。完整 NPZ 与内联视图、总体及逐通道统计来自同一数组，shape／dtype／stride 明确。非有限值保持 canonical 字符串标记，解码分量不单独证明物理 alpha。读取区域数值或统计是取证能力，不自动成立 clipping、细节、首次错误或修复画质结论。

工具制品的 `owner` / `ownerScope=product-session` 表示产品对话归属；原生执行归属由 `gpuExecutionIdentity` 中的 `productSessionId`、`contextId`、`replaySessionId`、`captureFileId` 分别表达。共享 CLI 方法按同名字段核对当前上下文，不能把包装层产品 owner 与原生 replay ID 作相等比较；产品 owner 一致也不替代 replay 检查。分页或压缩摘要未带完整身份时须按 URI/hash 读取来源，保留未知与实际不匹配的区别；Checkpoint 保留字段名和已验证关系，不把不同身份压成单一 session ID。

原生 shader 调试的 `pc` 沿用 RenderDoc trace 的 `stepIndex`，不与 IR ID、`nextInstruction` 或源码行号混同。

- Tool 逐项消费 `ContinueDebug` 返回的批次，按 `ShaderVariableChange.before/after` 累积当前变量快照，包括变量离开作用域；不能把读取不存在的字段所得空列表当成实际无变量。
- 变量保留原生类型/数值视图与明确截断标识，调用栈只有原生函数名时，未知文件/行保持 null。
- 未实现的源码步进/断点由当前目录明确拒绝；释放失败不得清掉 handle 后报成功。
- Agent 仍按冻结目录、同身份和实际原生回执判断，未加载该候选的旧安装结果不证明新行为。

需要实验执行证据时，主进程在真实执行、身份及结果验证之后签发回执，绑定 session/project/turn/toolCall/experiment/context/lease/replay 身份（委派 lease 下 session 与 lease 记根会话的回放实例：根会话与 parent 版本，turn 与 toolCall 仍是 child 的）、操作定义指纹、参数指纹、结果 hash 和执行时间。签名 key 由 OS safeStorage 保管，不进 prompt/IPC/trace；先确认可签名再执行，落盘遵守 SessionArtifactResolver 配额和原子写入边界。普通发现不签执行回执；手写 JSON、普通 shell 回显或目录自称安全/已回滚都不构成可信证据。

shader replacement 返回一致的 `status=noop`（顶层与 replacement 的身份、事件一致，原始与应用源码 hash 相同，构建输入明确 unavailable）时，主进程交付原结果并明确标记未执行构建或替换，不签干预回执、不登记回滚资格。通过 owning lease 和现场观察核验后保留可用现场；no-op 不是未修改源码的编译对照，也不是实验干预或恢复证明。状态矛盾、身份变化、取消或观察失败仍按未知结果隔离。

实验验收解释受支持的测量、干预和回滚结果，测量必须包含真实有限数值或可验证图像；不接受空值、伪造零值或成功文案。baseline → intervention → variant → rollback → restored 必须属于同一实验、context 和 lease，顺序有效；测量方法、参数与采样条件一致；回滚对应真实 replacement 并确认已恢复。历史记录不自动取得当前执行证明。签名证明执行和结果，不自动证明因果、质量、噪声或优化收益。

Executor 按 `gpu-operations` 的指引自行判断是否需要查询冻结目录。已读的当前版手册或上下文足以确定本次调用契约且前置条件满足时可直接调用。操作选择不明时用 `search` 找候选，参数约束、`effects` 或所需的 `evidence_kind` 不明时用 `describe` 核对。现场状态由回放观察确认。主进程独立校验冻结契约、权限和执行条件，准入不依赖查询记录。

冻结目录搜索包含并返回 `evidence_kind`，支持按 measurement/intervention/rollback 发现候选，不建立第二份操作白名单。无证据能力的操作携带 experimentId 时照普通读取执行，不签任何阶段回执，结果的 `notes` 写明该 experimentId 已忽略、这次读数不计入该实验的回执。
回滚（`rollback`）需要 experimentId 与 `replacement_id` 指明被撤销的变更：宿主按该 replay 上尚未撤销的签名干预补全缺失的一项或两项——恰好一条符合时自动补全并在结果 `notes` 里说明，多条符合时拒绝并逐条列出 `experimentId` 与 `replacement_id`；补全之后仍照常核验该配对对应已签名的干预。
测量带 experimentId 且要签图像时，`output_path` 与 `file_format`（png、jpg、jpeg、exr、hdr）在原生调用之前校验，错误点名字段，而不是在导出完成后才发现无法签名。Experiment 使用每次结果返回的 `receipt.uri/expectedHash`，普通工具输出及其外层制品不能代替签名文件。方法资源要求干预前取得 baseline 签名，缺失阶段保持未证，不事后补签或自动追认旧实验。

图像实验固定事件、纹理和成像条件。基线、变体、恢复分别导出到新文件，回执按各自的实际图像内容签名，三张图可独立复核。

共享执行 Skill 经 Mission 声明续跑上的 requiredSkillIds 写入 session execution offer，并在 General prepareTurn 真正加载。该交接不为 General 预载操作手册。Executor 的 profile 自带 `gpu-operations`，专业手册随委派经 Capsule 或 Task 的 `requiredSkillIds` 交给它。Mission 在规划期可按需只读共享手册及对应专业手册和引用，核对操作参数与采证成本；读取不启动 CLI、不取得 lease、不改变冻结执行工具面。手册是操作知识，主进程执行规则是权限权威。生成参考及示例校验见 `pnpm run check:gpu-tool-guides`。

## 内嵌回放、观察与 Session ownership

项目输入支持 `project_resource` 与显式登记的 `external_reference`。

- 后者由 Capture 面板「引用外部抓帧（只读）」经 `project:inputs:reference` 登记单个绝对路径，不复制 GPU、不扫描父目录、不扩展 Project Scope。
- 登记保留 canonical 路径、文件身份与完整内容 hash；刷新、重启、打开前后与重绑定均复验，替换或内容变化须显式重新登记。
- 移除引用沿同一审批与绑定释放路径解除登记及项目内足迹，永不删除或修改外部原件；原件缺失也能移除引用。
- 原项目内输入的导入、删除与存储格式保持原语义，不批量迁移已有项目。

应用生命周期的唯一入口为 session-scoped `GpuSessionService`，每个 binding 持有 `GpuSessionRuntime`；binding、交互锁、代际校验、状态发布与每会话串行队列在 `GpuSessionBindings`，设备准备与取消在 `GpuDevicePreparation`。

- Open 对原文件计算完整 SHA-256，main 分配 UUID daemon context，先 `daemon start --owner-pid <App pid>` 再通过固定原生 argv 传递。
- 只接受匹配的 native identity，关闭失败保留原 owning context。
- Android 设备预留先于连接，另一 session 不能抢占。
- `ShutdownCoordinator` 在 `release_owned_runtimes` 完成 clear+stop 与归属收割后，才进入 `terminate_processes` 的 `ProcessSupervisor.joinAll`。
- 归属记录落在 `userData/state/owned-gpu-daemons.json`，不是全局 lease 镜像。
- 收割只停有归属记录的 daemon：中间目录里有 daemon 状态但没有归属记录的 context 可能属于另一实例（例如自带 userData 的 Browser QA），记为 `unconfirmed` 并写运行日志，不停止；归属记录读不出时一个都不动，报告失败，启动其余初始化照常进行。

切换 capture 时先关 replay 再关文件，两步都经原生观测确认后才释放 lease；任一步未确认就在仍持有的 lease 上 quarantine，现场进入受控恢复，不会出现文件仍开着而 lease 已释放的状态。

`session.get_replay_events` 返回完整事件列表；`session.observe` 在原生串行区内应用事件、解析目标并导出画面。默认 final_output 只使用 Present 资源证据，无法识别时不冒充最终输出。Remote 屏幕呈现使用同一远程连接的原生确认，按事件、纹理和新鲜序号报告 presented；缺少能力为 unsupported，窗口或呈现失败为 unavailable。Local 图片路径不能证明设备屏幕显示。

`executeGpuOperation` 与人工操作共享 context 队列；native 返回后，只有 catalog 声明改变回放位置或 shader replacement 的操作才观察并记录足迹，使用该 turn 的冻结 CLI。只读查询不触发额外 replay/export；测量操作是自包含的 awaited 调用，观察不会插入 sampling 内部。是否刷新由操作影响决定，不按工具名称特判。多条命令构成的 experiment 是证据生命周期，不是持续采样事务：有状态操作之间的观察会执行 replay/export，不承诺整个 experiment 零扰动。

`gpu` 的 `observeGpuOperation` 和 `executeGpuOperation` 共用 `src/main/gpu-tool/GpuOperationCall.ts` 的执行、身份核验与失败判定。带 `replay_position` 的操作做完后，主进程在同一 context 队列内用 `event.set_active` 切回调用前的事件并重读确认，再核对回放身份与替换集合；确认不了就隔离 lease，不把旧界面位置当作原生恢复证明。只读观察不记录界面观测：位置已回到原处。

`runtime_context.rdc.hostControls.replayIsolation` 是 Main 对当前受控 context 的点时排他证明，读取实际 owning lease、冻结身份和该 turn 持有的交互锁；委派 lease 读取授予它的 parent 回合在根会话持有的锁。非 owner、漂移、隔离、parent 在委派期间、同 context 重复 lease 或未持锁均返回 unavailable。

- 成功来源固定为 main-owned-lease-and-turn-lock，绑定 session/project/turn/context/leaseVersion/capture/replay，范围仅 gpu-agent-context。
- WorldState 不记录 Agent 自报的排他标记：S-GPU-01 的隔离由同一实验通过验签的五份阶段回执证明（同一 owning lease、进程与交互锁），只认 `recorded`／`rolled_back` 的实验（`experimentSatisfiesGpuIsolation`）。
- context 小结果沿既有制品路径保留 inline 正文和持久 URI/hash；不能据新的证明回填旧实验资格。

远程打开的传输阶段来自 `capture.open_file` 自己的进度帧：只有原生 transfer stage 才显示传输阶段，没有帧不推测进度，也不轮询 daemon status。足迹记录原生 `revision`、实际替换/恢复状态和显示参数。观察无法确认 EID 时保存无图片的失败事实；人工与 Agent 操作统一更新同一当前回放状态和图片，不再保留 Agent 专属图片镜像；实际 image EID 与 observation 元数据来自同一次原生观察。后台操作证据继续保存，不作为第二套回放 UI。

live PNG 由 main 持有、projection 只含 token/尺寸/EID，renderer 经授权 IPC 取字节；关闭或替换时删除 live 文件。每个 session 历史通过 ReplayHistoryStore 原子提交，图片 hash 去重；回看不执行 native call。输入删除关闭所有关联绑定，正常 close 保留历史。

完整项目输入扫描先提交已确认的 `ProjectRecord.inputs`，并经 `project:inputsChanged` 广播，再执行原生回放释放和足迹 reconciliation。

- 清理状态独立保存在 `ProjectRecord.replayCleanupPending`（请求时间、相关 capture 内容 hash、最近失败原因）；清理成功后移除此记录。
- 清理失败不会回填旧输入，也不会把已不存在的最后一个 GPU 重新投影为可操作文件。
- 重启或手动刷新基于新的完整扫描重试待清理工作；未完成扫描、目录离线或访问失败不更新输入列表、不启动缺失清理。
- 后台错误通过 `project:inputsError` 进入现有全局通知，不能挤入原 Capture 空态。

GPU 接口只维护当前操作契约；包发布号仅用于安装诊断，不设 major-version 权限门槛。接入必须校验真实 catalog 指纹、参数、能力和 JSON 格式，手册引用当前生成定义，不绑定 V1/V2。

## Android 连接与归属

设备发现只报告 ADB 可见性；当前活动会话选择 Android 即分配 owning context、冻结同安装 CLI/catalog 并预留设备，调用 Tools 完成准备、连接与 Ping，不等待 Capture 打开。

- 没有活动会话不得连接。
- Open 复用本会话已准备的同一 context/connection；已有 Capture 换设备先确认关闭并核验旧 context 释放。
- 无 context 的 device:activate IPC 已删除。
- startedActivity 才表示本次启动，包名存在不等于 APK 或协议已验证。
- 失败由本会话结构化 issue 保留实际原生诊断，通过准备入口恢复，不要求清空进程或反复 Open。
- 完整生命周期见下文“设备选择即准备与同会话打开”。

helper 进程退出不转移已有安装或配置所有权。

- Tools 依据可解析的设备/包状态、同安装 APK 的 package/versionCode/hash 和实际握手决定复用与修复。
- auto_safe 允许缺失安装和保留数据的受支持旧包升级；兼容运行服务仅借用，不修改安装或配置。
- 未知服务停止、签名替换、卸载或降级须经绑定当前状态 fingerprint 的明确确认；状态未知或变化拒绝，busy 不重装、不抢占。
- 正常清理保留借用 helper；明确确认的修复与退出清理是两种不同授权。
- 已有配置不因复用或安全升级被重建，只有新安装可创建缺失默认配置；PID/forward 按实际归属清理，历史 bootstrap 元数据不授予修改权。

远端 replay 必须复用 owning runtime 已持有的 native connection，避免第二条连接触发真实 busy。关闭先经 clear_context 确认所属会话和转发释放，再 `daemon stop` 并确认该 context 的 daemon/worker 退出；清理失败保留恢复信息，不得把 clear 成功或缺失 state 文件当成进程已死。CLI canonical 错误中的原始代码与消息应保留到应用恢复提示。

`clear_context` 失败时，Capture 错误态保留 owning lease，并显示 Tool 返回的有界清理原因代码；应用运行记录保留同一错误，禁止用关闭界面或重启进程代替 native 清理回执。Android helper 的进程归属和 ADB forward 由 Tool 核验，应用不自行清理设备进程。

### Capture 查询与临时回放证据

冻结的 turn 身份包含 owning capture 与 replay 身份。Capture 作用域的查询使用应用分配的 capture ID，模型传入的覆盖值被拒绝。临时回放查询持有串行 lease，主进程在查询前后读取 context，核验已恢复的 event 与结果证明，并拒绝身份漂移；它们不触发终态刷新。恢复失败会隔离后续执行。

原生 shader 替换失败沿用统一无效果证明与身份核验；`replacement_attempted:false` 仅说明未尝试替换，不能单独证明事件和其他状态未变。没有完整证明时隔离，必须经 Capture 生命周期恢复。

其中 `shader_patch_diff_failed` 可说明文本 diff 在编译或替换之前失败。调用可能已导航到目标事件，因此未替换信息不是无效果或恢复证明，也不是实验干预。

源码目标只读时（`shader.edit_and_replace`，或 `shader.compile` 带补丁预览），Tool 以 `shader_source_target_read_only` 拒绝，并对 `ops`、`diff_text`、`source_text` 三种输入都恢复原 event。main 按 `failure_stage:validate_edit_plan`、`failure_reason:source_encoding_not_safely_replaceable`、`replacement_attempted:false` 与恢复回执识别，不依赖错误码，复核原 event 与冻结身份后保留 lease；缺回执仍隔离。

GPU 的不可变内容地址制品可能没有文件扩展名。`read_image` 对无扩展名文件通过既有图像字节识别和尺寸校验确认 PNG/JPEG/GIF/WebP，直接读取原制品；不要求重导出或复制改名。已有扩展名仍须匹配声明格式，SVG、可执行扩展名、非图像内容、越权路径与非视觉路由仍拒绝。制品 MIME 或文件名本身不替代真实 raster 校验。

常量缓冲 `slot` 对应 shader reflection `constantBlocks` 的零基索引，与原生 `GetConstantBlock` / `GetCBufferVariableContents` 一致，不读取已移除的 `bindPoint` 或把固定 API 绑定号当索引。

- 原生解码传递该stage实际绑定的ResourceId对象，序列化ID只用于协议；raw fallback必须保留decode_status/decode_error，不能当作结构化解码已成功。
- `shader.get_constant_buffer_contents` 的受控恢复须由 Tool 恢复原事件，并返回精确 `decode_constant_buffer` 阶段、失败原因及 context/session/restored-event 证明。
- main 核验 schema、操作、阶段、原因及冻结身份，并在串行 lease 内比较原事件、进程出生身份和 replacement 登记；缺证明、取消、恢复失败或身份漂移继续隔离。

shader-debug handle 属于创建它的 replay session，重启/reopen 不延续其有效性。Tool 对 `shader_debug.get_state` 及 `shader_debug.*` 的无效/越属 handle 在获取 controller 或应用 event 前拒绝；证明条件见 [GPU Tool 公共契约](https://github.com/haolange/GPU-Tool/blob/main/docs/public-contract.md#rejection-proof)。此错误不是当前 shader 调试不支持，也不是实验回滚。

原生操作拒绝的证明规则以 [GPU Tool 公共契约](https://github.com/haolange/GPU-Tool/blob/main/docs/public-contract.md#rejection-proof)为准。main 接受完整的 `effects_attempted:false` 与 `context_preserved:true`，不依赖 category 或错误码；结果种类、非零退出、取消状态和冻结 lease/capture/replay 身份仍须核验。不完整或相互矛盾的证明继续隔离。

`export.screenshot` 查找目标时可能暂时改变 active event。

- 目标查找失败后，Tool 须实际恢复原 event；只有非零退出的同操作 canonical 错误携带 `failure_stage:resolve_visual_target`、`replay_state_restored:true`、`restored_event_id` 和 `artifact_write_attempted:false`，且 main 在串行 lease 下复核原 event、context/replay/capture、daemon/worker 出生身份及 replacement 登记均未变，才保留可查询的 context。
- 失败仍如实返回，不能签发截图或实验回执；缺少可核验身份、恢复失败、取消及其它阶段失败继续隔离。

`shader.get_source` 在指定事件没有绑定 shader 时仍返回 `shader_binding_lookup_failed`，不会把“无 shader”伪装成可用源码。Tool 在返回前恢复原 event；main 仅接受同操作、同身份、明确 `resolve_binding` 失败与 `replay_state_restored/restored_event_id` 证明，并再次读取原 event 核对后保留 lease。恢复失败返回 `shader_inspection_recovery_failed`；缺证明、取消或身份变化继续隔离。

Frame-timing 证据校验完整的单队列 GPU replay 方法、秒数、范围、samples/warmup、capture 及实际 replacement 集合。这些检查补充主进程签名回执与既有五阶段实验验收；catalog 声明不能替代执行证明。专业参考由同一份冻结 CLI 定义生成。

Android 回放使用匹配的 Tools/native 服务。服务端在等待用户下一条操作时保持连接，只有开始接收包后才应用接收超时；应用不通过后台抢占或重启用户 helper 来维持会话。Android 文件传输由同一 CLI 以 ADB 和 SHA256 校验完成，已验证设备副本可复用；连接只拥有本次新建的副本。Capture 的图像导出成功与设备实际呈现分别投影，无设备确认时仍显示同步不可用。

### 原生失败的受控交付

`GpuNativeFailure` 必须在 owning 执行路径完成既有身份、取消与恢复检查后，将限定失败投影交付给模型和 UI，不能只留下错误字符串。

- 投影标记 `ok:false` / `source:main-qualified-native-failure`，包含实际 CLI exitCode、错误种类、main-owned 调用参数/身份及 `mainValidation.preservationVerified` / `leaseState`。
- 仅主进程已复核安全时，`nativeFailure.proof` 才表达 canonical `effects_attempted:false/context_preserved:true` 或已复核恢复的对应事实；缺证明、身份漂移或取消时不对外宣称上下文保持，lease 仍按原规则隔离。

这是主进程资格化的失败记录，不是完整原始 CLI stdout，也不是成功、实验或 rollback 签名。

- `operation` 是产品请求；`invocation` 记录实际失败的原生命令，内置状态前置查询失败时不得声称产品请求已经执行，后续恢复复核也不得覆盖原失败调用。
- `nativeFailure.details` 保留可交付的原生诊断（包括可用取值、建议参数及原生证明声称），与经过主进程核验的 `proof` 和 `mainValidation` 分开；凭据与私有 owner 路径被移除时标记 `detailsRedacted`。
- 二进制 stdout 与 stderr 不透传。
- 执行器只接收 `gpu` 工具绑定到该异常的投影，保留 `isError:true` 并经现有 ToolResultArtifactizer 固定保存，即使小于卸货阈值也提供 session owner/ref/hash；超出阈值则保存完整结果并提供 `artifact_read` 的精确读取选择。
- 普通异常或其它工具不能通过同名属性冒充原生证明。
- 持久化失败保留已返回的错误和可验证交付子集，不以落盘失败重试原生操作。
- 后续真正需要的合法查询仍须通过正常冻结权限/lease 门禁，其连续性另行核验。

## 同安装 Python 绑定与 Tool batch

共用 assertGpuCliBinding 校验 Settings 保存、安装验证与实际调用；command 固定为同安装捆绑 Python 绝对路径，唯一 argsPrefix 为 cli/run_cli.py。prepareTurn 经 catalog 验证冻结该配对。安装根由捆绑 Python 路径去掉宿主布局后缀得到（[`host-platform.md`](host-platform.md)），PYTHONHOME/PYTHONPATH 不接受外部导入路径。文件 realpath 不得逃出安装。bat/旧 PowerShell 转发器返回 GPU_BAT_REJECTED，不再改写启动命令。

旧非法设置读取后仍展示，通用工作台可启动；保存和 GPU 执行 fail-closed。失效验证清除缓存；除版本与完整 catalog 安装诊断外，调用前必须有验证成功的同安装 catalog。`gpu` 一次一操作，发现仅读冻结定义。

Tools 的 batch 仅增加 CLI 子命令，复用同 Python 客户端的 catalog 校验与 daemon 请求，顺序、首错停止，无新 catalog 操作、服务或 IPC。Agent 不接入 batch，继续使用单 owning lease 与独立签名回执。

## 回放隔离与恢复投影

普通结构化 GPU 调用成功后，主进程在结果正文和 details 同时附带 `invocation`：`main-validated-cli-arguments`、operation、实际送入冻结 CLI 的参数和 canonical SHA-256 指纹，含主进程解析注入的 replay 身份；不包含 transport 环境或凭据。

- 敏感参数键存在时显式省略参数正文并标记原因。
- 成功调用的 `invocation.startedAt` 和 `completedAt` 记录主进程在所属回放串行执行区内的起止时间，实验签名回执使用同一对时间。独立审查可以把原生状态枚举与每个测量阶段按时间对齐。
- 它说明本次调用参数，不替代原生结果、签名实验回执或恢复证明。
- 历史结果保留原工具名与载荷，不改写请求或恢复旧权限。仅限 `gpu` 原生操作，由 owning root General 通过绑定 hash 的 `artifact_read.includeRecordedRequest` 从已提交的 SessionContextJournal 生成独立的请求来源凭据，再显式授予审查者。
- 正在执行的 turn 尚未提交，同一 turn 内重复查询不能取回其原请求；不可用时不从 native 参数或其他来源伪造模型请求。

原生调用失败导致 owning lease 被隔离后，Capture 在执行锁释放时立即投影错误状态、清除旧设备呈现成功状态。`captureRecoveryStatus` 给出两种入口，都经 `capture:recover` 调用同一个 `recoverSessionCapture`：有未闭合的签名位置时为「恢复原位置」（`restore`）；没有位置可回、但回放被隔离或进入 error 时为「重建回放」（`rebuild`）。获批回合持锁时入口禁用，由宿主自动恢复。

- `runtime_context` 对同一 session/project 的隔离身份返回明确的受控恢复状态，不将仍打开的 capture 误报为未打开，也不向其他 scope 泄露保留的 lease。
- 新 turn 不解除隔离，也不将隔离误报为需要重新准备的 CLI 绑定变化：`prepareTurn` 把本会话被隔离的 lease 身份冻结进 binding（其余原生路径照旧拒绝它），获批同一计划的新 turn 在 `ApprovedCaptureController.initialize` 中接续上一 turn 未闭合的签名 baseline（仍是用户的原始位置），以该 lease 上最近一次签名位置为 `lastVerified`，进入待恢复状态：只放行 `capture_recover`，其他现场操作返回 `GPU_CONTEXT_QUARANTINED`；恢复成功后正常工作，终态 `resolved` 以原 baseline 的 turn 签署。
- 其余情形由宿主在模型开跑之前自愈（`ApprovedCaptureController.initialize` 调用 `GpuCaptureRecovery.recoverSessionCapture`，以本回合持有的交互锁执行）：
  - 冻结了 `captureScope` 的回合：任何计划留下的未闭合 baseline，恢复到它签名的原始位置并写 `resolved`；
  - 没有 `captureScope` 的回合只管当前打开的回放：未闭合 baseline 属于当前 lease 时同样恢复；属于另一份回放（例如重启应用后重新打开）时不拦截现场访问、也不由宿主恢复，记录保留，用户仍可在 Capture 面板「恢复原位置」。当前回放自己被隔离或出错时，重建的是当前这份，不打开旧记录指向的那份；
  - 没有 baseline、但 lease 被隔离或打开的回放进入 error 阶段时，按身份链判定后，在同一输入和设备上以新 context 重建；
  - 恢复后 lease 仍是本回合冻结的绑定（原地恢复位置）时，直接观察入口位置，签本回合的 baseline；
  - 恢复换了 lease（重建或重开）时，获批执行先重新准备，用新绑定观察，签 `intent` 与 `transition`（恢复的是未闭合 baseline 时 `restored: true`，重建为 `false`）记录 runtime epoch，再签 baseline；没有获批计划的回合不能记 epoch，本回合的现场访问以 `GPU_REPLAY_REBUILT_NEXT_TURN` 拒绝，下一回合冻结新绑定后可用。
- 回合开始前触发硬性作用域或完整性违规（如 `GPU_CAPTURE_SCOPE_INVALID`）时仍以 `GpuRecoveryBlockedError`（`CONVERSATION_GPU_RECOVERY_BLOCKED`）fail-closed 停止；设备或回放离线等可用性失败改为通过 `ApprovedCaptureController.recordStartupUnavailable` 记入受阻运行态并向模型注入只读离线提示，不阻断模型回应用户或读取既有本地证据。
- turn 内 lease 被隔离后，`capture_restore` 先要求 `capture_recover`；恢复成功后 restore 在新 lease 上运行，二者不再互相阻塞。
- 获批切换失败而 lease 未被隔离时（例如旧 context 已释放、目标打开失败，没有可核验的现场），`capture_restore` 在回合锁下走与 Capture 恢复相同的会话恢复：恢复本回合签名的入口并写 `resolved`，回合随后重新准备、签发 `intent` 与 `transition`（`restored: true`）以记录 runtime epoch，再签新的 `baseline`；恢复链路中途失败则经 `quarantineChanged` 隔离 lease，不留半提交状态。
- 失败没有取得可信恢复证明时仍 fail-closed；恢复通过应用生命周期重新建立 owning capture/replay/context 身份。

`gpu` 的只读观察由宿主装配。`isReadOnlyGpuObservation` 只准入冻结目录里 `effects` 不超出 `replay_position`、`replay_position_temporary`、`artifact_write` 的操作，另排除 `session.observe`、`capture.set_frame` 和 `event.set_active`。观察不能绑定实验、持久化输出或执行 Shader 调试及替换。需要完整执行能力时交给获准的 `full` Executor。

- 观察视图的 `search` 和 `list` 只列出准入的操作，过滤后的列表有自己的总数、分页与指纹，`describe` 对冻结目录里的任何操作都可用（包括观察视图不能执行的操作），只读取契约；未知操作名的拒绝列出最接近的已知名称；discovery 不读回放。
- `operation` 字段供审计和结果归属使用。禁用与审批下限统一针对 `gpu`。
- 读入的文件照常受读取边界约束，命中受保护路径直接拒绝（观察不接受受保护路径授权）。输出路径一律由主进程填成本次调用的私有暂存目录，模型传了输出路径则忽略并在结果 `notes` 里说明（文件格式沿用 `file_format`，未给时取该路径的扩展名）；导出的图片作为图片块返回（视觉模式不是 native 时只给说明），其他文件与目录不返回内容，结果里的路径换成说明，暂存目录在调用结束时删除。
- 目录查询和原生操作都保留会话证据 URI 与 hash。大结果整体保存为可分页检索的会话制品，工具本身不截断。

获批调查可在同一 owning session 内通过 `gpu` 的 `capture_select` 选择计划中经主进程冻结的 input ID、内容 hash 与设备，不能传任意路径或切换到未经批准的设备。

- 切换前核验实际 replay、事件、替换和进程身份，结束相关子执行及实验；完成旧 context 释放和 daemon stop 后打开目标，并以原冻结权限、模型、catalog 和消费重新准备。
- `capture_restore` 恢复进入调查前的输入及位置，并返回当次主进程观察的入口基线、当前现场和一致性结果；即使无需移动也返回该比较。
- 重开可改变 native 身份，不能仅凭 ID 不同判定用户位置未恢复；当次观察不是终态 resolved 回执。
- 回合运行期间终态回执待生成是预期状态：模型结束后，主进程提交前重新核验并签名，恢复未确认时不能提交 completed。
- 仅终态回执待生成不能成为已观察恢复成功后停止其他获准工作的理由，也不能伪称回执已经存在。
- 切换、停止和新身份通过主进程签名回执关联。
- 操作仍受当前权限模式约束，不能用能力声明代替授权。

`capture_compare` 把计划中的另一个输入与当前回放做结构比较，授权和内容 hash 复核与 `capture_select` 相同，也要求没有进行中的子执行与实验。模型只传 `inputId` 和 `graph.diff_captures` 的 `offset`、`limit`、`max_state_events`；两个会话 ID 由主进程填写，`graph.diff_captures` 不能作为普通操作直接调用。

- 当前回放仍是 owning 现场：主进程在同一 context 中打开另一个捕获，比较后关闭它并重新选中原会话，失败或取消时同样执行。随后核对原会话、事件、替换和进程身份未变，核对不过则隔离 lease（`GPU_COMPARE_STATE_UNVERIFIED`）。整个过程不换 lease，不生成生命周期回执。
- 结果是操作自身的返回值，另附 `inputs.left`（当前输入，对应 `session_id`）与 `inputs.right`（被比较输入，对应 `other_session_id`）的 input ID、文件名和内容 hash。它不比较 buffer 与贴图内容，也不签名为实验证据。
- 只支持本地回放对本地回放：设备回放的远端连接被持有它的会话占用（`GPU_COMPARE_REMOTE_UNSUPPORTED`）。当前回放上有生效的 shader 替换时拒绝（`GPU_COMPARE_REPLACEMENTS_ACTIVE`），此时的差异不属于两个捕获本身。

结果未知的原生调用只经 `GpuRuntimeContextRegistry.registerGpuFault({sessionId, expectedVersion, operation, nativeArgs, cause, reason})` 隔离 lease，`quarantineGpuContext` 是它的私有实现。原因必填：操作、原生参数的 `gpuDigest` 指纹与观察到的码（GPU Tool 错误码或 Agent 码，取消为 `GPU_OPERATION_CANCELLED`），同一 lease 只保留首个原因。站点包括 `GpuCall`（含取消）、`executePreservedPipelineProbe`、`registerGpuReplayFailure`（预览和回放观察中每个没有无效果证明的原生故障与 CLI 协议错误）、`closeOwnedRemoteCapture`、`revokeDelegatedLease` 与获批 capture 切换失败（`quarantineChanged`）。因此每个隔离都带原因，受控恢复的既有身份与进程核验决定能否重建。

原生只读查询返回回放致命故障时，将故障记录在发起查询的冻结 lease 上。

- 同输入、设备及权限的原生故障可请求 `capture_recover`：只处理实际失败而隔离的 lease，中断并 join 持该 lease 的相关子执行，按身份链分类（见下文「身份链恢复」），再按 clear context → 确认 daemon stop → 重开和重新准备的顺序进行。
- 清理期间若 ADB 删除命令失败，Tool 用同一 ADB server 的完整协议响应核验旧转发是否仍在。
- 确认消失才继续释放，无法确认则保留归属。
- 身份链无法解释、权限或安装状态无法确认时停止并保留隔离，不伪造恢复。
- 任务进入前的位置由签名 baseline 记录；中断或重启后未闭合记录在 Capture 显示，用户可以直接恢复，下一个获批回合也会在开始时由宿主恢复；恢复不会自动续跑模型。
- 恢复前复核输入 hash、设备、替换和旧进程（`probeProcess` 按 pid + birth 判断，复用的 pid 不算存活，无法读取的身份不算退出），只有重新观察到原位置才签 resolved。
- 历史结果不被补签，不跨新旧现场拼接实验。

### 身份链恢复

恢复准入只有一个函数 `classifyRecovery`（`src/main/gpu-tool/GpuRecoveryClassification.ts`），Agent 的 `capture_recover`（`ApprovedCaptureHost.inspectRecovery` 经 `inspectQuarantinedCapture`）与用户在 Capture 面板的恢复（`recoverSessionCapture`，经 `capture:recover`，关闭隔离 context 之前）都用它。输入是主进程最近核验的 daemon/worker 身份（`lastVerified`，随成功结果的 `meta.process_identity` 刷新）、只读 `context status` 与设备动作是否未决：

| 结论 | 条件 |
| --- | --- |
| keep | 核验过的 daemon 与 `renderdoc` worker 都存活且身份（pid + start_generation）不变，replay session 存活且没有 `requires_restart` |
| rebuild（controller） | 两个进程身份均未变，主进程已在该 lease 记录原生控制器的 `replay_fatal_error`，只读状态也确认当前 session 和 capture 对应的回放需要重启，且没有 worker 退出回执。正常关闭并重开相同回放，重新取基线，`lost.workers` 为空。仅健康探测失败不满足此条件。 |
| rebuild（worker） | daemon 仍是核验过的那一个；从核验过的 worker 起，每一次 worker 变化都有该 worker 本身的退出回执（`worker_lifecycle` 中 `exit_confirmed` 的 exited 记录，或 session 的 `worker_exit`），replay session 等待重启；`lost` 列出这些已确认退出的 worker 及其原因、trace/request id 与栈日志 |
| rebuild（daemon） | 核验过的 daemon 未回答状态读取或已被另一个取代：用 pid + 启动世代探测到它与 worker 都已退出为 `daemon-exited`；它未回答、仍在运行且由本应用进程启动（`OwnedGpuDaemonRegistry` 有记录）为 `daemon-stopped`，恢复先按命令行核对后终止它，再确认两者退出（`terminateOwnedGpuContext`） |
| quarantined | 其余一切为 `GPU_RECOVERY_PROCESS_UNEXPLAINED`（退出未确认、身份复用、session 自称存活却换了 worker、非本应用的 daemon 未回答等）；设备动作未决为 `GPU_DEVICE_ACTION_UNCONFIRMED` |

rebuild 的结论签进恢复 intent 回执。quarantined 不触碰现场，也不签 intent，只在生命周期账本记一条判定。daemon 侧的 rebuild 关闭旧 context 时不再调用原生 clear 与 stop：关闭流程以 `exitedProcesses` 重新探测两个进程确已退出，以此代替原生关闭的确认（`releaseFaultedGpuContext`）。

恢复的 transition 回执带 `lostWithProcess`，只记事实、从不声称回滚：旧 replay session 的全部 debug handle 失效；恢复时仍开着的实验（running/polluted）记为 `interrupted-by-infrastructure`，恢复不再等待模型先关闭它们，实验记录本身仍由模型更新；最近核验位置上的 replacement 数与指纹（`rolledBack: false`，随进程丢失）；rebuild 时已确认退出的 worker；`newBaselineRequired: true`。旧 baseline/intervention 回执仍绑定旧进程身份，五阶段验收要求同一 context 与 lease，所以重建后必须重新取 baseline，旧实验不会跨新旧现场拼接。

**宿主自动恢复**：一次工具调用让 owning lease 进入隔离时（不论原因是卡死的 worker、丢失的 daemon 还是不确定的原生结果），`ToolExecutorFactory` 在这次调用的结果返回之前对获批 capture 运行 `recoverQuarantinedCapture`（`src/main/agent-runtime/orchestration/RuntimeCaptureRecovery.ts`），与权限模式无关：
- 它以与 `capture_recover` 相同的 prepare + recover（独占资源、同样的签名回执与 runtime epoch）重建，并把 `runtimeRecovery`（新回执、当前位置、需要新 baseline）附在该次结果上，turn 继续。
- 判定为 quarantined 或恢复失败时，结果带具体阻塞码与出口（`agent-recover`、`ask-user` 或 `restart`，见 `captureExitFor`）。turn 不中止，由 Agent 按出口用 `ask_user` 请用户处理，或稍后再调用 `capture_recover`。
- 恢复刚重建过的同一故障（操作、参数指纹与错误码相同）紧接着再次出现时，不再重建（`GPU_RECOVERY_REPEATED_FAULT`），出口为 `ask-user`。
- 每一步恢复（判定、成功、失败）在生命周期账本写一条 `recovery_step`（结论、第几次尝试、阻塞码）。

Agent 恢复的次数按回合计：`GpuLifecycleReceipts.recoveryAttempts` 从会话里已签名的回执统计本回合对同一 {输入、内容 hash、设备} 签下的恢复 intent（每次实际动手一条，失败的另有 failed 回执指向它），重启后仍然有效；达到 `GPU_RECOVERY_ATTEMPT_LIMIT`（2）后 `classifyRecovery` 先于身份链判 `GPU_RECOVERY_BUDGET_EXHAUSTED`。被拒的判定不签 intent，因此不消耗次数。新回合重新计数。没有内存里的"已恢复过"集合。用户在 Capture 面板发起的恢复每次都是人的明确操作，不计入、也不受此预算限制。

获批调查的 `turn_complete` 在记录声明前检查入口位置是否恢复；遇到模型无法解除的恢复阻塞（非 `agent-recover` 出口）时，宿主将观察到的全部阻塞码与出口记入声明和回执，使带非空 `unresolved` 的 `partial`／`blocked` 首次即可收敛并交用户处理（`completed` 与模型可自行解除的阻塞仍拒绝）。终答仍重新核验恢复状态；已声明的 partial 不升级为成功，恢复回执仍以实际现场为准。

Android 的 remote_display 由同一远程连接的原生呈现确认驱动，核对当前事件、目标纹理及新鲜序号；后台窗口、原生失败或缺失能力不得显示 presented。无颜色输出清除手机旧画面并表达无输出，应用 PNG 与手机屏幕状态分别判断。

## 审批前原生事实

批准基线按本回合 `gpu` 实例的最高能力和权限模式确定。同一实例的目录、诊断、现场操作与控制共用这一基线。未设额外策略时，`observe` 放行。含控制的 `mutate` 与含执行的 `execute` 都要求 `full` 上限，在 Default 和 Custom 下逐次人工确认，在 Auto Review 下由宿主裁决，在 Full Access 下放行。禁用与审批下限按工具生效，单次授权绑定具体调用。

宿主按冻结 catalog 核对 scope、effects、身份、参数和文件边界。可逆干预另查回放排他性、签名基线、源绑定、可用的回滚操作与前一次撤销回执。生命周期控制由 owning General 经控制器执行。原生操作入队前后复核身份，恢复失败时隔离租约。操作名和参数用于上述执行检查、审计、错误解释与回执归属。

执行实例访问受保护路径或覆盖已有文件时，在所有挡位都要求用户单次批准。可暂存的普通原生输出在受控位置生成并按目标发布，已存在的显式普通文件逐个批准覆盖。目录批准不授予覆盖其子文件，执行期间出现的冲突文件保留原样。`session.observe` 要求全新 PNG。`shader.edit_and_replace` 的可选 `output_dir` 由宿主独占创建，供 daemon 保留有效的持久输出路径。任意宿主 shell/Python 的模型审核走独立权限合同。

### 主机工具与设备发现

ADB、所需 Windows DLL 与 SPIR-V 汇编/反汇编工具归 GPU Tool 安装所有。Agent 不随包复制，不搜索系统 PATH、SDK 或另一份 RenderDoc；从所选安装的 runtime manifest 获取 ADB 路径并校验内容。Tools 默认使用同安装依赖；高级显式覆盖仍受本机配置约束，错误路径直接失败，不静默退回默认。Capture/Turn 冻结 CLI 与显式主机工具环境，设置变更不影响在途执行。

设备 list/refresh 和 statusChanged 使用同一 revision 快照，包含 devices 与 discovery（idle/scanning/ready/failed、失败原因）。首次扫描失败与合法空设备列表分别呈现；ADB 的 device/unauthorized/offline/missing 状态与 RenderDoc 连接状态分别解释。Renderer 丢弃较旧快照。

设备菜单展开立即异步扫描，展开期间正常每 5 秒查询本机 ADB server，失败退避至最多 60 秒；关闭停止并取消所属发现。重新展开及手动刷新允许一次新的 server 启动尝试；并发扫描合并，取消后的结果不能提交。ADB 启动由 ProcessSupervisor 有界管理；正常轮询不派生进程、不重做完整内容哈希，也不后台持续扫描。发现不创建连接；用户选择通过下述会话准备流程连接。

Settings 的显式验证执行同安装 doctor，检查 Python、RenderDoc、Android APK 和捆绑主机工具完整性；设备未连接不作为安装损坏。

已选 Android 的首次连接由同一 Tools ADB 先确保 server 就绪，再对冻结 serial 执行 `get-state`；只有 `device` 才进入 helper 准备，不重新枚举或选择其它设备。未指定 serial 的独立 CLI 调用仍按完整设备列表选择，异常空输出不等于合法无设备。两种明确输入语义都共享原有连接 deadline、取消、归属清理及原生错误投影，没有第二份设备进程逻辑或隐式重试。

## 设备选择即准备与同会话打开

设备发现仅报告 ADB 可见性。

- 当前会话的 CaptureReplayState.preparation 是唯一设备目标、阶段和结构化问题来源；顶部 Remote 和 Capture 面板共用 device:prepare/device:cancelPreparation，不各自持有下一次设备权威。
- Local 可从 Capture 直接打开：原文件验证和原生打开成功后，主进程与 replay 设备身份一起发布 Local ready，供界面与调查入口使用。
- 选择 Android 即分配本会话 owning context，通过同安装 canonical renderdoc.connect 检查、修复、启动、握手并 Ping；成功后尚未打开 capture，不向 Agent 发布 capture lease。
- Open 消费同一个连接；同设备替换文件只关闭旧 replay/file，保留远端连接，不重复安装或启动。
- 全局 preparedRemotes/context/remoteId 临时交接与其恢复缓存已删除。

重复准备同一 Android 连接时，`renderdoc.ping` 的成功结果可能不含 context ID。主进程先后读取 owning context，核对 live remote ID、设备 serial、严格 context 归属及 daemon／worker 进程身份，并核对 ping 回执中的 remote ID、连接状态和同一进程；任何身份变化或无法确认均拒绝继续。不能把无 context 字段的 ping 单独当作身份凭证。

同设备替换在 owning context 操作队列中串行执行。关闭前核对 lease、replay、file、进程身份和 replacement 状态；关闭 replay 和 file 后分别重新观察同一 context 与进程及其实际关闭状态。原生关闭成功回执可以不含 context 字段，但不能代替这些前后身份检查；关闭结果或身份无法确认时隔离或撤销旧 lease 并要求清理，不继续打开新输入。

设备选择授权同安装 Tools 自动准备目标 RenderDoc helper：缺失安装、兼容启动/借用、不兼容覆盖，必要时降级或卸载重装（可能清除辅助程序自身数据）。

- 变更前重新核对设备、包和服务身份；busy 与未知归属不抢占。
- renderdoc.connect 的 preparation_policy=automatic 是能力标识，不保留人工修复策略或确认指纹。
- 主进程仅为已有 Capture 切换签发一次关闭确认。
- 旧 Tools 缺少自动准备合同时要求同步升级，不按包版本判权；Local 不受影响。
- 原始 native error.details 保留，renderer 仅按结构化问题展示，不解析英文异常决定安装。

已有 Capture 变更设备先显示一次确认，取消保持回放和画面；确认后先 clear_context、daemon stop 并核实释放，再连接新设备。准备失败保留目标；取消等待自有原生动作及清理，不声称撤回已完成的 APK 安装。目标辅助程序的必要替换由选择设备授权；未知归属服务和 busy 不抢占。页面切换不释放已准备连接，应用重启不自动连接；明确断开、真实离线、会话删除或退出时清理自有资源，borrowed helper 不关闭。查询发现失败不等于真实断连。

准备阶段只读取 `renderdoc.connect` 自己的进度帧（属于本次 request id），转发真实 checking/installing/starting/verifying，不启动 status 轮询进程。取消时 Tools 在原生动作收口后发出最后的 `cancelled` 阶段，其 details 携带已提交的安装回执或未决 PackageManager 事实；有事实才投影 installation 与设备动作，缺失表示未知，不表示安装回滚。

Remote 准备预算：`renderdoc.connect` 不再有 `timeout_ms` 参数或 timeout_policy，连接尝试受请求的执行预算约束。GPU Tool 把 checking、installing、starting、verifying 与等待端点的每个阶段进度都当作进展，协作截止早于栈转储与 daemon 看门狗，所以静默的连接以结构化的 `remote_connect_timeout` 结束并清理已取得的资源。目录的每个条目都发布 `execution_budget`（`rule: no_progress` 与默认、最小、最大无进展毫秒数），`GpuOperationCatalog.validateDefinitions` 逐条严格校验，缺失或形状不符为 `GPU_UPGRADE_REQUIRED`。原生超时与进程退出是不同事实，必须允许原生先返回结构化结果并收口自有动作。

Tools 在同次连接预算内每秒串行核验缺失/矛盾安装回执，只有 PackageManager 结束且目标 APK 身份匹配后才继续启动与握手，不凭退出码或空安装会话宣布成功，不盲目重复安装。

- 预算耗尽后，typed details.device_action 映射为 issue.deviceAction，保留已确认的卸载事实并禁用盲重试。
- 主进程可以释放自有 context/daemon，但现有会话问题和设备独占不随 cancel/clear 清空；迟到未决结果也使排队的替换准备失效。
- 用户的统一重试连接沿用同设备 device:prepare，在原冻结 CLI/catalog 与目标 APK 身份证据一致时，先通过唯一只读 renderdoc.inspect_installation 核验；pending/unknown、身份变化及查询失败继续保留问题和占用，确知 clear 才继续用户本次明确连接请求。
- 核验使用自有非 default context，不安装、启动、卸载、abandon 或授予 capture lease，不增加 IPC 或设置字段。

Tools 的安装前核验和只读核验共用 PM session 解析。应用重启后的连接仍在真正安装前检查，目标包、未知归属或无法判读的非终态阻止安装；已兼容且无需安装的 helper 不因已知无关包的安装被误阻。包不存在、外壳退出或 context 删除均不是设备安装已结束的证明。

## Right Rail projection

Session Right Rail 固定为 `Tasks / Artifacts / Outputs / Context / Capture / Interject` 六卡，Project 只显示 `Import .rdc` 与项目输入；投影合同见 [`docs/contracts/session-projection.md`](../contracts/session-projection.md)，owner-scoped 的 GPU 身份数据只供 agent 使用，不进入 rail 清单。

Android 启动沿唯一明确 Loader activity，正常系统授权等待使用原连接总预算，不另设 15 秒启动截止或以其它启动器覆盖原始结果。主进程调用同安装捆绑 Python 时，真正移除环境中的 PYTHONHOME/PYTHONPATH（包括环境继承），不能以空字符串代替删除；Shell 内部 env 的 undefined 只用于子进程 unset，不扩展 Settings/IPC 的配置模型。诊断详情保留有界 command/returncode/stdout/stderr，短标题不据英文错误猜测安装。

### 退出登记回收

OwnedGpuDaemonRegistry 回收前核验登记 owner：其他存活 owner 的资源保留，不 clear/stop 或抢占。只有登记 owner、daemon、worker 全部已退出且原生 endpoint 状态不存在时，才无需 CLI 注销死亡登记；进程核验失败不当作死亡。仍需原生释放时，由登记安装解析完整 Python、CLI 入口和工作目录，不拼接当前设置的另一安装入口；先释放 context，再确认 daemon stop，失败保留登记与具体原因。登记的 CLI 已不存在，或 `daemon stop` 报告没有存活 daemon 时，按登记的 pid、出生时间与命令行（`gpu_tool.daemon.server` / `gpu_tool.host.worker_main` 加 context id）核验后直接终止这两个进程。

## 结果的来源记录

打开回放时主进程把校验过的输入 sha256 与文件名记到运行时 context；每个 GPU 结果（含原生失败）的 `details.gpuProvenance` 带上它们、回放后端与设备、当次回合绑定的 GPU Tool 目录指纹。它只在结果记录里，不进模型读到的文本，[会话数据集整理](../product/session-datasets.md) 据此把结论追到 capture 与设备条件。
