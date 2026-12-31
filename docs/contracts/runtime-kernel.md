# Runtime Kernel 契约

> 产品边界与不变量以根目录 `ARCHITECTURE.md` 为 SSOT。本文是从架构文分拆出的 **Runtime / Prompt / Provider / Tool / Session** 稳定契约；实现细节见 `docs/architecture/agent-runtime-kernel.md` 与源码，二者冲突时以 `ARCHITECTURE.md` + 本文为准并修正架构文。

## Agent Loop

会话终态提交沿同一存储事务路径执行。

- terminal WAL 只保存本回合追加、原文件字节边界及 SHA256；固定 owning session 的 history/context 路径不从日志输入。
- 恢复先验证两份前缀与可识别的部分追加，再按 prepared 回滚、committing/committed 前滚，数据 fsync 后才移除日志；未知尾部或前缀变化 fail-closed，不截断无关数据。
- WAL 与 conversation/context JSONL 都不带格式版本；其他格式写下的日志或记录按严格 schema 失败，不迁移、不删减。
- Context journal 逐行校验，物化与重复检查只保留所需 turn，未选记录的语法/结构错误不得隐去；终态不得把所有历史 context 重复序列化为 before/after 大对象。

唯一运行时路径：

1. 解析 profile、model route、policy、可用工具；
2. 调用 LLM；
3. 执行已批准工具；
4. 将工具结果回灌 loop；
5. 产出 final answer。

`ConversationWorkTrace` 是可见进度契约。块类型包括：`llm_turn`、`reasoning`、`approval`、`user_input`、`compaction`、`handoff`、`diagnostic`、`output`。`subagent` 是父 tool call，不是独立 work block；其子执行记录单独落在所属 session 的委派日志，父消息只保留关联和短状态。历史不匹配 canonical schema 的 `workTrace` 在存储读边界丢弃（`workTrace: null`），不做归一化。

每个工具回灌轮次必须经过 `LoopProgressGuard`。

- 指纹包含有序工具名、规范化参数、成功/失败、语义结果与 runtime revision，忽略 call id、时间戳和耗时。
- 连续第二次相同只向下一次请求注入不落盘的 `<runtime_no_progress>`；第三次仍相同抛出 `AgentLoopTerminationError('AGENT_NO_PROGRESS')`。
- 参数、结果或 runtime revision 改变立即复位。
- 接近 `maxTurns` 时，每次请求临时告知剩余轮数，提示先结算真实 Task、保存可恢复缺口和诚实终答；倒数第二次是最后一次提供工具的请求，最后一次不提供工具、只允许生成如实终答。
- 该提示不写入会话，不放宽任何审批、证据或完成门禁。
- 若 Provider 无视最后一次请求的工具缺席仍要求 continuation，抛出 `AgentLoopTerminationError('AGENT_MAX_TURNS_EXCEEDED')`，禁止静默完成或伪造缺失 final answer。

Work Process 的工具摘要只由 runtime tool result 计算 `succeeded / failed / skipped`，不得采信模型自述。可恢复的中途失败仍保留可见证据，产品不能显示“全部成功”的合成结论。

## 关键编排模块

| 模块 | 职责 |
| --- | --- |
| `EffectiveRuntimePlan` | project-aware effective profile snapshot（definition + scope/provenance/sourceHash + compiled route）+ 冻结 `profileDelegates`（effective `agents`）；tools/skill intersection, deferred/MCP lease, permission/policy/route/request+prompt fingerprints, attachment manifest fingerprint；Prompt and Executor share it。`settings.llm.agentRoutes` 只是 `compiledRoute` 的 Settings 派生镜像；`getEffectiveModel` / `applyLlmConfig` / preflight 只读 snapshot 的 `compiledRoute`。 |
| `AgentOrchestrator` | façade（少于 800 行，协作者由 `agentRuntimeRoot.ts` 构造）；产品回合经 conversation `prepareTurnContext` 冻结后由 `sendProfileMessage` 执行（只接收已准备的回合）；子执行经 `ProfileTurnRunner.runChildTurn` 在自有凭据租约下准备并执行；二者共用 `ProfileTurnRunner` 的同一组阶段；无 `preparedRuntime` → `TURN_NOT_PREPARED` |
| `TurnCoordinator` / `TurnHandle` | Session ownership Active→Aborting→Orphaned→Settled；Orphaned 时 `beginTurn` → `TURN_ORPHANED`；同一 session 的 `beginTurn` 串行执行，并发发送只留最后一个为 active、之前的全部 abort；`abortSession` 只移除它停下的那个 handle，不会删掉期间新开的 turn；`abortAndJoin` 等 stream + producerCompletion；late producer join |
| `ProcessSupervisor` | spawn/joinAll；POSIX pgid；Windows `taskkill /T` 自身有有限 timeout；close-observed registry；timeout yields `unconfirmed_orphan`，不以终止命令返回冒充目标退出 |
| `ShutdownCoordinator` | `running → … → release_owned_runtimes → terminate_processes → … → exited`；before-quit 限时 `shutdownAll`；GPU clear+stop 不得与 `joinAll` 并行 |
| `AgentSlotRegistry` / `McpConnectionCoordinator` / `DeferredToolActivationTracker` / `TurnHandle.pendingHandoff` | Per-session/per-project ownership；AgentState 键 `scope::agentId`；MCP pool `realpath+projectId+descriptorHash`；orphan pool quarantine；transport 仅 stdio/streamable-http（sse fail-closed） |
| `GpuRuntimeContextRegistry` | 仅 per-session GPU context lease；无 global mirror |
| `LoopRuntimeState` | Agent 工具面 COW；每轮读 `runtime.current` |
| `LoopProgressGuard` | 检测相同工具轮次无进展；第二轮纠偏、第三轮 typed termination；runtime revision 变化即复位 |

Conversation 单一真相：turn 开始 `rehydrate(fromDisk)`；结束 flush 并清空 slot messages；分支切换 / rewrite 显式 `syncSessionSlots`。

## Prompt 与 Request

```text
Scoped Runtime Resolution
  -> EffectiveCatalogService
  -> PromptPlanBuilder
  -> Context / Message Transformation
  -> RequestEnvelopeBuilder
  -> RequestPlanner (closed RequestPlan)
  -> Provider Adapter
  -> Provider Wire Request
```

`PromptPlan` 每段含 id、kind、scope、source path/hash、precedence、content、token estimate、`stable|volatile`。

- 会话回合与 profile/子执行回合都经同一 `buildTurnPromptPlan`（`src/main/agent-runtime/orchestration/TurnPromptPlan.ts`）解析分层指令、预载 skill 并按 skill 收窄工具；调用方只负责解析 profile 与冻结事实。
- 能力探测、压缩交接、权限审核与收尾复核这四类不带会话历史、不执行工具的单次请求统一走 `executeAuxiliaryRequest`（`src/main/agent-runtime/prompt/AuxiliaryRequest.ts`），共用请求快照、路由、凭据与缓存规则，请求被取消则不记录完成。压缩不写 prompt cache；探测按路由的真实缓存行为写入；两种审核都经 `src/main/agent-runtime/prompt/VerdictRequest.ts` 发出严格 JSON 裁决请求，以各自独立的缓存亲和（`<session>#permission-review`、`<session>#closing-review`）写入自己的稳定前缀。权限审核使用 Settings 中的审核模型路由（不沿用回合路由）；收尾复核使用 Settings 中的收尾复核模型，未设置时沿用本次执行的路由。两条路由由 `src/main/agent-runtime/orchestration/ReviewRoutes.ts` 在准备阶段保存模型选择，到实际需要复核时再加载 Provider 目录和解析路由；收尾复核路由另在批准计划与获批执行开工前各核验一次（见「收尾复核」）。
- 压缩与两种审核不提供工具；探测提供一个无副作用的 `capability_check`，由调用方判读回执。
- 稳定前缀指纹锚定 prompt-cache。
- 宿主在某次请求时才有的事实拼成一条尾消息（`src/main/agent-runtime/agent/RequestTail.ts`，`hostOrigin: 'request-tail'`），作为宿主消息追加进 `context.messages`，和 `host-prompt`、`recovery` 一样随回合写入 `session-context.jsonl`。之后的每次请求都是上一次请求加回复的纯追加：删掉或改写已发出的尾部会改动 thinking 块之前的历史，Anthropic preserved thinking 的历史校验会让其后的 thinking 失效；回合中途安装的压缩窗口也按含尾部的前缀校验。工具列表同属这个前缀：内置工具首个请求全部发送，只有 MCP 工具激活和最后一次不带工具的请求会让它在回合中途变化；变化后的请求经 `Context.toolSetChangedAt` 标出此前最后一条回复，Anthropic 线协议不再回放它及更早回复里的 thinking（从最早处连续去掉），`all-assistant-turns` 路由照常回放。尾部用 `<runtime_*>` 标签自述来源，不计入用户输入。获批执行的回合另经 `resolveRequestStatus` 接入 `src/main/agent-runtime/orchestration/ExecutionStatusTail.ts`：
  - `<runtime_execution_status>` 只陈述事实——进行中的 Task、计划合同里尚未由已完成 Task 交出的 `requiredOutputs` 键、capture 是否在签名入口位置、当前版本未被任何已完成 Verifier 审查读过的因果或反事实 Claim 数、open Challenge 数；列表封顶并写明另有几项。回合首个请求出现，此后只在事实变化时再出现。调查计数只在计入的记录或 Verifier 审查变化时重算；读不到的事实在尾部写明，请求照常发出。
  - `<runtime_permission>`：当前权限挡位与 revision，以及主进程在之后每次工具准入时按它判定。每个 run 的首个请求带一次，此后只在挡位或 revision 变化时再追加。系统提示不含挡位，切挡不改写任何已发出的内容。
  - `<runtime_task_checkpoint>`：本回合进行中的直接 Task 自开工以来的工具调用数（`policyBudget.toolCalls` 减去执行开工时的快照）首次达到 `estimatedToolCalls` 的 2 倍、4 倍、8 倍时，下一次请求各给一次二选一：按现有证据结算，或写出一个具体读数及它会怎样改变答案再继续。不阻断、不拒绝工具；没有估算的 Task 不提示。
- Session 重建路径：`conversation.jsonl` + `conversation-branches.json` + `session-context.jsonl`。回合记录另带运行它的应用版本 `appVersion`，只供离线溯源（见 [会话数据集整理](../product/session-datasets.md)），不进入 Provider 请求。
- `shell-state.json` 写入 `{ state: { cwd } }`，只存 cwd；损坏或其他格式写下的文件报 `STORAGE_CORRUPT` 并旁存副本。

切模型不自动 compact、不写迁移事务。`ContinuationReplayPolicy` 按 compiled execution identity 决定同绑定回放 / 跨绑定 drop；普通 Send 与 rewrite 在将丢弃 continuation 制品时插入同一条系统通知。optional 制品保留最近 8 个可见 turn；`requirement: required` 制品不受该窗口过期，只随 compaction 边界终止。

仅自动压缩；产品不提供按钮、菜单、`/compact` 或 `/summary`。会话准备和执行途中复用同一条 LLM 结构化 handoff：`PromptPlan → RequestEnvelope → adapter`，单轮、无工具、禁用 cache write，`StructuredHandoff.derivation = 'model-generated'`。LLM 失败显式报错，不静默回退确定性抽取。低于压缩线原样继续且不生成压缩工作块。首条超大输入先完整外置并核验，不调用摘要模型，也不静默删减。

压缩请求的输出上限与普通回合同一算法（`resolveTurnOutputTokens`：模型输出上限与剩余窗口取小），不另设固定值，因为推理模型的思考也占用这个上限；交接的篇幅由提示词约束，装不装得下由安装前的占用核对判定。暂时性 Provider 故障（限流、过载、网络、5xx、空流）按回合的重试规则重发同一次压缩；其余失败后，同一份未变的内容在本次执行内不再调用模型，以 `CONTEXT_CANNOT_FIT` 结束。

压缩的触发、保留多少最近记录、装不装得下和卡片上的前后数字，用的是同一个占用预测；上一次 Provider 上报之后新增的消息由 `TokenizerService` 本地计数，全仓只有这一套规则：

- 助手回复带有 continuation 制品、且 Provider 报了这次回复的输出 token 时，整条回复按实报的输出计。推理送回后，Provider 按产出它时的大小计入下一次输入。`Usage.outputTokens` 一律包含推理；有的线协议（Google 两套、xAI 的 Chat Completions）把推理报在输出之外，以它自己的总数恰好等于「输入 + 输出 + 推理」为准并入（`normalizeUsage`）。
- 没有实报输出时，continuation 只计真正送回的那一份内容（wire item、密文、签名或推理文本）；身份、完整性等宿主字段从不发送，不计入。
- 没有 continuation 制品的推理不会送回，计 0。
- 图像按像素计，其余文本与工具参数按 tokenizer 计。

压缩候选中明确配对的 session URI／摘要若与本次权威来源中该 URI 的已授权摘要不一致，保留不一致提示和可用来源摘要，要求重读原文，不将两者当成同一版本；不明确或未授权的引用不猜测修正。完整权威索引用于此核对，即使送给摘要模型的索引被截短；原始记录、授权和后续读取的哈希校验不变。

历史压缩的冗余计数按整个 session journal 的实际记录数与有效消息数恢复和累计，新消息或 append-only 终态不得无条件清零。终态触发的历史维护只能在 WAL 已完成并移除后执行，不能改写仍受恢复前缀校验保护的文件。

发送是 next-turn 事务：`preparing → committing → running → terminal`。

- Preflight 冻结 catalog/route/controls/`PromptPlan`/tools/attachments，并创建主进程 opaque credential lease。
- 失败/取消的 preflight 不留 Session/journal/lease 残渣。
- Composer 附件先经 `conversation:stageAttachments` 写入 `{userData}/state/staging/attachments/`（进程启动清空）；turn commit 才拷进 session `attachments/`。
- `ConversationAttachmentMaterializer` 按 image / text / pdf / binary 四层物化：image 走 native vision；text/pdf 按 `min(固定上限, contextBudgetTokens * ratio)` 均分后 inline，prepare 冻结最终 session 逻辑路径与正文，run 只补 image 字节；binary 只给元数据。
- 扫描件 PDF 无文本层写诊断；加载失败 / 加密不伪装成扫描件。
- SVG 硬拒。

实际执行的 PromptPlan 以 volatile `runtime:request-plan` 投影同一主进程 RequestPlan 的 provider、selected/effective model、protocol、resolved reasoning selection/control/wire kind 和 execution fingerprint；普通会话与 Profile/子执行均传入各自已规划的 RequestPlan。

- 不得从 Settings 默认值、用户正文或父路由推断控制值，unknown/off 分别保留。
- 投影不包含 endpoint、headers、bodyPatch、凭据或推理正文，不扩大权限；它证明本机规划的请求控制，不冒称 Provider 内部计算。
- 离线指令成本构建没有 Provider 请求，不生成这项执行事实。
- fact 不进入稳定缓存前缀，全文/预算/快照仍消费同一 PromptPlan。

模型快照身份绑定已解析的目录／路由版本、实际模型与能力来源事实；来源的观察、刷新和到期时间用于当前目录准入与审计，不因等价刷新而改变延续身份。来源版本、hash、能力或有效目录变化仍影响身份；过期证据先按现有目录规则失效，不能凭旧身份继续取得权限。旧请求和其身份保持原值；无法与新身份匹配的历史原生延续材料仍按现有合同拒绝使用，不改写历史或引入兼容双读。

回合额度使用同一执行解析规则：profile 与已编译 policy 明确设置的 Provider 循环上限取较小值，均省略时不设总轮数上限，policy 为零拒绝执行。准备阶段在估算、缓存和 fingerprint 之前生成 volatile `runtime:execution-limits`，并把最终 PromptPlan 随 prepared runtime 交给执行器。实际消费、用户限制、期限和局部 Capsule 收紧仍生效；压缩等辅助请求另计实际 Provider 消费。工具调用额度有限且只剩 5 次以内时，请求尾部报出余量并提醒先保存发现（`toolBudgetInstruction`，`src/main/agent-runtime/agent/RequestTail.ts`）；余量取父子额度链上的最小值，根执行与子执行同一规则。计划文本不能抬高宿主上限，也不能用新建同义 Task 重置消费。

