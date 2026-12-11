# Session Projection 契约

> 产品边界与不变量以根目录 `ARCHITECTURE.md` 为 SSOT。本文约定 renderer **Active Session Projection**：主进程允许多 session 并行 turn，UI 只投影当前 active session；后台 session 事件写入 sidelined cache，切回时 hydrate。

## Active Session

工具调用的 `runtimeRecovery`（宿主对这次调用隔离的回放做了什么：已重建，或没能重建及其出口）从工具结果的 details 经严格解析投影，Work Process 在卡片上用一句话显示。工具审批的 `reviewMethod` / `verdict` / `failedChecks` / `escalatedFrom` / `errorCode` 来自主进程，随 owning session / turn / toolCall 的现有 workTrace 持久化及 delegated 投影传递。规则检查、独立模型判定、审核异常、转交人工与人工审批分别显示；缺字段时不依据 risk 或 reason 补造来源。拒绝与审核异常明确当前动作未执行，已批准后的工具错误按实际执行结果展示。Composer 的“模型思考”与审批的“操作风险”分开标识，不改变原有 generation、取消及 currentSession 隔离。

- `projectStore.currentSessionId` 是 renderer 唯一 active session；`projectStore` 只另存侧栏列表行，会话事实读 `useSessionView`（见「Session 记录与 revision」）。
- 跨项目选择项目根而不选会话时，先缓存并清空旧 session 的 transcript、运行态、右栏与 Composer 上下文，再投影目标项目；此时 `currentSession=null` 不代表旧 turn 又成为前台。旧 turn 的流事件及最终返回留在所属 session cache，不能重新选择旧项目或会话。仅从当前所选项目的无会话 Composer 发出的首轮结果可以建立前台新 session。
- Sidebar 每个项目节点只投影 `session.projectId` 与该节点一致的会话；乐观切换期间旧项目的 session 列表不能暂挂到新项目标题下。
- Main `session:open` / `session:create` 更新权威 current；不 abort 其它 session 的 active turn（多 session 并行是契约意图，见 `concurrencyContract`）。
  - `session:open` 一次返回会话、当前 run、run 列表与 history，不带右栏投影：正文一到就撤骨架屏，不等右栏。renderer 打开期间以 `historyLoadingSessionId` 标记该会话，加载完成记为 `surfaceSessionId`；唯一的 `useSessionSurfaceBootstrap` 按 session id 订阅，见到任一标记只补拉 workflow 状态、不重复拉取 history，会话记录（Agent、模型、标题）变化不触发重拉；切换会话时通过 `sessionLifecycle` 切换到目标会话 slice。
  - 右栏投影只有一个读取入口：会话成为当前会话时 `loadSessionTrace`（`src/renderer/stores/sessionTraceLoad.ts`）读一次 `trace:getProjection`，之后靠 `trace:projectionChanged` 推送。无论经哪条路径成为当前会话（会话打开器、启动恢复、首条消息新建会话），`useSessionSurfaceBootstrap` 都先把 `workflowStore` 激活到该会话，投影才有显示它的 slice。同一会话的读取与推送共用一条 revision lane，读取在途时到达的推送更新，读取的应答随之作废。`workflowStore` 会话 slice 的 `traceLoad` 记录 `loading` / `ready` / `failed`：首个投影到达前右栏各标签显示行形占位，读取失败显示失败与重试；已持有投影时，后续读取失败在投影上方提示，投影保留。
  - 同项目新建会话只发 create、open 与会话列表三个请求，跨项目才走项目选择与项目级设置重载。
- Capture 所有权仍按 `ownerSessionId` fail-closed（见 `permissions.md`）。

## Session 记录与 revision

会话事实（`agentId`、`modelOverride`、`turnControls`、标题等）只有一个 renderer 来源。

- 主进程 `SessionRevisionRegistry` 在内存中持有 `{ epoch, n }`：`epoch` 是本次主进程运行的标识，`n` 是本次运行内的会话写入计数；不落盘，持久 schema 不变。`SessionRecordStore` 的每次 session.json 写入（创建、提交暂存会话、更新、标题对账）取下一个 `n`，并广播 `session:recordChanged { record, revision }`。
- `SessionRecordStore.findSessionLocation` 在内存中记住每个会话所在的项目：每次流式提交都要定位会话，命中时只检查该项目目录下的 `session.json` 是否仍在，不读项目 registry、不取 `.registry.lock`。
  - 文件不在（会话被删除或移走）、`removeSession`、以及任何一次 registry 写入（项目创建、改名、删除，会话创建或 touch；`ProjectWorkspaceStore` 唯一的写入点调用 `forgetSessionLocations`）都使记忆失效；未命中照旧在锁内读 registry，找不到的结果不记住。
  - registry 写入仍在锁内。
