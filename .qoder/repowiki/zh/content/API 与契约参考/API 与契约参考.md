# API 与契约参考

<cite>
**本文引用的文件**   
- [Session 投影契约](file://docs/contracts/session-projection.md)
- [数据流设计](file://docs/architecture/data-flow.md)
- [内置角色契约校验器](file://scripts/builtin-profile-contracts.mjs)
- [RDC 工具指南生成脚本](file://scripts/generate-rdc-tool-guides.mjs)
- [RDC 工具目录身份](file://resources/agent-runtime/rdc-tool-catalog-identity.json)
- [RDC 工具指南成员列表](file://resources/agent-runtime/rdc-tool-guide-members.json)
- [渲染进程事件接口](file://src/shared/renderer-api/rendererEvents.ts)
- [IPC 事件负载模式定义](file://src/shared/renderer-api/eventPayloads.ts)
- [会话记录快照类型（事件模式引用处）](file://src/shared/renderer-api/eventPayloads.ts)
- [工作流 IPC 处理函数](file://src/main/ipc/workflowHandlers.ts)
- [对话 IPC 入口片段](file://src/main/ipc/conversationHandlers.ts)
- [计划 IPC 入口片段](file://src/main/ipc/planHandlers.ts)
- [会话切换处理函数（通道表注册处）](file://src/main/ipc/projectSessionHandlers.ts)
- [RDC 运行时 IPC 入口（通道表注册处）](file://src/main/ipc/rdcRuntimeHandlers.ts)
- [IPC 调用注册表实现](file://src/main/ipc/invokeRegistry.ts)
- [取消契约测试](file://src/main/testing/contracts/cancellationContract.test.ts)
- [并发契约测试](file://src/main/testing/contracts/concurrencyContract.test.ts)
- [安全契约测试](file://src/main/testing/contracts/securityContract.test.ts)
- [存储故障契约测试](file://src/main/testing/contracts/storageFaultContract.test.ts)
- [投递 Provider 工具调用契约测试](file://src/main/testing/contracts/dedicatedProviderToolCall.test.ts)
- [委派 RDC 租约契约测试](file://src/main/testing/contracts/delegatedRdcLeaseContract.test.ts)
- [错误注入契约测试](file://src/main/testing/contracts/faultInjectionContract.test.ts)
- [扩展错误注入契约测试](file://src/main/testing/contracts/faultInjectionExtended.test.ts)
- [协议线端 Fixture 覆盖入口](file://src/main/testing/contracts/protocolWireFixtureCoverage.ts)
- [Provider 流式终端契约测试](file://src/main/testing/contracts/providerStreamTerminal.test.ts)
- [Provider Wire Fixture 测试](file://src/main/testing/contracts/providerWireFixture.test.ts)
- [Provider Wire 矩阵测试](file://src/main/testing/contracts/providerWireMatrix.test.ts)
- [Turn 准备特性测试快照目录](file://src/main/testing/contracts/__snapshots__/turnPreparationCharacterization.test.snap)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心契约总览](#核心契约总览)
4. [架构概览](#架构概览)
5. [会话投影契约](#会话投影契约)
6. [Agent 与 Runtime 契约](#agent-与-runtime-契约)
7. [Provider Catalog 契约](#provider-catalog-契约)
8. [IPC 客户端调用约定](#ipc-客户端调用约定)
9. [依赖关系分析](#依赖关系分析)
10. [性能考虑](#性能考虑)
11. [疑难排查](#疑难排查)
12. [结论](#结论)
13. [附录：示例与迁移原则](#附录示例与迁移原则)

## 引言
本文是 RDC-Agent 的公开契约与 API 参考，面向使用者和内部模块读者。文档重点覆盖三类契约：
- **Session 投影契约**：session、conversation、branch、tasks、artifacts、outputs、context、capture 等视图类型与更新语义。
- **Agent / Runtime 契约**：profile、model、skill、tool contract reference、turn 协议边界、builtin profile 约束与 rdc-tool 指南目录元数据。
- **Provider Catalog 契约**：manifest schema、auth schema、有效 catalog、catalog revision 与 provenance。

本仓库采用 **fail-fast** 的向后兼容策略：新增字段必须通过 zod、strict manifest 解析或测试验证；废弃字段不保留运行时迁移逻辑，旧值直接失败或被静态检查捕获。HTTP/WS API 不属于当前范围；现有跨层通信仍以外层可见 JSON 消息、IPC channel 及其 zod 模式为主。

## 项目结构
与契约相关的关键代码集中在以下位置：
- `docs/contracts`：产品级契约说明。
- `scripts/builtin-profile-contracts.mjs`：内置 agent/skill/mission 的强制校验。
- `scripts/generate-rdc-tool-guides.mjs`：基于 RDC 工具目录元数据生成指南并校验 count、fingerprint 与 operation membership。
- `resources/agent-runtime/rdc-tool-catalog-identity.json`：发布时 RDC-Tool CLI 必须匹配的目录标识。
- `resources/agent-runtime/rdc-tool-guide-members.json`：每个 profile 暴露哪些 tool operations。
- `src/shared/renderer-api/rendererEvents.ts` 与 `eventPayloads.ts`：渲染进程接收事件的类型、订阅封装及 zod 负载校验。
- `src/main/ipc/*Handlers*`：主进程 IPC channel 注册点。
- `src/main/testing/contracts`：协议、取消、并发、Provider wire、权限与存储等契约测试入口。
- `docs/architecture/data-flow.md`：turn、RDC shell、trace projection、settings revision 的流程设计依据。

```mermaid
graph TB
    A["docs/contracts<br/>Session 投影契约"] --> B["src/shared/renderer-api<br/>渲染进程事件与模式"]
    C["scripts/builtin-profile-contracts.mjs"] --> D["resources/agent-runtime/agents/*.agent.md"]
    C --> E["resources/agent-runtime/skills/*/{SKILL.md,*.ts}"]
    F["scripts/generate-rdc-tool-guides.mjs"] --> G["resources/agent-runtime/rdc-tool-catalog-identity.json"]
    F --> H["resources/agent-runtime/rdc-tool-guide-members.json"]
    B --> I["src/main/ipc/*Handlers*.ts"]
    J["src/main/testing/contracts"] --> K["协议与行为断言"]
```

**图表来源** 
- [Session 投影契约:1-129](file://docs/contracts/session-projection.md#L1-L129)
- [内置角色契约校验器:1-60](file://scripts/builtin-profile-contracts.mjs#L1-L60)
- [RDC 工具指南生成脚本:12-38](file://scripts/generate-rdc-tool-guides.mjs#L12-L38)
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [RDC 工具指南成员列表:1-20](file://resources/agent-runtime/rdc-tool-guide-members.json#L1-L20)

**分节来源**
- [Session 投影契约:1-129](file://docs/contracts/session-projection.md#L1-L129)
- [数据流设计:1-129](file://docs/architecture/data-flow.md#L1-L129)

## 核心契约总览

| 契约 | 稳定字段 | 废弃字段 / 限制 | 数据来源 | 版本与兼容策略 |
|---|---|---|---|---|
| Session 投影 | session id、branch id、turn id、message id、request id、trace updatedAt、taskId、artifactId、outputId、context scope、capture binding generation/revision | 不允许渲染层补造 workTrace；迟到旧响应需按 revision 丢弃 | 主进程会话/对话/运行态状态 + `SessionRecordSnapshot{record,revision}` | 变更先经 strict manifest、zod 与 `check:session-projection` 检测；无运行时迁移。 |
| Agent/Profile/Skill/Tool | `target`、`tools`、`skills`、`agents`、`handoffs`、`completionContract`、`accessCeiling`、tool name/schema/effects/prerequisites | 内置 agent `target` 必须为 `rdc-agent`；禁止 token 集合严格匹配；旧字段如 `showContinueOn` 已废弃 | `.agent.md` frontmatter + `parseAgentMarkdownStrict` + `diagnoseManifestToolTokens` | 新 token 或缺失 required tool/skill/handoff 直接抛错。 |
| RDC Tool Guide | operation name、input_schema、returns_raw、prerequisites、effects、fingerprint、toolCount、members.guides[profile].operations | 目录工具数量必须等于 tools.length；重复操作名报错 | scripts 构建时读取 `tool_catalog.json`、`rdc-tool-guide-members.json`、`rdc-tool-catalog-identity.json` | 安装版 RDC-Tool 的目录 fingerprint 必须匹配；否则生成步骤失败。 |
| Provider Catalog | provider identity、model surface、auth fields、effective catalog entries | schema 新增分支必须被 zod / 测试处理 | `src/shared/provider-catalog` 下的 schema 与 manifests | 通过 zod oneOf/not/required 与契约测试 fail-fast；不提供未知 provider 降级。 |
| IPC | channel string、sessionId/requestId/timestamp、envelope payload | renderer 仅接受 schema 允许的字段；不合契约的推送被丢弃并在控制台告警 | `eventPayloads.ts` zod 模式 + `rendererEvents.ts` 过滤包装 + `ipcMain.handle` 校验 | 通道键由通道表派生；未声明通道编译期失败。 |

**分节来源**
- [Session 投影契约:130-250](file://docs/contracts/session-projection.md#L130-L250)
- [内置角色契约校验器:100-270](file://scripts/builtin-profile-contracts.mjs#L100-L270)
- [RDC 工具指南生成脚本:70-200](file://scripts/generate-rdc-tool-guides.mjs#L70-L200)

## 架构概览
Renderer 与 Main 之间以 IPC 消息交换会话状态、turn 流、trace 投影、RDC capture 和 provider/catalog 能力；所有事件在进入 active UI store 前都必须通过 sessionId 门控和 zod 负载校验。

```mermaid
sequenceDiagram
    participant Renderer as "渲染进程"
    participant Events as "RendererEvents"
    participant IPCMain as "主进程 IPC 处理"
    participant Conversation as "对话与会话服务"
    participant TraceService as "Trace 投影服务"
    
    Renderer->>Events: subscribe("conversation:*", handler)
    Events->>Events: 使用 acceptsEventPayload(channel,payload) 校验
    IPCMain->>Conversation: conversation:sendMessage / prepareTurn
    Conversation-->>IPCMain: message_delta / message_completed
    IPCMain-->>Renderer: conversation:delta / trace:projectionChanged
    Events->>Renderer: 校验后分发 payload
    Renderer->>IPCMain: workflow:getState / trace:getProjection
    TraceService-->>IPCMain: AgentRunPresentation
    IPCMain-->>Renderer: trace:projectionChanged
```

**图表来源** 
- [渲染进程事件接口:9-54](file://src/shared/renderer-api/rendererEvents.ts#L9-L54)
- [IPC 事件负载模式定义:251-253](file://src/shared/renderer-api/eventPayloads.ts#L251-L253)
- [工作流 IPC 处理函数:38-65](file://src/main/ipc/workflowHandlers.ts#L38-L65)
- [数据流设计:23-78](file://docs/architecture/data-flow.md#L23-L78)

**分节来源**
- [渲染进程事件接口:1-54](file://src/shared/renderer-api/rendererEvents.ts#L1-L54)
- [IPC 事件负载模式定义:120-253](file://src/shared/renderer-api/eventPayloads.ts#L120-L253)
- [数据流设计:1-129](file://docs/architecture/data-flow.md#L1-L129)

## 会话投影契约

### Active Session 边界
- 渲染进程只维护 `projectStore.currentSessionId` 作为前台 session；后台 session 通过 `sessionProjectionStore` 增量缓存，切回时才 hydrate。
- 多个 session 可并行 turn；open/create 不 abort 其它 session 的 active turn。
- Capture 所有权始终依据 `ownerSessionId` fail-closed；不能按右侧面板当前可见 session 推断归属。

**稳定性说明**
- `currentSessionId`、`sessionId`、`ownerSessionId` 是作用域键，不是执行权授权键。
- 切换项目前先清理 transcript、trace、右栏与 composer 上下文，再加载新项目，防止短暂串台。

**分节来源**
- [Session 投影契约:5-23](file://docs/contracts/session-projection.md#L5-L23)

### Session 记录与 revision
- 权威记录来源于主进程的 `SessionRecordStore`，每次写入附带 `{record, revision}`；renderer 侧按 epoch 和 n 比较 revision，拒绝迟到的旧版本。
- 模型覆盖与回合参数属于两条独立 revision lane；最新一次保存决定该字段的最终提交。
- `pending` 层用于展示用户“已提交但尚未得到主进程确认”的意图；失败只清除覆盖层，不伪造成功。

**数据结构要点**
- `SessionRecordSnapshot.record`：agentId、modelOverride、turnControls、标题、project 等事实。
- `SessionRecordSnapshot.revision`：主进程内存中的 `{epoch, n}`，不落盘持久 schema；renderer 用其保证单调性。
- 会话选择、发送消息等响应都应携带 record + revision，避免渲染侧猜测历史。

```mermaid
flowchart TD
    Start(["渲染进程发起修改"]) --> Intent["将模型或回合参数写入对应 revisionLane"]
    Intent --> SendRequest["发送 setModelOverride/setTurnControls(clientRevision)"]
    SendRequest --> AwaitReply{"收到主进程应答？"}
    AwaitReply -->|否| WaitOrTimeout["等待或超时清理 pending 意图"]
    AwaitReply -->|是| CheckRevision{"应答 revision 是否最新？"}
    CheckRevision -->|否| DropStale["丢弃迟到旧响应"]
    CheckRevision -->|是| ApplyCommit["应用新 record 与 revision"]
    ApplyCommit --> End(["视图显示最终事实"])
    DropStale --> End
```

**图表来源** 
- [Session 投影契约:24-104](file://docs/contracts/session-projection.md#L24-L104)
- [数据流设计:96-129](file://docs/architecture/data-flow.md#L96-L129)

**分节来源**
- [Session 投影契约:24-104](file://docs/contracts/session-projection.md#L24-L104)

### IPC 门控与消息组装
- 所有带 `sessionId` 的流式或投影事件进入 active UI store 前必须通过 `isActiveSessionEvent(sessionId)`。
- `conversation:*` 增量消息由 `conversationMessageAssembler` 重建整条消息后再落库；seq/baseSeq 不连续时丢弃增量并重取快照。
- workTrace 只由主进程产出；渲染端不得根据工具结果或 evidence 事件改写 trace。
- 非 active 路径的事件走 background cache，不能污染当前会话界面。

**关键不变量**
- 禁止在未门控情况下直接 upsert 消息、设置 trace 投影或 workflow 状态。
- 每条推送经过 channel zod 校验；仅 envelope 字段通过时才交给业务监听器。

```mermaid
sequenceDiagram
    participant IPC as "主进程"
    participant RendererApi as "renderer api eventPayloads"
    participant Assembler as "conversationMessageAssembler"
    participant Gate as "sessionEventGate / isActiveSessionEvent"
    participant Store as "active UI store"

    IPC-->>RendererApi: conversation:event(delta)
    RendererApi->>RendererApi: validates channel/type/sessionId/id/seq
    RendererApi-->>Assembler: validated delta
    Assembler->>Assembler: rebuild full message from baseSeq
    Assembler-->>Gate: reconstructed message + sessionId
    Gate->>Gate: match active or background session
    alt active session
        Gate-->>Store: upsertConversationMessage / setTracePresentation
    else background session
        Gate-->>Store: update background projection cache
    end
```

**图表来源** 
- [Session 投影契约:74-129](file://docs/contracts/session-projection.md#L74-L129)
- [数据流设计:53-93](file://docs/architecture/data-flow.md#L53-L93)
- [IPC 事件负载模式定义:251-253](file://src/shared/renderer-api/eventPayloads.ts#L251-L253)

**分节来源**
- [Session 投影契约:74-129](file://docs/contracts/session-projection.md#L74-L129)
- [数据流设计:23-93](file://docs/architecture/data-flow.md#L23-L93)

### Branch、Turn、Stop 与 Rewrite
- 一次请求产生 request id，并派生出 turn id、user message id、assistant message id 以及 rewrite branch anchor。
- Stop 以 requestId 为主、turnId 为辅，保证单调停止；已停止的请求不会重新被 streaming patch 激活。
- Rewrite 分支锚点是首轮 user/assistant message，不是同分支后续每个回合的身份。
- committed run 后的停止回执只合并本轮消息状态；已完成、失败或已停止消息不得被乐观停止覆盖。

**分节来源**
- [Session 投影契约:105-146](file://docs/contracts/session-projection.md#L105-L146)

### Tasks、Artifacts、Outputs 与 Context
- Right Rail 统一承载 Tasks、Artifacts、Outputs、Context，Capture 单独以完整 `{projectId, sessionId, payload}` envelope 传输。
- artifacts 只读 list 与 read 均要求明确 projectId/sessionId 及游标；返回 rows、totalCount、storeDegraded 与 nextCursor。
- outputs 由 `output_register` 在复制完成项目文件后写入显式 run 级 artifact；后台 session 的制品事件不能写入前景右栏。
- context/get 无 owner scope 时返回 null；changed 与 openedStateChanged 共用 session 所属投影通道。

**稳定输出字段**
- `rows[]`：investigation artifact 摘要行。
- `totalCount`、`nextCursor`：分页导航键。
- `storeDegraded`：后端存储降级标志。

**分节来源**
- [Session 投影契约:147-221](file://docs/contracts/session-projection.md#L147-L221)

### Capture Replay 投影
- `capture:replayChanged` 包含 projectId、sessionId、binding generation 和单调 revision。
- 只有 active session 可写当前回放卡片；其他 session 仅维护自身 owned context。
- 回放状态、requestedEventId、appliedEventId、imageEventId 不能互相代替；图片刷新需要 `updatedAt` 才能覆盖陈旧缩略图。
- project 输入扫描确认后发布状态，不清理成功才阻塞发布；独立 pending/error 保留诊断信息。

**分节来源**
- [Session 投影契约:183-221](file://docs/contracts/session-projection.md#L183-L221)

### Plan Review、Handoff 与 Approval
- Plan review 恢复投影必须满足 plan-source、hash、owner turn、branch 等证明；`getHistory` 与 `plan:reviewChanged` 共享同一投影。
- 批准请求携带 expectedPlanHash、model、controls 与 baseRevision，由主进程一次事务校验并提交；失败返回登记码而非隐藏真实执行状态。
- 审批与 handoff 仅提交 agent+label，不提交翻译；历史不因当前 label 变化重写。
- approved-but-not-yet-executed plan 可在会话恢复后继续；重新打开必须再次校验 hash、来源与 no-subsequent-request 条件。

**分节来源**
- [Session 投影契约:222-250](file://docs/contracts/session-projection.md#L222-L250)
- [计划 IPC 入口片段:74-131](file://src/main/ipc/planHandlers.ts#L74-L131)

## Agent 与 Runtime 契约

### Profile、Model、Skill、Tool Reference
- 所有内置 agent 来自 `scripts/builtin-profile-contracts.mjs` 中定义的 `BUILTIN_AGENT_IDS`。
- 每个 agent 的 manifest 由 `parseAgentMarkdownStrict` 解析；tool token 通过 `diagnoseManifestToolTokens` 诊断。
- 内置 agent 必须 `target === 'rdc-agent'`，并满足各自 required tool/skill/agent 集。
- Internal profiles（generator、verifier、knowledge-scout、report-writer、shader-analyst、pass-analyst、resource-analyst、pixel-analyst）为只读且不可外部调用。
- Mission profile（debugger/analyzer/optimizer）必须包含 `general` agent，并以 `Implement Plan` 作为 plan-gate 上的显式交接。

**废弃字段**
- `handoffs[*].showContinueOn` 已移除；必须改用 `surface`，取值仅限 `turn-end`、`plan-gate` 或 `hidden`。

**分节来源**
- [内置角色契约校验器:7-31](file://scripts/builtin-profile-contracts.mjs#L7-L31)
- [内置角色契约校验器:81-174](file://scripts/builtin-profile-contracts.mjs#L81-L174)
- [内置角色契约校验器:212-270](file://scripts/builtin-profile-contracts.mjs#L212-L270)

### Turn Protocol Boundaries
- 一次 turn 从 `startProfileTurn` 开始：resolve agent、freeze route、plan attachments/input、prepare runtime、commit turn，然后开始执行。
- 完成后经 `completeProfileTurn`：begin、run agent、commit outcome、finish（stop commit、terminal transaction、run status、lease release）。
- `sendProfileMessage` 只接收已经 prepared 的 turn；profile runner 负责 resolve profile、plan prompt、准备子 turn 和执行生命周期。
- 新的 `AgentLoopEvent` 或 shared `AgentEvent` 类型必须被所有 consumer exhaustive switch 处理，否则编译期失败。

```mermaid
flowchart LR
    Start["startProfileTurn(ProfileTurnStart)"] --> Prepare["prepareTurnContext / freeze credentials"]
    Prepare --> Commit["commit turn(session,message,branch,run)"]
    Commit --> Run["completeProfileTurn -> sendProfileMessage"]
    Run --> Outcome["commit outcome & finish terminal"]
```

**图表来源** 
- [数据流设计:42-62](file://docs/architecture/data-flow.md#L42-L62)

**分节来源**
- [数据流设计:42-62](file://docs/architecture/data-flow.md#L42-L62)

### RDC Tool Guides 与 Catalog Metadata
- `generate-rdc-tool-guides.mjs` 读取三个主要输入：
  - 当前目录快照 `scripts/fidelity/rdc-tool-guide-catalog.json`。
  - 指南成员 `resources/agent-runtime/rdc-tool-guide-members.json`。
  - 发布身份 `resources/agent-runtime/rdc-tool-catalog-identity.json`。
- 生成的指南带有当前目录 fingerprint，强调知识不等于权限；实际执行由 `prepareTurn` 冻结的 CLI catalog 与主进程审批决定。
- 校验规则包括：
  - catalog.tools.length 必须等于 tool_count。
  - 不允许重复操作名。
  - members.guides 下每个 guide 的 operations 必须去重且非空。
  - input_schema.required、oneOf.required、minimum/max、enum、additionalProperties 均参与示例生成与 JSON 校验。
  - effects/prerequisites/failure notes 自动嵌入每个操作的指导文本。

```mermaid
flowchart TD
    ReadCatalog["读取 rdc-tool-guide-catalog.json"] --> ReadMembers["读取 rdc-tool-guide-members.json"]
    ReadMembers --> BuildMap["按 tool.name 建立 Map"]
    BuildMap --> ValidateCount["验证 tool_count 与长度一致"]
    ValidateCount --> ValidateGuides["校验 guides 中每个 profile 的操作列表"]
    ValidateGuides --> GenerateMd["为每 guide 生成 Markdown 参考"]
    GenerateMd --> Identity["写入指纹与当前 catalog fingerprint"]
```

**图表来源** 
- [RDC 工具指南生成脚本:12-38](file://scripts/generate-rdc-tool-guides.mjs#L12-L38)
- [RDC 工具指南生成脚本:100-200](file://scripts/generate-rdc-tool-guides.mjs#L100-L200)
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [RDC 工具指南成员列表:1-40](file://resources/agent-runtime/rdc-tool-guide-members.json#L1-L40)

**分节来源**
- [RDC 工具指南生成脚本:1-200](file://scripts/generate-rdc-tool-guides.mjs#L1-L200)
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [RDC 工具指南成员列表:1-100](file://resources/agent-runtime/rdc-tool-guide-members.json#L1-L100)

## Provider Catalog 契约

### Manifest Schema
Provider catalog manifest 由 `src/shared/provider-catalog` 中的 zod schema 描述，包括但不限于：
- 供应商 identity、名称、链接、协议能力。
- model 列表与 surface 映射。
- auth schema、token/scopes/headers 等认证字段。
- effective catalog snapshot 中的 scope、generation、availability。

**稳定字段建议**
- 消费方应依赖 zod schema 而不是假设任意字段存在。
- 对 unknown provider 或 missing model 必须走 unavailable 分支，不能把读取失败伪装成普通缺失。

**兼容性提示**
- 若未来新增 catalog 字段，应先更新 zod schema，再由契约测试验证已知 consumer 与新分支；不应提供运行时默认迁移。

**分节来源**
- [src/shared/provider-catalog/catalogManifestSchema.ts:1-*](file://src/shared/provider-catalog/catalogManifestSchema.ts)
- [src/shared/provider-catalog/modelManifestSchema.ts:1-*](file://src/shared/provider-catalog/modelManifestSchema.ts)

### Effective Catalog Contract
- renderer 侧 EffectiveCatalog 快照仅按 provider/account/protocol 保存，不写入用户资源或历史。
- model 选择成功才更新会话；失败不推进本地选择。
- Provider 停用或断连时，模型引用保持但不可用；恢复后可继续，已有 in-flight 请求不读取可变设置。
- EffectiveCatalogSnapshot 含 `scopeGeneration`、`projectionVersion`、`generatedAt`；失效后按代次重新绑定，吸收同代暂存事件。

**分节来源**
- [Session 投影契约:208-250](file://docs/contracts/session-projection.md#L208-L250)

### Catalog Revision 与 Provenance
- catalog fingerprint 是 `rdc-tool-catalog-identity.json` 中的稳定哈希；生成指南时将该指纹写入文档头部，表示指南作者对应的 tool catalog 版本。
- catalog revision 不仅是版本号：它还应体现 provider identity、model 能力、auth 配置和 effective catalog 快照一致性。
- provenance 链路应为：source manifest → zod schema → effective catalog → provider connection state → rendered choice。

```mermaid
flowchart LR
    Manifest["provider manifest / auth schema"] --> Zod["zod 校验"]
    Zod --> Effective["effective catalog snapshot"]
    Effective --> Choices["模型/能力选择"]
    Effective --> UI["菜单、能力文案、可用性"]
    Choices --> Request["prepareTurn / LLM call"]
    Request --> Result["成功 / unavailable / error"]
```

**图表来源** 
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [数据流设计:100-129](file://docs/architecture/data-flow.md#L100-L129)

**分节来源**
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [Session 投影契约:208-250](file://docs/contracts/session-projection.md#L208-L250)

## IPC 客户端调用约定

### Channel 与 Payload 校验
- 渲染进程事件由 `createRendererEvents` 包装：所有订阅回调都先调用 `acceptsEventPayload(channel, payload)`。
- `eventPayloads.ts` 使用 zod 定义每个事件通道类型；不符合契约的事件被丢弃，并在渲染进程控制台记录警告。
- 主进程通过 `ipcMain.handle` 注册通道；`invokeRegistry.ts` 统一包装 handle，使非法调用在入口处处理。

**稳定性说明**
- 公共契约应使用 `RendererEventChannel` 及其 zod payload 类型，不要直接使用底层 transport。
- 新增事件必须同时声明 schema、注册 handler，并在测试中覆盖。

**分节来源**
- [渲染进程事件接口:9-54](file://src/shared/renderer-api/rendererEvents.ts#L9-L54)
- [IPC 事件负载模式定义:120-253](file://src/shared/renderer-api/eventPayloads.ts#L120-L253)
- [IPC 调用注册表实现:60-86](file://src/main/ipc/invokeRegistry.ts#L60-L86)

### 典型 RPC 形态
以下为代表性 RPC 方向；实际参数类型应以各 handler 文件中 zod schema 为准：

| 类别 | 典型通道 | 主要入参 | 主要出参 | 备注 |
|---|---|---|---|---|
| 会话管理 | `session:list`、`session:create`、`session:rename`、`session:remove`、`project:select` | sessionId、projectId、title、agentId、modelOverride、clientRevision | 会话列表、record+revision、选择结果 | 跨项目选择可能触发项目级设置重载。 |
| 对话交互 | `conversation:sendMessage` | requestId、agentId、message、branch anchor、sessionId | sendResult、message deltas、workTrace updates | 先显示 optimistic user/assistant 消息，主进程按 id 原位更新。 |
| 工作流 | `workflow:getState`、`workflow:getRunUsage`、`workflow:resume`、`workflow:stop` | runId、sessionId、requestId | Workflow 状态、usage、terminal status | stop 是幂等取消信号；不代表指定 assistant 一定已取消。 |
| Trace | `trace:getProjection` | sessionId | `AgentRunPresentation`、updatedAt | 仅由主进程构建；renderer 重组更新时间戳。 |
| 计划审批 | `plan:reopenReview`、`plan:cancelReview`、`plan:read`、`plan:issueApprovalToken` | reviewId、decision、expectedPlanHash、model、controls、baseRevision | PlanReviewProjection / error code | 批准请求必须携带期望 hash 与记录 revision。 |
| RDC / 设备 | `llm:prepareProbeBatch`、`llm:startProbeBatch`、`llm:cancelProbeBatch`、`llm:getProbeBatch` | probe batch metadata、session/probe ids | probe status / results | 批量 probe 有启动、取消和查询三种阶段。 |

上述通道的具体 zod 类型请查阅对应 handlers 文件中的 parseIpcArgs、channel 表和返回值类型；本文不复制具体字段内容。

**分节来源**
- [工作流 IPC 处理函数:38-90](file://src/main/ipc/workflowHandlers.ts#L38-L90)
- [对话 IPC 入口片段:58-95](file://src/main/ipc/conversationHandlers.ts#L58-L95)
- [计划 IPC 入口片段:74-131](file://src/main/ipc/planHandlers.ts#L74-L131)
- [会话切换处理函数:60-80](file://src/main/ipc/projectSessionHandlers.ts#L60-L80)
- [RDC 运行时 IPC 入口:55-75](file://src/main/ipc/rdcRuntimeHandlers.ts#L55-L75)

### 错误与取消语义
- cancelled 是明确的终态，不是通用 error；未执行工具可 skipped，运行中工具可 cancelled，背景 task 保留自身生命周期。
- stopped 表示当前 request 结束，不代表 session 退出。
- rejection 与 failure 语义分开：拒绝通常指审批、权限或参数无效；failure 通常指下游服务或执行失败。
- 取消不能把已完成或真实失败的消息改回 running/running-state。
- 撤销 preparing/committing 的 stop 要干净恢复草稿；running/committed 则单调停止。

```mermaid
stateDiagram-v2
    [*] --> Preparing
    Preparing --> Stopped : "取消且未完成"
    Preparing --> Running : "开始执行"
    Running --> Completed : "正常终答"
    Running --> Failed : "执行错误"
    Running --> Cancelled : "取消"
    Completed --> [*]
    Failed --> [*]
    Cancelled --> [*]
```

**图表来源** 
- [取消契约测试:1-*](file://src/main/testing/contracts/cancellationContract.test.ts)

**分节来源**
- [Session 投影契约:208-250](file://docs/contracts/session-projection.md#L208-L250)
- [取消契约测试:1-*](file://src/main/testing/contracts/cancellationContract.test.ts)

### Cancellation 与 Concurrency Contract
- `cancellationContract.test.ts`：覆盖 stopping preparing、stopping running、rollback draft、idempotent cancellation。
- `concurrencyContract.test.ts`：覆盖多 session 并行、active gate、background cache、stop monotonicity。
- `securityContract.test.ts`：覆盖 session ownership、permission mode change、handoff approval boundaries。
- `storageFaultContract.test.ts`：覆盖持久化故障下 session 状态与记录恢复行为。
- `providerOperationUrls.ts`、`providerWireFixture.test.ts`、`providerWireMatrix.test.ts`：覆盖 provider wire、URL、fixture 组合。
- `dedicatedProviderToolCall.test.ts`、`delegatedRdcLeaseContract.test.ts`：覆盖委托 provider/tool 调用与 RDC lease。
- `faultInjectionContract.test.ts`、`faultInjectionExtended.test.ts`：覆盖错误注入路径。
- `protocolWireFixtureCoverage.ts`、`turnWireIntegration.test.ts`、`turnPreparationCharacterization.test.ts`：覆盖 wire fixture、turn preparation 特征。

**分节来源**
- [取消契约测试:1-*](file://src/main/testing/contracts/cancellationContract.test.ts)
- [并发契约测试:1-*](file://src/main/testing/contracts/concurrencyContract.test.ts)
- [安全契约测试:1-*](file://src/main/testing/contracts/securityContract.test.ts)
- [存储故障契约测试:1-*](file://src/main/testing/contracts/storageFaultContract.test.ts)
- [投递 Provider 工具调用契约测试:1-*](file://src/main/testing/contracts/dedicatedProviderToolCall.test.ts)
- [委派 RDC 租约契约测试:1-*](file://src/main/testing/contracts/delegatedRdcLeaseContract.test.ts)
- [错误注入契约测试:1-*](file://src/main/testing/contracts/faultInjectionContract.test.ts)
- [扩展错误注入契约测试:1-*](file://src/main/testing/contracts/faultInjectionExtended.test.ts)
- [协议线端 Fixture 覆盖入口:1-*](file://src/main/testing/contracts/protocolWireFixtureCoverage.ts)
- [Provider 流式终端契约测试:1-*](file://src/main/testing/contracts/providerStreamTerminal.test.ts)
- [Provider Wire Fixture 测试:1-*](file://src/main/testing/contracts/providerWireFixture.test.ts)
- [Provider Wire 矩阵测试:1-*](file://src/main/testing/contracts/providerWireMatrix.test.ts)
- [turnPreparationCharacterization 测试快照:1-*](file://src/main/testing/contracts/__snapshots__/turnPreparationCharacterization.test.snap)

## 依赖关系分析

```mermaid
graph TB
    A["docs/contracts/session-projection.md"] --> B["src/shared/renderer-api/eventPayloads.ts"]
    B --> C["src/shared/renderer-api/rendererEvents.ts"]
    D["scripts/builtin-profile-contracts.mjs"] --> E["src/main/settings/agent-manifests/*.ts"]
    D --> F["src/shared/constants/agentToolTokens.ts"]
    G["scripts/generate-rdc-tool-guides.mjs"] --> H["resources/agent-runtime/rdc-tool-catalog-identity.json"]
    G --> I["resources/agent-runtime/rdc-tool-guide-members.json"]
    B --> J["src/main/ipc/*Handlers*.ts"]
    K["src/main/testing/contracts"] --> L["协议/取消/并发/Provider/权限/存储契约测试"]
```

**图表来源** 
- [Session 投影契约:1-250](file://docs/contracts/session-projection.md#L1-L250)
- [渲染进程事件接口:1-54](file://src/shared/renderer-api/rendererEvents.ts#L1-L54)
- [IPC 事件负载模式定义:120-253](file://src/shared/renderer-api/eventPayloads.ts#L120-L253)
- [内置角色契约校验器:1-60](file://scripts/builtin-profile-contracts.mjs#L1-L60)
- [RDC 工具指南生成脚本:12-38](file://scripts/generate-rdc-tool-guides.mjs#L12-L38)

**分节来源**
- [Session 投影契约:1-250](file://docs/contracts/session-projection.md#L1-L250)
- [内置角色契约校验器:1-270](file://scripts/builtin-profile-contracts.mjs#L1-L270)
- [RDC 工具指南生成脚本:1-200](file://scripts/generate-rdc-tool-guides.mjs#L1-L200)

## 性能考虑
- 会话流式增量使用 seq/baseSeq，避免重复传输整条 message_delta 和 workTrace。
- `ConversationWorkTrace` 使用 copy-on-write，仅序列化发生变化的 block。
- trace 投影重建在同一会话内串行进行；重建期间再次刷新会在之后重试一次。
- effective catalog、session records、renderers 的 revision lanes 均采用最近值优先、迟到丢弃的策略，减少无意义重绘。
- IPC event payload 校验发生在 listener 之前；conversation event 是热路径，只校验信封字段，避免在逐增量路径做昂贵对象反序列化。

[本节为一般性建议，未直接分析特定文件]

## 疑难排查

### 常见故障模式
| 现象 | 可能原因 | 推荐排查步骤 |
|---|---|---|
| 切换 session 后短暂显示旧 transcript | 异步选择未完成就更新了 current session | 检查 immediate cleanup 顺序和 `setConversationSnapshot` / `setTracePresentation` 调用时机。 |
| stream 增量丢失 | seq/baseSeq 不连续、中间 await 导致断链 | 让 assembler 重试 `conversation:getMessageSnapshot`，不要盲目追加增量。 |
| 历史记录被旧记录覆盖 | old revision 覆盖了新 revision | 检查 `SessionRecordSnapshot{record,revision}` 和 renderer `records` 的 epoch/n 比较。 |
| plan review 无法恢复 | hash、owner turn、source 或 branch 证明失败 | 查看 `plan:read` 返回值及 `answerPlanReview` 提交的 expectedPlanHash。 |
| cancel 后消息仍显示 running | 用 cancelled 替换 completed/failed，或把 stale result 应用到已结束 request | 对照 `cancellationContract.test.ts` 与 stopped/requestId 语义。 |
| provider model 选择成功但无法执行 | 连接断开、capability unavailable 或 effect 不支持 | 从 effective catalog snapshot 和 provider connection state 分别检查。 |

**分节来源**
- [取消契约测试:1-*](file://src/main/testing/contracts/cancellationContract.test.ts)
- [并发契约测试:1-*](file://src/main/testing/contracts/concurrencyContract.test.ts)
- [安全契约测试:1-*](file://src/main/testing/contracts/securityContract.test.ts)
- [Session 投影契约:74-250](file://docs/contracts/session-projection.md#L74-L250)

## 结论
RDC-Agent 的公开契约围绕 **强类型、强边界和弱兼容** 组织：
- 所有 IPC 事件走 zod schema；渲染端先校验再消费。
- Session 状态通过 epoch/revision/lane 机制消除并发写入竞争和迟到覆盖。
- Built-in profile 由脚本强制约束，废弃字段直接抛错。
- RDC tool guide 与 provider catalog 的 provenance 通过 schema、fingerprint 和 test matrix 固定下来。
- 未来若引入 HTTP/WS endpoint，应沿用同一概念模型，并在本文增加独立的 endpoint section；目前仍以 JSON/IPC/schema 为主要公共接口。

## 附录：示例与迁移原则

### 示例一：如何解析 Session Projection
- 使用 `useSessionView(id)` 或 `useCurrentSessionView()` 获取 latest `SessionRecordSnapshot` 与 pending overlay。
- 如果收到 `session:recordChanged`，用 `epoch` 和 `n` 判断是否接受；不同 epoch 一律接受，否则只接受更大 `n`。
- 如果 view 缺失或需要历史证据，调用 `conversation:getHistory`、`trace:getProjection`，并用 sessionId 过滤 backgroud cache。
- 不要在渲染端构造或修复 workTrace、tool execution origin、risk 或 reason。

**参考路径**
- [Session 投影契约:24-104](file://docs/contracts/session-projection.md#L24-L104)
- [IPC 事件负载模式定义:120-150](file://src/shared/renderer-api/eventPayloads.ts#L120-L150)

### 示例二：如何校验 Provider Manifest
- 使用 provider catalog zod schema 对 incoming manifest 做 `validate` 或 `parse`。
- 对 enum、oneOf、not、required、minItems/maxItems、additionalProperties:false 进行严格检查。
- 对 unknown model 或 unavailable provider 标记失败，不将其降级为普通空结果。
- 对于鉴权配置，只允许 schema 声明的安全字段进入 effective catalog，不再自行扩展 secret 字段。

**参考路径**
- [src/shared/provider-catalog/catalogManifestSchema.ts:1-*](file://src/shared/provider-catalog/catalogManifestSchema.ts)
- [src/shared/provider-catalog/modelManifestSchema.ts:1-*](file://src/shared/provider-catalog/modelManifestSchema.ts)

### 示例三：如何查看 Builtin Profile 快照
- 通过脚本 `scripts/builtin-profile-contracts.mjs` 中的 `assertBuiltinProfileContracts` 校验仓库内置 agent 与 skill。
- 该步骤会遍历 `resources/agent-runtime/agents/*.agent.md` 和 `resources/agent-runtime/skills/*/SKILL.md`，验证 manifest frontmatter、tool tokens、required skills/agents/handoffs。
- 若新增 builtin agent，需同步更新 `BUILTIN_AGENT_IDS`、internal profile 工具集合、mission profile 的工具和 handoff 断言。

**参考路径**
- [内置角色契约校验器:7-31](file://scripts/builtin-profile-contracts.mjs#L7-L31)
- [内置角色契约校验器:235-270](file://scripts/builtin-profile-contracts.mjs#L235-L270)

### 示例四：如何查看 RDC Tool Guide Catalog Snapshot
- 在 CI 或生成步骤中读取 `scripts/fidelity/rdc-tool-guide-catalog.json` 与 `resources/agent-runtime/rdc-tool-guide-members.json`。
- 确保 `tool_count === tools.length`，且每个 guide.operations 不重复。
- 使用 `resources/agent-runtime/rdc-tool-catalog-identity.json` 中的 fingerprint 固定部署环境使用的 RDC-Tool 版本。

**参考路径**
- [RDC 工具指南生成脚本:12-38](file://scripts/generate-rdc-tool-guides.mjs#L12-L38)
- [RDC 工具指南生成脚本:170-251](file://scripts/generate-rdc-tool-guides.mjs#L170-L251)
- [RDC 工具目录身份:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

### 向后迁移原则
- **新增字段**：添加 zod schema 分支 → 更新类型 → 更新测试 → 更新文档；不为旧客户端默认填充新字段。
- **废弃字段**：在 manifest 解析或 IPC schema 中拒绝旧字段，返回清晰错误，不静默忽略。
- **迁移数据**：不在本项目运行时隐式迁移；如需迁移，使用独立 migration script，并确保产物仍符合新旧稳定 schema。
- **测试驱动**：任何破坏性契约变更至少覆盖一个 `src/main/testing/contracts` 用例；没有测试的新字段不视为稳定契约。

[本节总结迁移策略，未直接分析单一代码片段]