用户 Stop 按相位分流：`preparing` → 干净撤销（Composer 恢复发送前草稿，transcript 不保留本轮）；`committing` / `running` → 单调落停（assistant/`workTrace` 进入 `stopped`，禁止再被迟到 `streaming` patch 或 optimistic 回滚打回运行中/发送前）。

- Main `ActiveConversationTurn.stop()` 落盘 pending 时不得再向 renderer emit `streaming`；权威终态由 `commitStoppedMessage` / terminal event 给出。
- 已创建但未启动的 Task 只有带本回合 `creationTurnRef` 时才在 producer join 后结算为 `cancelled`；其他回合及旧记录不推断归属、不取消，Rewrite 不能把被停回合的新待办继续标作可执行。
- Edit and resend 提交后 renderer 立即 optimistic 切入新 branch variant，IPC 返回后 reconcile。
- 多 session 并行时 renderer 投影与 Composer 恢复规则见 [`session-projection.md`](session-projection.md)。

迟到事件的代际硬拒绝不放宽。停止回合在最终提交时，从其已取得的 canonical terminal context 补齐本回合已有 pending/running 工具行：call ID、工具名及回合/工具开始时间须匹配，既有终态工具不改写，不创建未知工具行。复用正常事件的结果转换、预览和资源引用规则，保留真实成功或错误回执；有回执不再记成“未取得回执”，无回执仍明确失败。此对账不发起工具、恢复模型循环、结算独立子Task或生成实验签名。

## Provider 登录与目录投影

Grok 订阅仅走浏览器 Authorization Code + PKCE 和动态 loopback 回调；state、OIDC 签名/issuer/audience/nonce/有效期由主进程核验。一次登录拥有自己的监听、超时及 AbortController，取消、重启登录和退出均关闭监听并隔离迟到结果。订阅目录和请求使用订阅代理；独立 xAI API Key 入口不作为失败 fallback，不隐式改变计费入口。

Renderer 的 EffectiveCatalog store 只是主进程快照镜像：按 provider/account/protocol 合并请求、接受目录事件并隔离失效 scope，不推断能力。路由保存期间保持 syncing，提交后重新计算能力；偏好和连接变化失效，单纯测试时间戳变化不重取。发送前仍由主进程冻结和核验执行计划。

## Provider Reasoning 与输出通道

语义值：`raw` | `summary` | `opaque` | `none` | `unknown`。声明缺失保持 `unknown`，禁止静默升级。

请求可见推理是路由契约上的独立事实 `reasoning.visibilityRequest`：`responses-summary`（`reasoning.summary: auto`）、`anthropic-display`（`thinking.display: summarized`）、`gemini-include-thoughts`（`thinkingConfig.includeThoughts`）、`gemini-interactions-summaries`（`thinking_summaries: auto`）、`ollama-think`（`think` 开关，仅推理控制已知时发送）、`sap-include-reasoning`。

- 只在推理开启时生效；adapter 只读这一事实，不按语义值或 provider id 推断。
- Responses / Gemini / SAP / Ollama 协议 profile 声明各自请求，因此网关路由默认继承；路由在 `contractOverrides` 里重新声明语义时，profile 的请求随之失效，除非该路由自己声明。
- Anthropic 兼容网关只流 raw thinking，不发送 `display`。

每个 wire block 先获得稳定 `ProviderOutputRef`；首次语义声明永久归属 `thinking` | `text` | `tool_call` 之一。kind collision、start 前 delta、close 后 delta、terminal 后语义事件 → fail-closed。禁止按文本相同做跨通道去重。

Provider 请求失败或本地响应提交失败时，本次尚未交给工具执行器的 assistant 流式内容只保留为可见诊断，不进入下一次请求的 Agent 上下文；尤其不能重放没有对应 tool result 的 `tool_call`。仅成功结束的响应才进入正常工具循环。

仅显式 thinking block 可创建 `ThinkingArtifact`；普通 assistant text 永不合成 thinking。

- 每个 `llm_turn` 以有序 `items` 记录模型产出：`kind: 'text'`（保留 `ProviderOutputRef` 与 provider 实际声明的 phase）与 `kind: 'thinking'`（每个 provider thinking block 一项，按 output ref 归并增量）。
- 两者与工具调用共用同一 `displayOrder` 序列，先出现的位置终身不变；同一轮里思考、调用工具、再思考，两段思考都保留在原位。
- Responses 的 `response.output_item.added` 可携带暂定 phase。文本增量保持中性，`response.output_item.done` 的明确声明在 `text_end` 发布。若该事件缺少 phase，等待 completed / incomplete 的 output 快照补齐，再缺失才采用初始声明。两个完成记录对同一消息的明确声明冲突时，按流协议错误终止。工具调用与推理块独立处理。
- 缺少 phase 的文本先在原位中性流式呈现，循环结束时由共享规则 `settleTextPhase`（`src/shared/conversation/loopItems.ts`）一次标注：provider 声明优先，`end_turn` 且为终答的循环标 final，`tool_use` 标 commentary，其余保持未声明；主会话、子代理投影、Trace 重载与终答文本 `loopFinalAnswerText` 都走这一规则。
- 没有 `result.text`、单一 thinking 槽或 `outputItems`；存储边界遇到不符合当前形状的记录时整条 workTrace 丢弃并标记 `workTraceDiscarded`，正文照常显示，转录区给出一行“过程记录无法读取”。

请求中途失败、AgentLoop 开始恢复（`error_recovery_*` started）时，当前未结束循环的文本、思考与从未开始执行的工具调用一并丢弃，重试从头流式，不会重复显示。停止时，最后一个答复循环已流出的非 commentary 文本作为消息正文保留。显式 commentary 不进入 canonical final；只有正常结束确认的 final 进入正文与 final trace。Responses 同源历史按原项顺序回放已声明的 phase。正常结束但无 canonical final → fail-closed。

## Provider 错误模型契约

`src/main/agent-runtime/core/providerErrors.ts` 定义统一错误分类：

```typescript
type ProviderErrorCode =
  | 'provider_unknown' | 'auth_unconfigured' | 'auth_expired'
  | 'auth_scope_denied' | 'model_source' | 'request_rejected' | 'rate_limit'
  | 'quota_exceeded' | 'network' | 'timeout'
  | 'context_overflow' | 'stream_protocol' | 'aborted' | 'unknown';

interface ProviderErrorInfo {
  code: ProviderErrorCode;
  retryable: boolean;
  httpStatus?: number;
  message: string;
  details?: Record<string, unknown>;
}
```

**Retryable 分类**：结构化 `ProviderStreamProtocolError`、拒答、过滤和工具生成失败均不可重试。仅无结构化原因时使用消息模式识别临时故障。账号切换与 Agent 重试分别受各自预算和已输出内容约束，见[失败模型](failure-model.md)。

`errorClassifier.ts` 优先识别结构化协议错误与输出失败，再检查取消、HTTP 状态和消息模式，无法归类时返回 `unknown`。

## 诊断契约（Diagnostics）

`AssistantMessage.diagnostics` 在流失败时附加诊断条目：

```typescript
interface AssistantMessageDiagnostic {
  type: string;              // 诊断类型标识
  timestamp: number;         // Unix 毫秒时间戳
  error?: {
    name?: string;
    message: string;
    stack?: string;
    code?: string | number;  // HTTP status 或业务码
  };
  details?: Record<string, unknown>;  // 结构化补充信息
}
```

`isRetryableAssistantError(message)` 遍历 `diagnostics` 并对每个 `error` 调用 `classifyProviderError`，任一 retryable 则整条消息可重试。诊断信息不进入 IPC / renderer / Trace，仅供主进程重试决策与脱敏日志使用。

Agent loop 终止与 Provider 失败互斥：`AGENT_NO_PROGRESS` → `CONVERSATION_AGENT_LOOP_STALLED`；`AGENT_MAX_TURNS_EXCEEDED` → `CONVERSATION_AGENT_TURN_LIMIT_EXCEEDED`；`PROVIDER_STREAM_*` → `CONVERSATION_PROVIDER_STREAM_PROTOCOL_VIOLATION`。

- 未结算的本回合 direct Task 在 `turn_complete` 申报 `completed` 时被拒绝；申报 `partial` 或 `blocked` 时不拒绝，程序在回合结束时用所申报的处置与 `result.summary` 结算这些 Task（用户要求按现状交付时同样），并在该次工具结果里点名这些 Task；计划批准会结束规划回合，故 `plan_artifact` 在展示审阅前也先要求结算该回合 direct Task，不自动推断结果或预先声明批准。
- 若模型直接终答，运行时在同一执行内反馈未结算任务，要求继续可执行工作或以真实原因结算受阻，不重置消费或期限。
- 重复无进展、取消及明确限制仍可终止；回合异常结束时未结算执行记为 blocked，并报告对应的本地失败。
- 只有真实网络、鉴权、配额或 wire 故障才产生 `CONVERSATION_LLM_REQUEST_FAILED`。

### 收尾复核

获批执行的 General 回合申报 `completed`、`partial` 或 `blocked` 时，声明先经程序硬条件（直接 Task 结算、计划合同的 `requiredOutputs`、结构化未决项、预算证据、报告与 Checkpoint、五份签名回执、现场恢复，即 `turn_complete` 的 validate 与 `completionReadinessGaps`），再由一次独立的收尾复核判断（程序条件里程序自己握有答案的，先替模型做完并在工具结果里写明：声明 `completed`（或经核验的用户按现状交付）时仍在运行的委派由宿主汇合——本回合 producer 与后台执行，上限 `DELEGATION_JOIN_LIMIT_MS`、随回合中止而停——之后继续核对，仍未结束的才列入清单；入口位置未恢复而本回合拥有回放且有权限执行 `capture_restore`（General、`full` 天花板、策略既不禁止也不要求审批，与权限模式无关）时，宿主走同一个控制器恢复并核验，写明已恢复，缺权限时保持原提示）：按这次批准的约定，现在能以所申报的状态停下吗。复核接受，声明才生效，General 写本回合唯一的终答；复核退回，声明保持无效，同一个工具结果给出依据与一个具体动作，同一回合的 General 继续工作。`budget_paused` 不经复核；`cancelled` 不是声明处置（停止属于用户或 abort，`turn_complete` 的处置只取 `completed`、`partial`、`blocked`、`budget_paused`）；普通对话、规划回合和委派子执行的 `turn_complete` 各按原有合同结束（闸门只在 `requiresApprovedGoalClosure` 且不是子执行时安装，`src/main/agent-runtime/orchestration/TurnClosingReview.ts`）。

- **形态**：一次不带工具的单次请求，规则与严格裁决 schema 是代码常量（`src/main/agent-runtime/orchestration/ClosingReviewRuntime.ts`），不是 `.agent.md`，不开放给用户或项目改写。回复中出现工具调用、非终态结束或不合 schema 都是失败，不是裁决。
- **裁决**：`{ verdict: accept | reject, basis, action }`。`accept` 不带动作；`reject` 恰好带一个动作：`investigate`（指明要做的检查及所需精确引用，只用于两种情形：现在可做的检查能推翻或改写某句已写结论，或用户问题里有一部分还没有结论而能产出它的检查现在可做；以 `decides` 写明哪种结果改变哪句结论；只有它带 `decides`）、`ask_user`（要问的问题）或 `correct_disposition`（应改为的状态）。退回的尺子与「交付标准」、`result.unresolved` 的 `not_required` 是同一把：计划没列出的检查同样适用；约定是用户原话与计划合同，计划正文里并列的解释是待检候选而非义务；已写结论达到「交付标准」时尚未检验的其他解释、标为 `not_required` 的项、交付已写明的限制、只会提高把握的检查都不是退回理由；`partial` 的结论按证据等级写出、未决项已列出即可接受。`basis`、`instruction` 与 `decides` 是用户语言的一两句人话，不含标识、哈希或 URI；精确引用只放在 `refs`。URI 与 hash 都在发给复核的约定或材料里原样出现的引用才转给 General，计划附录「Execution references」里的同样算；其余的只丢掉那条引用，不影响裁决，丢弃数写入运行日志。
- **材料**（`src/main/agent-runtime/orchestration/ClosingReviewMaterials.ts`）：稳定前缀是规则与约定——用户原话（与权限审核同源的真实用户消息）、按 URI 与 hash 校验的冻结计划全文（含附录的执行合同，其中列出 `requiredOutputs` 与 `independentReview`）、调查合同与批准时间，以及计划绑定 `renderdoc-execution` 时本回合生效版本里的「交付标准」一节（`stopStandard`，回合开始读取一次；缺这一节以 `CLOSING_REVIEW_MATERIALS_UNAVAILABLE` 失败）。调查与复核读同一份停止标准：工作达到「交付标准」时，复核只因用户原问题还有未答部分、结论不成立或处置写错而退回。若本次声明携带经宿主核验证实属于本会话真实用户消息的 `userOverride`（`partial` / `blocked` 限定），且原话明确允许按现状交付和列明的豁免，复核接受对应 `partial` / `blocked` 收口（不迫使未核验项标为 `completed`，也不把真实外部／离线阻塞打回 `investigate`）。易变部分是本次申报（含经核验的 `userOverride`）、本回合此前的裁决、可行性（权限、capture、设备、可用工具与可委派对象、预算剩余、活跃委派、本回合失败的工具结果）、每项 `requiredOutputs` 由哪个 Task 交出、记录计数；其后按优先级装入 Checkpoint、开放 Challenge（申报引用了调查记录时只取沿来源闭包可达的那些，其余计入 `counts.otherOpenChallenges`；申报没有引用任何调查记录时给出全部；各带 `impact`）、按 Task 汇总的执行结果、Claim、实验、Verifier 读取、证据、报告（`src/main/investigation/investigationClosingFacts.ts`），装不下的部分写明省略多少。必带部分超出输入预算时以 `CLOSING_REVIEW_CONTEXT_LIMIT` 失败，从不当作通过。材料发送前经 `redactSecretsDeep`。已接收的真实用户消息引用随本轮执行状态交给模型，`userOverride` 可省略引用并取最近一条合格消息。实际交付的报告校验该引用和本次报告的 URI 与 SHA-256。已通过收尾的用户部分交付会如实结算未完成的直接 Task，仍检查委派结算与回放恢复。
- **复用**（`src/main/agent-runtime/orchestration/ClosingReviewGate.ts`）：裁决按工作状态键缓存。键由申报状态、除报告外的调查记录版本、签名回执、本回合有证据意义的工具结果（读取既有内容的工具按语义摘要集合去重，同一内容重读不翻键；现场观察与外部执行工具即使读数相同也按多重集合每次计入；只读且只写报告的委派对象，即 `writesOnlyReports`，其运行不计入）、Task 与执行状态、权限 revision、capture 状态与恢复故障、活跃委派和主进程确认的条件版本组成；申报措辞、申报引用的报告与工具调用计数不在其中。原样重提或只改写报告（含改引新报告）沿用先前裁决，不再请求模型；新测量、新读取到的新内容、新记录、Task 结算、权限或现场变化才重新复核，并把此前的裁决与其后是否有新工作一并交给复核。
- **收敛**（`src/main/agent-runtime/orchestration/ClosingReviewGate.ts`）：出口不能由 agent 解除的阻塞，按交给用户处理。`turn_complete` 支持 `dryRun: true` 仅调用只读预演（不记声明、不耗复核或停滞计数）；程序硬条件由 `src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts` 的 `collectCompletionGaps` 一次收集，`CompletionChecklistError` 列出每个未满足项（`[类别:对象] 错误码: 原因` 加修法），依赖前项才能评估的项标「待前项满足后评估」。同一份清单在声明之前也给：`task_update` 结算本回合最后一个直接 Task 时（`src/main/agent-runtime/orchestration/TaskRuntimeTools.ts`），工具结果按 `completed` 预演一次并附上清单（`renderCompletionPreview`），先列剩余工作，再列声明时要带的项（如要引用的报告 URI 与 hash），无剩余工作时写明现在可以声明；预演不写声明、不写就绪缓存、不计停滞。收尾只数原地踏步，另有一个兜底，同一回合内任一条件满足即转为交用户决定：
  - **程序清单停滞**：一次拒绝若没有修好上次点名的任何一项，仍未满足的已点名项各记一次停滞（待评估项不计）；同一项累计 `CLOSING_CHECK_STALL_LIMIT`（2）次。未满足项减少或换成别的项是进展，不计；程序拒绝不计入复核的任何计数。
  - **复核停滞**：一次退回（新给出或沿用的，任何动作）与上一次退回之间没有进展，记一次停滞；连续 `CLOSING_REVIEW_STALL_LIMIT`（2）次即暂停。进展按 `closingProgressKey`：调查记录版本（报告与图外记录除外）、签名回执、Task 与执行结果或真实用户消息有变；只做读取、观察或改写报告不算。上一次退回要求更正处置、这次处置已改，也算进展。有进展即清零，复核接受也清零；首次退回从不计停滞。
  - **兜底**：同一回合复核新给出的 `investigate` 或 `correct_disposition` 退回满 `CLOSING_REVIEW_REJECTION_LIMIT`（8）次，不论有无进展，防止复核不断提出新要求；`ask_user`、沿用的裁决与程序拒绝不计。

  暂停的那次结果先写原因（停滞时点名该项及原因），再附 `CLOSING_PAUSE_INSTRUCTION`，要求 General 不再调查、立即写唯一终答，如实说明没有被接受的原因和剩余工作；其后的申报以 `TURN_COMPLETION_INVALID` 拒绝并重复该说明。回合末检查只要求活跃委派已汇合，不再要求声明、获批 Task 结算或现场恢复；未恢复的入口不写终态回执，留待 Capture 的恢复。声明不生效，不写 `approvedExecutionCompletion`，计划保持开启。