- 每个携带会话的响应都附带该会话最后一次写入的 revision，形状是 `SessionRecordSnapshot { record, revision }`：`project:select`、`session:list/create/rename/remove/open/setModelOverride/setAgentId/applyDeclaredHandoff`，以及 `conversation:sendMessage` / `rewriteFromMessage` 的 `turn.session`。记录与 revision 在同一同步段内配对，中间不跨 await；之后的写入经新的广播到达。
- Renderer `sessionRecordStore.records` 按会话只接受更新的 revision：epoch 不同（主进程已重启）一律接受，同 epoch 只接受更大的 `n`；迟到的旧响应或旧事件不覆盖新记录。该 store 按会话分键，后台会话的记录也是当前事实，`session:recordChanged` 不经 active-session gate。
- `pending` 是在途意图的覆盖层：人改 Agent 或模型时先 `beginIntent`，界面立刻显示；主进程应答（无论是否被接受）后 `settleIntent`。同一字段的后一个意图替换前一个，前一个的迟到应答不再影响显示；失败只移除覆盖层，视图回到主进程持有的记录。`useSessionView(id)` 返回 record 加覆盖层；`useCurrentSessionView()` 是当前会话的视图。
- Agent 选择（`session:setAgentId`）、模型覆盖与回合参数是会话的三条 revision lane（`src/renderer/lib/revisionLanes.ts`）：每次选择立即以该 lane 的下一个客户端 revision 发 `session:setAgentId` 或 `session:setModelOverride(sessionId, { modelOverride? | turnControls?, clientRevision })`，只带自己改的字段，renderer 不排队。主进程 `SessionModelLanes` 按字段记住已写入的最新 revision，在校验的 await 之后、同步写入前比较，较旧的意图不覆盖较新的写入；三条 lane 互不覆盖。回合参数的保存状态只由该 lane 最新的一次保存决定。
- `projectStore` 只保留 `currentSessionId` 与侧栏列表行；`layoutStore` 不镜像 Agent。Composer 的 Agent 胶囊由 `useComposerAgentId` 从会话视图派生；会话尚不存在时用该项目 Composer 的草稿 Agent，首轮发送后由主进程写入新会话。没有任何其它位置整体覆写会话对象或另存 Agent。

## IPC 门控

所有带 `sessionId` 的流式/投影事件在进入 active UI store 前必须经 `isActiveSessionEvent(sessionId)`：

| 事件族 | 门控字段 | Active 路径 | Background 路径 |
| --- | --- | --- | --- |
| `conversation:*` stream | `event.sessionId` | upsert active conversation | `bySessionId` bounded LRU (`sessionLru.ts`) |
| `trace:projectionChanged` | `payload.sessionId` | `acceptPushedSessionTrace` 按会话写入 `workflowStore` slice | 同左（按会话分键，不经 active gate） |
| workflow 状态 | 无 push | `workflow.getState` / restore → `setWorkflowState` | 无 push |
| `workflow:runStatusChanged` / `workflow:runUsageChanged` | `runId` 或 `sessionId` | 已有 currentRun/session 比对 | cache session slice in `sessionStore` |

`conversation:*` 的流式更新以 `message_delta` 到达。renderer 先由 `conversationMessageAssembler` 重建整条消息，再经上表门控进入 active 或后台路径；接续不上上次已应用更新的增量被丢弃，消息经 `conversation:getMessageSnapshot` 续流（协议见 [`../architecture/data-flow.md`](../architecture/data-flow.md)「Agent Turn」）。

消息的 `workTrace` 只由主进程产出（`message_delta` / `message_snapshot` / `message_completed`），renderer 不按工具或证据事件改写它。trace 投影的 `updatedAt` 取其来源（trace state、runs、消息）中最新的变更时间，同样的来源重建得到同样的值；`TraceProjectionRefreshService` 每会话同时只构建一次，构建期间再次请求的刷新在其后补跑一次。

**禁止**未门控直接 `upsertConversationMessage` / `setWorkflowState`；右栏投影只经 `sessionTraceLoad` 按会话写入。门禁：`pnpm run check:session-projection`。

门控之前，renderer API（`src/shared/renderer-api/rendererEvents.ts`）已按通道 schema（`src/shared/renderer-api/eventPayloads.ts`）把每个推送的 payload 检查一次，监听器拿到的是 main 发出的原对象；不合契约的 payload 被丢弃并在 renderer console 记一条 `[ipc-event]` 警告。`conversation:event` 是逐增量的热路径，只校验信封：事件 `type`、`sessionId`、`turnId`，消息的 `id` / `turnId` / `role`，增量的 `messageId` / `seq` / `baseSeq` 与 `fields` / `trace` 的形状，`agent_event` 的 `id` / `type` / `timestamp`；消息与增量的正文是 main 的结构化输出，由 assembler 按序号应用，序号对不上时取快照。`trace:projectionChanged`、`session:recordChanged`、`context:changed`、`capture:openedStateChanged`、`capture:replayChanged` 同样只校验路由与身份字段。

