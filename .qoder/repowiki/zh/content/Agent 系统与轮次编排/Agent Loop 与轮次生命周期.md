# Agent 循环与轮次生命周期

<cite>
**本文引用的文件**
- [AgentLoop.ts](file://src/main/agent-runtime/agent/AgentLoop.ts)
- [RequestTail.ts](file://src/main/agent-runtime/agent/RequestTail.ts)
- [ToolCallDispatch.ts](file://src/main/agent-runtime/agent/ToolCallDispatch.ts)
- [ErrorClassification.ts](file://src/main/agent-runtime/agent/ErrorClassification.ts)
- [TurnCoordinator.ts](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts)
- [TurnCompletionChecklist.ts](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts)
- [PromptTokenAnchor.ts](file://src/main/agent-runtime/context/PromptTokenAnchor.ts)
- [PromptCacheCompiler.ts](file://src/main/agent-runtime/prompt/PromptCacheCompiler.ts)
- [RequestEnvelopeBuilder.ts](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts)
- [RequestSnapshotStore.ts](file://src/main/agent-runtime/prompt/RequestSnapshotStore.ts)
- [RequestUsageSnapshot.ts](file://src/main/agent-runtime/prompt/RequestUsageSnapshot.ts)
- [requestSnapshotBlobs.ts](file://src/main/agent-runtime/prompt/requestSnapshotBlobs.ts)
- [requestSnapshotParts.ts](file://src/main/agent-runtime/prompt/requestSnapshotParts.ts)
- [requestSnapshotSchema.ts](file://src/main/agent-runtime/prompt/requestSnapshotSchema.ts)
- [VerdictRequest.ts](file://src/main/agent-runtime/prompt/VerdictRequest.ts)
- [responsesShared.ts](file://src/main/agent-runtime/providers/internal/responsesShared.ts)
- [usageNormalizer.ts](file://src/main/agent-runtime/providers/internal/usageNormalizer.ts)
- [ExecutionLimitFacts.ts](file://src/main/agent-runtime/prompt/ExecutionLimitFacts.ts)
- [AssistantStreamBuilder.ts](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts)
- [responsesItemChannels.ts](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts)
- [errorClassifier.ts](file://src/main/agent-runtime/providers/internal/errorClassifier.ts)
- [loopItems.ts](file://src/shared/conversation/loopItems.ts)
- [conversationBranchResolver.ts](file://src/shared/conversation/conversationBranchResolver.ts)
- [conversationBranch.ts](file://src/shared/types/conversationBranch.ts)
- [agentRuntime.ts](file://src/shared/types/agentRuntime.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [完整生命周期总览](#完整生命周期总览)
4. [核心组件职责](#核心组件职责)
5. [详细阶段分析](#详细阶段分析)
6. [TurnCoordinator 状态管理](#turncoordinator-状态管理)
7. [Responses 流完整性验证](#responses-流完整性验证)
8. [请求快照与响应契约](#请求快照与响应契约)
9. [错误分类、工具失败归类与 error settlement](#错误分类工具失败归类与-error-settlement)
10. [提示词 token 锚点与窗口预算估算](#提示词-token-锚点与窗口预算估算)
11. [依赖关系图](#依赖关系图)
12. [性能与安全注意事项](#性能与安全注意事项)
13. [故障排查表](#故障排查表)
14. [结论](#结论)

## 引言
本文解释 Agent 从渲染器发送消息到结束的最终结果之间，一次 turn 的完整时间线。重点不是“调用 Provider 得到一段文本”，而是：如何把用户意图、会话历史、分支、计划冻结、工具执行、继续推理、终止和错误统一成一个可恢复、可审计、受 budget 约束的流程。

该文档覆盖：
- `prepareTurn` → `PromptPlanBuilder` → `RequestEnvelopeBuilder` → provider streaming → ToolExecutor → continuation/final answer/error settlement。
- `TurnCoordinator` 如何管理 conversation history、branch、turn id、abort、settled 与 orphaned。
- `AGENT_NO_PROGRESS`、`AGENT_MAX_TURNS_EXCEEDED`、`LoopProgressGuard`、stop 信号、`maxTurns` 的真实行为。
- final answer 与 continuation 的区别。
- error settlement 如何将 LLM 错误、tool execution error 或 protocol error 投影回 session projection。
- 最小调用序列、常见问题、token budget、stream 终止、计划冻结、CoT hidden vs reasoning delivery。
- RequestTail、ToolSetChange、ToolCallDispatch、TurnCompletionValidator 的新契约；`TurnCompletionDeclaration` 的新字段；tightest-ledger 调度预算；PromptTokenAnchor 的窗口锚点与 compaction 继承。
- AssistantStreamBuilder 的流完整性诊断码、ResponsesItemChannels 以 outputIndex + itemId 建立的 identity 模型、TextItemState 的 initialPhase/confirmedPhase 暂态语义，以及 ProviderStreamProtocolError 被归入 stream_protocol。

## 项目结构定位
Agent loop 不是孤立函数，而是一条多层流水线：
- 交互层：`ConversationService` 负责消息去重、准备锁、分支、历史记录和 turn 启动。
- 编排层：`TurnCoordinator` + `AgentOrchestrator` 负责每 session 的 active turn、abort、completion checklist 和 producer join。
- 执行层：`AgentLoop` 是低层 transition 状态机；它驱动 prepare、provider 流、request tail、tool round 和 termination。
- Prompt 层：`PromptPlanBuilder` 冻结 plan，`RequestEnvelopeBuilder` 脱敏构建请求信封；`PromptCacheCompiler` / `RequestSnapshotStore` 完成快照写入。
- 持续边界：`RuntimeContinuationGuard` 负责 repeated terminal response 保护。
- 预算层：`ExecutionLimitFacts`、`PromptTokenAnchor`、`PolicyBudgetState.reserveDispatchBudget/refuseToolCalls` 共同决定 request tail、输出上限与 dispatch 是否启动。
- 流验证层：`AssistantStreamBuilder` 对重复 block start、terminal 之后事件、关闭后帧、解析失败做诊断码诊断；`responsesItemChannels` 在 item/itemDone 粒度上建立 identity 并校验前缀一致性。

```mermaid
graph TB
  Renderer["渲染器"] --> CS["ConversationService"]
  CS --> CTS["ConversationTurnStarter"]
  CTS --> AO["AgentOrchestrator"]
  AO --> TC["TurnCoordinator"]
  CTS --> PLB["PromptPlanBuilder"]
  CTS --> REB["RequestEnvelopeBuilder"]
  AO --> AL["AgentLoop"]
  AL --> RT["RequestTail<br/>budget / permission / tail"]
  AL --> PROTO["Provider 适配层<br/>streaming"]
  PROTO --> ASB["AssistantStreamBuilder<br/>block 完整性"]
  PROTO --> RIC["ResponsesItemChannels<br/>identity / prefix 一致性"]
  AL --> TCD["ToolCallDispatch"]
  TCD --> SCHED["ConcurrentToolScheduler<br/>reserve / group / notStarted"]
  AL --> RCG["RuntimeContinuationGuard"]
  AL --> LPG["LoopProgressGuard"]
  AL --> ANCH["PromptTokenAnchor"]
```

**图示来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [AgentLoop.ts:390-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L390-L460)
- [AssistantStreamBuilder.ts:15-62](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L15-L62)
- [responsesItemChannels.ts:20-66](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L20-L66)

## 完整生命周期总览

下图展示一个正常 turn 的最短路径；异常会在此流程各点进入 error settlement。

```mermaid
sequenceDiagram
    participant Renderer as "渲染器"
    participant CS as "ConversationService"
    participant Starter as "ConversationTurnStarter"
    participant Planner as "PromptPlanBuilder"
    participant Envelope as "RequestEnvelopeBuilder"
    participant Coordinator as "TurnCoordinator"
    participant Loop as "AgentLoop"
    participant Tail as "RequestTail"
    participant Provider as "Provider 适配器"
    participant Stream as "AssistantStreamBuilder / ResponsesItemChannels"
    participant Dispatch as "ToolCallDispatch"
    participant Validator as "TurnCompletionValidator"

    Renderer->>CS: "sendMessage(会话, 用户消息)"
    CS->>CS: "身份验证 + 防重 + 附件暂存"
    CS->>Starter: "startProfileTurn(...)"
    Starter->>Planner: "build(profile, tools, skills, maxTurns)"
    Starter->>Envelope: "build(preview plan, messages, controls)"
    Starter->>Coordinator: "sendPrepared / beginTurn"
    Coordinator->>Loop: "agentLoop(...)"
    Loop->>Tail: "appendRequestTail(tail/budget/permission)"
    Loop->>Provider: "stream assistant response"
    Provider-->>Stream: "raw wire frames"
    Stream-->>Loop: "text_delta / toolcall_start/delta/end / done"
    alt stopReason === "toolUse"
        Loop->>Dispatch: "executeToolCalls(...)"
        Dispatch-->>Loop: "results"
        Loop->>Loop: "append results + progress guard"
        Loop->>Tail: "下一轮继续携带 tail"
        Loop->>Provider: "可能继续"
    else stopReason !== "toolUse"
        Loop->>Validator: "verify completion declaration"
        Loop->>Loop: "settleTerminalResponse"
    end
```

**图示来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [AgentLoop.ts:430-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L430-L460)
- [RequestTail.ts:1-53](file://src/main/agent-runtime/agent/RequestTail.ts#L1-L53)
- [AssistantStreamBuilder.ts:160-200](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L160-L200)

**章节来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [AgentLoop.ts:200-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L460)

## 核心组件职责

| 组件 | 职责 | 生命周期中的关键行为 |
|---|---|---|
| `ConversationService` | 处理 UI 消息、会话去重、准备锁、分支、活跃 turn 映射。 | 维护 `activeTurns`；取消时调用 `target.stop('user')` 并按 `requestId/sessionId` 过滤。 |
| `ConversationTurnStarter` | 将业务输入组装为“已准备好的 profile turn”。 | 决定 agent、model、route capability、请求指纹、提交对话并启动 run。 |
| `PromptPlanBuilder` | 构建 prompt plan，包含 profile、工具、技能索引、预算上限。 | 注入 `ordinaryProviderLoopCeiling` 作为最大轮次约束的来源。 |
| `RequestEnvelopeBuilder` | 构建发送给 provider 的请求信封。 | 对 requestPlan、promptPlan、messages、tools、controls 做 deep redact，生成事件 id 并保留 turnId。 |
| `TurnCoordinator` | 按 sessionKey 管理 active turn、orphaned handle、producer abort/join。 | 提供 `beginTurn`、`abortAndJoin`、`endTurn`、whenSettled、`noteCompletionAction`、`joinProducers`。 |
| `AgentLoop` | 低层 agent 主循环。 | `init` → `appendRequestTail` → provider 流 → tool round → progress/continuation guard → `next_turn`。 |
| `RequestTail` | 以最后一条 user message 形式附加本轮运行事实。 | 汇总 one-shot instruction、runtime permission 变更、host status 与 remaining turns 提示。 |
| `ToolCallDispatch` | 把 assistant message 的工具调用分组、预约、执行、补全未启动项。 | 所有失败都带有注册码；拒绝的组记录 `TOOL_GROUP_NOT_STARTED`，预算不足返回 `POLICY_LIMIT_EXCEEDED`。 |
| `AssistantStreamBuilder` | 把 provider wire frame 转换成 assistantMessage event，并以 block 为单位校验顺序与 identity。 | 重复 block start、terminal 后事件、关闭帧、解析失败均抛出带 diagnostic code 的诊断错误。 |
| `ResponsesItemChannels` | 用 `outputIndex + itemId` 建立 item identity，维护 text/reasoning/tool 三类通道。 | 拒绝 item 重映射、同一 content index 冲突，并对同一 content_index 的 delta 做前缀一致性校验。 |
| `ErrorClassification` | 纯规则映射 provider failure 文本与 HTTP status 到 recovery category。 | `stream_protocol` 既捕获 `AssistantStreamProtocolError`，也匹配下游 JSON/SSE 协议违例。 |
| `PromptTokenAnchor` | 基于 provider reported `inputTokens` 建立锚点预测剩余提示长度。 | compaction 后用 adoptWindow 继承尾部 token 计数，继续估算 tail 部分。 |

**章节来源**
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)
- [AssistantStreamBuilder.ts:15-62](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L15-L62)
- [responsesItemChannels.ts:20-118](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L20-L118)
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)
- [ErrorClassification.ts:1-102](file://src/main/agent-runtime/agent/ErrorClassification.ts#L1-L102)
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)

## 详细阶段分析

### 第一阶段：prepareTurn → 冻结计划与请求信封
一次 send 在 `ConversationService.sendMessage` 中先经过 `runIdempotentTurn`，随后调用 `startProfileTurn`。该阶段的目标是把“可变运行时信息”变成一次可幂等、可回放、可审计的准备产物：

1. 选择 effective agent profile。
2. 解析 model route 与 provider capability。
3. 计算 request fingerprint（含附件 hash、anchor message、configurationCommit）。
4. 复用已有 prepared request 或查询历史。
5. 由 `ConversationTurnStarter` 触发 `prepareTurnRuntime`，其中使用 `PromptPlanBuilder.build`。
6. 用 `RequestEnvelopeBuilder.build` 把 plan、message、control、reasoning/caches 转成脱敏的 `RequestEnvelopeSnapshot`。

这里有两个重要的“冻结”概念：
- **prompt plan 冻结**：plan 内记录了 profile、tool 能力、skill catalog、以及由 profile `maxTurns` 推得的 `ordinaryProviderLoopCeiling`。
- **路由和配置校验**：如果已持久化 `assistantDraftMessage` 且其 `configurationCommit.providerCatalogRevision` 不同，则拒绝请求，避免旧草稿与新路线冲突。

```mermaid
flowchart TD
    Start(["渲染器 sendMessage"]) --> Idempotent["ConversationService.runIdempotentTurn"]
    Idempotent --> Prepare["ConversationTurnStarter.startProfileTurn"]
    Prepare --> Plan["PromptPlanBuilder.build"]
    Plan --> Freezing["记录 ordinaryProviderLoopCeiling / source"]
    Prepare --> Envelope["RequestEnvelopeBuilder.build"]
    Envelope --> Redact["deepRedact requestPlan/promptPlan/messages/tools/controls"]
    Redact --> Commit["写入对话并提交 prepared context"]
```

**图示来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)

**章节来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)

### 第二阶段：TurnCoordinator.beginTurn → 模型流式响应
`AgentLoop` 内部通过 `runTurns` 维持单层 state machine：`init` 注入 pending message，然后反复调用 `runTurn`。每轮 `runTurn` 先 `beginTurn`，再推进 `remainingTurns = maxTurns - state.turn + 1`，回调 `onLoopBudget`，随后 `appendRequestTail`，最后 `streamAssistantResponseWithRecovery`。

`beginTurn` 的职责是：
1. 复制上一轮 state。
2. 若仍有 pending，先调用 `injectPending` 追加到上下文与事件流。
3. 若 stream 已结束，直接返回 undefined 表示本轮不可继续。
4. turn 递增后判断 `state.turn > maxTurns`，抛出 `AGENT_MAX_TURNS_EXCEEDED`。
5. push `turn_start` 事件并返回 state。

```mermaid
flowchart TD
    Begin(["beginTurn(previous)"]) --> Pending{"pending.length > 0?"}
    Pending -->|是| Inject["injectPending → append context + event"]
    Pending -->|否| AbortCheck
    Inject --> AbortCheck{"stream.isDone?"}
    AbortCheck -->|是| ReturnUndef["返回 undefined，表示已中止"]
    AbortCheck -->|否| Count["turn++"]
    Count --> Budget{"turn > maxTurns?"}
    Budget -->|是| MaxExceed["throw AGENT_MAX_TURNS_EXCEEDED"]
    Budget -->|否| PushStart["push turn_start(turn)"]
    PushStart --> Done(["返回新 state"])
```

**图示来源**
- [AgentLoop.ts:201-260](file://src/main/agent-runtime/agent/AgentLoop.ts#L201-L260)

**章节来源**
- [AgentLoop.ts:240-320](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L320)

### 第三阶段：appendRequestTail → provider streaming
`appendRequestTail` 在本轮首次 provider request 之前构造尾注。它会清空上一次的 `runtimeContinuationInstruction` 和 `runtimeNoProgressInstruction`，取得本次 host status，并按顺序组成 `composeRequestTail` 结果；若非空，则把最终字符串作为 user 角色 text 追加进 `context.messages`，同时带上 `hostOrigin: 'request-tail'`。这些 one-shot instruction 只消费一次，因此不会重复写入后续 provider request。

tail 的内容包括：
- 上轮遗留的 continuation instruction 与 no-progress guidance；
- 权限模式变更通知；
- 本次 host request status；
- 根据 `remainingTurns` 与 `maxTurns` 生成的 `turn_budget_instruction`。

当 `remainingTurns ≤ 5` 时，tail 会向模型说明当前处于第几条剩余请求，并在等于 1 时明确这是最后一个 text-only request，不会再提供工具；在等于 2 时要求本条必须 settle open Task，否则下次将是 text-only 最终请求。这意味着“达到轮次限制”不再只是测试里的例外断言，而是显式进入下一条 provider request 的运行时指令。

**章节来源**
- [AgentLoop.ts:330-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L330-L400)
- [RequestTail.ts:1-53](file://src/main/agent-runtime/agent/RequestTail.ts#L1-L53)

### 第四阶段：provider streaming → final answer vs continuation
Provider adapter 的 streaming 结果落在 `AgentLoop` 中的 assistant message。根据 `stopReason`：

- `stopReason === 'toolUse'`：进入工具执行分支。
- 其他 stopReason：进入 `settleTerminalResponse`。

此外，`runTurn` 还有一条重要前置检查：当 `remainingTurns === 1` 且收到 `toolUse` 时，直接抛出 `AGENT_MAX_TURNS_EXCEEDED`。也就是说，即使在文本请求后模型仍尝试索要工具，也不会再给多一次请求机会。

`settleTerminalResponse` 的行为很关键：它推送 `turn_end`，然后把 `stopReason`、`isDone`、`remaining`、`turn`、`maxTurns` 和可选的 `beforeTerminalResponse` 交给 `RuntimeContinuationGuard.next`。只有当上层 obligation 确实要求继续时，才把 instruction 放入 `runtimeContinuationInstruction` 返回 `continue`；否则会结束本轮。

**final answer 与 continuation 的区别：**
- **final answer**：模型不请求更多工具工作，且 runtime obligation 没有要求继续；此时 loop 返回 `end`。
- **continuation**：仅当 `beforeTerminalResponse` 返回 truthy 值时才允许继续。如果该值是字符串，则作为下一次 request 的 one-shot tail 再次被送入 `appendRequestTail`；如果是对象化的 continuation 指令，也由同样的机制消费。继续后的 response 如果重复相同 instruction，会被 `RuntimeContinuationGuard` 判定为 `AGENT_NO_PROGRESS`。

```mermaid
flowchart TD
    Response["Provider assistantMessage"] --> Check{"stopReason == 'toolUse'?"}
    Check -->|是| Tools["runToolRound"]
    Check -->|否| Terminal["settleTerminalResponse"]
    Terminal --> Guard["RuntimeContinuationGuard.next"]
    Guard -->|需要继续| NextTurn["设置 runtimeContinuationInstruction → next_turn"]
    Guard -->|不需要| End["loop 结束"]
```

**图示来源**
- [AgentLoop.ts:300-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L300-L400)
- [RuntimeContinuation.ts:1-37](file://src/main/agent-runtime/agent/RuntimeContinuation.ts#L1-L37)

**章节来源**
- [AgentLoop.ts:300-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L300-L400)

### 第五阶段：approved tool call → append transcript → termination check
当 `stopReason === 'toolUse'`，`runToolRound` 会：

1. 调用 `executeToolCalls(assistantMessage, toolExecutor, stream, config.maxToolConcurrency)`。
2. 重置 `continuationGuard.reset()`，让 obligation tracker 从本次工具轮的结果重新评估。
3. 把每个 result 先后写进 `context.messages` 和 `newMessages`。
4. push 带 `toolResults` 的 `turn_end`。
5. 若任一 result 满足 `shouldEndTurnAfterToolResult`，直接结束本轮。
6. 调用 `progressGuard.observe(assistantMessage, toolResults.results, runtime.revision ?? current, activeTools ?? tools)`。
7. 若 `progress.action === 'terminate'`，抛出 `AGENT_NO_PROGRESS`，并附上连续匹配次数。
8. 若 `inject-guidance`，把 `RUNTIME_NO_PROGRESS_INSTRUCTION` 放入本轮下一次 request 的 one-shot tail。
9. 若不是 terminate，返回 continue 并进入 `next_turn`。

`executeToolCalls` 的重要语义：
- 所有工具调用均来自 `assistantMessage.content.filter(type === 'toolCall')`。
- 同一 message 内的连续 `isConcurrencySafe` 组可并发；默认与 unsafe 一律串行。
- 每个调用无论是否成功都 push `tool_execution_start/update/end`。
- `toolExecutor.execute` 抛错时，通过 `toolErrorCode(err)` 取码并以 `toolFailure('...','Error: ...')` 包装。
- 没有配置 `toolExecutor` 时，每个 tool call 返回 `TOOL_CONTEXT_MISSING`。
- 并发分组因 reservation 失败而被跳过时会收到 `TOOL_GROUP_NOT_STARTED`。
- `blocksLaterCalls` 会把失败的 non-read-only call 视为阻断后续调用；read-only call 即使前面失败也会继续执行。
- `shouldEndTurnAfterToolResult` 可在任何分组结束后立即停止整个 batch。
- `policyLimitToolResult` 把预算/委派容量不足的情况统一记录为 `POLICY_LIMIT_EXCEEDED`。

```mermaid
flowchart TD
    ToolUse["assistantMessage.stopReason == 'toolUse'"] --> Execute["executeToolCalls"]
    Execute --> Reset["continuationGuard.reset()"]
    Reset --> Append["append toolResults to context.messages"]
    Append --> Event["push turn_end with toolResults"]
    Event --> HostEnd{"any shouldEndTurnAfterToolResult"}
    HostEnd -->|是| Exit["end turn"]
    HostEnd -->|否| Guard["progressGuard.observe"]
    Guard --> Outcome{"action"}
    Outcome -->|terminate| NoProgress["throw AGENT_NO_PROGRESS"]
    Outcome -->|inject-guidance| OneShot["runtimeNoProgressInstruction"]
    Outcome -->|continue| Next["next_turn"]
```

**图示来源**
- [AgentLoop.ts:400-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L400-L460)
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)

**章节来源**
- [AgentLoop.ts:400-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L400-L460)
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)

## TurnCoordinator 状态管理

TurnCoordinator 管理的不是单纯的消息队列，而是一个按 session 组织的 turn lifecycle：

| 概念 | 数据结构 | 含义 |
|---|---|---|
| active turn | `activeBySession` | 当前 session 正在运行的 turn handle。 |
| orphaned handle | `orphanedBySession` | abort 期间未能按期 join 的所有 producer 的残留句柄，直到 `whenSettled` resolve。 |
| turn id | `TurnHandle.turnId` | 来自 conversation turn ids，用于绑定会话历史和 trace。 |
| generation | `generationSeq` | 每次 beginTurn 递增，用来丢弃晚到事件。 |
| abort | `aborted` + `AbortController.signal` | 阻止新 producer；通知所有 registered producers。 |
| settled | `closed && producers.size === 0` | 所有已知 producer join 完成，且没有新 producer。 |
| orphaned | `orphaned` 字段 | 加速窗口和强制窗口都结束后仍未 stabilize。 |

`TurnHandle` 新增了与 turn complete 和委托治理相关的状态：

| 字段 | 类型 | 行为 |
|---|---|---|
| `answerSurfaces` | `Set<string>` | 标记本轮已使用的答案承载面；供 host 保证同一个 answer 不被重复广播。 |
| `closingReview` | `ClosingReviewGate \| null` | 已批准执行的 own turn 在完成时需要 review gate 接受 partial/blocked/delegated-complete 声明。 |
| `requiresApprovedGoalClosure` | boolean | 为 true 时表示本轮执行 approved plan，不能在有待完成 delegation 时结束。 |
| `requiredOutputs` | `CompletionRequirement[]` | approved plan 要求的 outputs；completed 需要每个 key 都有完成的 Task。 |
| `reviewUserMessages` | `() => string[]` | root conversation human messages，作为 delegated turn 的审查依据。 |
| `verifyUserOverrideMessage(userMessageId)` | `(id) => string\|null` | 用持久会话 user message 校验 `userOverride.userMessageId`，成功时返回原文。 |
| `eligibleUserOverrideMessages()` | `() => Array` | 列出可能授权 userOverride 的人类审批后消息摘要，供 UI 展示。 |
| `completionDeclaration` | `TurnCompletionDeclaration \| null` | 仅由 `turn_complete` 填充。 |
| `completionReadinessGaps` | `CompletionReadinessGaps` | 冻结的 domain readiness 检查器，产出 checklist gaps。 |
| `writtenArtifacts` / `reviewedArtifacts` | `Array<{uri,hash}>` | host 记录的 child 写入内容及外部审查结果。 |
| `captureRestoreFailures` | `CaptureRestoreFailureEntry[]` | capture restoration 无法确认时的 host 报告。 |
| `completionNotes` | `string[]`（private） | host 在本次 turn_complete 实际做了哪些 host-side 动作。 |
| `noteCompletionAction(note)` / `takeCompletionNotes()` | void / string[] | 追加和取出 completion notes，供 `result.hostActions` 或诊断用途。 |
| `providerLoopBudget` | `{remaining,limit}` | 在 request boundary 观察到的普通 loop budget。 |

`reserverDispatchBudget` / `refuseToolCalls` 采用 tightest-ledger 语义：
- `reserveDispatchBudget(policy, cost)` 先遍历 `policyBudgetChain(policy)`，检查 wall time、`maxToolCalls`、`maxSubagents` 三个维度；任一维度不允许就立即拒绝，不修改任何 ledger。
- `cost.toolCalls > budget.toolCalls + maxToolCalls` 时走 `refuseToolCalls`。
- `refuseToolCalls` 取 `tightestToolLedger(policy)`，用 `toolCallsLeft(ledger)` 计算最少剩余，然后构造 `POLICY_LIMIT_EXCEEDED` 风格的 reason：如果剩余多于 0，告诉 caller “this group needs N, send at most M, save findings first”；如果全部用完，告知 “all X tool calls are used… turn_complete is not charged”。
- 只有在 all-chain 都通过后，才逐个 ledger 增加 `toolCalls` 与 `subagents`，并把 `reservedSubagentSlots` 累加，供 SubagentRunner 消费。

`joinProducers` 和 `noteCompletionAction` 让外层不必关心 producer 数量：前者等待当前注册的全部 producer join，`abortAndJoin` 则负责在 grace/force 窗口内等待或后台清理；后者用于记录“我已 joined delegation 并完成了 capture restore”之类的宿主动作，避免再次执行。

```mermaid
stateDiagram-v2
    [*] --> Active
    Active --> Aborting : "abortAndJoin 开始"
    Aborting --> Settled : "grace/force window 内 stable"
    Aborting --> Orphaned : "无法等待全部 producer"
    Orphaned --> Settled : "background joinUntilStable 完成"
    Aborting --> Closed : "endTurn/close"
    Orphaned --> Closed : "endTurn/close"
```

**图示来源**
- [TurnCoordinator.ts:231-333](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L231-L333)
- [TurnCoordinator.ts:399-475](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L399-L475)
- [TurnCoordinator.ts:560-646](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L560-L646)

### 为什么不是简单 while(true)？
`AgentLoop` 虽然有一个 `while(true)`，但它的迭代并不是自由循环：
- 每次迭代前调用 `runTurn`，其中 `beginTurn` 会在 turn 递增后立即比较 `turn > maxTurns`。
- provider request 后只有 `stopReason === 'toolUse'` 才会进入 `runToolRound`；text-only response 进入 `settleTerminalResponse`。
- 即使允许继续，也受 `LoopProgressGuard`（重复 tool round）和 `RuntimeContinuationGuard`（重复 obligation）约束。
- 外层通过 `subscribeExternalAbort` 订阅 signal，发生 abort 时立即 abort stream，使得新的 beginTurn 拿到 `stream.isDone` 而提前退出。

“循环次数限制”因此存在于三个位置：
1. `beginTurn` 中 `turn > maxTurns` 的显式阈值。
2. `runTurn` 中 `remainingTurns === 1 && toolUse` 的 final-text-only assertion。
3. `appendRequestTail` 中的 turn-budget tail，把剩余次数交给模型决策。

**章节来源**
- [AgentLoop.ts:240-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L400)
- [RequestTail.ts:17-35](file://src/main/agent-runtime/agent/RequestTail.ts#L17-L35)

### Turn CompletionValidator 与 checklist
`TurnCompletionValidator` 和 `TurnCompletionChecklist` 把 turn 声明收敛成一个统一的拒绝原因集。`collectCompletionGaps` 汇总：
- direct tasks 未完成；
- required outputs 未填充；
- Mission report stages；
- capture restoration；
- incomplete delegation；
- partial/blocked declaration 缺少 summary 或 unresolved blocker。

每条 gap 都保持稳定的 `direct_task:<id>`、`required_output:<key>`、`mission_report:<stage>`、`delegation:<id>`、`capture_restore` 等形式，便于 UI 和用户反复修复。`missionReadinessGaps` 会按 checkpoint/report/binding/eligibility 切分，并且对 `completed` disposition 把后续 stage 显示为 pendingOn 前者，而不是隐藏。

```mermaid
flowchart LR
    Declaration["TurnCompletionDeclaration"] --> Checklist["collectCompletionGaps"]
    Checklist --> Direct["directTaskGaps"]
    Checklist --> Outputs["requiredOutputGaps"]
    Checklist --> Mission["missionReadinessGaps"]
    Checklist --> Restore["completionReadinessGaps"]
    Checklist --> Refusal["CompletionChecklistError"]
    Refusal --> Reject["阻断 turn_complete"]
```

**图示来源**
- [TurnCompletionChecklist.ts:20-80](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L20-L80)
- [TurnCompletionChecklist.ts:80-160](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L80-L160)

**章节来源**
- [TurnCompletionChecklist.ts:1-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L1-L329)

## Responses 流完整性验证

Provider wire frame 在进入 `assistantMessage` 之前要经过两层验证：`AssistantStreamBuilder` 负责 block 级事件顺序，`ResponsesItemChannels` 负责 item 级 identity 和前缀一致性。任何一层都不容忍“静默吞掉畸形帧”；不符合协议的帧都会抛出 `ProviderStreamProtocolError`，并被 `errorClassifier` 统一归入 `stream_protocol`。

### AssistantStreamBuilder 的诊断码

`AssistantStreamBuilder` 内部维护一张以 `protocol + providerBlockKey + itemId/sourceIndex/contentIndex` 为键的 block Map，以及对 `contentIndex → ownerKey` 的反向索引。它对外暴露的公开 API 包括 `start`、`startText`、`appendText`、`endText`、`startThinking`、`appendThinking`、`updateThinking`、`endThinking`、`startToolCall`、`updateToolCall`、`confirmToolCall`、`appendToolCallArgs`、`endToolCall`、`setProviderState`、`setExecution`、`setUsage`、`markTerminal`、`finish`、`fail`。

以下四张表描述本次新增/强化的诊断约束及其触发条件：

| 诊断码 | 触发时机 | 影响 |
|---|---|---|
| `PROVIDER_STREAM_DUPLICATE_BLOCK_START` | 同一 `ProviderOutputRef` 第二次调用对应 `start*`（`claim` 发现 block 已存在），且不改变 channel 类型。 | 表示 provider 对同一段输出重复建块，立即终止流。 |
| `PROVIDER_STREAM_EVENT_AFTER_TERMINAL` | 在 `finished` 为真或 `terminalReason` 非空时又发出文本/思考/工具/usage/state 事件。 | 包括 `startText`、`appendText`、`endText`、`startThinking`、`appendThinking`、`updateThinking`、`endThinking`、`startToolCall`、`setProviderState`、`setUsage`、`markTerminal` 的 `assertActive` 守卫。 |
| `PROVIDER_STREAM_BLOCK_CLOSED` | 对已经 `closeBlock` 过的 block 再次调用 delta、update、end、verify（`requireOpenBlock` 检查 `block.closed`）。 | 例如 `appendToolCallArgs` 在 `argumentsComplete` 后再写参数、或对已结束的 text/thinking/tool_call 追加内容。 |
| `PROVIDER_STREAM_MALFORMED_FRAME` | `parseProviderFrame` 中 JSON 非合法 JSON，或 zod schema 校验失败；`confirmToolCall` 中两个 finish 的参数不相等且不是合法增量；`markTerminal` 中两次 stopReason 不一致；`complete` 中重复 toolCall id 或缺少必需 toolCall。 | 表示 provider 发出的协议帧结构不符契约，而非普通的网络或服务器错误。 |

除上述四个之外，还有两个相关诊断：

| 诊断码 | 触发时机 | 影响 |
|---|---|---|
| `PROVIDER_STREAM_CHANNEL_COLLISION` | 同一 `contentIndex` 被多个 source 抢占；同一 `ProviderOutputRef` 从一个 `kind` 切换到另一个；item 从 `outputIndex A` 移到 `outputIndex B`；或在 `ResponsesItemChannels.identify` 中同一个 item 的 `itemId` 变化。 | 保证输出槽位与通道类型的单源语义。 |
| `PROVIDER_STREAM_DELTA_BEFORE_START` | delta/update/end 操作找不到对应 block。 | 防止在未 start 的情况下直接收数据。 |
| `PROVIDER_STREAM_TRUNCATED` | `finish` 时 sawOutput 为 false；terminalReason 为空；`confirmToolCall` 中 args 与 buffer 都为空白；`complete` 中 toolCall 数量为 0。 | 区分“空流”“未收尾”“缺参数”三类不完整传输。 |

`parseProviderFrame` 对所有非 JSON 和非 schema 匹配的帧都抛出 `PROVIDER_STREAM_MALFORMED_FRAME`；而 `unhandledProviderEvent` 对应的框架类型则作为 unhandled 事件跳过——这两类行为的区别很重要：**处理的帧不合 schema 是错误，不处理的帧类型可以被忽略**。

### AssistantStreamBuilder 内部状态流转

```mermaid
stateDiagram-v2
    [*] --> Started : "start()"
    Started --> Building : "startText/startThinking/startToolCall"
    Building --> Building : "appendDelta / update / confirm"
    Building --> Closed : "endText/endThinking/endToolCall"
    Closed --> Building : "同一 ref 禁止再次 start"
    Building --> Finalizing : "markTerminal(reason)"
    Closed --> Finalizing : "markTerminal(reason)"
    Finalizing --> Finished : "finish(sawOutput + terminal)"
    Building --> Failed : "fail(error)"
    Closed --> Failed
    Finalizing --> Failed
    Failed --> [*]
    Finished --> [*]
```

**图示来源**
- [AssistantStreamBuilder.ts:125-160](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L125-L160)
- [AssistantStreamBuilder.ts:330-410](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L330-L410)
- [AssistantStreamBuilder.ts:440-540](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L440-L540)

### ResponsesItemChannels 的 identity 与前缀一致性校验

`ResponsesItemChannels` 建立在 `StreamChannelRefs` 之上，持有五张 map：`itemIndexById`、`identities`、`reasoning`、`summaryReports`、`texts`、`toolRefs`。它的核心设计点是**identity 由 outputIndex 与 itemId 共同确定，而不是由 provider 提供的任意顺序字段推导**。

**`identify(outputIndex, id, kind, stage)` 的语义**：
1. 若 `id` 已注册过，`outputIndex` 优先使用 `known`；否则退化为传入 `index ?? 0`。
2. 若该 `outputIndex` 已有 prior identity，则拒绝：
   - kind 不一致（`channel_collision`）；
   - 该 id 曾位于另一个 index（`item moved`）；
   - `itemId` 发生变化（`item ID changed`）；
   - stage 为 `'open'` 但 prior 已完成（`block_closed`，等价于“内容已在 itemDone 之后到达”）；
   - itemDone 只翻转 `complete` 并同步 `itemId`，不做其它改写。
3. 若全新，则以 `{ outputIndex, itemId, kind, complete: stage==='itemDone' }` 创建 identity 并存入 `identities`。

这个设计的目的是让 OpenAI responses 中同一 item 可以从 `partDone` 逐步推进到 `itemDone`，同时不允许后端在 itemDone 之后再对该 item 发 open 事件。

**`textItem` 的暂态 phase 语义**：
`TextItemState` 的结构为 `{ identity, parts: Map<number, TextPart>, started, initialPhase?: phase, confirmedPhase?: phase }`。
- `initialPhase` 缓存首个 provider 发出的 phase（通常由第一次 `startText` 或首次正文内容决定），用于把这条 text 挂到正确的 thinking/text 组合下面。
- `confirmedPhase` 只在 item 通过 `item/itemDone` 确认后才写入；在此之前保持 `undefined`。
- 未确认前保持 `neutral`，允许 DeepSeek 这类 provider 把 provisional answer 修订为 commentary，再回放已 settle 的 phase。
- 同一个 `content_index` 的多段正文通过 `acceptPart(parts, index, text, complete, ref)` 追加：如果 `complete` 为假且新文本不以已有 `part.text` 开头，或出现了比 index 更靠前的 segment，则抛出 `PROVIDER_STREAM_MALFORMED_FRAME`，信息为 “Responses content conflicts with a previously emitted part.”。

**工具输出的 `toolRef(identity)` 语义**：同一个 identity 的 `outputIndex` 只会生成一个 `ProviderOutputRef`，并写入 `toolRefs`；第二次读取直接返回已有引用，避免同一条 output 产生两个互不相干的 output channel。

```mermaid
flowchart TD
    Open["identify(index,id,kind,'open')"] --> Known{"id or outputIndex known?"}
    Known -->|是| Collision{"kind / itemId / completed ok?"}
    Known -->|否| Create["新建 identity"]
    Collision -->|冲突| Err["抛出 PROVIDER_STREAM_CHANNEL_COLLISION"]
    Collision -->|通过| Update["更新 itemId / complete"]
    Update --> ReturnPrior["返回 prior identity"]
    Create --> ReturnNew["返回新 identity"]
    TextDelta["text delta"] --> Accept["acceptPart(prefix 校验)"]
    Accept --> Conflict{"前缀一致?"}
    Conflict -->|否| Malformed["抛出 PROVIDER_STREAM_MALFORMED_FRAME"]
    Conflict -->|是| Append["累积 part.text，complete 时补齐"]
```

**图示来源**
- [responsesItemChannels.ts:20-66](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L20-L66)
- [responsesItemChannels.ts:66-118](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L66-L118)
- [responsesItemChannels.ts:150-210](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L150-L210)

### 错误分类：stream_protocol 的统一落点

`AssistantStreamProtocolError` 通过构造函数接收 `(code, ref, message)`，其中 `ref` 总是来自某个 output 的具体坐标（例如 `{protocol, providerBlockKey: 'done', contentIndex: 0}`），这使诊断能追溯到是哪个 block 或哪个 item 出了问题。

`errorClassifier.ts` 对这类错误的处理非常明确——`classifyProviderError` 的第一行就是：

> 若 `error instanceof ProviderStreamProtocolError`，返回 `{ code: 'stream_protocol', retryable: false, message }`。

此外，当 error 不是明确的 `AssistantStreamProtocolError`，而只是普通 JSON/SSE 解析失败或消息文本中出现 “stream protocol / invalid sse / malformed chunk / unexpected stream format” 时，`isStreamProtocolError(lowerMessage)` 也会把它归入 `stream_protocol`。不过要注意：`stream_protocol` 类别中既有 `retryable: false`（来自 `AssistantStreamProtocolError`，因为重复/冲突/截断通常是不可恢复的协议违反）也有 `retryable: true`（来自 `classifyByMessagePattern` 中 “stream ended without message_stop”“you can retry your request” 这类 transient 流中断），具体重试策略应由上游 `ErrorRecovery` 决定，而不是假设所有 protocol 错误都不可重试。

| 错误来源 | 分类结果 | 可重试性 |
|---|---|---|
| `AssistantStreamProtocolError`（任一类诊断码） | `stream_protocol` | false |
| `errorClassifier.isStreamProtocolError` 匹配 | `stream_protocol` | 由 pattern 决定（“ended without message_stop”为 true） |
| `isProviderWireFailureError` 且带 `kind` | `request_rejected` | false |
| abort / signal | `aborted` | false |
| HTTP 429 | `rate_limit` | true |
| HTTP 500/502/503/504 | `network` | true |
| HTTP 401/403 | `auth_scope_denied` / `auth_unconfigured` / `auth_expired` | false |

**章节来源**
- [AssistantStreamBuilder.ts:15-62](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L15-L62)
- [AssistantStreamBuilder.ts:440-540](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L440-L540)
- [responsesItemChannels.ts:20-118](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L20-L118)
- [errorClassifier.ts:1-60](file://src/main/agent-runtime/providers/internal/errorClassifier.ts#L1-L60)
- [errorClassifier.ts:200-277](file://src/main/agent-runtime/providers/internal/errorClassifier.ts#L200-L277)

## 请求快照与响应契约

本轮变更把“请求快照”拆分成由三部分组成的实现：

| 文件 | 职责 |
|---|---|
| `requestSnapshotParts.ts` | 定义 `SnapshotPart = {json,hash}`，缓存消息级 redact 结果；`redactRequestMessages(messages)` 返回 value 与按 `messages[i].path` 展开的 redaction records；`encodePart(value)` 生成 sha256 名称。 |
| `requestSnapshotBlobs.ts` | 管理 scope `.blobs/` 下的 part 文件。`store` 只做幂等落盘，命中则返回 0；`read(hash, schema)` 先比对 sha256 再 zod 校验，缺失给出 `STORAGE_CORRUPT`，读不出给出 `STORAGE_UNREADABLE`。 |
| `requestSnapshotSchema.ts` | 以 zod 描述 `RequestManifest`、`Completion`、`MailboxDeliveries`、`PromptSegmentsSchema`、`UsageSchema` 以及 `StoredRequestManifest = RequestManifest & Partial<Completion>`。 |

新增约定：
- 请求 manifest 以 `NNN-<id>.json` 存放在 turn 目录下；large fields 由 manifest 中的 `requestPlan`、`promptPlan.systemPrompt`、`promptPlan.segments`、`messages`、`tools`、`controls` 等 part reference 间接引用。
- `messages` 是一个按顺序排列的 part reference array，因为同 turn 的每条 request 都会 re-send history，所以每段 history 只需存储一次。
- `ValidationRequest` 逻辑集中在 `VerdictRequest.ts`；`PromptPlanRuntimeIdentity.ts` 已删除，身份与版本约束改由 validator 层处理。
- response 侧不再为 OpenAI responses 拼装 top_p；`responsesShared.ts` 移除了对 top_p 的注入，相关 provider test 也不再传 temperature/topP，并通过 bodyPatch 清空采样参数，只校验 appliedBindingIds。
- `usageNormalizer` 现在会根据 `totalTokens == input + reportedOutput + reasoning` 推断是否需要在 output 上加上 `reasoningTokens`，使跨 provider usage 归一后可比。

```mermaid
flowchart TD
    Compile["PromptCacheCompiler"] --> Builder["RequestEnvelopeBuilder"]
    Builder --> Parts["encodePart / redactRequestMessages"]
    Parts --> Blobs["RequestSnapshotBlobs.store(.blobs)"]
    Manifest["manifest.json"] --> Schema["requestSnapshotSchema.ts"]
    Blobs --> Store["RequestSnapshotStore.read/store"]
    Store --> Usage["RequestUsageSnapshot"]
    Store --> Verdict["VerdictRequest.validator"]
```

**图示来源**
- [requestSnapshotParts.ts:1-56](file://src/main/agent-runtime/prompt/requestSnapshotParts.ts#L1-L56)
- [requestSnapshotBlobs.ts:1-70](file://src/main/agent-runtime/prompt/requestSnapshotBlobs.ts#L1-L70)
- [requestSnapshotSchema.ts:1-154](file://src/main/agent-runtime/prompt/requestSnapshotSchema.ts#L1-L154)

**章节来源**
- [requestSnapshotParts.ts:1-56](file://src/main/agent-runtime/prompt/requestSnapshotParts.ts#L1-L56)
- [requestSnapshotBlobs.ts:1-70](file://src/main/agent-runtime/prompt/requestSnapshotBlobs.ts#L1-L70)
- [requestSnapshotSchema.ts:1-154](file://src/main/agent-runtime/prompt/requestSnapshotSchema.ts#L1-L154)

## 错误分类、工具失败归类与 error settlement

### Provider 错误分类
`ErrorClassification` 现在是纯 rule set：
- 类别：`refusal`、`filtered`、`tool_generation`、`rate_limit`、`overloaded`、`prompt_too_long`、`max_tokens`、`auth_error`、`network_error`、`server_error`、`empty_stream`、`stream_protocol`、`unknown`。
- `TRANSIENT_CATEGORIES` 包含 rate limit、overload、network error、server error、empty stream。
- `classifyProviderText(raw, status)` 按 prompt length、rate limit、overload、auth、network、server 的顺序匹配第一条规则。
- `extractErrorStatus` 兼容 `status`、`statusCode`、`response.status` 以及在 message 中出现的 4xx/5xx。

这个模块只命名类别，不持有状态；`ErrorRecovery` 决定是否 retry、reactive_compact、continue_prompt 或 abort。多次 compaction 失败还会被 circuit breaker 打断。

### Tool 失败的注册码语义
本次更新明确了“每个失败的 tool 结果都必须有注册码”的落点：

| 失败来源 | 注册码 | 落点 |
|---|---|---|
| `toolExecutor.execute` catch | `toolErrorCode(err)`，通常转为 `ERR_TOOL_EXECUTION` / `ERROR` 风格 | `ToolCallDispatch.executeOne` 的 `catch` |
| 未配置 executor | `TOOL_CONTEXT_MISSING` | `ToolCallDispatch.executeOne` 无 executor branch |
| 并发 reservation 失败 | `POLICY_LIMIT_EXCEEDED` | `ToolCallDispatch.policyLimitToolResult` |
| 组未被调度执行 | `TOOL_GROUP_NOT_STARTED` | `executeConcurrentToolGroups.createNotStarted` |
| schema、权限或未知名称导致未启动 | 由上游调度策略给出 reason，仍经 `TOOL_GROUP_NOT_STARTED` | `concurrency scheduling catch` |

Tool 错误不再回到 loop-level classification 单独归类；它们以 `ToolResultMessage` 的形式加入 transcript，从而影响后续 fingerprint、compaction 选择和 request tail 内容。真正的 loop-level 故障（例如 AGENT_NO_PROGRESS、AGENT_MAX_TURNS_EXCEEDED、abort）仍然由 `AgentLoop` 抛给 `failLoop`。

### error settlement 如何投影回会话投影
Agent loop 的错误处理至少存在于两个层面：

1. **loop 层**：`failLoop(stream, err)` 创建标准化错误，区分 aborted，在未完成的 stream 上推送 `{ type: 'error', error, aborted }` 后调用 `stream.error(error)` 终止。
2. **LLM 恢复层**：`streamAssistantResponseWithRecovery` 根据 `ErrorRecovery` 决定是否 retry、reactive_compact、continue_prompt 或 abort。
3. **会话层**：`ConversationService` 的 persisted replay 逻辑将 diagnostic 映射为 `errorViewModel`，renderer 据此显示结构化错误；conversation trace 与 branch/state 在 abort/edit_resend/switch_branch 中被稳定关闭或重建。

因此，“LLM 错误”不会简单地变成 undefined；它会走 recovery flow，若 recovery 决定 abort，则回到 agent loop 的错误路径；若成功恢复，则继续 provider request。Tool execution error 作为 tool result 的一条消息进入 transcript；真正的“不可恢复工具错误”则由 tool side 返回结构化错误，仍属于 tool round 的一部分。

**章节来源**
- [AgentLoop.ts:240-280](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L280)
- [ErrorClassification.ts:1-105](file://src/main/agent-runtime/agent/ErrorClassification.ts#L1-L105)
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)

## 提示词 token 锚点与窗口预算估算

`PromptTokenAnchor` 解决的核心问题：compaction 之后，旧的本地 estimate 已经失效，但如果 provider 已经告诉我们某个 window 的 `inputTokens`，则可以只估算新增 tail，避免全量 token 估计带来的抖动和延迟。

关键接口：

| 方法 | 行为 |
|---|---|
| `hasAnchor()` / `isAnchoredTo(window)` | 查询是否已有 anchor、anchor 是否仍匹配 window 前缀。 |
| `recordTransformResult(window)` | 记住 `transformContext` 输出的 window，供下次请求使用。 |
| `recordCommittedRequest(requestId)` | 在 commit 前记录 requestId + window + overhead。 |
| `observeResponseUsage(requestId, reportedInputTokens)` | 用 provider 报告的 inputTokens 安装 anchor，忽略非正数和 mismatch 的 requestId。 |
| `adoptWindow(window, promptTokens)` | compaction 后把新 window 接入现有 anchor，并使用提供者计数的 promptTokens 继续预测。 |
| `predictWindowPromptTokens(window)` | 匹配 prefix 时用 `durableInputTokens + overheadDelta + tailTokens`；否则回退到全量 local estimate。 |
| `estimateTailTokens(window, startIndex)` | 按最近的历史 anchor 推算 startIndex 之后的 tokens，找不到时回退 local。 |
| `predictForLlmMessages(llmMessages)` | 若无 lastWindow 则全量估计，否则沿用 lastWindow 的锚点预测。 |

它通过 `WeakMap<message, hash>` 记录消息哈希，并在 matchesPrefix 逐条比较 identity 与 hash；compaction 会产生新的 message references，从而自然使 anchor 失效，再由下一次 `observeResponseUsage` 重建。`prefixHistory` 最多保存 64 个 anchor，用于 `estimateTailTokens` 在 compaction 后仍能找到最近的可用前缀。

```mermaid
flowchart TD
    Transform["transformContext"] --> Record["recordTransformResult(lastWindow)"]
    Record --> Commit["recordCommittedRequest(requestId)"]
    Commit --> Observe["observeResponseUsage(requestId, inputTokens)"]
    Observe --> Anchor["setAnchor(window,durableInputTokens,overhead)"]
    Compaction["compaction"] --> Adopt["adoptWindow(newWindow, retainedTokens)"]
    Adopt --> Predict["predictWindowPromptTokens / estimateTailTokens"]
```

**图示来源**
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)

**章节来源**
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)

## 依赖关系图

下面的代码级依赖强调：哪些模块真正读写 turn 的生命周期、哪些只是读取配置。

```mermaid
graph TB
  CS["ConversationService.ts"] --> CTS["ConversationTurnStarter.ts"]
  CTS --> PLB["PromptPlanBuilder.ts"]
  CTS --> REB["RequestEnvelopeBuilder.ts"]
  CTS --> AO["AgentOrchestrator.ts"]
  AO --> TC["TurnCoordinator.ts"]
  AO --> AL["AgentLoop.ts"]
  AL --> RT["RequestTail.ts"]
  AL --> TCD["ToolCallDispatch.ts"]
  AL --> RPG["LoopProgressGuard.ts"]
  AL --> RCG["RuntimeContinuation.ts"]
  AL --> PTA["PromptTokenAnchor.ts"]
  TCD --> SCHED["ConcurrentToolScheduler.ts"]
  PROTO["Provider 适配器"] --> ASB["AssistantStreamBuilder"]
  PROTO --> RIC["ResponsesItemChannels"]
  ASB --> ECL["errorClassifier"]
  RIC --> ECL
```

**图示来源**
- [ConversationService.ts:528-723](file://src/main/conversation/ConversationService.ts#L528-L723)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [AgentLoop.ts:200-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L460)
- [ToolCallDispatch.ts:1-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L1-L131)

## 性能与安全注意事项

### Token budget
- Prompt plan 构建过程中会估算 token 并以 skill catalog budget 控制技能索引长度。
- agent loop 的 budget 不仅是字符串长度，还包括 `onLoopBudget` 暴露的 remaining 与 limit，以及 `resolveMaxTokens` 输出上限。
- 近尾轮会通过 `appendRequestTail` 的 turn-budget instruction 提醒模型减少工具调用；`last request with tools` 明确要求本条 settles open Tasks，否则最终请求只能返回文本。
- `ExecutionLimitFacts` 的计划文本也已更新：当工具调用预算不足时，由运行时提示剩余次数，而不再次读取 Task/Capsule 余额。
- `PromptTokenAnchor` 在 provider 已经报告 inputTokens 的情况下使用 anchored 预测，避免每次 compaction 后重新全量估计。

**章节来源**
- [AgentLoop.ts:260-330](file://src/main/agent-runtime/agent/AgentLoop.ts#L260-L330)
- [RequestTail.ts:17-53](file://src/main/agent-runtime/agent/RequestTail.ts#L17-L53)
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)

### Stream 终止
- 外部 abort signal 会在 loop 开始前立即 abort stream，`subscribeExternalAbort` 在 signal 已经 fired 时直接放弃启动。
- provider 错误或 compaction circuit breaker 会把错误抛回 loop。
- TurnHandle.abortAndJoin 分为 grace window 和 force window；超时后标记 orphaned 并后台 join。
- `emitEvent` 有 generation 守卫，避免 late event 污染已结束 turn。
- `whenSettled` 在 join promise 完成后若仍然未 settle，会继续 `waitUntilProducersEmpty`，保证 orphans 也能稳定收敛。
- `AssistantStreamBuilder.finish` 在 transport 关闭时先断言 `signal.aborted`、`refusal`、`error`、`!sawOutput` 与 `!terminalReason`，再 `complete`；`fail` 则一次性写出 `error` 事件并 `stream.error`。
- `createProviderOutputRef` 对 protocol、providerBlockKey 空值和非负整数 contentIndex 做前置校验。

**章节来源**
- [AgentLoop.ts:220-280](file://src/main/agent-runtime/agent/AgentLoop.ts#L220-L280)
- [TurnCoordinator.ts:494-646](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L494-L646)
- [AssistantStreamBuilder.ts:100-130](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L100-L130)
- [AssistantStreamBuilder.ts:370-420](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L370-L420)

### 冻结计划与策略一致性
- Profile `maxTurns` 被编译进 prompt plan。
- Request envelope 脱敏，确保日志中不泄漏 key、secret、credentials。
- edit_resend 和 branch_switch 都会清理 slot、abort active turn，并重新 hydrate，避免 stale cached tool state。
- Request snapshot 的 large parts 使用 `.blobs` 子目录 + sha256 文件名，避免重复写入大对象。

**章节来源**
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)
- [requestSnapshotBlobs.ts:1-70](file://src/main/agent-runtime/prompt/requestSnapshotBlobs.ts#L1-L70)

### CoT hidden vs reasoning delivery
本仓库实现了对 reasoning/思考过程的脱敏和投影处理：
- Reasoning 输出在请求信封中与 `reasoning` 字段关联，同时 requestPlan/promptPlan/messages 被红蓝处理。
- 相关实现分散于 providers、reasoningWire 等模块；文档重点是消费侧：`RequestEnvelopeBuilder` 保证发送到 provider 的数据脱敏，且不会把敏感调试信息当成普通 message 回写。

**章节来源**
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)

### Concurrency and compaction sizing
`toolConcurrency.test.ts` 验证了以下真实表现：
- read-only tool call 不受前面失败阻断；
- group reservation 失败时整组不调用任何成员，但仍会收到 `TOOL_GROUP_NOT_STARTED`；
- `shouldEndTurnAfterToolResult` 能在任意 call 结束后立刻终止该 batch；
- compaction output sizing 在 append-only transcript 增长时仍能使用 anchored prompt token prediction；
- 接近最大轮次时，request tail 中 turn-budget notice 会被纳入后续 provider request，而不是靠重试或隐式延长 turn。

**章节来源**
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)

## 故障排查表

| 现象 | 可能原因 | 关键代码位置 | 处理建议 |
|---|---|---|---|
| 无进展循环 | `LoopProgressGuard` 检测到连续相同 tool round；第三次终止。 | `AgentLoop.ts:420-460`，`LoopProgressGuard.ts:1-166` | 检查 tool input/output 是否语义重复；确认 deferred tool activation 是否改变了 runtime revision。 |
| 达到最大轮次 | `turn > maxTurns` 或 `remainingTurns === 1` 后仍收到 `toolUse`。 | `AgentLoop.ts:300-340`，`AgentLoop.ts:260-300` | 调整 profile `maxTurns`；或在倒数第二轮完成 tool work。 |
| stop 无效 | 上游尚未 cancel active turn，或 orchestrator 未到达 `abortAndJoin`。 | `ConversationService.ts:140-200`，`AgentOrchestrator.ts:92-119` | 确认 `cancelActiveTurn` 使用了正确 `sessionId/turnId/requestId`。 |
| turn 变成 orphaned | 某个 producer 没有在 grace/force window 内 join。 | `TurnCoordinator.ts:494-646` | 排查异步任务、provider stream、background subagent 是否正确释放。 |
| 编辑并重发后卡住 | 下游 turn 未 join；orchestrator abortAndJoin 失败。 | `ConversationService.ts:568-630` | 观察 `reportProcessFault` 路径；确认 `syncSessionSlots` 后 turn 已退出 completeProfileTurn。 |
| 切换分支后 UI 不一致 | 未刷新 visible messages / trace projection。 | `ConversationService.ts:723-771` | 确认 switchBranch 后发布 workflow trace 与 conversation trace。 |
| 请求幂等冲突 | requestId 内容变更，或 catalogRevision 不同。 | `ConversationService.ts:420-520` | 不要重用 requestId 表达语义不同的操作；更新 configurationCommit。 |
| 工具调用被整体拒绝 | reservation 失败，leading chain ceiling 不足。 | `TurnCoordinator.ts:110-175` | 查看 refusal reason 中 `POLICY_LIMIT_EXCEEDED` 给出的 left/needed 数字，缩小 group size 或提升额度。 |
| 某工具调用无 start/end 时序 | reservation 失败或未 start 的 group。 | `ToolCallDispatch.ts:80-131` | 检查是否命中 `TOOL_GROUP_NOT_STARTED`，确认 `reserveDispatchBudget` 返回值。 |
| turn_complete 被拒绝 | required output、direct task、capture restoration 未就绪。 | `TurnCompletionChecklist.ts:1-329` | 修复 checklist 中列出的第一个 gap，注意 `pendingOn` 顺序后再重试。 |
| userOverride 不生效 | userMessageId 未在会话持久消息中找到，或 verification 失败。 | `TurnCoordinator.ts:420-475` | 通过 `verifyUserOverrideMessage` 校验 messageId，或改用 `reviewUserMessages` 提供的候选列表。 |
| 提示长度频繁抖动 | compaction 后失去 provider anchor。 | `PromptTokenAnchor.ts:100-178` | 确认 `recordTransformResult` / `recordCommittedRequest` / `observeResponseUsage` 在同一 request lifetime 内配对调用。 |
| provider 报 stream protocol 错误 | `PROVIDER_STREAM_*` 诊断码触发；已被 `errorClassifier` 归类为 `stream_protocol`。 | `AssistantStreamBuilder.ts:15-62`、`errorClassifier.ts:1-60` | 根据诊断码区分：重复 block start 与 duplicate content index 属于 `channel_collision`，已 close 的 block 追加数据属于 `block_closed`，JSON/Schema 非法属于 `malformed_frame`。 |
| Responses item 移动或被覆盖 | outputIndex + itemId 冲突。 | `responsesItemChannels.ts:66-118` | 确认每个 response item 的 outputIndex 与 itemId 在整个 request 中保持不变，不要在 itemDone 后再打开同一 item。 |
| text delta 与之前片段前缀不一致 | `acceptPart` 前缀校验失败。 | `responsesItemChannels.ts:30-66` | 检查 provider 是否以乱序或覆盖方式回送同一个 content_index 的多段正文；DeepSeek 修订 provisional answer 时须保证 prefix 不变。 |
| 流结束后仍有事件上报 | `assertActive` / `assertSemanticEvent` 抛出 `event_after_terminal`。 | `AssistantStreamBuilder.ts:440-500` | 确认 provider 在收到 terminal 标志后不再发送 `text_delta`、`thinking_delta`、`toolcall_*`、`usage` 或 `state`。 |
| 流中途缺少工具参数 | `confirmToolCall` 报 `truncated`。 | `AssistantStreamBuilder.ts:280-320` | 要求 provider 把完整 arguments 放入 `finish`，或在 `toolcall_delta` 中补齐到合法的 JSON object。 |
| 同条 output 出现多个工具调用 | `complete` 中检测到重复 `toolCall.id`。 | `AssistantStreamBuilder.ts:401-420` | 由 `toolRef` 或 `identifier` 保证同 outputIndex 只产生一个 tool channel；不要混发两个工具的 block。 |

**章节来源**
- [AgentLoop.ts:240-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L460)
- [ToolCallDispatch.ts:44-131](file://src/main/agent-runtime/agent/ToolCallDispatch.ts#L44-L131)
- [TurnCoordinator.ts:100-200](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L100-200)
- [TurnCompletionChecklist.ts:1-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L1-L329)
- [PromptTokenAnchor.ts:1-178](file://src/main/agent-runtime/context/PromptTokenAnchor.ts#L1-L178)
- [AssistantStreamBuilder.ts:15-62](file://src/main/agent-runtime/providers/internal/AssistantStreamBuilder.ts#L15-L62)
- [responsesItemChannels.ts:20-118](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L20-L118)

## 结论
Agent 的 turn 生命周期不是一个“发消息等回复”的函数调用，而是由 `ConversationService`、`PromptPlanBuilder`、`RequestEnvelopeBuilder`、`TurnCoordinator`、`AgentLoop`、provider adapter、tool executor 与流验证层共同实现的受控协议：

- **preparation** 阶段冻结 plan、校验路由、建立去重键，并由 `RequestSnapshotStore` 以 manifests + `.blobs` parts 形式持久化请求。
- **execution** 阶段由 `AgentLoop` 的状态机驱动：`beginTurn` → `appendRequestTail` → stream → tool or terminal。
- **termination** 不仅看 model 的 stopReason，还要经过 continuation guard、no-progress guard 和 checklist validator。
- **concurrency** 通过 TurnCoordinator 的 activeOrphaned/Settled 状态区分，tool 组通过 reserve + tightest-ledger 调度，而非进程级同步。
- **budget** 体现在 profile maxTurns、request envelope redact、`onLoopBudget` 回调、near-limit request tail、prompt token anchor 与 policy wall-time tool ledger。
- **recoverability** 体现为 edit_resend、branch_switch、replay recovery、compaction circuit breaker 与 turn orphan background settle；tool failure 也通过注册码保持完整 trace。
- **stream integrity** 由 `AssistantStreamBuilder`（重复 block、terminal 后事件、关闭帧、解析失败）与 `ResponsesItemChannels`（outputIndex + itemId identity、item/itemDone 确认、delta 前缀一致性、content index 独占）共同保障；所有 `ProviderStreamProtocolError` 都被 `errorClassifier` 归入 `stream_protocol`。

要理解这段系统，最有效的方式是从一次 `renderer.sendMessage` 开始，沿着 prepare → frozen plan → request tail → stream（经过 block/identity 验证）→ tool round → progress guard → continue/end 的路径跟踪，并确保任何中断都能在 `TurnCoordinator.whenSettled` 处安全收敛。