- **迟到与换代**：复核期间回合中止、换代或交接，裁决作废并按取消处理；接受前再核对批准的计划未变（`APPROVED_PLAN_CHANGED`）。
- **预算**：复核计入本次执行的用量与期限，不跳过。退回发生在请求预算窗口内时，工具结果附宿主说明：剩余请求不够执行动作时写 Checkpoint 并以 `budget_paused` 收尾；只剩不带工具的最后一次请求时，如实说明本回合将在限额处停下、计划保持开启。
- **回合末检查**（`createApprovedGoalClosingCheck`）：已接受的声明在其后工作状态变化时作废（`# Closing Review Required`）；没有生效声明而上一次被退回时，复述依据与动作（`# Closing Review Pending`）；其余照旧检查活跃委派、未结算的获批 Task、缺失声明与最终领域合同。模型跳过工具直接写总结同样被送回，重复送回同一义务按无进展终止。
- **失败与结束**：超时、无效或不完整的回复与暂时性 Provider 故障由宿主自动重试，一个周期最多 3 次（单次上限 90 秒），间隔 1、2 秒或 Provider 要求的等待（有上限），不超过回合剩余时长，取消立即停止。上一次回复不合格时，重试在材料末尾附上不合格的原因，稳定前缀不变。一个周期用尽时宿主在同一次 `turn_complete` 内再跑一个周期，不要求模型重新申报；再用尽，或遇到路由不可用、材料读不到、Provider 拒绝这类重试无法改变的失败，`ToolExecutor.shouldEndTurnAfterToolResult` 结束本回合（材料超出复核上下文 `CLOSING_REVIEW_CONTEXT_LIMIT` 是模型能改变的：首次告知声明太长、更短的声明可能通过，并保留回合；再次超限才结束本回合），`AgentTurnRunner` 抛出该 `CLOSING_REVIEW_*` 错误，诊断为 `CONVERSATION_CLOSING_REVIEW_FAILED`。成果保留，不写 `approvedExecutionCompletion`，计划保持开启。收尾复核模型在开工前核验：批准调查计划时（`src/main/agent-runtime/interactions/PlanApprovalTransaction.ts`）与获批执行回合准备时，宿主解析收尾复核路由并租用、释放一次凭据（账号路由即确认登录有效）；解析不出或凭据不可用时以 `CLOSING_REVIEW_ROUTE_UNAVAILABLE` 拒绝批准或发送，不产生回合，详情写明复核模型与失败的一步。执行途中凭据失效时，声明在请求复核时以同一个码失败，已取得的成果保留。用户通过对话或当前回合的「插话」提出按现状交付。
- **记录**：申报内容是 `turn_complete` 的参数，裁决（`verdict`、`basis`、动作说明、`reused`、`errorCode`）写入同一工具结果的 `details.closingReview`，随工作过程持久化，重开会话仍在；每次复核请求另有 `closingReview` 控制位的请求快照。

被回合末检查送回的那次回复不是本回合的回复。主进程不改写它的数据；渲染层按 `src/shared/conversation/loopItems.ts` 的同一条规则识别被取代的作答 loop，在工作过程里把它折叠成一张"这版答复未发布"卡片，旧会话同样如此，终答只有最后一次作答。

## Tools 与 Permission（执行侧）

`artifact_read` 按读者看得懂的样子显示 JSON 制品（`readArtifactJsonView`，`src/main/sessions/artifacts/SessionArtifactJsonInspection.ts`）；仍先经过 owning session／委派精确引用、路径、配额、MIME 与 hash 校验。

- 不带指针时：`json-chunks` 拼接后解析；工具回执只有一个文本块时显示该文本块，其余显示整个值。字符串原样显示；装着 JSON 的字符串、对象与数组按两格缩进显示，其中装着 JSON 的字符串逐层展开。分页与 `search` 都在显示的文本上进行。
- `textPointer` 是 RFC 6901 指针，从解码后的根开始走；走到一段装着 JSON 的字符串而后面还有路径时，解析它继续走；可以选中任何值。工具回执从根找不到时，在它唯一的文本块里再走一次。键不存在时报出走到的位置与那里有的键（数组给长度）；走进普通文本时报出该停在哪里。
- `expectedHash` 可省略，返回的 sha256 钉住读到的版本；给了且不符时按 `ARTIFACT_HASH_MISMATCH` 拒绝并写出当前 hash，委派读取写出授权钉住的 hash。子执行自己的工具输出已在写入时绑定精确版本，回执里的正文读取示例只传 URI 和指针，读取时从授权取回完整 hash 校验。
- 原制品 URI/hash 保持，`textView` 另列起始指针、每层解码来源与所显示文本的 UTF-8 字节数/SHA-256 及已知生产截断状态；不能用文本 hash 冒充原文件 hash。
- 指针不能读取其他文件或执行代码；无效 UTF-8、非法 JSON 与非 JSON 制品上的 `textPointer` 明确拒绝，委派仍只读原精确授权 URI/hash。

小文本的 `read_file(pinEvidence: true)` 显式复用既有制品化路径，保留内联结果并返回该读取窗口的会话 URI/hash；默认不额外落盘。整文件 hash/totalLines 不代表窗口已包含全文，截断与分页语义保持。图片制品化在模型结果中直接列出实际图片叶子的 URI/hash；包装 JSON 与图片是独立制品，委派者须逐个显式授予必需叶子，不递归推断授权、不放宽 hash/路径/容量边界。`read_image` 成功时无论结果大小都走这条路径：模型结果保留原始 image block，并列出图片叶子的 URI 与 hash。

成功的 `gpu` 目录查询与原生操作结果即使低于卸货阈值，也通过制品化路径提供会话 URI 和 hash。返回内容与身份记录供追溯，生命周期签名回执单独核验。

- 观察实例只接受目录中可观察的操作。`{operation, args}` 经 CLI `call` 在已绑定的回放执行，主进程恢复并核验入口事件。原生结果超阈值时整体制品化，分页以 `pagination.truncated` 为准。原生图像路由以 image block 返回图片，制品中列出对应 URI 和 hash。
- 子执行仍须显式获得精确引用授权；写入配额失败按既有工具结果交付失败合同处理，不重复执行原生查询。

`artifact_read.search` 对完整选定文本作区分大小写、非重叠的单行字面量检索（1–256 UTF-16 字符，不执行正则或代码）。

- 未指定 JSON 选择器时，产品工具结果若只有一个文本块，直接搜索解码后的文本并返回指针、文本及文件层摘要和已知源截断状态；没有唯一文本块须显式选择，不能猜测。
- 其他普通文本沿原视图搜索，图片拒绝。
- 也可检索显式 JSON 文本视图。
- 返回全视图匹配计数及最多64个有行/UTF-16列定位的摘录，并服从16KiB工具页上限；`limit` 可进一步收窄匹配数量，`next` 指向首个未返回匹配。
- 继续检索必须沿用 URI/hash、全部视图选择参数与同一查询；摘录不等于整行/整份源码覆盖，需按返回定位读取必要原文。
- 合法零匹配、源生产截断、分页截断与读取拒绝分别表达；计数只证明该有界文本中的字面匹配。
- 检索同样要求 `expectedHash`，不增加文件、journal、GPU 或跨会话访问权。

`read_file` 与 `read_image` 成功读取时在正文和 details 返回原始文件字节的 SHA-256（小写 hex）与字节数。

- 文本按行展示仍对同一次完整读取流计算摘要，包含 BOM、原换行与未展示的行；摘要不属于带行号的展示文本。
- 图片摘要对应实际送入模型的 image block 解码字节，不属于缩略图或重编码结果。
- 它们只证明该次读取内容，不能追认历史执行所用的文件；执行前后绑定须有对应时点的来源。
- 取消或读取失败不返回成功摘要，默认文本读取仍拒绝二进制，capture、vision 和路径权限限制不放宽，不用 Shell 文件访问补旁路。

`read_file(mode: audit)` 是同一权限路径上的显式只读文件计算，每个输入必须绑定 `expectedHash`（64位 SHA-256，可带 `sha256:`）。

- 可选 `compareWith: {path, expectedHash}` 的第二路径独立经过权限与 realpath 检查。
- 每份实际读取最多8MiB；文件类型、超限、hash不匹配、取消均拒绝。
- `.rdc` 与 RDOC capture magic 始终拒绝。
- 返回实际原始字节数/hash、前64字节 hex；比较实际完整 Buffer，返回相等与否、首差异偏移和有界 hex 窗口。
- 不执行文件或调用原生，不把 header 解释为完整模块验证。
- 显式 `textComparison: true` 要求全部输入为无NUL合法UTF-8，仅 CRLF→LF，保留 BOM、裸CR及其它字符，另给规范化hash、精确相等判断、共同前后缀行数及有界中间区间。
- 中间区间超限明确 `truncated`，不能冒称完整diff；未截断时所有变化均包含在中间区间，区间外逐行相等。
- 改动由完整的 LF 行组成且补丁未超出审计预览预算时，`comparison.text.unifiedHunk` 给出从第一份到第二份规范化文本的完整补丁，可与原文 hash 一起作为干预输入。未结束的末行发生改变时保留字节与文本比较。
- 摘要与比较基于实际读取快照，不声明磁盘随后不变。
- 审计模式不接受分页，不授予 read-before-edit；默认文本模式不接受审计参数，禁止静默改变读取语义。
- 既有会话制品化机制持久化审计结果，reviewer仍需精确URI/hash授权。

`grep` 对可搜索文件的原始完整行执行 JavaScript 正则；含超长行的文件在独立线程内匹配，超时或取消终止线程并返回错误，不把行首片段的未命中当作整行未命中。匹配长行只返回围绕命中位置的有界预览，正文标明预览被截断，details 的 `truncated` 为 true；它不代表模型读到了整行。原有 2 MiB 文件大小、二进制跳过和结果数量／字节上限不变，搜索结果不能证明被跳过的文件没有匹配。

文本工具判别 RenderDoc 文件头时匹配其实际 64 位 magic；以可打印 `RDOC` 开头的诊断文本仍按普通文本读取。`.rdc` 扩展名、NUL、异常控制字节和大小限制独立生效，改名为日志的二进制 capture 仍拒绝。

`artifact_read.includeRecordedRequest=true` 只允许 owning root 的 full 天花板 profile（内置为 General）对绑定 `expectedHash` 的原生 GPU 工具结果使用。

- 主进程校验原结果 owner/source、operation 与 native identity，再从同一 SessionContextJournal 精确匹配 toolCallId，生成单独的 `recorded-model-gpu-request` URI/hash；默认读取不查询 journal。
- 重复回放的同一请求保留来源，参数冲突、缺失、敏感键或不匹配明确拒绝，不扫描其他会话、请求快照或私有 native 文件，不重跑原生操作，不改写旧输出。
- 凭据只证明原模型记录请求，不能证明原生默认参数解析、实际效果、当前 replay 或实验签名。
- 所有子执行不得访问 journal；父级须显式将新凭据引用授予审查者，旧结果授权不隐式包含新凭据。

同一原生结果可用互斥的 `artifact_read.includeRecordedOperationIndex=true` 生成同 operation 的请求索引。

- 操作名仅来自已校验的锚点，不接受任意 journal 查询；仍只限 owning root 的 full 天花板 profile（内置为 General）。
- 索引覆盖该次读取的全部已提交 SessionContextJournal 内`gpu` 调用的 `operation` 和 `args`，去重 toolCallId 并保留来源、experimentId、记录返回错误及可用原结果引用；同 ID 参数冲突或敏感参数拒绝整个索引，不挑选较新记录。
- coverage 明示请求结构、条目数、锚点请求是否存在、当前 active turn 排除和其他 conversation turn 的 journal 缺口。
- 可见 conversation history 仅提供覆盖元数据，不充当参数备用来源。
- 索引独立 URI/hash 受原配额限制，不能等同全原生调用目录；非结构化 shell、其他工具、UI 生命周期调用及未提交中断段不在其覆盖内，返回状态与引用须另外验证。
- 索引不判断记录相关性。
- 审查者只可通过另行授予的精确索引引用读取，不获得 journal 权限。

索引保留同操作的非法参数请求和错误返回，`request` 为原记录的结构化 GPU 请求，`argumentsShape` 仅说明 object/array/null/missing 等形状，不宣称参数或权限有效；无 args 不补 null/零值。请求指纹覆盖原记录请求（含 experimentId 与额外字段），相同 callId 的请求变化不会被去重掩盖。非法请求数量不等于执行数量。

Builtin 目录以 `BUILTIN_AGENT_TOOL_IDS` 为准（当前 60 ids，含 `shell` / `project_map` / `read_image` / `code_interpreter` / `tool_script` / `artifact_read` / `runtime_context` / `gpu`、五个 `knowledge_*`、四个 `investigation_*` 与 `present_ui`）。主、子 Agent 分别组合自己的终答。工具仍受 Profile、有效权限与路由工具能力限制。`agentRuntime.intelligentUi` 关闭时移除 `present_ui`，自动时由模型选择，必选时预激活工具并在终答门检查本轮成功生成、单独成段的链接。已存历史界面的读取不受开关影响。

- Manifest token 经 `CANONICAL_TOOL_TOKEN_EXPANSIONS` 展开（`read` 含 `read_file`+`read_image`+`artifact_read`，`runtimeContext` 展开为 `runtime_context`，`knowledge` 含五个 Knowledge 工具，`investigation` 含四个 Investigation 工具，`interpreter`/`image`/`shell` 为专用 token）；每组工具只有一个 token，表外的名字既不是具体工具 id、`mcp__*` 也不是通配时诊断为未知 token，不静默 fallback。

`read_image` 在 `visionInputMode !== 'native'` 时 `VISION_INPUT_UNSUPPORTED`。