## Composer Draft 与恢复

- Draft / pending attachments / pending skills 按 `{projectId}:{sessionId}` scope 隔离（`buildComposerSessionScopeKey`）。
- `lastSent`（`composerSessionContextStore`）/ `restoreComposerDraft` / Stop 恢复必须携带 owning `sessionId`（及 `projectId`）；恢复前校验与 `currentSessionId` 一致，否则跳过。
- Markdown Composer 输入以 `key={scopeKey}` remount，避免 CodeMirror 文档残留。

## Active Turn Context

计划审批局部状态按session、turn、toolCall及计划身份隔离，切换会话/修订时销毁意见、错误和弹层；模型保存的迟到反馈不能回填新面板。

- 审批区复用 SessionRecord.modelOverride 与 turnControls，模型和参数保存按会话 lane 的客户端 revision 立即提交（见「Session 记录与 revision」）；保存中或失败阻止批准但允许停止，批准前等待该会话所有在途保存落地，最新一次失败则不批准。
- 迟到的保存应答按 revision 落到所属会话的记录，不回填新面板。
- 覆盖只影响之后的新请求，不能改动已冻结的当前请求；拒绝后仍恢复原冻结请求。
- 进入审批不改变 Composer 的配置来源，无覆盖时沿用当前对话的有效模型。目录能力状态只用于胶囊菜单的展示，不门控「执行计划」：只有未选模型时按钮不可用并提示选择模型。
- 批准前等待排队中的模型与参数保存落地，再以一次 `answerPlanReview` 把计划 hash、声明交接、当前有效模型（含继承的对话模型）、全部回合参数和所读会话记录的 revision 交给主进程；主进程在同一事务内校验并提交它们与 Agent 切换，期间会话记录变化则以 `SESSION_REVISION_STALE` 拒绝旧决定。
- 计划选项及建议行冻结声明的 label 与可选 labelTranslations；通用组件按当前语言展示对应译文，未声明译文时使用 label，不按目标身份统一改名。
- 批准和交接仅提交 agent+label，不把译文写入批准身份或 execution offer。
- 历史不因当前声明变化而重写；声明改名使旧计划不再匹配时须重新修订并批准，不匹配旧名称别名。

执行准备期间保留本次提交的模型/参数作为待确认选择，阶段提示与模型身份分开；不得将旧请求配置标为本轮事实；主进程返回 PreparedTurnContextSummary 后，禁用的 Composer 从其 route 与 controls 显示实际请求。provider 停用/断连、模型不可执行时，保存的引用保持不变，选择区明确不可用，发送与批准均阻止；恢复可用后原引用可继续使用，在途请求不读取可变设置。

工具声明时间 startedAt 与实际执行时间 executionStartedAt 分开。

- 后者仅由 tool.started 事件写入并在后续合并中保持；事件在权限、前置 Hook 与资源队列准入后、真实工具 effect 前产生。
- 审批通过本身不代表工具已经开始。
- 迟到参数声明不能将已运行或终止调用降为 pending。
- 普通 pending/未执行跳过记录保留审计但不投影成主轨道工具卡；审批、输入和执行前错误仍可见。
- 耗时以真实起点计算，历史缺少起点时留空。
- 普通工具调用逐项呈现，各自的状态、耗时与交互绑定同一调用身份。
- Task 快照按原事件身份与内容保留，默认展开及手动开合按所属 scope 记忆。

Send 与 Rewrite 共用 session-scoped `ActiveTurnContext`：

```typescript
interface ActiveTurnContext {
  sessionId: string;
  projectId: string | null;
  requestId: string;
  agentId: AgentId;
}
```

- 一次请求的 turn、user/assistant 消息、模型切换提示与改写分支的 id 都由 `conversationTurnIds(requestId)`（`src/shared/conversation/conversationTurnIds.ts`）派生，主进程创建它们与 renderer 先显示的消息用同一函数。
  - renderer 先显示的消息即主进程消息的 id，主进程的版本（流事件或发送回包，先到者）按 id 原位更新它，没有占位替换或重新分键；被拒绝或在 preparing 被 Stop 撤销的请求按 `requestId` 移除其消息。
  - 转录行以消息 id 为身份。
  - `requestId` 遵循 IPC id 语法（≤ 120 字符），派生 id 同样合法。

