# Subagent 与后台任务协调

<cite>
**本文引用的文件**   
- [SubagentRunner.ts](file://src/main/agent-runtime/orchestration/SubagentRunner.ts)
- [TurnCoordinator.ts](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts)
- [BackgroundSubagentService.ts](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts)
- [SubagentTool.ts](file://src/main/agent-runtime/orchestration/SubagentTool.ts)
- [SubagentResultEnvelope.ts](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts)
- [DelegationAdmission.ts](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts)
- [session-projection.md](file://docs/contracts/session-projection.md)
</cite>

## 目录
1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件深度分析](#关键组件深度分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与资源边界](#性能与资源边界)
8. [安全边界](#安全边界)
9. [常见故障与恢复](#常见故障与恢复)
10. [结论](#结论)

## 介绍
本文面向 RDC Agent 主进程中的子代理执行路径，解释父 session、子 agent session、消息路由、工具执行隔离、对话边界与结果汇报流程；说明后台 subagent 如何与 `TurnCoordinator` 和会话生命周期共存，避免重复 turn、遗漏 completion 或父子状态不一致；明确 subagent 是结构化委派工作流，而不是任意 fork Node worker 的通用调度器。

重点包括：
- 父 agent 创建 subagent 的最小调用路径。
- 如何传递 scope、权限上限和执行上下文。
- wait 模式与 background 模式的行为差异。
- 如何通过 structured result 回写 artifact。
- 为什么 subagent 不会继承父 agent 的全部权限。
- 当 subagent 无独立 output、父任务提前结束、task 悬挂、turn 停止信号未传播、error 未上抛时的诊断与恢复动作。

## 项目结构
subagent 相关实现集中在 `src/main/agent-runtime/orchestration` 中，并由 shared 类型、会话持久化、任务持久化和审计跟踪支撑：

```mermaid
graph TB
    Client["上层调用方<br/>tool 层或业务编排"] --> Tool["SubagentTool<br/>参数校验与委派"]
    Tool --> Runner["SubagentRunner<br/>child profile turn 执行"]
    Tool --> Background["BackgroundSubagentService<br/>后台任务注册/挂起/完成"]
    Runner --> Coordinator["TurnCoordinator<br/>TurnHandle / 预算 / 中止链"]
    Background --> Coordinator
    Tool --> Envelope["SubagentResultEnvelope<br/>持久化与投影"]
    Background --> Envelope
    Runner --> Artifact["会话 artifact<br/>持久化 child result"]
    Background --> Artifact
    Background --> Trace["DelegationTraceStore / Audit<br/>子代委派追踪"]
    Runner --> Trace
```

图表来源
- [SubagentTool.ts:1-90](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L90)
- [SubagentTool.ts:260-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L260-L405)
- [SubagentRunner.ts:1-120](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L120)
- [BackgroundSubagentService.ts:1-110](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L110)
- [SubagentResultEnvelope.ts:1-60](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L60)
- [TurnCoordinator.ts:1-140](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L140)

章节来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [SubagentResultEnvelope.ts:1-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L188)
- [TurnCoordinator.ts:1-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L703)

## 核心组件
| 组件 | 职责 | 重要行为 |
|---|---|---|
| `SubagentTool` | 暴露 `subagent` tool，解析 Delegation Capsule，决定 wait/background，创建 Task execution | 校验委托者白名单、冻结 effective plan、限制 background 必须绑定 taskId、wait 模式下可绑定 task 并等待执行完成 |
| `SubagentRunner` | 为 child profile 组装 system prompt、artifact grant、RDC lease、budget、profile turn runner | 使用独立 child sessionId；传播 parent signal；记录 trace；将 structured completion 转为 TurnCompletionDeclaration；清理子进程和租约 |
| `BackgroundSubagentService` | 管理后台执行的注册、内存 live map、Task registry、结果持久化、状态同步、mailbox 重试 | start 返回 durable execution；execute 封装 run 调用并 settle execution；支持中断恢复和父级预算观察 |
| `TurnCoordinator` | 维护每 session 的 turn 句柄、中止信号、生产者集合、预算上限 | 保证同一 session 串行 beginTurn；abortAndJoin 守护孤儿 turn；policy/subagent budget 防止嵌套爆炸 |
| `SubagentResultEnvelope` | 子代理结果的结构化投影、持久化到 session artifact、外部字段裁剪 | 失败/取消/部分/完成统一建模；大字段降容并保留 reference；禁止未声明结果直接上抛 |
| `DelegationAdmission` | 委派准入复用子代理预算检查 | 在 preparation 阶段判断是否应拒绝新一轮 delegation |
| Session Projection Contract | renderer 端 active/background 事件门控 | 强调只有父 session 的 active turn 才能接受 UI 投影，后台事件应缓存 |

章节来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [TurnCoordinator.ts:1-703](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L703)
- [SubagentResultEnvelope.ts:1-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L188)
- [DelegationAdmission.ts:1-22](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts#L1-L22)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)

## 架构总览

```mermaid
sequenceDiagram
    participant Parent as "父 Agent 当前轮"
    participant Tool as "SubagentTool"
    participant Runner as "SubagentRunner"
    participant Coordinator as "TurnCoordinator"
    participant BG as "BackgroundSubagentService"
    participant Tasks as "TaskRegistry / TaskStore"
    participant Child as "ProfileTurnRunner(child profile)"
    participant Artifacts as "Session Artifact Resolver"

    Parent->>Tool: 调用 subagent(toolCallId, capsule, mode?)
    Tool->>Tool: 解析 capsule / 校验 profileDelegates / effective accessCeiling
    alt mode = "background"
        Tool->>BG: start{sessionId,taskId,parentExecutionId,capsule,...}
        BG->>Tasks: 登记执行记录/预算/rootBudget
        BG-->>Tool: 返回 executionId + TaskExecutionRecord
        Tool-->>Parent: 立即返回 running 结果
        BG->>Child: execute(run(input,signal))
        Child->>Artifacts: write child result envelope
        BG->>Tasks: setSettle(completion/blocked/partial/failed/cancelled)
    else mode = "wait"
        Tool->>Runner: runSubagent(...,parentTurn,signal)
        Runner->>Coordinator: registerProducer(child session id)
        Runner->>Child: runChildTurn(effectiveProfile,modelOverride,...)
        Child-->>Runner: text/status/completionDeclaration
        Runner->>Artifacts: persistSubagentResult
        Runner->>Tasks: settle execution if bound
        Runner-->>Tool: 结构化结果
        Tool-->>Parent: projectSubagentResult
        Runner->>Coordinator: unregisterProducer & finishSubagentBudgetChild
    end
```

图表来源
- [SubagentTool.ts:90-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L90-L220)
- [SubagentTool.ts:220-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L220-L405)
- [SubagentRunner.ts:120-360](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L120-L360)
- [BackgroundSubagentService.ts:110-400](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L110-L400)
- [SubagentResultEnvelope.ts:60-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L60-L188)
- [TurnCoordinator.ts:260-600](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L260-L600)

## 关键组件深度分析

### 父 session 与子 agent session 的关系
- 子 agent 不共用父 agent 的事件 sink。SubagentRunner 通过 `subagentScopeId(parentSessionId, subagentId)` 生成独立 child session id；如果未指定 parent session，则回退到临时 scope。
- child profile turn 在独立的 `subagentSessionId` 中运行，因此工具输出、artifact 引用、模型请求上下文不会直接写入父 conversation transcript。
- 父 session 仍是 artifact owner：`persistSubagentResult` 把 child 执行结果写入 `ownerSessionId` 的 session artifact；对于 background 模式，`BackgroundSubagentService` 可选择向 `originSessionId` 授予读权限。
- message 和 trace 仍可在 `delegationTraceStore` 中以 parent/toolCallId/traceIdentity 关联，用于产品层的委派审计视图。

```mermaid
flowchart TD
    A["父 session ID"] --> B{"是否传入 parentSessionId"}
    B -- 是 --> C["child session = subagentScopeId(parent, subagentId)"]
    B -- 否 --> D["child session = ephemeral scope"]
    C --> E["child profile turn 在 child session 上运行"]
    D --> E
    E --> F["结果写入 parent session artifact"]
    E --> G["trace 以 parent toolCallId 关联"]
```

图表来源
- [SubagentRunner.ts:220-320](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L220-L320)
- [SubagentResultEnvelope.ts:30-80](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L30-L80)
- [BackgroundSubagentService.ts:350-520](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L350-L520)

章节来源
- [SubagentRunner.ts:150-480](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L150-L480)
- [BackgroundSubagentService.ts:140-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L140-L220)
- [SubagentResultEnvelope.ts:1-120](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L120)

### 消息路由与会话归属
- `SubagentTool` 首先读取当前 turn 的 `eventSink`，从而确定 sessionId、projectRootPath、projectId 等上下文。
- 如果启用 artifact引用或 independent task review，子 agent 会获得基于 URI 的可读范围，而不是凭 session id 自动读写整个父 session。
- event 转发策略：
  - `approval.requested` / `approval.answered` 始终转发给父 layer，并可能写入 delegate trace。
  - 非 detached 子代若父 turn 已关闭或 generation 过期，后续事件被丢弃，防止陈旧消息影响新 turn。
- renderer 侧根据 `session-projection` 契约对事件进行 active/background 门控，避免后台 session 的事件错误地写入当前活跃 UI 会话。

```mermaid
flowchart TD
    Start["收到子 agent 事件"] --> CheckApproval{"是否审批事件?"}
    CheckApproval -- 是 --> Forward["转发 parentOnEvent / 写入 delegated trace"]
    CheckApproval -- 否 --> Detached{"是否 detached?"}
    Detached -- 是 --> Drop["丢弃到父 UI; 仅 trace 可见"]
    Detached -- 否 --> LiveCheck{"父 turn 仍有效?"}
    LiveCheck -- 否 --> Drop
    LiveCheck -- 是 --> Emit["写入 delegated trace<br/>可能更新 aggregate toolCalls"]
```

图表来源
- [SubagentRunner.ts:340-470](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L340-L470)
- [session-projection.md:60-110](file://docs/contracts/session-projection.md#L60-L110)

章节来源
- [SubagentTool.ts:100-180](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L100-L180)
- [SubagentRunner.ts:320-480](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L320-L480)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)

### tool execution 隔离
- 子 agent 使用自己的 `effectiveProfile`、强制由 manifest 推导出的 `modelOverride.providerId/modelId`，以及从目标 agent manifest 计算的 narrower access ceiling。
- 如果委派需要 RDC lease，子 session 会通过 `grantDelegatedLease` 获得有限租约；不再需要时调用 `revokeDelegatedLease` 释放。
- shell、MCP、RDC lease 等危险工具不受“子 agent 可自行选择”控制，而是受 target agent manifest、route、effective policy、host permission 共同约束。
- subagent 工具本身标记为只读、非破坏性、不需要审批，因为它只是委派入口；实际 host operation 的访问控制仍在工具分发层。

章节来源
- [SubagentRunner.ts:80-160](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L160)
- [SubagentRunner.ts:420-510](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L420-L510)
- [SubagentTool.ts:60-120](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L120)
- [TurnCoordinator.ts:100-180](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L100-L180)

### conversation boundary 与 turn 归属
- `TurnHandle` 代表一个父 session 的活跃轮次，拥有 `abortController`、`subagentBudget`、`policyBudget`、`runtimePlan` 等。
- `registerProducer` 将子 session 作为 producer 注册，使 `endTurn` 能等待其终止；`isLive(generation)` 防御迟到事件覆盖后一轮 turn。
- 如果父 turn 因用户停止、分支切换、重新发送或超时被中止，子 agent 的 child abort signal 也会被触发。
- 子 agent 完成的 structured completion 最终会形成 `TurnCompletionDeclaration`，包含 disposition、evidenceRefs、result、unresolved、sideEffects、recoveryState 等。

章节来源
- [TurnCoordinator.ts:140-600](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L140-L600)
- [SubagentRunner.ts:260-340](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L260-L340)
- [SubagentRunner.ts:480-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L480-L563)

### result 汇报流程
- 父 side 通过 `withDelegatedInteractionOwner` 包装 child turn，并在 `onTerminalContext` 收集 `completionDeclaration`。
- `SubagentRunner` 会将 `completed/partial/blocked/cancelled/budget_paused` 与 evidenceRefs、counterevidence、unresolved 等映射为 `TurnCompletionDeclaration`。
- `SubagentResultEnvelope.normalizeSubagentResult` 再把 status 映射成 TaskCompletionResult：
  - cancelled → cancelled
  - failed → blocked
  - missing structured result → partial
  - complete → completed 或 budget_paused
- 所有大字段会被 `projectSubagentResult` 降级并保留 `resultRef`，避免 parent conversation 被过大子代理摘要污染。

```mermaid
flowchart TD
    A["子 agent 返回 text/status/declaration"] --> B["写入 session artifact"]
    B --> C{"是否完整且成功?"}
    C -- 否 --> D["normalizeSubagentResult → blocked/failed/cancelled/partial"]
    C -- 是 --> E["提取 structured result"]
    D --> F["projectSubagentResult 裁剪大字段"]
    E --> F
    F --> G["回到父 tool 结果或后台 execution settlement"]
```

图表来源
- [SubagentRunner.ts:450-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L450-L563)
- [SubagentResultEnvelope.ts:60-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L60-L188)
- [BackgroundSubagentService.ts:520-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L520-L770)

章节来源
- [SubagentRunner.ts:430-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L430-L563)
- [SubagentResultEnvelope.ts:1-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L188)
- [BackgroundSubagentService.ts:460-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L460-L770)

### background subagent 如何与 TurnCoordinator 共存
- 后台 subagent 不使用父 turn 的事件通道；它拥有独立 execution id、root budget、TaskRegistry、status channel。
- `BackgroundSubagentService.start`：
  - 定位 root task。
  - 合并 durable parent budget。
  - 建立 rootBudgetId。
  - 注册 execution、live controller、cancel owner。
  - 返回 durable `TaskExecutionRecord`。
- `BackgroundSubagentService.execute`：
  - 追加 progress 消息。
  - 包装 beforeProviderRequestMessages 实现 mailbox 投递和消息 ack。
  - 观察子代理 policy budget 并写回 execution budget。
  - 捕获 result，持久化为 artifact，并通过 normalize 映射为 envelope。
  - 按 status settle execution。
- 后台任务的 lifecycle 是 Task-based，不是 parent `TurnHandle` 的直接 extension；但它的 parent 父任务可以通过 audit log、Task projection、artifact result 查看进度。

```mermaid
stateDiagram-v2
    [*] --> Started : "start() 返回 executionId"
    Started --> Running : "appendExecutionMessage(progress)"
    Running --> Waiting : "approval.requested"
    Waiting --> Running : "approval.answered"
    Running --> Completed : "normalized disposition=completed"
    Running --> Partial : "normalized disposition=partial"
    Running --> Blocked : "structured error or persistence failure"
    Running --> Failed : "exception or explicit failed"
    Running --> Cancelled : "parent signal aborted"
    Completed --> [*]
    Partial --> [*]
    Blocked --> [*]
    Failed --> [*]
    Cancelled --> [*]
```

图表来源
- [BackgroundSubagentService.ts:220-520](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L220-L520)
- [BackgroundSubagentService.ts:520-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L520-L770)

章节来源
- [BackgroundSubagentService.ts:100-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L100-L770)
- [SubagentTool.ts:120-260](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L120-L260)
- [SubagentResultEnvelope.ts:120-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L120-L188)

### 最小代码路径（从概念到文件）
| 步骤 | 行为 | 对应文件位置 |
|---|---|---|
| 1. 父 agent 调用 subagent tool | 解析 `capsule`、检查 profile delegates | [SubagentTool.ts:60-160](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L160) |
| 2. 选择 wait 或 background | 背景模式要求 taskId 与 background runtime；wait 模式可绑 Task 并 await | [SubagentTool.ts:160-300](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L160-L300) |
| 3. 构建 child profile 和有效权限 | 收窄 access ceiling、固定 model route、合成 system prompt | [SubagentRunner.ts:80-210](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L210) |
| 4. 创建 child session 并授予 artifact | 生成 child sessionId，grant 允许读用的 URI | [SubagentRunner.ts:230-360](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L230-L360) |
| 5. 启动 child profile turn | 调用 `runChildTurn`，携带 signal、budget、modelOverride | [SubagentRunner.ts:360-450](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L360-L450) |
| 6. 收集 structured result 并持久化 | 写 artifact，normalization，投影给父 tool 或 background settlement | [SubagentRunner.ts:450-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L450-L563), [SubagentResultEnvelope.ts:60-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L60-L188) |
| 7. background 场景额外步骤 | 注册 Task execution、持久化 result、settle status | [BackgroundSubagentService.ts:200-520](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L200-L520) |

注意：文档不展示具体源码语句，以上行号指向仓库中实现该逻辑的文件路径。

### 为什么 subagent 不是通用 Node worker 调度器
- 它不是进程池管理器、线程池管理器或直接 exec fork 调度器。
- 它是“经 deprecation capsule 授权、受限 profile、受限 tool catalog、受限 budget、受限 artifact scope、受 audit trace 记录的 agent-level work delegation surface”。
- wait 模式本质上是同步阻塞调用父 agent turn 内的 profile runner；background 模式则是 Task-backed、幂等的 execution lifecycle，可持久化和恢复。
- 没有 background runtime 时，background 模式会被拒绝。
- 即使后台任务可以长时运行，它也必须遵守 policy budget、wall time、depth、subagent 上限、host permission 和 approved plan gate。

章节来源
- [SubagentTool.ts:60-140](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L140)
- [BackgroundSubagentService.ts:100-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L100-L220)
- [DelegationAdmission.ts:1-22](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts#L1-L22)

## 依赖关系分析

```mermaid
graph LR
    T["SubagentTool.ts"] --> R["SubagentRunner.ts"]
    T --> BG["BackgroundSubagentService.ts"]
    T --> E["SubagentResultEnvelope.ts"]
    R --> C["TurnCoordinator.ts"]
    BG --> C
    BG --> E
    R --> D["DelegationAdmission.ts"]
    T -.-> C
```

图表来源
- [SubagentTool.ts:1-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L220)
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [BackgroundSubagentService.ts:1-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L220)
- [SubagentResultEnvelope.ts:1-120](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L120)
- [TurnCoordinator.ts:1-220](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L220)
- [DelegationAdmission.ts:1-22](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts#L1-L22)

耦合要点：
- `SubagentTool` 与 `SubagentRunner` 紧耦合：tool 构造 host，runner 反向绑定 profile turn sender。
- `BackgroundSubagentService` 依赖 Task 系统做持久化与恢复，同时依赖 `SubagentResultEnvelope` 统一结果语义。
- `TurnCoordinator` 不感知 subagent tool name，但通过 TurnHandle 预算和 producer 抽象成为父 turn 的生命周期骨架。
- `SubagentResultEnvelope` 是父/子之间的结果投影边界，保护 UI 不被过大子结果污染。

章节来源
- [SubagentTool.ts:1-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L220)
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [BackgroundSubagentService.ts:1-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L220)
- [SubagentResultEnvelope.ts:1-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L188)
- [TurnCoordinator.ts:1-220](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L220)
- [DelegationAdmission.ts:1-22](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts#L1-L22)

## 性能与资源边界

### 预算与限流
- 父层 `PolicyBudgetState` 限制 `maxToolCalls`、`maxSubagents`、`maxChildDepth`、`maxWallTimeMs`，并预留 dispatch slot。
- 子层 `SubagentBudgetState` 限制 child depth、children、aggregateToolCalls、aggregate wall time；仅在 active children 期间花费聚合时间。
- 子代理自身还有 `DelegationCapsule.budget`，与 parent policy 一起计算 child 的有效 budget。

### 并发与阻塞
- wait 模式下，父 tool 会等待 child profile turn 完成；这不是轻量回调，不应频繁用于无限深嵌套或超大结果集。
- background 模式适合长时间搜索、实验、多 step 自动化，但仍受 wall time、budget 和 host capability 限制。
- `TurnCoordinator.abortAndJoin` 先尝试优雅停止，再强制等待，最后设置 orphaned 以保证会话 eventually settle。

章节来源
- [TurnCoordinator.ts:200-360](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L200-L360)
- [SubagentRunner.ts:200-260](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L200-L260)
- [SubagentTool.ts:200-320](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L200-L320)
- [DelegationAdmission.ts:1-22](file://src/main/agent-runtime/orchestration/DelegationAdmission.ts#L1-L22)

## 安全边界

### 权限不继承
- child effective profile 是 `narrowerAccessCeiling(目标 agent access ceiling, 父 turn access ceiling)`。
- 父 turn 的 frozen runtime plan 不可被子代理绕过：`SubagentTool` 必须能从 turn 读到 parent access ceiling。
- profile delegate 必须是本轮有效计划中的白名单之一；随意命名的 target 会被拒绝。
- RDC lease 能力必须满足：target agent 必须有相应工具或被允许 shell 全量访问。

### Artifact scope 严格受控
- 没有 parent session 时，引用 artifact 的委托会被拒绝。
- 子 session 只能读取显式 grant 的 URI；不传 URI，仅传 sessionId 不能自动读父数据。
- 如果 task 标记为 independent of other tasks，系统会尽量补充证据依赖，但也明确记录未 granted 的内容。

### 结果不可伪造
- child result 以 JSON chunks 形式持久化，然后再次 read 验证 hash。
- 未结构化子结果不会被提升到父 input，而会以 partial 或 blocked 表示缺口，并保留 `resultRef`。
- background 结果持久化失败会使 settlement 进入 blocked 并记录缺失依赖。

章节来源
- [SubagentRunner.ts:80-160](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L160)
- [SubagentRunner.ts:300-430](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L300-L430)
- [SubagentTool.ts:100-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L100-L220)
- [SubagentResultEnvelope.ts:1-120](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L1-L120)

## 常见故障与恢复

| 现象 | 可能原因 | 检查点 | 恢复动作 |
|---|---|---|---|
| subagent 没有独立 output | wait 模式下父 tool 直接返回投影结果；background 模式不直接写 UI | 检查 tool call details 是否含 executionId；检查 session artifact `subagent-${executionId}.json` | 读取 `resultRef`；确认 normalized disposition |
| 父 agent 提前结束 | 父 turn 中止、编辑重发、branch switch、timeout | 检查 `TurnHandle.isAborted`、`reason`、parent signal | 如果是 wait 模式需让父层 catch；background 模式应继续直到 settle |
| task 悬挂 | execution 未 settle、process 未 join、cancellation observer 未触发 | 检查 `TaskRegistry.listExecutions`、background live map、Task status | 调用 recovery reconcile；检查 cancel owner；重启后依赖 `registry.reconcileInterruptedExecutions` |
| turn 停止信号未传播 | parentSignal 未传入、detached=true 忽略父 signal、producer 未在 TurnHandle 注册 | 检查 SubagentRunner 构造 signal、parentTurn.signal、registerProducer | 确保 wait 模式连接父 turn；background 使用顶层 AbortSignal |
| error 未上抛 | error 被包裹为 failed text、structured result missing、artifact 持久化失败 | 检查子代理 error code、normalization result、`missingRequirements` | 检查 `SUBAGENT_EXECUTION_FAILED` / `SUBAGENT_STRUCTURED_RESULT_MISSING` / `Durable result artifact` |
| 重复 turn | 多次 beginTurn 未收敛或 orphaned turn 未 settle | 检查 `TurnCoordinator.activeBySession` 与 `orphanedBySession` | 等待 whenSettled；不要忽略 `TURN_ORPHANED` |
| 子代理越权 | target agent 有泄漏能力或 bypass 了 host permission | 检查 manifest、route、effective profile、access ceiling | 收紧 agent manifest；禁用不必要的 shell/RDC tools |
| result 过大卡住 UI | large outputs/scope/evidence 未被外部化 | 检查 `projectSubagentResult.externalizedFields` | 读取 result artifact；缩小 output 字段 |

章节来源
- [SubagentRunner.ts:260-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L260-L563)
- [TurnCoordinator.ts:300-600](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L300-L600)
- [BackgroundSubagentService.ts:500-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L500-L770)
- [SubagentResultEnvelope.ts:60-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L60-L188)
- [session-projection.md:60-129](file://docs/contracts/session-projection.md#L60-L129)

## 结论
Subagent 机制不是普通进程或线程调度器，而是一个以 Delegation Capsule 为中心、以 session-scoped artifact 为边界、以 Task 执行为载体、由 TurnCoordinator 和 Policy/Subagent Budget 共同保护的 agent 委派基础设施。父 session 持有权威 owner 身份，子 agent 用独立 child session 运行，通过 structured completion 报告处置结果，并把大结果落盘供下游恢复。

正确使用时应遵循：
- 明确 wait vs background 的使用场景。
- 始终通过 `effective plan`、`profileDelegates`、`accessCeiling`、`catalog`、`host permission` 评估子代理能力。
- 使用 taskId 和 parentExecutionId 表达幂等任务拓扑。
- 将完整结果写在 `turn_complete.result` 中，并通过 artifact resultRef 回溯。
- 监控 parent turn、Task execution、background live task、IPC 响应和 audit trace，尽早发现悬挂或未完成状态。