- tool-result 图像由 `ContextManager.convertToLlm` 剥出并桥成紧随的 user image part；超阈值结果卸货可替换长文本，但必须保留已校验的 image block 供本次模型请求使用，artifact URI 不能替代像素输入。
- 卸货时原图字节写入同一 session 的受控 image artifact，JSON 清单仅保存 URI、hash、MIME 和字节数，避免 base64 触发文本 artifact 单文件上限；清单失败须清理本次新建图像。
- 返回图像的结果一律钉成回执，因此每个 `image-<sha>` 文件都有列出它的回执。`read_image` 的区域读取把原图作为 `evidenceImages` 交给卸货：原图只留作证据、不进模型输入，与裁剪图并列在回执的图像证据标题下；原图无法存储时回执写一行缺口说明，读取本身仍成功。
- 回合内的图片按原生 image part 发送；回合终态写入 session journal 时，每张图片换成指向已存像素的引用（`ContextImageReferences`）：已有回执的工具图引用其 `image-<sha>` 文件，其余（如用户附件）写入内容寻址的 `media-<sha>`。之后的回合按需用 `artifact_read` 重新读取，journal 与后续请求不再携带 base64。
- UI 缩略图只走 session `image-previews` + `conversation:getToolImagePreview`，禁止把大 base64 写入 `resultPreview`。
- `code_interpreter` 执行 Settings 配置的外部解释器，未启用 fail-closed。

重复图像卸货复用同一 owning session 内经 resolver 完整校验且字节 hash、MIME 一致的既有图像；子执行仅复用自己的隔离输出命名空间，不因相同像素取得其他执行或父级的读写权。

- 图像以内容 hash 命名；每次调用仍各写一份带独立 source 的 JSON 清单，并保留本次模型原图输入。
- 内容地址文件 hash 冲突明确失败，不能覆盖；清单失败只移除本次实际新建图像，不能删除复用来源。
- 硬链接、符号链接、MIME、文件/会话配额及委派检查保持原拒绝边界，配额仍按真实文件逐项计量；复用只避免新增副本，不追溯释放既有占用。
- 相同像素仅证明 payload 相同，不证明 replay 连续性、实验阶段或相同来源。

`native-structured` 路由：冻结有效工具集里的内置工具从首个请求起全部发送，回合内不变；只有 `mcp__*` 工具延迟，经 `tool_search` 等契约路径激活。直接调用一个在授权范围内但尚未激活的 MCP 工具，由这次调用激活它并照常执行，参数不合 schema 时报错附上该工具的参数 schema。交接声明 `requiredToolIds` 中、且仍在接收方冻结工具集内的 MCP 工具预先激活。天花板、Skill 与 Policy 过滤均在预激活之前执行。

`investigation_list` 的 `kind` / `status` 可选；传 `any` 或省略即包含全部对应值，其他允许值作精确过滤。工具目录列出允许值，未知值须明确拒绝，不能把错误输入解释成“本会话无调查产物”。

Run 记录（`src/main/sessions/run/runRecord/`）是 discriminated union `kind: conversation|mission` + `profileId`，不带格式版本，没有 `mode` / `lastStage` / `runtime.workflow_stage`。

- 产品只读 `run.json`，严格 schema 拒绝其他格式写下的文件（`STORAGE_CORRUPT`，保留源文件）；只有 `run.yaml` 的目录报 `STORAGE_SCHEMA`，不在读取时迁移。
- `kind: mission` 来自冻结的 `completion-contract: investigation-report`，`mission` 来自预载 Skill 的 `investigation-mission`，不必等于 `profileId`。
- 没有该合同时新写为 conversation，不按 profile id 推断。
- conversation 的 `captures=[]` 且不消费 investigation sidecar。
- 见 `ARCHITECTURE.md` 裁决 I。

Prompt 仅依据 route 最终实际注入的工具生成能力说明。text-only route 的有效工具集为空，不得列出或模仿工具调用。`tool_search` 无结果时返回 `NO_MATCH_IN_EFFECTIVE_TOOL_SET`、`authoritative: true` 与工具集 fingerprint；fingerprint 未变化时重复同一搜索属于无进展。

执行前先经准入 `validateToolArguments`，再进入 Permission/人工审批，无效请求不展示审批：

- 参数文本不是 JSON 对象时返回 `TOOL_ARGUMENTS_INVALID`。
- `toolValidator.validate` 用 Ajv（JSON Schema 2020-12，`ajv-formats` 校验 `format`）按 schema 校验参数，校验器按 schema 规范 JSON 的 hash 缓存；校验前按显式规则温和转换类型不符的标量（路径、命令、URL 类参数除外），缺省字段按 `default` 补齐；schema 深度超过 12 或节点超过 256 时不编译，参数中对象超过 64 个键或数组超过 256 项时拒绝。参数校验与工具自身的语义参数校验（`validateArgs`）失败都返回 `TOOL_SCHEMA_VIOLATION`，消息带失败字段的 `args.` 路径。
- 内置工具的 schema 在 `RuntimeToolAssembly.resolveRuntimeTools` 装配工具集时以 Ajv strict 模式编译一次（`toolValidator.assertCompilable`），编译失败使装配失败，而不是让该工具的每次调用失败；MCP 工具服务器声明的 schema 在连接时经 `compileMcpInputSchema`（`toolValidator.compileExternal`）编译一次，参数按它校验（`AgentTool.argumentSchema`），编译不过的工具不提供给模型，并以 `MCP_TOOL_SCHEMA_UNSUPPORTED` 写入服务器状态的 `unavailableTools`，其他工具照常可用。

`shell` 只接收非空 `command` 和可选 `timeout`。`gpu` 的参数按本回合冻结的能力生成。`CompiledPolicy.deniedTools` 和 `approvalFloorByTool` 分别约束两种工具，单独限制 `shell` 的策略不能限制 `gpu`。旧工具名、原生操作名、目录请求和生命周期动作均不能充当策略的工具键，非法策略保留原件并报告错误。

工具行为只读工具自己声明的 `AgentTool.spec`（`src/main/agent-runtime/agent/AgentTool.ts`），执行器与权限层（`AgentPermissionPolicy`、权限审核证据）都不按工具名分支；每个内置工具都声明 spec，MCP 工具共用声明的默认 `MCP_TOOL_SPEC`（`exclusive`）。spec 特征：

| 特征 | 含义 |
|---|---|
| `concurrency`（必填） | 并发类：`shared` 可与同组并行调用并发、取共享资源锁；`exclusive` 独占执行与资源锁；`orchestration-parallel` / `orchestration-serial` 只派发或等待，前者可并行、后者独占调度，二者都不取资源锁（委派出的效果自行取锁） |
| `interaction` | 宿主代为发起的人工提问：`user-input`（`ask_user`）或 `plan-review`（`plan_artifact`，用户批准的结果结束规划回合） |
| `presentation` | 结果呈现：`pinEvidence` 小于卸货阈值也保留证据 URI/hash；`keepErrorResults` 错误结果同样制品化；`deliversNativeFailure` 原生 GPU 失败的交付结果以证据制品返回 |
| `access` | 动态工具声明当前实例的最高 `ToolAccess`，静态工具沿用 `TOOL_ACCESS`。能力预筛后，装配与权限层都按该实例复核 Profile 上限。 |
| `capture` | `discovery` 声明目录可见范围。`live` 判断是否需要检查现场控制器。`recovers` 标记恢复请求，宿主在授权后、取锁前 join 受影响的子执行。 |
| `shellCommand` | 持有宿主 shell 命令文本的参数名：灾难硬拒绝、文件工具绕行检查、命令前缀规则、风险分析与例行命令集都作用于它 |
| `knowledgeRoots` | `read-access` 把冻结 Knowledge 根并入本次临时可读根；`reference` 只在执行上下文传入供引用格式化 |
| `dispatchesSubagent` / `activatesDeferredTools` | 每次调用预留一个 subagent 预算 / 成功结果激活其列出的 deferred 工具 |

`tool_search` 从执行映射读取 `category`、实际 `access` 与参数 schema。`requiresApproval` 由工具声明、效果及 Access 推导，反映默认审批要求。当前权限模式和策略仍由宿主在调用时检查。

### 工具脚本 `tool_script`

输入为 `{ code, description }`：`code` 是一个 async 函数体（ES2023），在专用 `worker_threads` 里的 QuickJS（WASM）中运行，一次脚本一个 worker，结束即终止。沙箱在标准内置对象之外只有 `tools.call(toolId, args)` 与 `print(...values)`，没有文件、网络、进程、模块、定时器。只有 General 与 Executor 持有它。

- `tools.call` 返回 `{ text, data, evidence }`。`text` 是工具结果全文（未截断、未制品化）；`data` 是 `gpu` 原生操作的数据对象或 `project_map` 的结构化结果，其他工具为 `null`；`evidence` 是本次调用已留存结果的 `{ ref, hash }`，没有则为 `null`。失败、拒绝、取消以带 `code`、`message` 的 Error 拒绝。调用使回放失效而由宿主恢复时，`text` 或 `message` 末尾带 `runtimeRecovery`，脚本结果也向模型逐条列出。图像不交给脚本。
- 嵌套调用经同一个执行器（`orchestration/NestedToolCalls.ts`）：准入、权限与审批、资源锁、回执与证据、观察、预算、Hook、事件与直接调用一致；调用 ID 为 `<脚本调用 ID>.<序号>`。`tool_script` 自身是 `orchestration-serial`，不持资源锁。
- 不可在脚本中调用：声明 `interaction`、`dispatchesSubagent`、`activatesDeferredTools`、`category: task` 或任一 `orchestration-*` 并发类的工具（`TOOL_SCRIPT_TOOL_FORBIDDEN`）。本回合不可用的工具仍然不可用。
- 宿主限额（`TOOL_SCRIPT_LIMITS`）：VM 全部内存 256 MiB（由 WebAssembly 内存上限强制）；VM 实际执行时间 30 秒（等待工具不计）；每脚本 200 次调用、同时在途 8 个；单个嵌套结果进入 VM 不超过 16 MiB；打印与返回值合计不超过 4 MiB。各自对应 `TOOL_SCRIPT_MEMORY_LIMIT`、`TOOL_SCRIPT_CPU_LIMIT`、`TOOL_SCRIPT_CALL_LIMIT`、`TOOL_SCRIPT_RESULT_TOO_LARGE`、`TOOL_SCRIPT_OUTPUT_LIMIT`；脚本异常为 `TOOL_SCRIPT_ERROR`，沙箱故障为 `TOOL_SCRIPT_RUNTIME_FAILED`。中断处理器之外，宿主超时后终止 worker。
- 脚本失败、超限或回合取消时立即终止 worker，排队的调用不再开始；取消时在途嵌套调用收到同一取消信号，全部结束后才返回结果。脚本结束时仍在途的调用（漏写 `await`）同样等到结束，结果中列出。
- 给模型的结果是打印文本、返回值 JSON（不缩进，由对象组成的数组每个元素一行）和一行事实（调用数、失败数、耗时）；出错时为带用户代码行号的错误与此前的打印内容，之后走通常的结果制品化。嵌套结果不进入模型消息历史。
- 脚本的工具结果消息另带 `nestedExchanges`（每次嵌套调用与它的结果，图像只留哈希），由执行器写入，随会话日志和压缩归档保存。按工具调用或结果扫描消息的宿主检查经 `src/main/runtime/nestedToolExchanges.ts` 读取，嵌套调用与直接调用同等对待：回放还原失败、收尾复核取材（`tool_script` 自身不计为取证结果）、压缩事实中的失败、已记录的 GPU 请求及其索引、终止回合的工具回执。该字段不进入 Provider 请求，`artifact_read` 按 `journalMessage` 读回时也去掉。

同轮工具并发：只有 `concurrency` 为 `shared` 或 `orchestration-parallel` 的调用才安全，未解析到工具的调用不安全。

- `AgentLoop` 经 `ToolCallDispatch` 把同一条助手消息的调用交给 `ConcurrentToolScheduler`，只并发**连续**安全组（`toolConcurrency.ts`）；`subagent` 是 `orchestration-parallel`，调度器不按是否需要 GPU lease 区分，需 GPU lease 的 child 由 delegated lease 保证独占：同一 parent 已有 live delegated lease 时，再次授予以 `GPU_LEASE_DUAL_OWNER` 拒绝。
- 离线 `subagent` 没有 `gpu` 工具，其 `runtime_context` 不返回回放载荷。通用命令工具不接收 GPU binding。
- `domainExtensions.gpu.requiresLease=true` 只申请借用。目标 Profile 必须显式包含 `gpu`，父级策略允许，且能取得受父回合与版本约束的 delegated lease。子回合在准备阶段再核对 Profile、Skill、策略及实际租约。
- 禁止并发 GPU 双 owner。
- `callIndex` 稳定回填。
- `reserveDispatchBudget` 在 dispatch 前原子扣减 `maxToolCalls` / `maxSubagents` / wall clock；失败整组不开，拒绝结果写明还剩几次、这一组要几次，模型可以缩小后重发。
- 组内部分失败不连坐已发出调用，但不得继续开新组。
- abort 必须 `Promise.allSettled` join。

`subagent` 只接受有界 Delegation Capsule：goal/task/scope、带 sourceRefs/qualification 的 acceptedFacts、hypotheses、challengeRefs、带理由/适用/重验条件的 negativePaths、inputArtifactRefs、outputRequirements、stopConditions、requiredSkillIds 和 budget；可选 subjectIds 按对象指定委派主体，可选 domainExtensions 仅申请能力。

- 缺字段、超限或非法引用 fail-closed。
- 父级需把子级实际要读的精确 `session://` contentUri 放入冻结引用；scope 正文里的 ID 不是读取授权，缺引用的子级读取继续拒绝。
- 按对象委派（`admitDelegationSubjects`）：`subjectIds` 里的 Claim、Experiment、Evidence ID，或其 evidence 类交付物列出记录的 Task ID，在派发前解析到唯一一条当前记录，解析不到以 `DELEGATION_SUBJECT_UNRESOLVED` 拒绝。解析出的记录并入 `inputArtifactRefs` 后冻结，再走下述证据闭包。`inputArtifactRefs` 只需手授没有被任何记录引用的原始产物。
- 审查材料准入：目标 Agent 预载或 Capsule 要求 `skeptic-review` 时，每个主体按 `REVIEW_MATERIALS`（`src/main/investigation/reviewMaterials.ts`）核对必需材料：因果结论、反事实主张与 Experiment 需要当前 Experiment 和五份可验证的签名回执，其余主张需要所引 Evidence 及其可按记录 hash 读取的原始测量或图像。缺任一项以 `DELEGATION_MATERIALS_MISSING` 拒绝并逐项列出「主体：材料与原因」，不创建子执行；材料齐全时由证据闭包授予，仍受父级授权与上限约束。`skeptic-review` 的检查项与这张表逐项一致，由测试保证。
- 局部预算须覆盖计划内的读、写与完成调用。
- compiler 只向 system PromptPlan 加入 runtime 编写的解释规则，完整 Capsule 数据进入隔离子执行的 user 输入，不复制父历史。
- 必需 Skill 在 prepareTurn 预载并冻结。

子执行输入同时提供主进程实际冻结的获授 URI／hash 对照，供读取和后续引用；它只投影已有授权，不授予新来源，也不接受不匹配的 hash。

子执行 artifact_read 只读取显式授予且 hash 冻结的同一所属 Session 引用，嵌套委派取子集。