- Session 切换时清空 context 与 `isPromptSending`；Agent 运行态只读取当前 context 的 `agentId`，禁止扫描历史 draft/streaming 消息推断。
- Work Process 的模型段落内，文本项、thinking、工具、审批和 Tasks 快照以首次可见顺序排列，更新按输出项身份或 toolCallId 原位落位；子代理过程沿用相同规则。
  - 同回合新增记录使用主进程记录的顺序，旧记录只按已有时间及存储顺序投影。
  - 中性流式文本确认成 commentary 时原位显示。
  - 一次模型响应结束即关闭对应工作段，后续响应建立新段。
  - Provider 标记的终答待宿主验收，主会话从已结算消息读取正文，放在 Working 之后。
  - 停止时保留已公开的工作记录与停止状态。
- Stop 只读当前 session 的 context；禁止依赖跨 session 的 stale `activeRequestIdRef`。
- Send、Rewrite、Stop 与运行中菜单状态都按 `sessionId + requestId + agentId` 投影。Monotonic stop 以 **`requestId` 为主**、`turnId` 为辅；turn id 从发送起就是主进程的 id，已停止的 request 拒绝迟到 `draft`/`streaming` patch。

## Session 切换与有界 LRU 缓存

切换或新建 session 时同步：

跨项目直接选择 session 时，`switchSessionStores` 必须先于 `currentProject/currentSessionId` 的乐观切换完成缓存保存与目标 slice 激活；不能等异步 `project.select` 和 session 列表完成后才切换，否则新项目加载期间会短暂显示旧项目 transcript 与右栏。
若目标项目或会话选择被拒绝，恢复原选择及其缓存切片，错误只展示在当前导航入口。

1. Immediate：`sessionLifecycle.switchSessionStores` 保存旧会话状态并直接从 `conversationStore`、`workflowStore`、`captureStore`、`sessionStore` 各自的 `bySessionId` 有界 LRU 缓存（`sessionLru.ts`，`MAX_SESSION_CACHE_SIZE = 16`，淘汰时保护活动与运行中会话）激活目标会话 slice（miss 则初始化空 slice）；
2. `useIpcEventBridge` 在切换会话时不拆卸或重建 IPC 订阅及 `conversationEventBatcher`，仅按新 `activeSessionId` 触发捕获上下文补拉；
3. Reset composer active turn context / lastSent（若 lastSent 不属于新 session）；
4. Async pull history / trace；命中已激活 slice 时按 `surfaceSessionId` 避免重复拉取。

切回后台 session：`switchSessionStores` / `activateSessionStores` 直接激活各领域 store 的 LRU 切片，miss 则 IPC `getHistory` / `getProjection`。

## Stop / Rewrite

与 [`runtime-kernel.md`](runtime-kernel.md) 一致：

- `preparing` → 干净撤销（本 session 草稿恢复；transcript 不留本轮）；
- `committing` / `running` → 单调落停；
- Stop 回执成功不代表指定 assistant 被取消：可能仅停止了后台工作，原回合已先完成。committed 回合停止后，renderer 经现有 `conversation.getHistory` 对账同 session/request/turn/agent 的权威终态，仅合并该消息；已完成/失败/停止消息不得再被乐观停止改写。读取期间切换会话时只更新所属 cache，新请求的消息与 ActiveTurnContext 不被旧停止回执覆盖。
- Rewrite 提交立即写入 ActiveTurnContext；Stop 可在主进程应答前按 `requestId` 落停，取消请求总带派生的 turn id，IPC reconcile 不得用 `streaming` 覆盖已停止 request。
- 改写分支的 `anchorUserMessageId/rootTurnId` 标识分叉首轮，不是后续每轮的身份。终态写入须核对当前 user/assistant 的 turn 与 branch，并验证分支锚点仍属于该分支及其 root turn；同分支后续回合允许提交，切换可见分支不撤销后台回合的归属。

## 验证

- 单元：`sessionEventGate`、`sessionRecordStore`（revision 次序、覆盖层）、Agent 切换迟到应答与失败回退、会话三 lane（renderer 与主进程 `SessionModelLanes`）、`conversationTurnIds`、composer restore session bind、monotonic requestId、`sessionLru` LRU 切片与 `useIpcEventBridge` 不断流。
- 静态：`pnpm run check:session-projection`。
- Browser QA：删尽 QA project sessions → 新建隔离 session → 多 session 串台 / Stop / Rewrite 矩阵（见 `AGENTS.md`）。

## Right Rail scoped payloads

