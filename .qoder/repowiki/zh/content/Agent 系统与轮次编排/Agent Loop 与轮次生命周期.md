# Agent 循环与轮次生命周期

<cite>
**本文引用的文件 **
- [AgentLoop.ts](file://src/main/agent-runtime/agent/AgentLoop.ts)
- [LoopProgressGuard.ts](file://src/main/agent-runtime/agent/LoopProgressGuard.ts)
- [RuntimeContinuation.ts](file://src/main/agent-runtime/agent/RuntimeContinuation.ts)
- [PromptPlanBuilder.ts](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts)
- [RequestEnvelopeBuilder.ts](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts)
- [TurnCoordinator.ts](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts)
- [AgentOrchestrator.ts](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts)
- [ConversationService.ts](file://src/main/conversation/ConversationService.ts)
- [ConversationTurnStarter.ts](file://src/main/conversation/ConversationTurnStarter.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [完整生命周期总览](#完整生命周期总览)
4. [核心组件职责](#核心组件职责)
5. [详细阶段分析](#详细阶段分析)
6. [TurnCoordinator 状态管理](#turncoordinator-状态管理)
7. [依赖关系图](#依赖关系图)
8. [性能与安全注意事项](#性能与安全注意事项)
9. [故障排查表](#故障排查表)
10. [结论](#结论)

## 引言
本文解释 Agent 从渲染器发送消息到结束的最终结果之间，一次 turn 的完整时间线。重点不是“调用 Provider 得到一段文本”，而是：如何把用户意图、会话历史、分支、计划冻结、工具执行、继续推理、终止和错误统一成一个可恢复、可审计、受 budget 约束的流程。

该文档覆盖：
- `prepareTurn` → `PromptPlanBuilder` → `RequestEnvelopeBuilder` → provider streaming → ToolExecutor → continuation/final answer/error settlement。
- `TurnCoordinator` 如何管理 conversation history、branch、turn id、abort、settled 与 orphaned。
- `AGENT_NO_PROGRESS`、`AGENT_MAX_TURNS_EXCEEDED`、`LoopProgressGuard`、stop 信号、`maxTurns` 的真实行为。
- final answer 与 continuation 的区别。
- error settlement 如何将 LLM 错误、tool execution error 或 protocol error 投影回 session projection。
- 最小调用序列、常见问题、token budget、stream 终止、计划冻结、CoT hidden vs reasoning delivery。

## 项目结构定位
Agent loop 不是孤立函数，而是一条多层流水线：
- 交互层：`ConversationService` 负责消息去重、准备锁、分支、历史记录和 turn 启动。
- 编排层：`TurnCoordinator` + `AgentOrchestrator` 负责每 session 的 active turn、abort 和 producer join。
- 执行层：`AgentLoop` 是低层 transition 状态机；它驱动 prepare、provider 流和 tool round。
- Prompt 层：`PromptPlanBuilder` 冻结 plan，`RequestEnvelopeBuilder` 脱敏构建请求信封。
- 持续边界：`RuntimeContinuationGuard` 负责 repeated terminal response 保护。

```mermaid
graph TB
  Renderer["渲染器"] --> CS["ConversationService"]
  CS --> CTS["ConversationTurnStarter"]
  CTS --> AO["AgentOrchestrator"]
  AO --> TC["TurnCoordinator"]
  CTS --> PLB["PromptPlanBuilder"]
  CTS --> REB["RequestEnvelopeBuilder"]
  AO --> AL["AgentLoop"]
  AL --> PROTO["Provider 适配层<br/>streaming"]
  AL --> TE["ToolExecutor"]
  AL --> RC["RuntimeContinuationGuard"]
  AL --> LPG["LoopProgressGuard"]
```

**图示来源**
- [ConversationService.ts:108-187](file://src/main/conversation/ConversationService.ts#L108-L187)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [AgentOrchestrator.ts:57-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L57-L119)
- [AgentLoop.ts:200-300](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L300)

**章节来源**
- [ConversationService.ts:108-187](file://src/main/conversation/ConversationService.ts#L108-L187)
- [AgentOrchestrator.ts:57-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L57-L119)
- [AgentLoop.ts:200-300](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L300)

## 完整生命周期总览

下图展示一个正常 turn 的最短路径；异常会在此流程各点进入 error settlement。

```mermaid
sequenceDiagram
    participant Renderer as "渲染器"
    participant CS as "ConversationService"
    participant Starter as "ConversationTurnStarter"
    participant Planner as "PromptPlanBuilder"
    participant Envelope as "RequestEnvelopeBuilder"
    participant Orchestrator as "AgentOrchestrator / TurnCoordinator"
    participant Loop as "AgentLoop"
    participant Provider as "Provider 适配器"
    participant Exec as "ToolExecutor"

    Renderer->>CS: "sendMessage(会话, 用户消息)"
    CS->>CS: "身份验证 + 防重 + 附件暂存"
    CS->>Starter: "startProfileTurn(...)"
    Starter->>Planner: "build(profile, tools, skills, maxTurns)"
    Starter->>Envelope: "build(preview plan, messages, controls)"
    Starter->>Orchestrator: "sendPrepared / beginTurn"
    Orchestrator->>Loop: "agentLoop(...)"
    Loop->>Provider: "stream assistant response"
    Provider-->>Loop: "assistantMessage"
    alt stopReason === "toolUse"
        Loop->>Exec: "execute(tool calls)"
        Exec-->>Loop: "tool results"
        Loop->>Loop: "append transcript + progress guard"
        Loop->>Provider: "下一轮 (可能继续)"
    else stopReason !== "toolUse"
        Loop->>Loop: "settleTerminalResponse"
    end
```

**图示来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [PromptPlanBuilder.ts:38-62](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L38-L62)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)
- [AgentLoop.ts:200-300](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L300)

**章节来源**
- [ConversationService.ts:528-568](file://src/main/conversation/ConversationService.ts#L528-L568)
- [AgentLoop.ts:200-300](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L300)

## 核心组件职责

| 组件 | 职责 | 生命周期中的关键行为 |
|---|---|---|
| `ConversationService` | 处理 UI 消息、会话去重、准备锁、分支、活跃 turn 映射。 | 维护 `activeTurns`；取消时调用 `target.stop('user')` 并按 `requestId/sessionId` 过滤。 |
| `ConversationTurnStarter` | 将业务输入组装为“已准备好的 profile turn”。 | 决定 agent、model、route capability、请求指纹、提交对话并启动 run。 |
| `PromptPlanBuilder` | 构建 prompt plan，包含 profile、工具、技能索引、预算上限。 | 注入 `ordinaryProviderLoopCeiling` 作为最大轮次约束的来源。 |
| `RequestEnvelopeBuilder` | 构建发送给 provider 的请求信封。 | 对 requestPlan、promptPlan、messages、tools、controls 做 deep redact，生成事件 id 并保留 turnId。 |
| `TurnCoordinator` | 按 sessionKey 管理 active turn、orphaned handle、producer abort/join。 | 提供 `beginTurn`、`abortAndJoin`、`endTurn`、whenSettled。 |
| `AgentLoop` | 低层 agent 主循环。 | `init` → provider 流 → terminal or tool round → progress/continuation guard → `next_turn`。 |
| `RuntimeContinuationGuard` | 防止重复 terminal response 无限继续。 | 对 same obligation continuation 返回 `AGENT_NO_PROGRESS`。 |
| `LoopProgressGuard` | 检测连续 tool round 语义无变化。 | 第 2 次重复注入指导；第 3 次抛出 `AGENT_NO_PROGRESS`。 |

**章节来源**
- [ConversationService.ts:108-187](file://src/main/conversation/ConversationService.ts#L108-L187)
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)
- [AgentLoop.ts:200-260](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L260)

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
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)

### 第二阶段：TurnCoordinator.beginTurn → 模型流式响应
`agentLoop` 本身只负责低层调度；高层会话控制通过 `AgentOrchestrator.abortAndJoin` 和 `TurnCoordinator` 完成。`TurnCoordinator` 的核心契约是：

- 每个 sessionKey 只有一个 active `TurnHandle`。
- `beginTurn` 会对上一个 handle 调用 `abortAndJoin`。
- 若上一个 turn 处于 orphaned 且未 settled，新 turn 被拒绝。
- 每次 new turn 递增 generation，用于 late write drop。
- producer（如 provider stream、子 task）必须 registerProducer 并在完成后退出；join 失败也视为 settle 的一部分。

```mermaid
classDiagram
    class TurnCoordinator {
        -Map~string,TurnHandle~ activeBySession
        -Map~string,TurnHandle~ orphanedBySession
        -number generationSeq
        +getActive(sessionKey)
        +getOrphaned(sessionKey)
        +beginTurn(input)
        +endTurn(handle)
        +abortSession(sessionKey, reason)
        +abortAll(reason)
    }

    class TurnHandle {
        +string sessionKey
        +string turnId
        +AbortController signal
        -boolean aborted
        -boolean orphaned
        -boolean closed
        +isAborted
        +isSettled
        +isOrphaned
        +emitEvent(event, expectedGeneration)
        +registerProducer(producer)
        +abortAndJoin(options)
        +whenSettled()
        +close()
    }

    TurnCoordinator --> TurnHandle : "创建/持有/废弃"
```

**图示来源**
- [TurnCoordinator.ts:231-333](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L231-L333)
- [TurnCoordinator.ts:647-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L647-L703)

`AgentLoop` 接收上下文、配置、provider strategy 与 tool executor 后：
1. 订阅外部 `signal`。
2. push `agent_start`。
3. 调用 `runTurns`，内部是一个 single-level state machine：状态快照、`init`/`next_turn`，而不是无界 while(true)。
4. 每轮调用 `beginTurn`，注入 pending、检查 abort、计数 turn、检查 `maxTurns`。
5. 调用 `streamAssistantResponseWithRecovery` 完成 provider 流。

**章节来源**
- [TurnCoordinator.ts:231-333](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L231-L333)
- [TurnCoordinator.ts:647-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L647-L703)
- [AgentLoop.ts:200-300](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L300)

### 第三阶段：provider streaming → final answer vs continuation
Provider adapter 的 streaming 结果落在 `AgentLoop` 中的 assistant message。根据 `stopReason`：

- `stopReason === 'toolUse'`：进入工具执行分支。
- 其他 stopReason：进入 `settleTerminalResponse`。

`settleTerminalResponse` 的行为很关键：它推送 `turn_end`，然后交给 `RuntimeContinuationGuard.next`。如果上层存在 `beforeTerminalResponse`，它可以要求再发起一次请求；否则本次最终答案结束。

```mermaid
flowchart TD
    Response["Provider assistantMessage"] --> Check{"stopReason == 'toolUse'?"}
    Check -->|否| Terminal["settleTerminalResponse"]
    Terminal --> ContinuationCheck["RuntimeContinuationGuard.next"]
    ContinuationCheck -->|需要继续| NextTurn["runtimeContinuationInstruction → next_turn"]
    ContinuationCheck -->|不需要| End["loop 结束"]
    Check -->|是| Tools["runToolRound"]
```

**图示来源**
- [AgentLoop.ts:300-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L300-L400)
- [RuntimeContinuation.ts:1-37](file://src/main/agent-runtime/agent/RuntimeContinuation.ts#L1-L37)

**final answer 与 continuation 的区别：**
- **final answer**：模型不请求更多工具工作，且 runtime obligation 也没有要求继续；此时 loop 返回 `end`。
- **continuation**：仅当 `stopReason` 为 `stop`，stream 未完成，且 `beforeTerminalResponse` 指示仍存在未完成 obligation 时，才允许继续。并且继续后的 response 如果重复相同 instruction，会被 `RuntimeContinuationGuard` 判定为 `AGENT_NO_PROGRESS`。

**章节来源**
- [AgentLoop.ts:300-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L300-L400)
- [RuntimeContinuation.ts:1-37](file://src/main/agent-runtime/agent/RuntimeContinuation.ts#L1-L37)

### 第四阶段：approved tool call → append transcript → termination check
当 `stopReason === 'toolUse'`，`runToolRound` 会：

1. 调用 `executeToolCalls`，传入 assistant message 中的 tool call content。
2. 把所有 tool result 追加到 `context.messages`。
3. 把这些结果加入 newMessages，供本轮 stream 最终结果收集。
4. push `turn_end`，并带上 toolResults。
5. 检查 host-side `shouldEndTurnAfterToolResult`；如果返回 true，则直接结束。
6. 用 `LoopProgressGuard.observe` 判断是否重复无进展。
7. 如果不是 `terminate`，则继续下一轮。

```mermaid
flowchart TD
    ToolUse["assistantMessage.stopReason == 'toolUse'"] --> Execute["executeToolCalls"]
    Execute --> Append["append toolResults to context.messages"]
    Append --> Event["push turn_end with toolResults"]
    Event --> HostEnd{"host shouldEndTurnAfterToolResult"}
    HostEnd -->|是| Exit["end"]
    HostEnd -->|否| Guard["LoopProgressGuard.observe"]
    Guard --> Outcome{"action: terminate/inject-guidance/continue"}
    Outcome -->|terminate| Error["AgentLoopTerminationError AGENT_NO_PROGRESS"]
    Outcome -->|inject-guidance| NextTurn["追加 RUNTIME_NO_PROGRESS_INSTRUCTION"]
    Outcome -->|continue| Next["next_turn"]
```

**图示来源**
- [AgentLoop.ts:360-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L360-L460)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)

**章节来源**
- [AgentLoop.ts:360-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L360-L460)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)

### 第五阶段：error settlement 如何投影回会话投影
Agent loop 的错误处理至少存在于两个层面：

1. **loop 层**：`failLoop` 会把非 aborted 错误以 `error` event 推送，并通过 `stream.error(error)` 标记流结束。
2. **LLM 恢复层**：`streamAssistantResponseWithRecovery` 根据 `ErrorRecovery` 决定是否 retry、reactive_compact、continue_prompt 或 abort。多次 compaction 失败还会被 circuit breaker 打断。
3. **会话层**：`ConversationService` 的 persisted replay 逻辑会将 diagnostic 映射为 `errorViewModel`，让 renderer 显示结构化错误；conversation trace 与 branch/state 在 abort/edit_resend/switch_branch 中被稳定关闭或重建。

因此，“LLM 错误”不会简单地变成 undefined；它会走 recovery flow，若 recovery 决定 abort，则回到 agent loop 的错误路径；若成功恢复，则继续 provider request。Tool execution error 通常作为 tool result 的一条消息进入 transcript，从而改变后续 fingerprint；真正的“不可恢复工具错误”则由 tool side 返回错误结构，仍属于 tool round 的一部分。

**章节来源**
- [AgentLoop.ts:240-280](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L280)
- [ConversationService.ts:372-420](file://src/main/conversation/ConversationService.ts#L372-L420)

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
- [TurnCoordinator.ts:647-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L647-L703)

### 为什么不是简单 `while(true)`？
`AgentLoop` 虽然有一个 `while(true)`，但它的迭代并不是自由循环：
- 每次迭代前会检查 stream 是否已结束。
- 每轮计数并在 `turn > maxTurns` 时抛出 `AGENT_MAX_TURNS_EXCEEDED`。
- provider request 后只有 `toolUse` 才会继续；普通 text-only response 进入 terminal settlement。
- 即使允许继续，也受 `LoopProgressGuard`（重复 tool round）和 `RuntimeContinuationGuard`（重复 obligation）约束。
- 外层还绑定外部 `signal`，发生 abort 时立即 abort stream。

因此“循环次数限制”不是只在最后做一次，而是在每个 turn start 和最后一次 tool-use 之后都生效。

**章节来源**
- [AgentLoop.ts:240-360](file://src/main/agent-runtime/agent/AgentLoop.ts#L240-L360)
- [RuntimeContinuation.ts:1-37](file://src/main/agent-runtime/agent/RuntimeContinuation.ts#L1-L37)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)

### Turn Coordinator 与其他组件的关系

```mermaid
graph LR
  CS["ConversationService"] -->|"cancelActiveTurn / abort"| CT["TurnCoordinator"]
  AO["AgentOrchestrator"] -->|"abortAndJoin / endTurn"| TC["TurnCoordinator"]
  TC -->|"generate new turnId/slot"| AL["AgentLoop"]
  AL -->|"turn budgets/progress"| GC["guard layer"]
```

**图示来源**
- [AgentOrchestrator.ts:92-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L92-L119)
- [ConversationService.ts:568-723](file://src/main/conversation/ConversationService.ts#L568-L723)
- [TurnCoordinator.ts:647-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L647-L703)

**章节来源**
- [AgentOrchestrator.ts:92-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L92-L119)
- [ConversationService.ts:568-723](file://src/main/conversation/ConversationService.ts#L568-L723)
- [TurnCoordinator.ts:647-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L647-L703)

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
  AL --> RPG["LoopProgressGuard.ts"]
  AL --> RCG["RuntimeContinuation.ts"]
```

**图示来源**
- [ConversationService.ts:528-723](file://src/main/conversation/ConversationService.ts#L528-L723)
- [ConversationTurnStarter.ts:132-194](file://src/main/conversation/ConversationTurnStarter.ts#L132-L194)
- [AgentOrchestrator.ts:57-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L57-L119)
- [AgentLoop.ts:200-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L460)

## 性能与安全注意事项

### Token budget
- Prompt plan 构建过程中会估算 token 并以 skill catalog budget 控制技能索引长度。
- agent loop 的 budget 不是纯字符串长度，还包括 `onLoopBudget` 回调暴露的 remaining 与 limit，以及 `resolveMaxTokens`。
- 近尾轮会通过 ephemeral instruction 提示模型减少工具调用，并在最后一轮禁止工具调用。

**章节来源**
- [PromptPlanBuilder.ts:120-168](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L120-L168)
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [AgentLoop.ts:200-260](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L260)
- [AgentLoop.ts:280-360](file://src/main/agent-runtime/agent/AgentLoop.ts#L280-L360)

### Stream 终止
- 外部 abort signal 会在 loop 开始前立即 abort stream。
- provider 错误或 compaction circuit breaker 会把错误抛回 loop。
- TurnHandle.abortAndJoin 分为 grace window 和 force window；超时后标记 orphaned 并后台 join。
- `emitEvent` 有 generation 守卫，避免 late event 污染已结束 turn。

**章节来源**
- [AgentLoop.ts:220-280](file://src/main/agent-runtime/agent/AgentLoop.ts#L220-L280)
- [TurnCoordinator.ts:231-333](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L231-L333)
- [TurnCoordinator.ts:494-646](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L494-L646)

### 冻结计划与策略一致性
- Profile `maxTurns` 被编译进 prompt plan。
- Request envelope 脱敏，确保日志中不泄漏 key、secret、credentials。
- edit_resend 和 branch_switch 都会清理 slot、abort active turn，并重新 hydrate，避免 stale cached tool state。

**章节来源**
- [PromptPlanBuilder.ts:260-274](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L260-L274)
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)
- [ConversationService.ts:630-723](file://src/main/conversation/ConversationService.ts#L630-L723)

### CoT hidden vs reasoning delivery
本仓库实现了对 reasoning/思考过程的脱敏和投影处理：
- Reasoning 输出在请求信封中与 `reasoning` 字段关联，同时 requestPlan/promptPlan/messages 被红蓝处理。
- 相关实现分散于 providers、reasoningWire 等模块；文档重点是消费侧：`RequestEnvelopeBuilder` 保证发送到 provider 的数据脱敏，且不会把敏感调试信息当成普通 message 回写。

**章节来源**
- [RequestEnvelopeBuilder.ts:16-48](file://src/main/agent-runtime/prompt/RequestEnvelopeBuilder.ts#L16-L48)

## 故障排查表

| 现象 | 可能原因 | 关键代码位置 | 处理建议 |
|---|---|---|---|
| 无进展循环 | `LoopProgressGuard` 检测到连续 2 次相同 tool round；第三次终止。 | `LoopProgressGuard.ts:28-80`，`AgentLoop.ts:410-460` | 检查 tool input/output 是否语义重复；确认 deferred tool activation 是否改变了 runtime revision。 |
| 达到最大轮次 | `turn > maxTurns` 或 provider 在最后一个 text-only turn 请求 toolUse。 | `AgentLoop.ts:320-360` | 调整 profile `maxTurns`；或在倒数第二轮完成 tool work。 |
| stop 无效 | 上游尚未 cancel active turn，或 orchestrator 未到达 `abortAndJoin`。 | `ConversationService.ts:140-200`，`AgentOrchestrator.ts:92-119` | 确认 `cancelActiveTurn` 使用了正确 `sessionId/turnId/requestId`。 |
| turn 变成 orphaned | 某个 producer 没有在 grace/force window 内 join。 | `TurnCoordinator.ts:494-646` | 排查异步任务、provider stream、background subagent 是否正确释放。 |
| 编辑并重发后卡住 | 下游 turn 未 join；orchestrator abortAndJoin 失败。 | `ConversationService.ts:568-630` | 观察 `reportProcessFault` 路径；确认 `syncSessionSlots` 后 turn 已退出 completeProfileTurn。 |
| 切换分支后 UI 不一致 | 未刷新 visible messages / trace projection。 | `ConversationService.ts:723-771` | 确认 switchBranch 后发布 workflow trace 与 conversation trace。 |
| 请求幂等冲突 | requestId 内容变更，或 catalogRevision 不同。 | `ConversationService.ts:420-520` | 不要重用 requestId 表达语义不同的操作；更新 configurationCommit。 |

**章节来源**
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)
- [AgentLoop.ts:320-460](file://src/main/agent-runtime/agent/AgentLoop.ts#L320-L460)
- [ConversationService.ts:140-200](file://src/main/conversation/ConversationService.ts#L140-L200)
- [ConversationService.ts:568-723](file://src/main/conversation/ConversationService.ts#L568-L723)
- [TurnCoordinator.ts:494-646](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L494-L646)

## 结论
Agent 的 turn 生命周期不是一个“发消息等回复”的函数调用，而是由 `ConversationService`、`PromptPlanBuilder`、`RequestEnvelopeBuilder`、`TurnCoordinator`、`AgentLoop`、provider adapter、tool executor 共同实现的受控协议：

- **preparation** 阶段冻结 plan、校验路由、建立去重键。
- **execution** 阶段由 `AgentLoop` 的状态机驱动：init → stream → tool or terminal。
- **termination** 不仅看 model 的 stopReason，还要经过 continuation guard 和 no-progress guard。
- **concurrency** 通过 TurnCoordinator 的 activeOrphaned/Settled 状态区分，而不是靠进程级同步。
- **budget** 体现在 profile maxTurns、request envelope redact、loop budget callback、turn near-limit instruction，以及 policy/subagent wall-time budget。
- **recoverability** 体现为 edit_resend、branch_switch、replay recovery、compaction circuit breaker 与 turn orphan background settle。

要理解这段系统，最有效的方式是从一次 `renderer.sendMessage` 开始，沿着 prepare → frozen plan → stream → tool round → progress guard → continue/end 的路径跟踪，并确保任何中断都能在 `TurnCoordinator.whenSettled` 处安全收敛。