- 调查记录 ID 不是读取授权，唯一例外是下述证据闭包：每次带父会话的委派派发时，主进程从已授予的调查记录沿引用关系补授其依赖的有效记录与原始制品（证据的 WorldState 与工具输出、实验的签名执行回执与验证证据、Challenge 与报告的目标，以及指向所跟随 Claim、证据或实验的开放 Challenge），并把已授予或已补授的工具回执展开为它列出的图像（模型所见图像与区域读取的原图，`toolReceiptImageRefs`），每次最多补 64 项（`REVIEW_CLOSURE_MAX_ADDED_REFS`）。实验的材料整套补授且不占上限：实验记录、各阶段 WorldState、绑定在这些 WorldState 上的 Evidence 及其原始读数、签名回执及其图像、撤销核验证据；其中有项不在父级授权内时以 `DELEGATION_MATERIALS_MISSING` 逐项点名拒绝，不创建子执行。嵌套委派只补父级已获授的引用；未补授项及原因既写入子执行输入，也以 `notGranted` 随子执行结果回到父回合。子执行失败或被取消时，它已写下的记录、工具输出与回执以 `writtenBeforeStop` 随结果回到父回合（最近 64 项，更早的只计数），下一次委派可直接授予，不重做。
- 工具图像（`image-<sha>`）按产生它的回执引用：委派 Capsule 与 Evidence 的 `artifactRefs` 引用工具图像时，同一组引用里须有列出它的回执，否则以 `ARTIFACT_IMAGE_RECEIPT_MISSING` 拒绝（`assertImageRefsReceipted`）。不做图像到回执的反向查找。
- 子执行调查输出保存到原调查，输入引用的读权限不授予覆盖权限；子执行只能更新自己写的输出，以及同一 Task 此前的执行写下的调查记录（执行结算时由主进程把写入的记录 URI 与 hash 存入 `writtenArtifacts`，下一次执行授权时据此继承覆盖权，嵌套委派不超过上层持有的范围）。例外两种：签名实验的执行者以同一 experimentId 把父级写的设计结算为 `recorded`、`rolled_back`、`failed` 或 `aborted`；复审把授权内任何开放的 Challenge（包括证据闭包送达、委派未点名的）以同一 challengeId 写成 `resolved` 或 `wont_fix`，主进程自动接替当前开放版本，并沿用原记录的目标、类型、陈述与后续检查（`settleDelegatedChallenge`）。记录可以按 artifactId、内容 URI 或记录 ID（worldStateId、evidenceId、claimId、experimentId、challengeId、checkpointId）引用：`investigation_read` 把记录 ID 解析为当前版本，子执行读到的是授权里最新的版本；`investigation_write` 的 `sourceRefs`、`supersedes` 与 `worldStateId` 接受这三种写法，`sourceRefs` 按 `expectedHash` 解析到对应版本、省略时固定当前版本及其 hash，落盘的出处始终是 artifactId。写入者有权修订的记录（所属会话的任何记录，子执行自己的输出与继承的输出）再次按记录 ID、已有 artifactId 或 `supersedes`（任一旧版本）写入时，主进程写成对当前版本的新版本，结果列出 `revised` 行。程序已持有答案的字段省略时代为填写并在结果里列出 `filled` 行：`mission`（取自记录、其引用或会话内唯一的 Mission，推不出时拒绝并列出可选值）、ready 写入省略的 `sourceRefs`（正文引用的各记录当前版本；子执行只引用被授权的版本，正文没有可引用的记录时拒绝）、投影 Claim 的 `compactProvenance` 来源等级、Evidence 的 `claimIds`（缺省为空，Claim 经自己的 `evidenceIds` 连到证据）；模型给出的值与事实不符仍被拒绝。子执行重用不属于自己的记录 ID 时，`INVESTIGATION_DUPLICATE_ID` 提示改用新 ID 并在来源里引用原记录，或把修订交回委派方；其余重复 ID 的拒绝点名占用该 ID 的记录种类、artifactId 与状态。
- 退出撤销临时访问权，已保存产物继续归原 Session 所有。

建立委派来源授权时，主进程确认某个来源不存在，须在同步结果或后台结果中直接返回 `ARTIFACT_NOT_FOUND` 与原诊断，并保留完整执行制品；不得自动删去或替换该引用。子执行自身的任意失败文本仍不提升为主进程诊断。

子执行读取未授予的 URI 返回 `ARTIFACT_SESSION_DENIED`；URI 已授予但请求的 expectedHash 与冻结版本不同则返回 `ARTIFACT_HASH_MISMATCH`。两种情况均不读取内容，也不自动改写引用或降低版本校验。

Temporary 外部路径只经当前 `ToolExecutionContext.temporaryAllowedPathRoots`，不得全局泄漏。

独立 Challenge 的目标引用与制品来源是两种关系：`record.targetRef` 指向被审查论断，`investigation_write.sourceRefs` 以已授权 Investigation `artifactId/expectedHash` 证明来源。`ready` 要求后者非空；`record.status=open` 不妨碍合格审查制品为 ready。子级可在原授权内容范围内读取 manifest/hash 并引用，未读取的元数据不是外部输入缺口；缺授权或预算不足时保持 Partial，不放宽来源检查或重置旧审查预算。

Slash 命令是 runtime 输入，不绕过 profile 权限。

- 基线：`/help` `/context` `/memory` `/agents` `/skills` `/mcp` `/status` `/model`。
- `/model` 参数为 `[provider:model|modelId|default]`；`default` 跟随当前 Agent 配置，与 Composer 底栏共用 EffectiveCatalog + `isAgentToolExecutableModel` 可选集。
- 裸 `default` 先于模型 id 解析，真名叫 `default` 的模型用 canonical `provider:model`。
- `/permissions` 读 runtime 当前强制的档位（`RuntimePermissionStateService`），带参数时经 Composer 同一条档位切换路径。
- `/mcp` 列出当前项目已配置的 server 与连接池里的实时状态；`/mcp settings` 打开 MCP 设置。
- `/mcp connect <server>` 与 `/mcp disconnect <server>` 经回合使用的同一个 `McpConnectionCoordinator`（`connectServer` / `disconnectServer`）：connect 连入项目当前连接池（没有时为它单开一个），清除该 server 的失败退避后立即重试，连接时照常执行信任检查；未信任的项目 server 先走与设置页相同的信任对话框（`confirmMcpTrust`），拒绝即不连接。disconnect 不动正被运行中回合持有的连接池，进程未确认退出时如实说明；之后需要它的回合会重新连接。失败原样报告，不报成功。
- 命令输出（结果消息、`/help` 与命令列表的说明）按当时的应用语言生成，文案在 `src/main/commands/commandMessages.ts`，`check:i18n` 校验中英一致。

权限模式：`Default` / `Auto-review` / `Full access` / `Custom`；主进程权威。可读根、可写根和命令前缀只在 Custom 生效，并在 Settings 的 Custom 规则里保存，保存以主进程确认为准。即使 Full access：二进制/`.rdc` 拒绝进对话、realpath 约束、灾难性 shell 硬拒绝（按平台分集）、公网出网（`web_*`、远程图片、favicon）只经 `fetchPublic`，SSRF fail-closed。 GPU Tool 的内容寻址产物库（`<userResourceRoot>/gpu-tool-intermediate/artifacts`，文件名即内容 SHA-256）里单个具名文件在任何模式下都免除额外的路径读取审批。`read_file`、`read_image` 与原生 GPU 的读输入都可用，`gpu` 实例仍按自身 Access 审批。读前核对内容哈希等于文件名，不能列目录、搜索或写入（`src/main/runtime/gpuArtifactStore.ts`）。`web_search` 按设置里的搜索服务列表依次尝试（服务事实在 `src/shared/web-search/searchServices.json`），限速、失败或结果不提查询词时换下一家并暂时跳过失败的那家，结果写明由谁返回；都没搜到时如实说明。带 key 或请求体的请求只发往该 https 地址本身，遇到重定向即失败。agent `shell` 每次新进程，不提供 `run_in_background`。

`web_fetch` 的来源覆盖和输出窗口分别计量：每次通过同一逐跳 DNS pin 路径读取最多 2 MiB 的完整 UTF-8 来源，接收阶段即执行大小限制；每页正文最多 160 KiB。

- 返回完整来源的 `sourceHash`、字节量和 UTF-16 `page.nextOffset`。
- 续页必须给出 `offset` 与 `expectedSourceHash`，重新读取来源并验完整 hash，来源改变、越界或拆开 surrogate pair 均拒绝；不得拼接不同响应或将截断前缀标为全文。
- 无另一路缓存/下载器，不接受调用者自定义 headers、secret 或大小上限。
- 超过完整来源硬界、非法 UTF-8 和取消须明确失败。
- HTTP 非 2xx 保留实际 status，不能把其诊断正文当权威资料；来源 hash 与外层工具制品 hash 分别标明。
- 分页的重复请求和成本计入实际工具预算。

解释器已返回的执行结果，无论成功、非零退出或超时，均沿同一 `ToolResultArtifactizer` / session resolver 固定保存，短输出也返回精确 URI/hash；不能因小于自动卸货阈值而只留下转录。

- `details.invocation` 记录实际传给 `-c` 的原样源码、UTF-8 SHA256、规范语言与本机参数前缀，`exitReason` 与 `exitCode` 来自 ProcessSupervisor 的观察；不保存解释器环境变量。
- 输出截断标志仍必须核对，摘要、等价脚本或新执行不能冒充旧运行的全文回执。
- 该记录证明本机工具所观察的执行输入和返回，不证明 GPU 运算、语义正确或独立复算。
- 受控引用继续按 owning session、hash、配额及显式子级授权读取；持久化失败保留实际已执行事实并禁止仅因落盘错误重跑。
- 配置拒绝等未启动执行仍明确拒绝，不制造执行回执；不追改旧结果。

## Skills 工具收窄

见产品文 [`../product/scoped-runtime-resources.md`](../product/scoped-runtime-resources.md) 与 `ARCHITECTURE.md` Invariant：

```text
allowedTools = ∩(skill_i) ∩ runtimeAllowlist
```

空 `allowed-tools` 不收窄。结束回合、跟踪 Task 的工具（`turn_complete`、`subagent_report`、`task_*`）不受收窄，否则带 `allowed-tools` 的方法会让回合无法收口；`subagent` 仍受收窄，独立复核方法借此不能再委派。实现：`intersectSkillAllowedTools` + `combineActiveSkillAllowlists`（`RuntimeToolPolicy`）。

## Hooks

唯一引擎是 `HookEngine`。

- 逐文件解析 `*.hook.yml`：单个文件格式不合法时只把它记入 `invalidFiles()` 并作为 Runtime overview 诊断显示，其余 hook 照常加载与分发。
- 分发根：`resources/agent-runtime/hooks`（builtin，默认不附带内置子进程 Hook）< `~/.gpu-agent/hooks` < `<project>/.gpu-agent/hooks`，与 `ScopedResourceResolver` 同序。
- 每次分发（含每个工具调用）都先 `load`：hook 文件只在三个分发根的戳（`.hook.yml` 文件名及各自的修改时间与大小，`externalInput.directoryStamp`）变化后才重新解析，应用内写入或删除 hook 时 `reloadFiles` 直接失效，磁盘上的修改在下一次分发生效；无效文件诊断随解析结果保留。
- 信任不缓存：user/project hook 的 trust 指纹（解析出的定义、引用文件、executable）与信任记录每次 `load` 照旧重算；builtin hook 按 scope 信任，不计算完整指纹。
- Hook trust 指纹、builtin/user/project 信任规则与旧 trust 失效见 [permissions.md](permissions.md)「Hook Trust」。
- 接线事件（12 canonical）：`session.before-start` / `session.after-end`、`turn.before-start` / `turn.after-end`、`tool.before-call` / `tool.after-call` / `tool.on-error`、`context.before-compact` / `context.after-compact`、`agent.before-handoff` / `agent.after-handoff`、`permission.denied`。
- 禁止第二套 `AgentHooks`。

## Declared Continue and Execution Offer

handoff 名称来自声明的 `label` 与可选 `labelTranslations`（`zh-CN` / `en`），UI 不按目标 Agent 替换名称。译文随声明、计划选项及历史建议行冻结，仅用于展示；缺少对应语言时显示基础 label。批准及交接仅提交 agent+label，译文不写入批准身份或 execution offer。声明改名后旧计划若不再匹配，须修订或重新规划并批准；不迁移批准、不匹配旧名称别名。

`AgentHandoffDefinition` 只是 Copilot 式 UI 声明（label / labelTranslations / agent / prompt / promptTranslations / send / surface / requiredSkillIds / requiredToolIds）。发出的消息按批准或交接时的界面语言从 `prompt` 与 `promptTranslations` 选定并冻结进 execution offer；恢复时冻结文本须仍是声明的某一语言版本，否则不提供续接。

- handoff 只接受上面列出的字段，出现其他字段时整份 manifest 判无效。
- 人点回合结束的建议行时，主进程 `applyDeclaredHandoff` 校验选项属于当前（或提出 offer 的）profile，触发 `agent.before-handoff` / `agent.after-handoff`，写入 `<sessionPath>/execution-offer.json`，并 persist `session.agentId`。
- 计划门的批准不走这条链，而是一次 `PlanApprovalTransaction`（见下）。
- 不存在 `agent_handoff` 工具，也不存在 `prepared → committed → consumed` 状态机。

计划门是另一条人机停顿：`plan_artifact` 写活计划并挂起，`approval.requested kind=plan_review`；拒绝意见回同一 tool result。

- 批准是一次主进程事务 `PlanApprovalTransaction`，`conversation:answerPlanReview(approve)` 携带 `reviewId`、`expectedPlanHash`、`handoff{agent,label}`、`model`、`controls` 与 `baseRevision`，按序执行：
  1. 核对审批、owning turn、计划 hash 与会话 revision（旧 hash 报 `PLAN_HASH_MISMATCH`，旧 revision 报 `SESSION_REVISION_STALE`）；
  2. 按目标 Agent 校验模型与参数。跟随时保留空覆盖，使用目标 Agent 的默认推理档位；
  3. `agent.before-handoff`，可否决（`HOOK_DENIED`）；
  4. 暂存冻结计划、plan-state、execution offer 与会话的 `agentId` / `modelOverride` / `turnControls`；
  5. 按此顺序提交并记录前像，任一步失败逆序撤销全部已提交步骤；
  6. 提交后 `agent.after-handoff`，失败只产生会话运行日志诊断、不回滚，与其它 after 事件一致。
- 声明（`findDeclaredHandoff`）每次批准只查一次。
- 提交成功后写入 `TurnHandle.approvedPlan`，确认冻结版本与执行目标。批准失败经 IPC 统一错误出口返回登记码。
- 审批决定的时间权威是匹配 `plan-state` 在 approved 状态下的 `updatedAt`；offer 的 `approvedAt` 从该值生成，后续声明交接必须保留同一批准的时间，不能用点击交接的当前时间补写。
- prepareTurn 在核对批准状态、target 与计划 URI/hash 后，从该决定投影原时间（epoch milliseconds 与 UTC）到已批准交接事实；历史 offer 的错误交接时间不覆盖审批决定，也不重写历史记录，供执行者核对计划期限，后续回合、重试和重启不续预算。
- 执行回合以 `completed` 或 `partial` 结束时，会话上下文日志写入 `approvedExecutionCompletion`，offer 随之关闭（`ConversationTurnRunner.terminalContextEntry`）。partial 是写明了不确定点的交付，是否开新一轮由用户决定。`blocked` 不关闭 offer，计划保持开启以便继续。
- 回合成功终态把冻结 `profileHandoffs` 中 `surface` 为 `turn-end`（或省略）的声明快照到 assistant `handoffSuggestions`。
- `plan-gate` 只出现在计划门。
- 无声明即无按钮。

`send: true` 在计划门由主进程发送，普通建议由 Composer 发送。`send: false` 只预填。

- `answerPlanReview` 等规划回合正常结束后调用 `ConversationService.sendMessage`，携带 `planReference: execute` 与冻结的 prompt，使用所属会话已提交的 Agent、模型和参数。返回审批结果和已启动回合。启动失败保留批准，原计划面板可重试未发送的版本，重试不再运行交接 Hook。
- 原草稿、附件与临时 Skill 不参与自动交接，失败也不被配套 prompt 覆盖。
- 未提交才可重试，结果不明按 requestId 对账；迟到结果不得写进别的 session。
- 手动改 Composer Agent pill 不写 offer、不预载调查 Skill。
- prepareTurn 仅在 Agent、批准 handoff target 及冻结计划 URI/hash 与 execution offer 一致时，把声明 `requiredSkillIds` 并入 PromptPlan preload，并追加 volatile 的已批准交接事实（source/target/plan 引用）。
- 它不改变工具、权限或 GPU lease；历史 Mission 规划消息仍作为历史处理。
- `handoff` / `agent` / `agent_handoff` token 拒绝。

## GPU / Capture

无内置 GPU toolchain。