插话页从当前会话的会话事件与历史投影读取根 turn 的 `user_steering` 记录。发送用 `conversation:steerTurn`，由主进程核对当前活动会话和 turn。进入下一次模型请求后更新原记录的投递状态，主转录只在 Working 内显示插话卡。回合终态只清空右栏实时视图，历史仍随该回合回读。

Right Rail 的任务资源与 Capture 状态以完整的 `{ projectId, sessionId, payload }` envelope 限定作用域。`context:get`、`capture:getOpenedState`、replay apply 与 close 请求必须显式给出 scope，无 owner scope 时返回 `null`。`context:changed`、`capture:openedStateChanged` 与会话 capture 状态更新使用同一 envelope。Renderer 按 owner session 缓存后台 payload；只有 Active Session 会 hydrate Context 资源与常驻的 Capture 区域，其他 session 的迟到事件不能覆盖这两处。

Outputs 走同一条 session 所属的投影路径。`output_register` 在复制一个已完成的项目文件后写入显式的 run 级制品记录；该 session 刷新后投影进 Outputs。`tracePresentation.rightPanel` 承载 Tasks、Artifacts、Outputs、Context，Capture 走独立 scoped 通道；整体为 Tasks / Artifacts / Outputs / Context / Capture / Interject 单轨。Investigation Artifacts 与 Outputs 不混用。renderer 不做路径发现，后台 session 的制品事件不得填充当前右栏。

## Capture Replay projection

`capture:replayChanged` 携带 projectId/sessionId、binding generation 与单调 revision。只有 Active Session 能写当前卡片；其他会话继续拥有其 context。`capture:getReplayState` 读取所属完整快照，不使用全局最近 context。刷新与事件应用仅改变 owning binding；requestedEventId、appliedEventId、imageEventId 不互相代替。切 session 时丢弃旧订阅、请求结果和历史图片结果。RDC 列表为空保持原空态，不因残留历史或错误重新挂载新增内容。

`project:inputsChanged` 反映完整扫描确认并持久化的当前输入，发布不等待回放清理成功。清理错误与待办通过独立 `replayCleanupPending` 和 `project:inputsError` 保留；renderer 不从清理待办、旧 capture binding 或历史足迹恢复已确认不存在的 RDC。最后一个输入删除后，重新挂载或重启仍显示原空态。

Right Rail 的轨迹刷新读取最近一次持久化的项目输入快照，不因每条进度事件触发新的 capture 扫描或哈希。该快照只用于投影；计划冻结和打开输入仍各自核验当前文件身份与内容，不能以显示在列表中代替准入检查。

Agent preparing 与 active turn 使用独立锁 owner，准备转入运行时不能出现解锁间隙；delegation 和 native process 未确认退出仍为锁定。运行中同一画面和 EID 控件继续投影实际状态，禁止人工打开/关闭/切文件/切设备/事件 apply。

Capture 的人工与 Agent 控制共用同一当前回放状态、图片、原生事件列表与控件，不按控制者选择图片来源，不提供独立历史滑条。interactionLock 仅决定人工操作可用性，不卸载控件；Agent 观察成功时 requestedEventId 同步该次 appliedEventId，失败时不保留旧 requested/image 归属。图片刷新包含 image.updatedAt，避免同 EID replacement 留旧图；迟到图片与状态仍按 scope/generation/revision 隔离。既有操作证据保留在主进程存档，不向 renderer 暴露第二套图片镜像。

子代理卡片由父消息中的 tool call 定位；会话拥有的委派日志独立增量持久化（`src/main/agent-runtime/workTrace/delegationTraceJournal.ts`）。

- 持久化按流式节拍进行：同一 provider 块相邻、只追加的 delta 折叠到下一次持久化，两次之间不超过 600 ms；其余事件在当前事件突发处理完后持久化一次。每次持久化在一次写入中依次追加文本单元（新文本延续已存文本时只写新增字符）、变化的块骨架和一行头部。头部文件只在生命周期变化时写（开始、任务、路由、执行状态、终态、父回执），是日志末尾头部行的快捷方式。两次持久化之间崩溃最多丢失一个间隔的输出，读回已写入的前缀并按中断收束。
- 运行中的记录从内存返回已持久化的状态，不读文件；其余记录按块异步读取日志（每 1 MB 让出一次事件循环），解析结果按记录缓存。
- `conversation:getDelegationTrace` 的零页只返回头部，含子执行状态及后台 Task Execution 状态；两者含义不同。
- 步骤页带稳定 ID、revision 和可见 `ConversationWorkBlock`；工作过程首次展开取最近 40 步，向前每页 40 步。展开后每次变更只读一次 `sinceRevision` 为上次读取 revision 的变化步骤，已加载的步骤原位替换、新步骤追加，以 transition 应用且不显示加载态；读取进行中到达的变更合并为其后的一次读取，收起期间的变更在再次展开时一次补读。历史收起时不读，头部取自变更事件。
- `conversation:getDelegationContent` 校验当前 session、父调用、child session、execution ID 与 generation，再以 UTF-8 字节偏移分块读取结构化任务、实际发送载荷、final、父调用/回执或指定子工具回执；分页不得拆断字符。
- `conversation:delegationChanged` 携带 session、父调用、revision 与当前头部，收起的卡片据头部更新而不必再读；运行中每秒最多两次，生命周期变化立即发出。仅刷新对应卡片；切换 session、取消及身份变化后的迟到结果不得进入当前视图。
- 后台 Task 在父消息结束后仍可更新其记录，终态后迟到通知不得重新激活。

Tasks 的任务定位仅通过 renderer 内部有类型的请求收集工作记录中的候选卡，由窗口化列表负责展开、滚动与聚焦；请求不提供任务状态，也不增加公共 IPC。历史 Task 卡保留事件发生时的列表，右栏仍读取最新 `taskProjection`。

计划门与普通工具审批互斥投影，包括 delegated 请求。子计划的内容与决定绑定 child owner，parent 仅承载显示与回答入口。建议行 Agent 切换成功后，send:true直接发送显式载荷、send:false才预填；当前会话变化、Stop、请求失效或切换失败必须丢弃迟到结果，不覆盖其他会话草稿。

委派记录使用显式结构契约；不符合当前契约的详细记录返回不可用，此前整块格式的日志读时点名文件与行（`STORAGE_SCHEMA`），原件保留。卡片以错误行显示原因并可复制详情；损坏、格式不符或不属本调用这类 Integrity 失败重读无益，不提供重试。结构化任务与实际发送文本是不同正文种类，读取同受 session、父调用及子执行身份校验。终态先增量持久化收束后的内部步骤，再发布头部 revision；重启中断读出的步骤使用持久时间收束，迟到事件不得恢复运行。


## 调查制品摘要与完整列表

main-owned artifacts 投影仅含 rows（最多5项）、totalCount、storeDegraded；同一选择路径排除已被取代记录并按 createdAt、artifactId 倒序。只读 investigation:list 请求显式 projectId/sessionId 及可选 createdAt/artifactId 游标，主进程校验当前session/project归属、严格游标和固定50项页面；返回 rows/totalCount/storeDegraded 及可选 nextCursor。renderer不重建版本关系，不访问存储。存档及 supersedes 链保持。

列表、分页和预览状态按完整 project/session 身份隔离，切换时关闭并拒收旧结果。右栏和终答中的调查记录链接共用工作台的一个阅读面板，通过 `investigation:read` 核对所属会话与 expectedHash；终答里独占一段的报告链接展开成结果卡。获批执行没有交付报告就结束时（用户叫停、收尾复核转交用户或回合失败），消息末尾附本回合最后保存的报告（含草稿）链接，同样展开成结果卡。链接可打开本轮草稿或已就绪记录的对应版本。Artifacts 行包含全部调查记录种类，视觉报告（`visual_report`）与报告一样打开在阅读面板里；会话投影列出新的视觉报告时，该会话的结果卡重新读取。终答里独占一段的 surface 链接经 `investigation:readSurface` 显示为聊天界面；会话投影的最新记录变化时，该会话的聊天界面重新解析，读完前保留原界面。上下文限量展示，冻结的 Prompt 段和成功工具结果仍保有原始资源来源。


### 目录内存投影

Renderer 的 EffectiveCatalog snapshot 只按 provider/account/protocol 保存，不写用户资源或历史会话。会话与 Agent 选择共用快照，账号或协议切换后旧请求和事件不得进入新 scope；模型选择成功才更新会话，失败不推进本地选择。共享目录不会替代 prepareTurn 冻结的 RequestPlan，也不会改变子 Agent 的模型继承边界。

Composer 胶囊菜单解析目录能力状态（`src/renderer/lib/capabilityResolution.ts`），它只决定菜单里的措辞，不门控发送或批准：

- 条目缺失、可用性／工具／预算未知，或只因上次 discovery 失败而标为不可用，记为「未确认」（中性措辞）；读取在途时为加载中。缓存副本未确认时，同一路由在后台静默强制刷新一次，不需要用户重试。
- 只有目录本身排除该模型才是不可用，原因分为服务不可用、模型已禁用、不支持工具、模型不可用，各有文案。读取失败有独立错误。
- 已保存的模型身份不被状态文案替换。显式重试调用既有 Provider 目录刷新，再读取对应 scope；在途去重和迟到结果隔离保持。
- 能否执行只由主进程在动作发生时判定（`resolveExecutableRoute`，见 `docs/architecture/provider-architecture.md`），失败在动作处按细分原因给出文案。