- Settings `tooling.gpuCli` 指向同一安装中的 Python 与 `cli/run_cli.py`。`gpu` 按冻结的目录、权限和所属 lease 执行。产品层拦截试图通过 `shell.command` 操作 GPU 的请求。
- 访问当前会话的回放取决于冻结的工具身份、Profile、租约与运行时策略。切换 capture 或使用计划的恢复控制器时核对计划冻结的输入与设备。
- `TurnPreparationService` 先确定 `orchestratorOnly` 和委派范围，冻结 `GpuToolCapabilities`。`EffectiveRuntimePlan` 的指纹包含能力声明、策略和绑定。Prompt、Provider schema、`tool_search` 和执行器使用同一套工具。实际执行时只为已提交的 session 和 run 重新绑定闭包，权限模式变化不扩大能力。
- Mission 直接使用 `runtime_context` 查看会话身份，委派 Executor 观察回放。Executor 的上限取父子较窄者。`read-only` 和 `workspace-write` 取得观察实例，`full` 才能取得执行实例。两者都不持有 Capture 生命周期。观察调用只使用临时输出，并恢复、核验入口事件。执行实例可以带 `experimentId`，继续遵守干预回执与撤销合同。
- 获批执行期 General 只持有目录、离线诊断与获授权的控制，现场查询、预览和操作交给 Executor。普通 General 有回放时按上限观察或执行，离线保留诊断，隔离时保留受控恢复。`capture_restore` 和 `capture_recover` 仅限 full General，`capture_select` 与 `capture_compare` 还要求获批的输入范围。
- 模型通过 `{operation, args}` 直接调用已知操作，通过 `{discovery}` 查找未知操作或补充参数契约，通过 `{action, ...}` 请求已装配的诊断或控制。同一实例的不同请求统一按最高 Access 决定审批基线，路径授权、覆盖、互斥、恢复与签名另由宿主检查。
- 选择只接收批准的 inputId；路径、设备、context 和 lease 由主进程核验，不由模型填写。
- 身份变化后重新准备，并以签名 epoch 链保留原计划与消费。PromptPlan 不携带运行时身份，重新准备只换 GPU binding 与计划指纹，回合内 instructions 逐字节不变；新 binding 指纹与上一 epoch 相同时以 `GPU_REPREPARE_IDENTITY_UNCHANGED` 拒绝。
- 仓库不硬编码本机安装路径；Local + Android-origin capture 不得静默 fallback remote。

GPU runtime context 仅绑定 per-session lease（`GpuRuntimeContextRegistry`），工具路径经 `assertGpuContextLeaseOwnership`，不得回退 parent。delegated lease 的授予、撤销证明与隔离，以及禁止恢复 `legacyGlobalMirror` / `getGpuRuntimeContext` 全局 API，见 [permissions.md](permissions.md)「GPU Context Lease」。未请求 `domainExtensions.gpu` 的 child 在 allowlist 编译期不得看到 `gpu`（`runtime_context` 保留但不返回 gpu 载荷）。

## Model Capability（摘要）

`EffectiveCatalogService` 是唯一能力权威。

- Composer 跟已提交 Agent route revision，不跟乐观 Settings 投影。
- Agent/Composer 可执行模型必须通过共享 `isAgentToolExecutableModel` gate（source-backed `toolCalling.supported` + 已实现 structured-tool adapter + 账户 available）；`unknown`/`unsupported` 只留在 Settings catalog。
- Context 计量相位：`Preparing` → `Current request ~` → `Actual` / idle `Last actual`。
- 缩窗在执行拥有的首次或后续安全请求边界安装派生窗口，准备阶段只测量权威历史。
- 完整 UI 计量与控件语义见 `docs/ui/workbench-and-transcript.md`。

## 相关源码

- `src/main/agent-runtime/orchestration/` — Orchestrator façade、TurnCoordinator、DeferredTools
- `src/main/agent-runtime/EffectiveRuntimePlan.ts` — 冻结 plan
- `src/main/gpu-tool/GpuRuntimeContextRegistry.ts` — per-session GPU lease
- `src/main/runtime/ProcessSupervisor.ts`、`src/main/lifecycle/ShutdownCoordinator.ts`
- `src/main/agent-runtime/` — prompt、providers、permissions、tools
- `src/main/conversation/` — Conversation、journal、Work Process 策略


## 通用 Harness 与声明续跑

General 为默认通用工作身份。核心正文只负责可信上下文、授权、持续执行、Skill 发现与收口；领域名称可留在能力目录。renderdoc-investigation 按调查目标选择 Mission，普通术语问答不强制路由。Mission 共用 investigation-planning 的计划结构，按规模填写：正文写给用户读，执行引用放进 `plan_artifact` 的结构化字段或正文末尾的 `## Execution references`，标题、摘要与正文里的内部引用由 `plan_artifact` 以 `PLAN_BODY_INTERNAL_REFERENCE` 拒绝；Knowledge 相似性仅是检查线索。

Plan 经 session artifact plans 类别版本化：同意前覆盖 `session://plans/plan.md`，同意后冻结 `plan-<ISO>-<hash8>.md`，历史文件不迁移或删除。

- 批准写入 execution offer；prepareTurn 仅当 hash 与 target 匹配时预载声明 Skill。
- 通用 turn 仅调用 TurnCompletionValidator。
- Mission Loop 由 General 终答写缺口、用户切回 Mission、新计划、再批准、再点 Execute 组成；runtime 不按身份 / depth / 正文开下一轮。
- Mission 额度耗尽但未完成时可通过 `budget_paused` 结束 turn，绝不提升领域报告状态；准入条件见「Task 执行、消息与资源生命周期」中 `turn_complete` 一节。

普通 Capsule 省略领域扩展且没有 GPU Lease prompt 段；仅 GPU 模块接受 domainExtensions.gpu.requiresLease=true 并注入租约上下文。缺省无 GPU；同一 live context 的租约独占覆盖完整子执行区间，其他安全工作仍可并行；finally 撤销须携带停止证明，否则隔离父资源；旧顶层字段拒绝，不保留双轨。


### Harness、领域与上下文边界

通用完成检查不按身份或 depth 推断 Mission Loop。handoff Hook 只由用户批准计划门（`PlanApprovalTransaction`）或点击声明续跑（`applyDeclaredHandoff`）触发。获批计划携带主进程生成的 Mission 合同，General 执行时继承领域完成校验。Checkpoint、实验回执和相关 Challenge 在领域服务校验。`investigation_write` 写入同时改变多个变量（`changedVariables` 多于一项）的 Experiment 时，结果附 `debugger-causal-method` 的同义提示：这是分组定位，记为观察，不写因果 Claim、不委派 Verifier，继续缩到单变量。有调查成果的 partial 绑定本轮可打开的 draft Report，completed 则绑定满足完成条件的 ready Report。普通 General 与 Mission 交接都须结清各自回放上的干预。终态由声明和可核验记录决定。

Compact 使用原始 Journal、Task/执行记录及应用层组装的领域记录，不由通用 compactor 猜测调查步骤。

- 根会话的压缩输入除记录索引外，另带调查自己记录的未决工作内容：最新有效 Checkpoint 的 unresolvedFrontier 与开放 Challenge 的目标和 requiredFollowUp（有界），索引被裁剪时也保留。
- 压缩提示要求区分获批计划中未执行的义务与实际工作；摘要无法完整保留时须引用原计划并标示需要重读。
- 获批执行在安装派生 Checkpoint 后，应按冻结 URI/hash 重读计划并与 Task、证据状态对照，不把摘要遗漏当成完成。
- 压缩前保存可按行读取的分块 JSON 权威 Checkpoint；模型看到有界权威记录，以及首次的原始文本，或经来源核验的已安装窗口加新增原始文本。已有已安装窗口时，压缩输入与保留的尾部都不越过它已经概括的部分，不退回整份原始 Journal。
- 权威索引本身超出模型输入上限时，模型只接收明确标注总数、收录数和遗漏数的部分索引；完整 Task、执行、产物和调查记录仍在带 URI/hash 的权威 Checkpoint 中，需要依赖遗漏项时须读取原件。
- 已校验的旧 Checkpoint 若与当前 Journal 前缀一致，新 Checkpoint 只存新增原文及旧源 URI/hash/count；读取或恢复时校验完整引用链，未匹配时保留完整原文分块。
- 完整原始前缀始终可按 URI/hash 复原，不逐条截去长消息尾部。
- 压缩输入超过压缩模型的窗口或该路由的输入上限时按消息边界分段（助手消息与它的工具结果不拆开，除非这一组自己就放不下），每段一次请求，前一段的交接作为后一段的既有派生上下文，最后一段的交接才安装；放得下时仍是一次请求。
- 本地与 Provider 的分词器不同：本地算得下、Provider 仍以超长拒绝（`prompt_too_long`）时，把被拒的那一段减半再发，已完成的段不重做。
- 保存失败、hash 复核失败、任一段因其他原因失败，或单条消息、宿主状态自己就放不下（`COMPACTION_SOURCE_TOO_LARGE`）时保留原 view，禁止静默丢失。
- 原始图像/测量产物按 URI/hash 保留，摘要须保留来源资格、适用条件和反证的重验条件。送给摘要器的转录把图片就地写成同一段图片引用，归档 `media` 索引按 canonical `#N` 编号。
- 宿主事实（`CompactionHostFacts`）不经摘要模型直接写入派生上下文：capture 身份、Task 状态、去重的工具失败、根会话调查记录里的未决工作（最新有效 Checkpoint 的 unresolvedFrontier 与开放 Challenge 的编号、目标和 requiredFollowUp，超出上限写明省略数），以及 Checkpoint 之前最后一次仍欠工作的收尾复核（未通过的依据与要求的动作，或复核未能完成），各带 `ref=#N`；之后被接受的声明使它消失。capture 行、未决工作与收尾复核不参与裁剪，超出预算时先裁 Task、再裁工具失败。
- 转录按作者标头区分用户本人（`user`）与宿主代发（`host:host-prompt`、`host:recovery`），提示要求只把 `user` 块当用户约束；压缩后置顶用户本人的最新消息，不置顶宿主提示（获批计划由 `runtime:approved-execution-offer` 段每次重述）。
- `artifact_read` 以 `journalMessage: N` 加 Checkpoint 的 URI/hash 读回原始第 N 条消息：先校验整条引用链，图片以引用呈现，超出一页的文本块标明截断而不静默丢弃。

跨回合复用的压缩窗口必须属于本会话，并通过原始 Journal 前缀与归档 hash 链核验。没有提交进 Journal 的执行留下的窗口对不上前缀，不会被采用。

- 换模型、推理档位、账号、Provider 或 endpoint 都不使已核验的窗口失效：窗口只含会话自己的文本与图片，不采用时发给新路由的是同一会话更长的原始历史。恢复时再次剥离旧 thinking、Provider response 与 output block 引用，当前 PromptPlan、工具目录和权限约束仍重新冻结；挡位 mode/revision 由主进程动态提供。
- 当前模型不接受图片输入时，窗口里的图片保留为文字引用，不还原像素。
- 稳定 hash 使用有界增量序列化，保持原规范化字节与历史 hash，不能为降低内存跳过来源校验。

压缩归档与已安装窗口保留的原生图片使用与 journal 相同的图片引用（同一像素得到同一段引用文本，因此归档投影与已含引用的 journal 前缀可直接比对）和 URI/hash 索引，不把 base64 再塞进受 2 MiB 文本上限约束的窗口 JSON。跨执行恢复须核对图片归属、hash、MIME 与消息/块位置，再恢复原始 vision bytes；缺失、篡改或位置冲突 fail-closed，不能静默替换为纯文本摘要。此类本地制品错误属于 Context 失败，不提示用户检查 Provider 账号或额度。

GPU delegated lease 暂停父控制权，父级 rebind/clear/close 必须先 join；原生结果不确定时隔离匹配版本，迟到失败不得隔离新版本。CLI 进程未观察 close 继续跟踪，相关 context 恢复受阻；观察实际 close 后可进入原有 capture close/open 验证并重新 prepareTurn。重开只恢复绑定，不证明实验 rollback。


### Task 执行、消息与资源生命周期

计划不绑定 Task。获批调查计划的执行合同冻结两项义务，均纳入批准 hash：`requiredOutputs`（Mission 经 `plan_artifact.requiredOutputs` 提交，1–32 项，`key` 唯一，`kind: text|evidence`，`description` 写给用户）与 `independentReview`（主进程写入，当前恒为 `verifier`，模型不能改也不能省）。Mission Profile 不带 Task 工具；获批执行的 General 在执行期按冻结计划创建、拆分和作废 Task，委派仍可按已有 Task 子树合同组织自身范围内的工作。执行合同必须是计划的最后一节；带旧 `## Task execution requirements` 附录的冻结计划读回时以 `STORAGE_SCHEMA` 点名该文件，原件保留，不迁移。

Task 可声明严格类型的 `executionRequirements`（`mode: direct|subagent`、`profileId`、`requiredSkillIds`、`independentOfTaskIds`）。`task_update` 只需带要改的字段，程序把它合并进 Task 现有要求后整体校验；Task 带要求的委派（`subagent` 加 `taskId`）省略 `profile` 或 `requiredSkillIds` 时取自 Task 并在结果里写明，明确写了不同的 `profile` 仍拒绝并说明应改成什么。

Mission profile（`completion-contract: investigation-report`）不是 `subagent` 的目标：它只规划，按 Mission 报告合同收尾，作为子执行既写不了报告也收不了尾。省略 `profile` 时目标是调用方自己，调用方是 Mission 时同样拒绝；`SUBAGENT_DELEGATE_DENIED` 列出可委派的对象。

- 准备记录实际 Profile 来源/hash、Skill、模型/推理与被审成果版本；独立审查须读取获授的当前成果。
- 省略要求不代表历史记录已证明独立性。
- 调查计划保留用户目标、调查方法、用户明确限制及现场引用。执行 Agent 对照原话和回执遵守限制。`gpu` 的许可取自实例级 Access、当前权限模式和 Tool Policy，见[权限合同](permissions.md)。
- 独立来源 Task 在 `task_create` / `task_update` 建立绑定时和启动时都核对存在且不是审查任务自身，拒绝点名该 Task ID；执行时仍核对实际成果版本。
- 计划义务不能通过修改 Task、换同义 Task 或旧结果削弱：收尾时每项 `requiredOutputs` 须出现在某个仍成立的已完成 Task 当前执行的 `result.outputs` 里（`evidence` 类解引用到调查记录），缺项以 `required_output:<key>` 点名；交出它的 Task 已投影为非完成时，缺口写明是哪个 Task 不再成立。改变义务由用户切回 Mission 重新规划。

启动门检查当前 Task、依赖与实际执行方式；`subagent` 必需工作拒绝父级 direct 启动。

- 必需 Skill 必须出现在真实准备后的 PromptPlan，不能仅凭 Capsule 声明或事后 skill_read 满足。
- 独立执行绑定不同的实际 child session、当前 execution/generation 与最小 Capsule 输入，不继承生成者历史或共享 live domain 授权。
- 结算重复验证 runtime 产生的准备证明、结果来源和必需输出，模型不能通过结果或 metadata 自报执行证明。
- 材料可读和实际读取范围分别验证；科学正确性与审查完整性仍由领域方法和验收判断，不从 mode、空 Challenge 或 completed 标签推断。

已被 `independentOfTaskIds` 引用的来源任务在完成结算前，须在执行结果中提供可核验的 `resultRef`，由主进程读取其当前字节并绑定 `resultHash`（写成记录 ID 或较早版本的引用，唯一解析到当前会话结果时由主进程改用该结果并在工具结果里写明，多个候选时拒绝并列出候选）；正文中提及引用不能替代该字段；引用不指向当前会话结果时拒绝结算并保留当前执行以便修正。委派中的子执行按 URI 读取获授材料，版本始终由授予记录绑定。子级可省略 hash，提供时须与冻结版本相符；内容变动或引用越界按委派读取契约拒绝。若审查关系是在来源完成后建立，而该成果缺少结构化引用，在原任务上开启新执行代次补上引用；不得事后改写原执行。