## 请求取消与计划归属

- ConversationMessage/WorkTrace 的 stopped 是当前请求终态，不表示会话结束或某种模式退出。main 与 renderer 乐观停止共用纯取消结算，结束时间幂等，已完成及真实失败不被取消覆盖。未执行工具 skipped，运行中中止工具及工作块 cancelled；后台 Task 保留自身生命周期。
- 待审计划取消使用 cancelled，无伪造 reject decision。活跃审批的 reject + feedback 返回原循环；恢复审批的反馈是用户实际提交的新规划请求，经主进程校验 planSource 后进入原创建 Agent 的 prepareTurn/PromptPlan。通用结果回执不得将明确已取消的交互改回 error/running。
- PlanReviewState 的 ownerTurnId 在新写入时必需；未证明归属的已有记录只读不推断。不同 owning Turn 开启新周期；取消/决定按 ownerTurnId、planId、revision 核对。运行时 reviewId 不落盘；不增加持久审批队列、存储版本或批量历史迁移。
- 包含计划交互的 assistant result 永不渲染 handoff 建议；共享判定用于主进程及 renderer，不按 Agent 名称新增显示特判。审批区是唯一计划执行入口。
- 新请求的 user/assistant 共用 owning request/turn，按真实消息顺序投影；活跃审批反馈不新增 user 消息，恢复后的修改请求记录真实用户提交，旧 stopped/tool 记录保持终态。Bridge 外部调用与真实 Composer 驾驶证据须分别记录，不能通过伪用户消息修饰历史。

### 计划审批恢复投影

主进程以 plan-state.json 加持久历史、可见分支和计划 hash 验证归属，签发 PlanReviewProjection 与运行时 reviewId；getHistory 和 plan:reviewChanged 共用同一投影。

- Renderer 不从 streaming 或工具历史重建审批权限。
- answerPlanReview 的拒绝只带 sessionId/reviewId/decision；批准另带 expectedPlanHash、model、controls 与 baseRevision，由 `PlanApprovalTransaction` 一次提交（见 runtime-kernel「Declared Continue and Execution Offer」），失败经 IPC 统一错误出口返回登记码；reopenReview 与 cancelReview 共用来源和决定处理链。

Stop 后 cancelled 只提供阅读器“重新审批”，有效 awaiting 在进入所属 session 时恢复原 Composer 审批区，不执行模型。approved/rejected/superseded、草稿不自动恢复；文件、hash、owner 或分支证明无效时拒绝恢复。存在其他请求禁止重开，重复或旧 reviewId 不能提交。重开不改旧历史；批准沿既有冻结、offer 与声明 handoff，恢复不重启旧循环。决定响应不确定时读取当前状态，不自动重发或执行。

已批准计划尚未发出后续用户请求时，重进会话可显式显示其声明交接：主进程核对当前可见来源、owner、冻结文件与 hash、批准状态、offer、Agent 声明和必需准备要求；用户点按钮才沿现有 handoff／Composer 链继续。点击时再次核对预期计划 hash 与没有后续请求；批准变化、出现后续请求或来源不可证时拒绝，不能自动重发。该投影不新增持久 handoff 状态，也不重写历史取消记录或重置任务消费。

EffectiveCatalogSnapshot 的 scopeGeneration 由主进程配置代次签发，projectionVersion 在代次内单调，generatedAt 只审计。IPC 返回和事件进入同一接收器，失效后以有效读取绑定代次并吸收同代次暂存事件。菜单打开与会话进入只读重验证合并在途读取；Retry 才强制刷新 Provider，保持 TTL 与退避，无定时轮询。


### 图片工具展示投影

同段相邻成功read_image可在renderer形成只读展示组；原ConversationToolCall身份、顺序、回执与终态不改变，不跨Turn/段落/子过程。imageCalls仅属renderer行模型，不落持久会话。imagePreviews由main在工具结果转存后保留并按既有session scope读取；renderer不扫描存储或重读源路径。预览响应按会话隔离，缺失/失败不同于加载中；展示数量不取决于缩略图是否成功加载。

### Tasks 依赖等待投影

TaskRailItem 与 ConversationTaskSnapshotItem 可带只读 waitingOn（taskId、可选 title、reason: unfinished/unverified/missing）。五种 status 不因依赖变化改写；statusReason 只保留任务本身原因。主进程执行准入和等待信息共用同一证明判定。右栏读取任务与执行的一致快照，任务事件在当前事务中冻结同一信息；renderer 不重算依赖，历史快照不跟随最新状态。pending 等待使用灰色空心圆及“等待前置任务”提示，原因按需展开；真正 blocked 才使用黄色受阻标记。