运行时核对所选引用的可读性、内容 hash、来源执行代次和授予范围；它不能仅凭这些事实判断模型所选引用在语义上确实是待审成果。

独立审查的覆盖按内容计（`TaskRegistryCore.independentReviewReads`、`src/main/investigation/debuggerCompletion.ts`）：

- 委派审查（声明 `independentOfTaskIds` 的审查 Task，或目标 Agent 预载 `skeptic-review` 并按 `subjectIds` 点名主体）时，主进程把授予范围内收尾检查要求读过的记录（Experiment 及其签名回执、Claim、Evidence、开放的 Challenge）的当前正文放进子执行的首条消息，并按实际读取记入（`src/main/agent-runtime/orchestration/ReviewMaterialPreload.ts`）；单条或总量超过上限的只列出 URI，由审查者自行读取后才计入。
- Claim 可带 `citations`（`src/main/investigation/claimCitations.ts`）：它依据的原始文本行，由 URI、可选的文本指针与起止行组成，行号与 `artifact_read` 显示的一致。URI 须是该 Claim 所引 Evidence 的原始制品，hash 由 Evidence 固定；写入时核对这些行存在，不存在即拒绝，并在结果里回显首尾两行供写入者核对。委派审查时，被引用的行作为摘录随首条消息给出（每段 4 KB 为限，计入同一总量上限，标明 URI、行号与 hash）；摘录不计为整份已读，主张超出这几行时审查者再读周围。
- 收尾时汇总该审查 Profile 所有已结算（completed 或 partial）审查执行的读取，其中至少一次为 completed；报告引用的每条记录以当前版本 hash 比对。记录未变，早先的读取继续有效；记录改了，只有改过的那几条需要补审，缺口列出全部 URI，并指明带上它们再派同一个审查 Task。
- 收尾检查连续未过的停滞按"检查项 + 点名内容"计：点名的记录变了算有进展。

Task 转为 `completed` 时（执行结算或 `task_update`），主进程沿结果的 `resultRef` 与 `evidenceRefs` 找到它引用的调查记录（报告、Claim、证据、实验及其集合），连同来源闭包，检查其上有没有开放的 Challenge；有就拒绝完成，错误点名 challengeId 与 `requiredFollowUp`，执行保持未结算，可以改为结算 partial（设计书 5.7：审查指出的缺口，父任务不能当作已解决）。判断范围由 Challenge 的口径限定：审查备注不阻塞，结果没有引用调查记录的 Task 不受影响。只在转为完成的那一刻检查：审查前已结算的来源保持完成，审查打开的 Challenge 成为后续工作；声明 `independentOfTaskIds` 的审查 Task 核查完自己的范围即可完成，即使 Challenge 仍开放。被某个审查 Task 声明为来源的 Task 同样不受这项检查阻塞：收窄结论后以新结果结算来源，再把改过的记录交给同一个审查 Task 补审；委派该审查时主进程把开放在来源结果上的 Challenge 并入 `challengeRefs`（`src/main/agent-runtime/orchestration/DelegationMaterials.ts`），由审查关闭，Challenge 在关闭前始终留在记录上，回合收口照常检查。实现见 `src/main/investigation/challengeEligibility.ts`，回合级 `completed` 声明沿用同一套闭包。

- 执行者须固定并授予实际成果版本，不能用辅助回执代替报告；修改成果后，原版本的审查不自动覆盖新版本，改过的记录由收尾检查按 hash 点名补审。
- 已完成的 Task 可以开始下一执行代，来源与审查都一样；已完成的审查按准备时绑定的来源快照成立，来源之后重跑不使它失效。
- 已完成的审查 Task 再执行，须这次委派带来它此前未获授也未读过的引用（新记录、新版本或新来源结果），或点名要它结算的 Challenge；都没有时拒绝并说明它的结果继续有效。
- 已取消的 Task 只能按下文的 `resumeCancelled` 恢复。
- 旧执行和审查保持不变；新执行代用这次启动给的上限与期限（direct 重启没有给出时沿用上一代的上限，不沿用期限），且不超过父执行；各执行代分别计消费，root 预算累计全部消费。

旧记录不迁移、不重写、不补造证明；取消/join、持久 root/child-local 预算、重启 interrupted 与原消费/期限规则继续生效。

`requiredSkillIds` 不是方法阅读清单。

- 普通方法经 descriptor 发现、首次使用前 `skill_read`，不要求预载；只有明确合同或实际准备需要才声明必须预载的方法，并在 Task 描述说明必要性。
- Runtime 不理解领域语义，也不根据方法名称或 allowed-tools 判定重要性。
- 计划提交、批准和声明交接对照目标 profile：目标须有 `artifact_read`，调查计划另须有 `task_create`、`task_update` 与 `subagent`；子执行方法留在自身 Capsule。
- 调查计划带 `knowledgeRetrieval`：查了什么（知识库，以及 researcher 是否补了网页检索）、命中什么、适用程度，没命中或检索失败也如实写；宿主把它渲染为计划正文的「历史知识」一节。Mission 的委派名单含 researcher 时，提交调查计划前本次规划会话里须有一次 researcher 子执行已经结束（成功与否不限），否则以 `PLAN_KNOWLEDGE_RETRIEVAL_MISSING` 拒绝。要不要补网页检索由 researcher 按自己的方法判断。
- prepareTurn 比较真实 PromptPlan、来源 hash 和工具交集，不自动补载或重启；不相容应经现有显式准备入口，或在开工前用 `task_update` 单独修订该 Task 的 `executionRequirements`，保留消费与期限。
- 批准前检查不代表未来准备证明，普通 General 不因此新增计划门。

委派执行必须能够提交 `turn_complete`；Capsule 明确要求读取的会话产物还必须有对应读取工具。准备阶段对照 Profile、Skill 交集和策略，若上述工具不可用，在获取 MCP 连接及发送子模型请求前将具体准备冲突返回父执行；不会放宽权限、自动移除方法或替换 Profile。仅用于说明已接受事实来源的引用不自动转成必读要求。

单一 TaskStore 的 canonical 文件为 `task-state.json`（不带格式版本，严格 schema）。

- Task 保存目标、依赖、父任务、完成要求、修订与执行关联；TaskExecution 独立保存 executionId、taskRevision、generation、父执行、运行状态、共享预算快照、结果及可选冻结计划引用。
- 取消或修订不会让旧结果覆盖新实例。
- 不存在全局唯一 in_progress 限制；依赖存在、无环、已满足，以及完成要求的输出键与执行终态由 TaskRegistry 校验。
- 要求覆盖是否完整、科学结论是否成立仍由模型及领域证据合同负责。

每个 Task 在创建时得到会话内编号（`TaskRecord.number`，从 1 递增、取消或删除后不回收；之前写下的记录按创建顺序补号），右栏、对话任务卡与 `task_create` / `task_update` / `task_list` / `task_stop` 的输出都用它（`#3 task_…`），提示词要求对用户说「任务 3」、不写内部 ID；工具参数仍是 Task ID。`task_create` 批量创建时，`blockedBy` 只能引用已存在的 Task ID；同批任务的 ID 在返回后才可用于 `task_update.addBlockedBy`。`task_update.removeBlockedBy` 摘除先决边（同步更新对方的 `blocks`，范围检查与 `addBlockedBy` 相同），下游因此不被已取消的任务卡住；已取消的子 Task 不阻止父 Task 完成，依赖未满足的拒绝点名是哪个依赖及原因。任务正文里的顺序不会自动生成结构化依赖，需在启动前建立。

创建 Task 只产生 `pending` 记录。调用者自己执行时先用 `task_update(status=in_progress)` 启动 direct execution，工作完成后另一次调用结算。委派时把 `taskId` 传给 `subagent`，wait 与 background 都由 runner 独占启动和结算，父级不再代为更新。未绑定 Task 的 wait 委派不改变任何 Task。子执行不继承父对话。指定网页时，父级在 Capsule 的 `task` 里传入所需的公开 URL（含查询参数），读取仍按实际地址审核。同步委派回执标明 `taskId`（未绑定为 null）及绑定的 `executionId`，与后台结果一样把子执行的结果放在 `result` 下。活跃执行未结算或取消并join之前不能改成pending，也不能再次派发；错误提示保留当前归属并说明恢复边界。误启动的direct execution只能诚实结算未完成结果，重试保留历史、generation和已消费预算，不移除互斥检查或自动改派。

`task_update.result` 由当前 direct execution 原子结算：与 `status=completed`、`partial` 或 `blocked` 同次提交；只给 `result` 时状态取自 `result.disposition`，两者同时给出时必须一致。取消用 `status=cancelled` 或 `task_stop`，不传 `result`。普通文本交付写在 `result.outputs` 中，字符串数组以 `, ` 连接。只有已有落盘成果才填 `result.resultRef`，独立复审依赖的来源 Task 必须给出可核验引用。先检查执行归属，再解析引用并绑定哈希。仅重复当前状态时回执说明没有变化。在启动或其他状态更新时附带结果仍明确拒绝，不改变 Task 投影或执行记录。从未启动的 Task 可凭 `statusReason` 直接置为 `blocked`，没有执行可接收结果时拒绝 `result`。已结算的执行结果不可替换；仍有可执行工作时可在既有合同内重新启动同一 Task 的下一代，包括已完成的 Task。部分结果不使要求完整完成的依赖自动解锁。

委派方报告子执行完成、但 Task 因开放的 Challenge、未完成的子 Task 等原因不能记为完成时，主进程按 partial 结算该执行，原因写入 `summary` 与 `missingRequirements`，产出保留（`src/main/agent-runtime/orchestration/TaskSubagentExecution.ts`）。

委派子执行无论申报哪种 disposition，都要先收口自己签过阶段回执的实验：当前记录仍是 designed／running 或还没写，`turn_complete` 列出缺口，要求写成 recorded／rolled_back（带 `executionEvidence`）或 failed／aborted（`src/main/investigation/signedExperimentClosure.ts`）。父方写的设计可以由签回执的子执行按同一 experimentId 结算，不必等父方在写报告时才被 S-GPU-01 拦下。

Stop 后的 cancelled execution 保持不可变。用户在后续回合明确要求继续同一目标时，owning 非委派回合可通过 `task_update(status=in_progress, resumeCancelled=true)` 创建原 Task 的下一 generation；未显式声明、同一冻结回合身份、仍有未 join producer、completed Task 和委派 scope 均拒绝恢复。依赖仍经同一启动门禁，消费记入本回合的 root；不修改旧 execution/result、不新建同义 Task，也不自动恢复已取消的子任务树。

续跑、重试与恢复的执行记入发起它的回合的 root：委派 scope 内的工作随父执行的 root，其余一律记入本回合的 root，不沿用该 Task 前次执行的 root。同一回合续办来自不同旧 root 的多个 Task 因此都记入同一个 root；旧 root 保留它已有的消费。委派的 child-local 账本与 root 的上限仍分别保留。

TaskStore 不迁移、不转换：正常运行只有当前格式，其他格式写下的 `task-state.json` 或缺少它的非空任务目录明确拒绝并保留原件。runtimeInstanceId 变化使未结束执行转 interrupted；持久化恢复不自动启动模型、工具或重置预算。显式重试/恢复创建新执行，并继承限制与已消费预算。

subagent（mode=background） 必须绑定 Task，持久化启动状态后返回执行标识。subagent 执行记录必有 `dispatch`（`wait` 或 `background`），供投影显示，其他模式的执行没有它；Task store 校验这一点，缺失的记录判为损坏。query/result 读取状态与结果；wait/join 等待既有执行；message 提交有限补充；cancel 和 task_stop 取消执行树并 join。父回复可以结束而 Task 继续托管；父 Task 正式完成检查子任务、阻塞、失败及结果。用户 Stop、会话删除和应用退出清理运行树；未观察进程退出不能声明清理完成。

每个父 `subagent` tool call 只绑定一份所属 session 的子代理可见记录；child session、Task execution ID 与 generation 约束归属并隔离迟到事件。

- 子事件按主 `ConversationWorkBlock` 语义增量投影可见 loop、消息、工具、审批和诊断，不复制 opaque / 隐藏推理。
- 冻结 capsule 的结构化任务正文、实际发送载荷、实际 final、父工具回执、调用参数及子工具长回执分别保存；final 不与结构化完成声明或执行错误混用。
- 后台头部另存 Task Execution 生命周期状态，不能用 child turn 结束或 Task aggregate 状态代替；等待、取消中、部分完成、受阻与终态由实际 Execution 更新。
- 正文受会话所有权、身份和大小上限约束，超限明确标记不可完整读取。
- renderer 收起时仅取头部，展开后分页读取步骤、按 revision 合并活跃项并按需分块读取正文。
- 子执行记录不复制进父 `workTrace`，后台完成不修改父回复的 continuation。

删除 session 时先停止并 join 所属执行，再按请求快照的同一 scope 编码删除根及嵌套子执行快照、相关内存缓存和该 session 的运行序列文件；相邻 scope 不删除，遇到非目录或链接时明确失败，不沿链接清理。

后台 subagent 的生命周期由持久 Task 与 mailbox 投影，不进入父回复的同步 subagent continuation，也不由父回复 finalizeTrace 提前结束；审批/信息请求仍走受控入口。

- `turn_complete` 的 `disposition` 和证据引用 `evidenceRefs` 位于顶层。普通完成声明可省略 `result`，委派交付需要结构化结果。传入 `result` 时，summary、outputs（非字符串值由程序序列化为 JSON）、counterevidence、unresolved、scope、sideEffects、recoveryState 七项全部必填且只在该对象内。工具定义、后台委派与收尾纠错共用同一份字段路径。子执行回执只提供本轮判断的依据，不能作为本轮声明直接提交。
- unresolved 最多 32 项，每项为 `{ gap, attempted, blocker, resumeWhen }`，四个文本字段均非空且各最多 1000 字符，blocker 取 capability／permission／budget／strategy／external／not_required，任一项不合格则整次声明被拒；`not_required` 表示不属于目标所需的工作，不满足真实阻塞要求。
- 获批目标的 partial／blocked／budget_paused 须有 summary，且至少一项 blocker 不为 not_required。
- `budget_paused` 另须同时满足：（1）运行时经共享校验 `src/main/runtime/completionBudgetEvidence.ts` 观察到当前 root 预算证据——Provider 轮次剩余 1–5（且不超过上限），或工具调用消耗已达有限上限（`turn_complete` 本身豁免 `maxToolCalls` 额度拒绝，以便额度用尽后仍可提交停点声明）；未观察到 root 预算上限则拒绝；（2）同一 mission 存在 ready/draft Checkpoint，其 `unresolvedFrontier` 非空，且 `evidenceRefs` 以 uri+hash 引用该 Checkpoint。
- 旧 Task 结果中的字符串项只读保留，不迁移。
- 声明 completed 时，调查合同要求 evidenceRefs 精确指向当前 ready 报告的 contentUri 和 contentHash，并检查其完整领域合同；存储或意外错误直接上报。
- 获批执行的 completed／partial／blocked 只在收尾复核接受后才记录（见上文「收尾复核」）；被退回或复核未完成时声明不生效。
- 终答提交前重新核验同一结构化引用及报告资格，已记录的声明本身不是终态回执。
- 用户终答仍须存在并交付调查结果，无须在正文重复内部 ID 和哈希。
- unresolved 表达认识与适用条件，不自动成为 missingRequirements；完成要求仍由 Task 的必需输出及执行状态校验，不能由通用 runtime 推测科学结论。

提交前重新核验批准任务、现场恢复和完整领域合同；报告引用失效或其他资格缺口使 completed 声明失效，须按实际工作重新声明。无进展及取消规则保持有效。

后台 Task 的 `progress`、`blocked`、`decision_required` 与终态结果先写持久 mailbox，再投影到所属卡片。它们不发起新的父模型请求、不附加空 user turn，也不撤回已完成的父回复；用户下一次显式请求时，现有 request commit 边界负责投递并确认尚未消费的 mailbox 内容。子执行的审批和信息请求仍按 owner 入口处理。

TaskRootBudget 是同一 TaskStore 中的持久预算记录，以 execution.rootBudgetId 关联，不是第二个执行器或独立预算存储。直接执行、同步与后台子执行、handoff 共用根账本；Capsule 的局部上限及已消费量另存当前执行，派发、重试与恢复只收窄局部上限，不把 child 上限写成 root 上限。同步与后台均恢复本执行局部计数，并在工具效果前等待预算预留持久化；保存失败不得执行效果。parent 回复结束后，后台事件续跑沿用同一 live root ledger，不能创建零消费账本。

`task_get` 保留 Task 原有字段，并增加只读 `budgetSnapshot`：所属执行的持久快照、同一根账本及其查询时余量。

- 仅当执行仍 running、当前 turn 活跃且根绑定相同时，`live` 才提供实际 policy 祖先链及各上限剩余量的最小值；历史执行不能冒充当前额度。
- subagent-tree admission 单独来自现有检查，不替代 policy 约束或 Capsule 实际分配。
- 无执行、无根或根记录缺失明确返回原因及 null，不能当零或无限额度；身份链接不一致拒绝。
- 查询不会重绑、修改预算或新建账本。
- 执行快照的旧计数不当作 live 余量，读取所得数据也不是 Provider 配额证明或未来资源预留（`isReservation=false`）；并发执行可随后消耗资源，派发仍走既有原子预留与 Capsule 校验。
- 查询调用本身继续由正常工具调度记账。

`task_get.requestUsage` 只读投影当前调用执行 scope 及其后代的已提交模型请求快照数，给出本执行、后代与合计三个数，包含失败、重试与辅助压缩请求；大小不随会话增长。未启动 Task 也可核对既有规划消费。

- 子执行不能读取父级或兄弟的请求计数。
- 投影仅扫描现有快照目录与提交文件名（跳过存放快照 part 的 `.blobs`），不读取 transcript、凭据或推理正文，不建立第二份账本或迁移历史。
- 未提供调用 scope 时为 null，目录读取失败明确报错，不返回假零。
- 该计数是主进程已提交的本地请求尝试，不等同于 Provider 接收/计费证明、配额余量、未来预留或计划各桶自动授权；模型仍须按批准范围归账，不能跨桶或重置消费。

Task 启动时必须有未过期的 deadline；运行中的执行到期后仍须持久化最终消费并结算，不能把合法的到期回执误判为无效预算。Capsule 墙钟耗尽记为可核对的 `blocked` 预算结果，与用户主动取消区分；重试的新执行代用这次启动给的期限与上限，root 预算的期限与累计消费不因重试而放宽。

父回合内 `maxAggregateWallMs` 的计时窗口从首个子执行开始，仅在至少一个子执行活跃时推进；全部子执行结束至下次委派期间暂停，重叠活跃时间只计一次。准备阶段和执行入口共用该计数；此窗口不重置 TaskRootBudget，也不放宽 child-local `maxWallTimeMs`。

新顶层回合的 subagent-tree 上限来自同一冻结 policy：depth、children、aggregate tools 和 aggregate wall 分别取 `maxChildDepth`、`maxSubagents`、`maxToolCalls`、`maxWallTimeMs`。不得在已有有效 policy 之外另套未投影的默认五分钟墙钟；较短的 policy 同样必须收窄准入。显式传入的子树账本保持其原上限、活跃计时与消费，不在续跑时重建；Capsule 的局部 deadline、父 policy deadline 和持久 TaskRootBudget 仍各自独立执行。

同一 root 的首次并发绑定串行提交，旧持久消费与新上下文独立消费只合并一次；后续绑定同一 live ledger 不重复计费。root 的计数不下降、cap 不增加、deadline 不延后。已经绑定 root A 的 live ledger 再请求不同 root B 时显式拒绝 TASK_ROOT_BUDGET_REBIND_DENIED，保留 A/B 与观察者归属，须由独立执行上下文处理，不能静默换绑。重试按上文记入发起它的回合的 root，live ledger 不会因此被要求换绑。

direct Task 启动按目标 taskId 查找本 Task 的既有执行；重试只恢复该 Task 的原预算根，新 Task 使用当前执行上下文的根。不得取整个会话最近一次无关 direct 执行来绑定预算。受委派执行仍由实际 parentExecutionId 继承根，逻辑 parentTaskId 或依赖关系不替代执行归属。

handoff Task 的取消所有权从 durable prepared 实例转交 receiving turn。已 consumed 但接收者尚未登记的空隙内，取消保留 cancelling 并拒绝宣称清理完成；接收者登记时读取此取消意图，在首个 Provider 请求或工具效果前 abort/join。同一接收 turn 内 task_stop 或 task_update(cancelled) 只请求停止，避免等待自身；最终取消记录在 producer 与所属进程退出确认之后提交。

消息存入同一 TaskStore，绑定 taskId/executionId/generation/sequence，区分 to_parent/to_child。有效进展、阻塞、决策请求和结果经安全请求边界消费；游标去重，失效代次不能推进现任务。消息是有来源的数据，不改变冻结 PromptPlan 或授权。UI 事件不等于模型通知；不建立固定频率父模型轮询。审批继续使用现有受控入口，消息不继承审批。

资源仲裁按真实项目路径（含符号链接/junction 解析）或所属 Session 锁定。安全读可共享，unsafe 工具和 Hook 外部效果互斥；审批在工具效果锁之前。调度/等待工具以内部 orchestration 元数据绕开它们所等待的子执行效果锁，实际子工具仍各自仲裁。ProcessSupervisor 的 unconfirmed_orphan 结果只表示有界等待结束，资源锁与原进程记录继续保留到真实 close/error。按执行会话查询/等待进程退出供 Task 取消收口使用；隔离资源阻止新效果，无关资源不受阻。

Investigation Loop / Mission Loop、专业委派和补证方向由实际加载的 Skill 与模型决定。runtime 不根据 Agent 名称、depth、正文前缀或关键词启动下一轮；默认没有 root 两轮预算，明确设置的预算与累计消费继续执行。


子执行的审批/信息请求在主进程绑定 ownerSessionId 与真实 child turn/request/execution 标识。父会话只投影待响应控件，答案仍进入原子请求服务并一次性消费；其他会话、缺失所有者和重复响应拒绝。后台请求可更新已结束父回复的 Work Process，不撤回正文或自动重开父模型。历史读取将进程重启后已无 pending 记录的子请求标为中断/取消，不能复活旧审批权限。

显式 artifact_read 图像在 native vision 路由返回标准 image block 与原 URI/hash；非视觉路由明确拒绝，不用省略提示冒充已审图。该显式读回不会再被大结果外置器换回引用，仍受原生请求预算及产物大小限制。子执行的大工具结果（包括错误）写回已登记根 Session，使用执行隔离路径并登记精确只读引用；长文本以可逆 JSON chunks 分页保存。引用文件 hash 与历史 envelope payload hash 依既有 resolver 合同区分，旧产物仍可读取。

项目根不能证明 shell/MCP 的副作用彼此隔离。unsafe effects 与 Hook effects 除 canonical 项目/会话排他区间外，共享一个保守串行区间；安全只读工作可并行。未观察进程退出时两个区间均保留，无关安全读不被该全局 unsafe 区间阻塞。


### 材料读取与委派参数的实际可用性

`artifact_read` 返回最多 16 KiB UTF-8 文本及同一 URI/hash 的 `next.offset`（行）和 `next.column`（UTF-16 列）游标；按原序拼接页体可重建超长单行和分块 JSON，不拆开 Unicode 字符。

- `expectedHash` 接受 resolver 返回的 64 位裸十六进制，以及 Investigation manifest 的 `sha256:<64 hex>`；统一核对实际内容哈希，错误值仍 fail-closed。
- 已受控分页的结果不再次外置成包装产物。
- 原始图片单项上限 32 MiB，文本产物仍为 2 MiB，会话配额为 512 MiB、tool-outputs 最多 2048 文件；超限明确失败，不以缩略图替换原图。
- 该有限总量适用于所有会话，支持保留长期调查证据及恢复材料，不增加模型、Task 或原生实验预算；容量快照不等于预留，也不替代具体实验的恢复储备门。

工具效果返回后发生的制品持久化失败必须与执行失败分开：整体工具回执仍标错误并给出存储错误码，明确原工具已返回成功或错误、禁止仅因落盘错误重复执行。

- 序列化结果不超过 32 KiB 时保留完整原正文；更大正文仅保留有界事实索引，明确全文不可得。
- 原 details 独立按 8 KiB 上限保留并显式投影是否省略，以免大正文丢失已先行写入的签名回执引用；该回执仍须独立验签。
- 本次失败外置不生成成功的工具结果 URI/hash 或合格证据。
- 不删除历史证据、不绕过配额；文件数容量与 Task/模型调用预算分别计量。

冻结 GPU 目录的 `search` / `describe` / `list` 成功结果也经同一工具结果归档器提供 owning session 的 URI/hash；小结果仍保留内联正文。

- 归档记录保留实际 catalog fingerprint、完整结果及 toolCallId，沿既有 owner/hash、委派引用与配额规则读取；目录材料不是原生观察或五阶段签名。
- 持久化失败仍给错误且不生成假引用。
- 搜索按关键词相关度保留部分匹配，`total` / `truncated` 仅表示本次候选覆盖，不能用于断言全目录没有某能力。
- `list` 使用绑定 fingerprint 的游标分页。观察实例的 `search` 和 `list` 只列出可观察项，`describe` 可读取其他已冻结定义。查阅定义不授予执行权限，也不能证明实际回放状态。

超阈值的原生 `gpu` 回执保留完整 session artifact 引用和文件 hash；模型可见摘要从同一主进程校验后的结果提取四项 execution identity、原生 result kind/ok/trace。Pixel History 另投影目标、事件、历史/片元/通过/有效 shader 数量和少量通过的 primitive ID。摘要仅是可追溯的事实索引，不替代完整 payload；身份不一致时显式报错，不生成看似可信的正常摘要。

Capsule 的 `profile` 选择 Agent 身份，不提供自由 `model` / `reasoningLevel`。子执行按目标 Agent 从 Settings → Agents 解析模型和推理档位（本 Agent 设置优先，其余字段取默认），不继承父会话覆盖；缺失或不可用时明确失败，不回退父模型。`sourceRefs`、`challengeRefs`、`inputArtifactRefs` 只接受已有受控 URI；自然语言质疑属于 hypotheses/negativePaths。工具搜索无匹配只证明当前筛选无匹配。

压缩先验证原始来源，再持久保存候选，检查取消后原子安装窗口，安装后才发布 after-compact。此前 Provider response ID 不进入新窗口，以免 stateful adapter 绕过可移植续做状态；后续新响应仍可按已验证路由正常续接。签名/加密 reasoning 不进入可读摘要，原始用户历史不删除。原始文本与权威状态无法放入专用调用安全预算时暂停并保留原内容；未声称无限长度或无损压缩。


Task 的 completionRequirements 是 result.outputs 的精确键，每个键带类型（`{ key, kind }`）：`text` 的值就是交付物；`evidence` 的值列出支撑交付物的调查记录 ID（逗号分隔），Task 变为 completed 时逐个解析到唯一一条当前版本的 Claim、Evidence 或 Experiment，解析不到就拒绝并点名键与 ID。验收语义写入描述，由模型依据证据判断，runtime 不猜测领域结论。计划附录与 Task 记录使用同一 schema，键还是纯字符串的旧 Task 文件或计划附录被严格 schema 拒绝并点名。可选的 `estimatedToolCalls` 是 Task 的工具调用估算，与描述一样进入计划附录并随批准冻结，批准后修改须经计划修订；它只用于上文的 Task 检查点，不是额度。

- 委派时从所属 Task 存储读取这些键，与 Capsule 一起传入隔离子输入；调用方不能用另一个 Capsule 隐去必需交付。界面只投影键名。
- turn_complete 在记录声明前返回可修正的合同错误（缺键与 evidence 值解析不到都在清单里），最终 Task settlement 仍重复验证当前代次、依赖及结果完整性。
- 完整返回与结构化输出先持久化并校验，再发送有界父投影和引用；子代理不需要另一个文件写入工具完成 runtime 自管的结果保存。

后台重试先选择已有 Task 的根预算，再绑定新执行；不先绑定新父轮预算后尝试换根。旧执行、消费与期限保留。自动压缩、角色恢复和 Provider 元数据刷新不重置这些状态。Composer 的推理选择按实际 Provider/模型路由恢复，同一路由下恢复 Agent 身份不应套用模型默认档位。

Task 状态文件的提交保持同一候选文件与原子 rename。短暂 EPERM/EBUSY 在持有存储锁期间最多重试三次（10/20/40 ms）；不删除目标、不重复领域操作。持续失败删除未安装候选、保留权威旧文件并返回原错误，不能宣称结果已持久保存。

计划批准先验证正文并冻结制品、持久化决策，再发布 TurnHandle 执行授权与 answered 事件；失败不发布批准，新审阅撤销旧在途授权。根/子计划审阅均不得同时生成普通工具审批；子请求回答与读取按持久 delegated owner 路由。

## 专用工具路由与读取前置

文件路由表独立于灾难 shellHardDeny 表，均在权限模式和自定义允许前缀之前求值；Full access 不能绕过。有效工具集合有对应工具时，shell.command 文件读写/搜索返回 SHELL_FILE_TOOL_BYPASS，命令行 GPU 返回 GPU_VIA_COMMAND_DENIED。覆盖已有文件的 write_file 必须先在同一 session 成功 read_file 同一 realpath，否则 READ_BEFORE_EDIT_REQUIRED；edit_file 不要求先读，`old_text` 必须精确且唯一地匹配，已证明调用方知道它替换的内容。已读状态跨 turn、仅内存持有，重启须重读；子 session 不继承。新建文件免先读。

Agent 只绑定同安装捆绑 Python（按宿主布局，见 docs/architecture/host-platform.md）的绝对路径与 cli/run_cli.py；旧 bat 和 PowerShell 转发返回 GPU_BAT_REJECTED，不迁移、不 fallback。旧配置仍可打开修正，但不能执行。

主子可见工作过程共享终态收束：完成、失败和停止冻结所属 loop 与思考状态；未执行工具标为 skipped，已启动但无回执的工具明确失败，不推造成功。独立 Task 生命周期不因父执行完成而终止。模型输入包装不承担产品标题或正文的结构契约。

任务依赖准入与等待投影共用 taskDependencyWait：依赖须 completed/disposition=completed，需要执行的任务还须匹配当前任务 ID、revision、currentExecutionId 的 completed 执行与结果；当前 revision 的一等 `status: 'partial'` Task 若带有效结果引用（`isPartialDelivery`），同样满足依赖，下游带着它写明的不确定点继续。waitingOn 只描述 pending 的依赖等待，不转换为 blocked，不放宽准入。事件快照在已有写锁中读取任务/执行，右栏通过一致性读取获取同一对数据，不嵌套存储锁。blockedBy 表示先后依赖；正常等待不应写成 blocked。`task_get` 与 `task_list` 返回同一份 Task 投影（已完成但完成条件不再成立的 Task 两处都读作 blocked）。

自动审查见 [permissions.md](permissions.md)「自动审查」；硬性 policy/user floor、Task 准入、Skill 工具交集与 owning lease 均不被准入或审核批准替代。有效 profile 的声明交接及 requiredSkillIds 必须呈现在 PromptPlan，批准后的声明变更需重新审阅，不能沿用旧 offer 改写准备合同。


## 工具权限最终准入

EffectiveRuntimePlan 冻结权限约束，不冻结当前 mode；在途执行不重读完整 Settings。全局挡位只由主进程成功提交点发布版本，工具执行许可绑定真实 session/turn/generation、toolCallId、参数、冻结计划指纹和权限 revision。最后一个异步等待（包括资源锁）之后同步复核并消费许可，再进入执行。旧许可需要锁外重新授权，不能重复预算、Hook 或工具副作用。具体切挡、审批、已运行命令及子 Agent 语义见 [permissions.md](permissions.md)「在途权限切换」。