### 计划批准与交接

Plan 批准的正常退出携带宿主 owning turn 的批准身份；主进程核对冻结制品、当前计划与 execution offer，普通缺失 final_answer 仍失败。

Composer 等到规划回合、消息和主进程投影的 run 都结束，再发送一次获批的执行请求。即使 run 的终态最后到达，也会重新检查是否可以发送。

恢复已批准计划时，主进程接受请求后可以先移除待发送交接投影。Composer 收到同一请求的接受或取消回执后清除本地准备状态，即使投影已先更新。

- 批准是一次 renderer→main 调用：返回的会话记录（含 revision）与审批投影先被接受，Agent 胶囊随会话视图变为声明目标；`send: true` 时由 `usePlanReviewSubmit` 等规划回合与其他执行结束后，经 Composer 发送链直接发送一个带 `planReference: execute` 的执行回合（不经交接建议队列），`send: false` 只预填；主进程未接受的发送让计划保持“已批准未发送”，由 `ApprovedPlanHandoff` 行显式继续。
- 该执行回合不再调用 `applyDeclaredHandoff`，也不附配置提交；回合结束的建议行与重启后的已批准交接仍经 `applyDeclaredHandoff`。
- 批准确认到交接共用来源计划身份，迟到成功、Stop、会话切换与修订均不能重新发送；投递不确定只核查 requestId。
- 准备时保留本次选择并标待确认，不能投影旧请求模型/参数。


## 权限挡位事实与审批换代

Composer 的待保存选择不是已生效权限；当前 mode/revision 只来自主进程只读快照和变更事件，订阅先于快照读取，迟到旧 revision 不可覆盖新事实。右栏使用同源权限状态。切换保持草稿、焦点、卡片身份和展开状态，并说明全局作用域、尚未准入工具采用新权限及已启动命令继续。

工具开始事件记录实际准入 mode/revision；历史记录不因后续切挡改写，缺失信息显示未知。审批取消使用现有 cancelled 状态与明确原因 PERMISSION_MODE_CHANGED，不伪装成用户拒绝。每次重授权请求有新审批 ID，旧按钮与迟到审核结果不属于新请求；工具调用身份保持不变。主/子审批仍依真实 owner session 和 child turn/request/execution 路由，不能由 renderer 推断批准或授权。

## Remote 服务准备投影

CaptureReplayState.preparation 与 capture phase 分离：targetDeviceId 表示本会话目标，phase 为 idle/checking/installing/starting/verifying/ready/failed/cancelled；issue 为主进程类型化的 code、stage、recovery、原始诊断和必要版本/安装事实。只有真实 native progress 才可显示安装/启动阶段，不以计时器模拟。ready 且 inputId=null 只证明会话持有远端连接，不代表 Capture 打开、回放或设备呈现成功。generation/revision 与 projectId/sessionId 共用既有投影门，迟到结果不得覆盖当前选择。

设备发现条目仅表示 ADB 可见性，不含会话 remoteId 或重复 activation error。预检查拒绝可返回 main-issued action error 而保持旧绑定；已接受准备失败写入本会话 issue，界面不得重复显示两处相同主错误。切换确认取消保持旧回放；实际断开取消只适用于没有 Capture 的连接，打开 Capture 时须走明确关闭入口。

取消后的 preparation.installation 仅来自对应原生操作的持久回执，记录安装是否提交、是否卸载旧包和安装方式；连接已取消不代表 APK 已撤回。没有回执时不虚构安装或回滚事实。新的设备准备不会继承旧操作的安装回执。

issue.deviceAction 的 package_install/unconfirmed 表示设备侧动作尚未确认；uninstalledExisting 只记录已观察到的旧包卸载事实。

- 它必须在取消、native 清理及 queued selection 失效后保留；contextId=null 只能表达主进程自有 context 已释放，不能显示设备可重新安装或操作已回滚。
- 原冻结 CLI/catalog 与实际目标 APK 身份证据完整时，recovery=retry 通过同设备 prepare 先只读核验，只有 clear 才继续本次连接请求；证据不足为 null，不显示盲重试。
- 同阶段轮询不推进 revision，初始空 trace 占位不是运行阶段。
- 顶部和右栏消费同一准备投影；当前目标的运行状态优先于发现状态，只显示一个条目状态，普通连接无修复弹窗或 Verify 操作。

只读核验期间的设备离线或未授权可以取消查询，但不能把未决安装降级成普通离线错误或释放设备占用；发现查询失败也不能清除原事实。未决安装时，关闭生命周期仍可清理自有原生进程，但必须返回明确失败，阻止后续会话或项目删除，让核验入口及其 owner 保持可见。
