# Subagent 与后台任务协调

<cite>
**本文引用的文件**   
- [SubagentTool.ts](file://src/main/agent-runtime/orchestration/SubagentTool.ts)
- [SubagentRunner.ts](file://src/main/agent-runtime/orchestration/SubagentRunner.ts)
- [BackgroundSubagentService.ts](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts)
- [TaskSubagentExecution.ts](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts)
- [SubagentResultEnvelope.ts](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts)
- [ClosingReviewGate.ts](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts)
- [TurnCompletionChecklist.ts](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts)
- [DirectTaskTurnLifecycle.ts](file://src/main/agent-runtime/orchestration/DirectTaskTurnLifecycle.ts)
- [DelegationMaterials.ts](file://src/main/agent-runtime/orchestration/DelegationMaterials.ts)
- [delegationCapsule.ts](file://src/main/agent-runtime/orchestration/delegationCapsule.ts)
- [userOverridePolicy.ts](file://src/main/agent-runtime/orchestration/userOverridePolicy.ts)
- [ExecutionStatusTail.ts](file://src/main/agent-runtime/orchestration/ExecutionStatusTail.ts)
- [RdcObservation.ts](file://src/main/agent-runtime/orchestration/RdcObservation.ts)
- [usageLineage.ts](file://src/main/agent-runtime/context/usageLineage.ts)
- [delegationTraceJournal.ts](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts)
- [delegationTraceStream.ts](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts)
- [DelegationTraceStore.ts](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts)
- [TaskTools.ts](file://src/main/agent-runtime/tasks/TaskTools.ts)
- [turnControlTools.ts](file://src/main/agent-runtime/orchestration/TurnControlTools.ts)
- [closingReview.ts](file://src/shared/types/closingReview.ts)
- [delegationCapsule.ts](file://src/shared/types/delegationCapsule.ts)
- [delegationTrace.ts](file://src/shared/types/delegationTrace.ts)
- [taskExecution.ts](file://src/shared/types/taskExecution.ts)
- [session-projection.md](file://docs/contracts/session-projection.md)
</cite>

## 目录
1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [委派工作流与结果汇报](#委派工作流与结果汇报)
6. [委派跟踪持久化](#委派跟踪持久化)
7. [关闭审查与检查清单](#关闭审查与检查清单)
8. [使用量溯源、预算与执行状态尾](#使用量溯源、预算与执行状态尾)
9. [依赖关系分析](#依赖关系分析)
10. [性能与资源边界](#性能与资源边界)
11. [安全边界](#安全边界)
12. [常见故障与恢复](#常见故障与恢复)
13. [结论](#结论)

## 介绍
本文解释 RDC Agent 主进程中的 subagent 执行路径：父 session 与子 agent session 的归属关系、消息路由、tool execution 隔离、conversation boundary 以及 result 汇报流程；说明 background subagent 如何与 `TurnCoordinator`、会话生命周期和 Task 执行共存，避免重复 turn、遗漏 completion 或父子状态不一致。

subagent 是结构化委派基础设施，不是任意 fork Node worker、进程池或通用线程调度器。它承载两类主要场景：
- short-running、tool-heavy 的子任务：通常通过 wait 模式在父 turn 内同步等待。
- long-running search/experiment：通过 background 模式登记 durable execution，可被恢复、投影和审计。

本次更新在已有委派工作流基础上补充了委派跟踪持久化、关闭审查共享契约面、委派结果字段传递和使用量绑定。受影响的实现包括 `TaskSubagentExecution`、`DelegationCapsule`、`TaskTools`、`ExecutableRoute`、`TurnCompletionChecklist`、`ClosingReviewGate`、`BackgroundSubagentService`、`SubagentRunner`、`usageLineage.bindUsageTurn`，以及 work trace 层中新增的 JSONL journal、stream folding、`DelegationTraceStore` 最近头缓存等。

重点包括：
- 从父 agent 创建 subagent、传递 scope 与 budget、等待 execution 完成并写入 artifact 的最小调用路径。
- `writtenArtifacts`、`captureRestoreFailures`、`userOverride` 如何进入 delegated child 的结果并影响 approved turn 关闭。
- `ClosingReviewGate` 与 `TurnCompletionChecklist` 的检查链及其 stall / rejection 保护。
- `usageLineage.bindUsageTurn` 把 child scope 绑到根 turn 的行为。
- 为什么 subagent 不会继承父 agent 的全部权限。
- subagent 无独立 output、父任务提前结束、task 悬挂、turn 停止信号未传播、error 未上抛时的诊断与恢复动作。

章节来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [TaskSubagentExecution.ts:1-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L176)
- [delegationTraceJournal.ts:1-343](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L343)
- [delegationTraceStream.ts:1-64](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L64)
- [DelegationTraceStore.ts:1-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L1-L200)
- [TurnCompletionChecklist.ts:1-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L1-L329)
- [ClosingReviewGate.ts:1-200](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts#L1-L200)
- [closingReview.ts:1-23](file://src/shared/types/closingReview.ts#L1-L23)

## 项目结构
subagent 相关实现集中在 `src/main/agent-runtime/orchestration` 中，并由 shared 类型、会话持久化、任务持久化和审计跟踪支撑。新的委派工作流以 `TaskSubagentExecution` 作为 durable task settlement 的最终落点；委派跟踪由 `workTrace` 层以每封委派一个 JSONL journal 的方式追加保存。

```mermaid
graph TB
    Parent["父 Agent 当前轮"] --> Tool["SubagentTool<br/>参数校验与委派"]
    Tool --> Capsule["DelegationCapsule<br/>goal/task/scope/budget/profile"]
    Tool --> Runner["SubagentRunner<br/>child profile turn 执行"]
    Tool --> Background["BackgroundSubagentService<br/>start / execute / settle"]
    Tool --> Materials["DelegationMaterials<br/>subjectIds / independent sources"]
    Runner --> TaskExec["TaskSubagentExecution<br/>budget sync / outcome / settlement"]
    Runner --> Coordinator["TurnCoordinator"]
    Background --> TaskExec
    Runner --> Envelope["SubagentResultEnvelope<br/>projection 与持久化"]
    Background --> Envelope
    Runner --> Child["ProfileTurnRunner(child profile)"]
    Child --> TraceJournal["DelegationTraceStore<br/>+ delegationTraceJournal + stream"]
    Runner --> Usage["usageLineage<br/>bindUsageTurn"]
    Runner --> Checklist["TurnCompletionChecklist"]
    TaskExec --> TaskRegistry["TaskRegistry / TaskStore"]
    Envelope --> Artifacts["Session Artifact Resolver"]
```

图表来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [TaskSubagentExecution.ts:1-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L176)
- [delegationTraceJournal.ts:1-343](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L343)
- [delegationTraceStream.ts:1-64](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L64)
- [DelegationTraceStore.ts:1-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L1-L200)

章节来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [TaskSubagentExecution.ts:1-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L176)

## 核心组件
| 组件 | 职责 | 重要行为 |
|---|---|---|
| `SubagentTool` | 暴露 `subagent` tool，解析 Delegation Capsule，决定 wait/background，创建 task execution | 校验委托者白名单、冻结 effective plan、限制 background 必须绑定 taskId；wait 模式下可绑定 task 并等待执行完成 |
| `SubagentRunner` | 为 child profile 组装 system prompt、artifact grant、RDC lease、budget、profile turn runner | 生成独立 child sessionId；传播 parent signal；记录 trace；将 structured completion 转为 TurnCompletionDeclaration；清理子进程和租约 |
| `TaskSubagentExecution` | durable task execution 的 budget restoration、outcome persistence 和 settlement | 读取/回写 `TaskExecutionRecord.budget`；将子代理结果持久化为 artifact；失败时回退为 partial 或 blocked，并可选 rethrow |
| `BackgroundSubagentService` | 管理后台任务的注册、live map、Task registry、结果持久化、状态同步与 mailbox 重试 | start 返回 durable execution；execute 封装 run 并 settle；支持中断恢复和父级预算观察 |
| `ClosingReviewGate` | 对 approved execution 的 turn_complete declaration 做“是否真正生效”的门控 | 记录 stalling / rejection 次数，必要时暂停 turn 并要求用户介入 |
| `TurnCompletionChecklist` | 计算一次 turn 仍未满足的完成条件 | mission report stages、direct task settlement、delegation gaps、required output fills、signed experiment closure |
| `DelegationMaterials` | 把 `subjectIds`、independent of task 的 settled result 及 challenge refs 加入 capsule input | review 前预检材料缺口，缺失即拒绝委派 |
| `delegationCapsule` | 声明 goal、task、scope、outputRequirements、stopConditions、budget 等 | zod schema 校验，冻结不可变副本，限制最大字符数 |
| `usageLineage` | 把子作用域绑定到其工作的根 turn | detached child 不绑定；child of subagent 继承父子树 binding |
| `ExecutionStatusTail` | 向 provider request tail 注入运行状态 | 列出 in-progress tasks、required outputs、capture position、verifier review status |
| `RdcObservation` | 只读 rdc observation 的授权与输出裁剪 | 替换 write path_inputs，仅保留图像 block 或命名结果 |
| `delegationTraceJournal` | 以 JSONL 追加方式保存委派 step，拆分 shape 与 cells | 按 revision 重放；残缺文件跳过；以 `parentToolCallId` 区分 foreign journal；最多缓存最近 32 份 |
| `delegationTraceStream` | 把委派输出增量折叠为可消费流 | 合并相邻 append delta；非 foldable event 直接投影 |
| `ClosingReviewDetails`（shared） | 由 turn_complete tool 产出的关闭审查结论 | verdict / actionKind / basis / reused / errorCode |

章节来源
- [SubagentTool.ts:1-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L405)
- [SubagentRunner.ts:1-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L563)
- [BackgroundSubagentService.ts:1-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L770)
- [TaskSubagentExecution.ts:1-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L176)
- [ClosingReviewGate.ts:1-200](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts#L1-L200)
- [TurnCompletionChecklist.ts:1-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L1-L329)
- [DelegationMaterials.ts:1-198](file://src/main/agent-runtime/orchestration/DelegationMaterials.ts#L1-L198)
- [delegationCapsule.ts:1-81](file://src/main/agent-runtime/orchestration/delegationCapsule.ts#L1-L81)
- [usageLineage.ts:1-40](file://src/main/agent-runtime/context/usageLineage.ts#L1-L40)
- [ExecutionStatusTail.ts:1-169](file://src/main/agent-runtime/orchestration/ExecutionStatusTail.ts#L1-L169)
- [RdcObservation.ts:1-200](file://src/main/agent-runtime/orchestration/RdcObservation.ts#L1-L200)
- [delegationTraceJournal.ts:1-200](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L200)
- [delegationTraceStream.ts:1-64](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L64)
- [closingReview.ts:1-23](file://src/shared/types/closingReview.ts#L1-L23)

## 架构总览

```mermaid
sequenceDiagram
    participant Parent as "父 Agent 当前轮"
    participant Tool as "SubagentTool"
    participant Capsule as "DelegationCapsule / Materials"
    participant Runner as "SubagentRunner"
    participant TaskExec as "TaskSubagentExecution"
    participant Registry as "TaskRegistry"
    participant BG as "BackgroundSubagentService"
    participant Child as "ProfileTurnRunner(child profile)"
    participant Journal as "DelegationTraceStore / Journal"
    participant Artifacts as "Session Artifact Resolver"

    Parent->>Tool: 调用 subagent(taskId, capsule, mode?)
    Tool->>Capsule: 解析并校验 goal/task/scope/budget
    Tool->>Runner: runSubagent(...) 或 BG.start(...)
    alt mode = "background"
        Tool->>BG: start{sessionId,taskId,parentExecutionId,...}
        BG->>Registry: 登记 execution / budget/rootBudget
        BG-->>Tool: 返回 executionId + TaskExecutionRecord
        Tool-->>Parent: 立即返回 running 结果
        BG->>Child: execute(run(input,signal))
        Child->>Journal: append delegationTrace journal
        Child->>Artifacts: write child result envelope
        BG->>TaskExec: persistAndNormalizeSubagentOutcome
        TaskExec->>Registry: settleExecution(status,result)
    else mode = "wait"
        Tool->>Runner: runSubagent(...,parentTurn,signal)
        Runner->>Registry: 注册 producer / child budget
        Runner->>Child: runChildTurn(effectiveProfile,modelOverride,...)
        Child-->>Runner: text/status/completionDeclaration
        Runner->>TaskExec: persistAndNormalizeSubagentOutcome
        TaskExec->>Registry: settleExecution if bound
        Runner-->>Tool: projectSubagentResult
        Tool-->>Parent: 结构化结果
    end
```

图表来源
- [SubagentTool.ts:90-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L90-L220)
- [SubagentTool.ts:220-405](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L220-L405)
- [SubagentRunner.ts:120-360](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L120-L360)
- [BackgroundSubagentService.ts:110-400](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L110-L400)
- [TaskSubagentExecution.ts:60-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L60-L176)
- [delegationTraceJournal.ts:120-200](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L120-L200)

## 委派工作流与结果汇报

### 父 session 与子 agent session 的关系
子 agent 不共用父 session 的事件 sink。SubagentRunner 使用子作用域 id 生成独立 child session id；未显式指定 parent session 时会回退到临时 scope。child profile turn 在独立 child session 上运行，因此工具输出、artifact 引用和模型请求上下文不会直接写入父 conversation transcript。

父 session 仍是 artifact owner。`persistSubagentResult` 把 child 执行结果写入 `ownerSessionId` 的 session artifact；对于 background 模式，`BackgroundSubagentService` 可选择向 `originSessionId` 授予输出读取权限。message 和 trace 仍以 parent/toolCallId/traceIdentity 关联到 `delegationTraceStore`，用于产品层的委派审计视图。

```mermaid
flowchart TD
    A["父 session ID"] --> B{"是否传入 parentSessionId"}
    B -- 是 --> C["child session = 基于父 scope 的子作用域 id"]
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
- 如果启用 artifact 引用或 independent task review，子 agent 会获得基于 URI 的可读范围；没有 parent session 时，引用 artifact 的委派会被拒绝。
- approval 相关事件始终转发给父 layer，并可能写入 delegated trace。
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
子 agent 使用自己的 `effectiveProfile`、强制由 manifest 推导出的 `modelOverride.providerId/modelId`，以及从目标 agent manifest 计算的 narrower access ceiling。

如果委派需要 RDC lease，子 session 会通过 `grantDelegatedLease` 获得有限租约；不再需要时调用 `revokeDelegatedLease` 释放。shell、MCP、RDC lease 等危险工具不受“子 agent 可自行选择”控制，而是受 target agent manifest、route、effective policy、host permission 共同约束。read-only observation 由 `RdcObservation` 把 write path_inputs 替换为临时 staging 目录，并仅对外暴露安全的 image blocks 或命名结果。

subagent 工具本身标记为只读、非破坏性、不需要审批，因为它只是委派入口；实际 host operation 的访问控制仍在工具分发层。

章节来源
- [SubagentRunner.ts:80-160](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L160)
- [SubagentRunner.ts:420-510](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L420-L510)
- [SubagentTool.ts:60-120](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L120)
- [RdcObservation.ts:1-200](file://src/main/agent-runtime/orchestration/RdcObservation.ts#L1-L200)

### conversation boundary 与 turn 归属
`TurnHandle` 代表一个父 session 的活跃轮次，拥有 `abortController`、`subagentBudget`、`policyBudget`、`runtimePlan` 等。`registerProducer` 将子 session 作为 producer 注册，使 `endTurn` 能等待其终止；`isLive(generation)` 防御迟到事件覆盖后一轮 turn。

如果父 turn 因用户停止、分支切换、重新发送或超时被中止，子 agent 的 child abort signal 也会被触发。子 agent 完成的 structured completion 最终形成 `TurnCompletionDeclaration`，包含 disposition、evidenceRefs、result、unresolved、sideEffects、recoveryState 等。

章节来源
- [TurnCoordinator.ts:140-600](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L140-L600)
- [SubagentRunner.ts:260-340](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L260-L340)
- [SubagentRunner.ts:480-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L480-L563)

### 最小代码路径（从概念到文件）
| 步骤 | 行为 | 对应文件位置 |
|---|---|---|
| 1. 父 agent 调用 subagent tool | 解析 `capsule`、检查 profile delegates、准备 Delegation Materials | [SubagentTool.ts:60-160](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L160), [DelegationMaterials.ts:120-198](file://src/main/agent-runtime/orchestration/DelegationMaterials.ts#L120-L198) |
| 2. 选择 wait 或 background | background 要求 taskId、background runtime；wait 可绑定 task 并 await | [SubagentTool.ts:160-300](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L160-L300) |
| 3. 构建 child profile 和有效权限 | 收窄 access ceiling、固定 model route、合成 system prompt | [SubagentRunner.ts:80-210](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L210) |
| 4. 创建 child session 并授予 artifact | 生成 child sessionId，grant 允许读用的 URI | [SubagentRunner.ts:230-360](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L230-L360) |
| 5. 启动 child profile turn | 调用 `runChildTurn`，携带 signal、budget、modelOverride | [SubagentRunner.ts:360-450](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L360-L450) |
| 6. 收集 structured result 并持久化 | 写 artifact，`TaskSubagentExecution.persistAndNormalizeSubagentOutcome`，projection | [TaskSubagentExecution.ts:80-140](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L80-L140) |
| 7. durable settlement | `settleSubagentTaskExecution` 根据 execution 当前状态写 completed/partial/blocked/failed | [TaskSubagentExecution.ts:140-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L140-L176) |
| 8. background 额外步骤 | 注册 Task execution、journal 追加、mailbox ack、execution budget 同步 | [BackgroundSubagentService.ts:200-520](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L200-L520) |

### 为什么 subagent 不是通用 Node worker 调度器
- 它不是进程池管理器、线程池管理器或直接 exec fork 调度器。
- 它是“经 Delegation Capsule 授权、受限 profile、受限 tool catalog、受限 budget、受限 artifact scope、受 audit trace 记录的 agent-level work delegation surface”。
- wait 模式本质上是同步阻塞调用父 agent turn 内的 profile runner；background 模式则是 Task-backed、幂等的 execution lifecycle，可持久化和恢复。
- 没有 background runtime 时，background 模式会被拒绝。
- 即使后台任务可以长时运行，它也需遵守 policy budget、wall time、depth、subagent 上限、host permission 和 approved plan gate。

章节来源
- [SubagentTool.ts:60-140](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L60-L140)
- [BackgroundSubagentService.ts:100-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L100-L220)

## 委派跟踪持久化

### JSONL Journal 格式
`delegationTraceJournal` 为每个委派调用维护一个 JSONL 文件，只在子任务运行期间追加，从不重写整个历史。

每条记录是一个带 `kind` 的 JSON 行：
- `start`：首次 header，仅在不存在 stored header 时写入。
- `header`：每次 persist 末尾写入最新 `DelegationTraceHeader`。
- `shape`：工作块的形状，包含 `id`、`revision`、`block`。
- `text`：单元格文本，要么 `append` 延续之前的内容，要么 `set` 覆盖。

长文本不会被完整保存在 `block` 中，而是拆分为“shape 加 cells”：text item 的 `text`、thinking item 的 `thinking.text`、tool call 的 `argsPreview` 和 `resultPreview` 被提取成 cell。只要 `cell` 存在，就说明该字段存在于原始 shape 中；缺失 cell 表示损坏文件中确实缺少字段。

写入顺序是 cells 行 → shape 行 → header 行。尾部 torn 时最多出现“shape 尚未落地”的情况，reader 通过 `assembleBlock` 把形状与 cells 合并，找不到 cell 则视为残缺；含有未知 `kind` 的行返回 `STORAGE_SCHEMA`，非 JSON 返回 `STORAGE_CORRUPT`。

### Foreign journal 与残缺文件处理
header 中的 `parentToolCallId` 决定文件归属：解析器读到另一个 call 的 header 时设置 `foreign = true`，并把已应用的内容保留，但明确声明这不是本 call 的日志。

读者在读取整条记录时，优先使用 head 文件（`newestStoredHeader`），否则退回 journal 尾部的 header；任何无法通过 strict schema 的文件会保留原状，并在页面 errorDetail 中报告 file 和 line。

```mermaid
flowchart TD
    Open["打开会话委派目录"] --> Locate["按 hashed(parentToolCallId) 定位 .jsonl"]
    Locate --> Head{"head.json 可用?"}
    Head -- 是 --> Compare["与 journal 尾部 revision 比较"]
    Head -- 否 --> Tail["直接读取 journal tail header"]
    Compare --> UseHead["使用 revision 更大的那条"]
    Tail --> Replay["逐行 parseLine"]
    UseHead --> Replay
    Replay --> Kind{"行类型?"}
    Kind -- start/header --> UpdateHeader["更新 header / revision / foreign"]
    Kind -- shape --> StoreBlock["按 id 记录 shape 与 revision"]
    Kind -- text --> MergeCell{"append 还是 set?"}
    MergeCell -- append --> Append["把新内容拼接到该 id 的 cell"]
    MergeCell -- set --> Replace["用新值覆盖该 id 的 cell"]
    Replay --> Done["返回 size / lines / steps / cells / revision / failure"]
```

图表来源
- [delegationTraceJournal.ts:1-200](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L200)
- [DelegationTraceStore.ts:120-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L120-L200)

章节来源
- [delegationTraceJournal.ts:1-343](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L343)
- [DelegationTraceStore.ts:1-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L1-L200)

### Stream folding 与增量持久化
委派输出是按 `Assistant.delta` / `Assistant.thinking_delta` 增量到达的。`delegationTraceStream` 把这些增量折叠后再投影，避免把每个中间 token 都当作一次磁盘写入。

fold 规则很严格：只有相邻的两个 `assistant.delta` 或两个 `assistant.thinking_delta`，并且同一 `providerOutputRef`、同一 phase、同一个 content index 时才会合并；`assistant.thinking_delta` 只有在既有内容和下一行都不携带全文的情况下才被视为 append。`foldsInto` 接受时才合并，否则先把排队事件投影出去，再插入下一个。

`streamChangesTrace` 还会丢弃空 text delta、opaque 或 hidden thinking，因为它们不会改变 projection 所看到的最终状态。

`DelegationTraceStore` 在后台定期把 pending delta 合并、投影并 flush 到 journal；头部文件只记录生命周期变化，journal 的最后一个 header 才是真正的 truth。这样，崩溃只会丢失不到一个 `STREAM_PERSIST_INTERVAL_MS` 区间的输出。

章节来源
- [delegationTraceStream.ts:1-64](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L64)
- [DelegationTraceStore.ts:1-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L1-L200)

### 委派结果如何进入 delegated child 的结论
`TaskSubagentExecution.persistAndNormalizeSubagentOutcome` 接收 child 的结果、artifact owner、origin session、completionDeclaration、sourceFailure 和 persist hook：
1. 如果指定了 `ownerSessionId`，先尝试 `persistResult`（默认是 `SubagentResultEnvelope.persistSubagentResult`）。
2. 成功且 origin 与 owner 不同，则调用 `grantDelegatedOutput` 授权 origin 读取该 artifact URI 和 hash。
3. 持久化异常时，`envelope.disposition` 变为 `blocked`，summary 包含 `Durable result artifact`，并带有截断 error。
4. 否则交给 `normalizeSubagentResult` 把子代理 text/status/declaration/result 投影成 `TaskCompletionResult`。

`settleSubagentTaskExecution` 进一步保证幂等：只在 queued/running/waiting 状态下 settle；写入 final budget snapshot；如果 completion 因 open Challenge 或未完成 child Task 而失败，会改写成 partial 而不是丢掉已完成结果。

这些结果是 `turn_complete` 之后 `ClosingReviewGate`、`TurnCompletionChecklist.delegatedOutputGaps` 和 `required_outputGaps` 的判断依据，也是 `TaskTools.task_get` / `task_list` 展示的工作内容。

章节来源
- [TaskSubagentExecution.ts:60-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L60-L176)
- [SubagentResultEnvelope.ts:60-188](file://src/main/agent-runtime/orchestration/SubagentResultEnvelope.ts#L60-L188)

## 关闭审查与检查清单

### 共享契约面
`ClosingReviewDetails` 是 `closingReview.ts` 中的 shared contract，供 `turn_complete` tool 产出，并可在断开会话重新加载时再次读取：
- `verdict`：`accept` / `reject` / `unavailable`。
- `action.kind`：`investigate` / `ask_user` / `correct_disposition`。
- `basis` 与 `action.instruction` 面向人类阅读；精确引用只出现在模型可读的正文中。
- `reused` 表示此次复审没有重新运行，因为之前对相同声明和未变动的工件给出了同样结论。
- `errorCode` 便于 Work Process 识别底层失败。

`ClosingReviewGate` 把这一结论包装进 `ClosingReviewDecision`，并提供 `acceptedIsCurrent`、`pendingObligation`、`pausedForUser`、`pauseNotice`、`noteDeclaration`、`noteRefusedDeclaration` 等状态接口。

### 检查链
Approved turn 关闭时，`ClosingReviewGate` 组合以下检查：
- **Mission report stages**：`checkpoint` → `report` → `binding` → `eligibility` → `budget_pause`。对 completed 而言，失败的 stage 之后的 stage 会以 `pendingOn` 呈现。
- **Direct task settlement**：`delegated_task_settlement` 决定是否让 `DirectTaskTurnLifecycle.settleUnfinishedDirectTasks` 自动结算；未结算 direct Task 会阻止 completed 关闭。
- **Delegation gaps**：`delegationGaps` 列出仍然 active 的 delegated executions。
- **Required output fills**：`requiredOutputGaps` 与 `delegatedOutputGaps` 校验 approved plan 与 owning Task 的 `completionRequirements`。
- **Signed experiment closure**：委派子任务不能留下自己 signed phase receipt 的实验。
- **Declaration shape**：`partial` / `blocked` / `budget_paused` 必须有 `result.summary`，且 unresolved 至少有一个 blocker 不是 `not_required`。

### Stall 与 rejection 保护
`CLOSING_REVIEW_STALL_LIMIT` 是连续拒绝之间的停滞阈值：两次拒绝之间没有任何 progress（含 reused verdict）时，turn 停止调查并交回计划开放的用户。第一个 rejection 不计入。

`CLOSING_REVIEW_REJECTION_LIMIT` 在同一 turn 中累计的 fresh rejection 上限。`ask_user` 和 reused verdict 不计数，防止审查不断提出新问题导致 turn 永不结束。

单个 named completion check 的 `CLOSING_CHECK_STALL_LIMIT` 表示某个检查名称多次未被修复时，turn 应暂停并要求用户确认。`ClosingPauseInstruction` 给出此时 investigators 应该写给用户的最后一轮回复：直陈结果、说明为何不接受、指出剩余项并命名下一步要检查的位置。

```mermaid
stateDiagram-v2
    [*] --> Accepted : accept
    [*] --> Pending : reject + action
    [*] --> Unavailable : unavailable (materials context limit)
    Pending --> Accepted : action fulfilled & re-declared
    Pending --> Stalled : repeated rejection without progress
    Stalled --> UserPaused : reach stall / rejection / check-stall limit
    UserPaused --> Pending : userOverride 或 new turn
    Unavailable --> Pending : shorter declaration
    Pending --> Failed : terminalFailure from checklist or materials
```

图表来源
- [ClosingReviewGate.ts:1-200](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts#L1-L200)
- [TurnCompletionChecklist.ts:120-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L120-L329)

章节来源
- [ClosingReviewGate.ts:1-200](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts#L1-L200)
- [TurnCompletionChecklist.ts:120-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L120-L329)
- [closingReview.ts:1-23](file://src/shared/types/closingReview.ts#L1-L23)

## 使用量溯源、预算与执行状态尾

### `usageLineage.bindUsageTurn`
`usageTurnOf` 返回一个 running child scope 真正为之服务的那个 root turn；detached child 返回 null。

`bindUsageTurn(childScopeId, origin)` 的行为是：
- 若 origin 显式 `detached`，则返回一个空的 unbind 回调。
- 若 `parentSessionId` 本身是子作用域，则从 `turnsByChildScope` 取得父子树已经绑定的 root turn；这保证 subagent-of-subagent 的 usage 继续归到最顶层发起的 turn。
- 否则使用 caller 提供的 `parentTurn`。
- 返回的 cleanup 函数在 child 结束时从映射中删除条目。

这解决了 subagent 执行结束后 ProviderRequest usage 无法准确统计到发起者的问题：不是简单地把子 session 上的 provider calls 累加给父 session，而是显式记录 child→root 链路。

章节来源
- [usageLineage.ts:1-40](file://src/main/agent-runtime/context/usageLineage.ts#L1-L40)

### budget 与 `tightestToolLedger`
`ExecutionStatusTail.withToolBudget` 把执行状态与 tightest tool ledger 一起写入 request tail。`tightestToolLedger` 会同时考虑父层 PolicyBudgetState 和子代自身 budget：child 有更小的剩余工具调用时，tail 报告 child 的限制；否则会报告 root turn 的限制。这使得 investigation 知道自己是接近父 turn 上限，还是接近委派子任务自身的硬上限。

`TaskSubagentExecution.attachExecutionBudgetObserver` 通过 `DelegationBudget.registerPolicyBudgetObserver` 订阅 child budget 快照，并在每次预留 budget 增量前写回 `TaskExecutionRecord.budget`；`buildRestoredPolicyBudget` 从 durable record 重建 safe ceiling，而不放宽访问上限。

章节来源
- [ExecutionStatusTail.ts:1-169](file://src/main/agent-runtime/orchestration/ExecutionStatusTail.ts#L1-L169)
- [TaskSubagentExecution.ts:1-60](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L60)

### 执行状态尾
`createExecutionStatusTail` 在 approved execution 的 provider request 尾段附加：
- `<runtime_execution_status>`：in-progress Tasks、required outputs 尚未填完的记录、capture 是否在 signed entry position、未阅读的 Verifier review 结论、open Challenges。
- `<runtime_task_checkpoint>`：当 direct Task 的 tool_calls 达到其估计量的 2×、4×、8× 时，下一次请求提供 two choices：用现有证据 settle，或者写明还缺哪个 reading 以及如何改变答案后继续。

`withToolBudget` 会再附加 `toolBudgetInstruction(toolCallsLeft(ledger), ledger.maxToolCalls)`，供 agent loop 判断是否需要 `budget_paused`。

章节来源
- [ExecutionStatusTail.ts:1-169](file://src/main/agent-runtime/orchestration/ExecutionStatusTail.ts#L1-L169)
- [TurnCompletionChecklist.ts:240-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L240-L329)

## 依赖关系分析

```mermaid
graph LR
    T["SubagentTool.ts"] --> R["SubagentRunner.ts"]
    T --> BG["BackgroundSubagentService.ts"]
    T --> M["DelegationMaterials.ts"]
    T --> C["delegationCapsule.ts"]
    R --> TE["TaskSubagentExecution.ts"]
    R --> CO["TurnCoordinator.ts"]
    R --> U["usageLineage.ts"]
    BG --> TE
    R --> E["SubagentResultEnvelope.ts"]
    R --> CC["TurnCompletionChecklist.ts"]
    CC --> DTL["DirectTaskTurnLifecycle.ts"]
    TE --> TR["TaskRegistry / TaskStore"]
    BG --> JT["delegationTraceJournal.ts"]
    R --> CT["delegationTraceStream.ts"]
    CC --> CR["ClosingReviewGate.ts"]
    TE -.-> SH["closingReview.ts"]
    T -.-> TT["TaskTools.ts"]
```

图表来源
- [SubagentTool.ts:1-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L1-L220)
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [BackgroundSubagentService.ts:1-220](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L1-L220)
- [TaskSubagentExecution.ts:1-60](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L1-L60)
- [TurnCompletionChecklist.ts:1-120](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L1-L120)
- [delegationTraceJournal.ts:1-60](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L1-L60)
- [delegationTraceStream.ts:1-20](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L20)

耦合要点：
- `SubagentTool` 与 `SubagentRunner` 紧耦合：tool 构造 host，runner 反向绑定 profile turn sender。
- `TaskSubagentExecution` 是 durable Task 与 subagent result envelope 之间的桥梁；它不应感知具体 tool name，但必须知道 budget 和 registry API。
- `BackgroundSubagentService` 依赖 Task 系统做持久化和恢复，同时统一复用 `SubagentResultEnvelope` 的结果语义。
- `TurnCompletionChecklist` 聚合 direct task、required output、delegation gap、signed experiment 和 readiness gap；`ClosingReviewGate` 只对这些集合的“结果”做决策。
- `DelegationTraceStore` 同时依赖 journal 和 stream folding，并用 `DelegationTraceChange` 驱动 Work Process 投影。
- `usageLineage` 通过 Map 在 child 生命周期内保持 child→root turn 的单射；它不持有子 tree 引用，避免对象图爆炸。

## 性能与资源边界

### 预算与限流
父层 `PolicyBudgetState` 限制 `maxToolCalls`、`maxSubagents`、`maxChildDepth`、`maxWallTimeMs`，并预留 dispatch slot。子层 `SubagentBudgetState` 限制 child depth、children、aggregateToolCalls、aggregate wall time；仅在 active children 期间花费聚合时间。子代理自身还有 `DelegationCapsule.budget`，与 parent policy 一起计算 child 的有效 budget；`budget.maxToolCalls`、`maxWallTimeMs`、`maxSubagents` 都是 hard stop，而不是 estimate。

### 并发与阻塞
wait 模式下，父 tool 会等待 child profile turn 完成；这不是轻量回调，不应频繁用于无限深嵌套或超大结果集。background 模式适合长时间搜索、实验、多 step 自动化，但仍受 wall time、budget 和 host capability 限制。`TurnCoordinator.abortAndJoin` 先尝试优雅停止，再强制等待，最后设置 orphaned 以保证会话 eventually settle。

### 委派跟踪 I/O
journal 每行只追加，不重写历史；shape 与 cells 分离，以便 streaming answer 只付出新增字符的写入代价。`DelegationTraceStore` 把 stream delta 批到 `STREAM_PERSIST_INTERVAL_MS`，并把 projection change notice 限制至 PUBLISH_INTERVAL_MS 内最多两次。头部文件只做 latest-only 写，crash 后恢复只需要读取 tail header。

章节来源
- [TurnCoordinator.ts:200-360](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L200-L360)
- [SubagentRunner.ts:200-260](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L200-L260)
- [SubagentTool.ts:200-320](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L200-L320)
- [delegationTraceJournal.ts:60-120](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L60-L120)
- [delegationTraceStream.ts:1-64](file://src/main/agent-runtime/workTrace/delegationTraceStream.ts#L1-L64)

## 安全边界

### 权限不继承
child effective profile 由 target agent manifest 的 tighter access ceiling 与父 turn access ceiling 推导而来；父 turn 的 frozen runtime plan不可被子代理绕过。profile delegate 必须是本轮有效计划中的白名单之一；随意命名的 target 会被拒绝。

RDC lease 能力必须满足：target agent 需要有相应工具或被允许 shell 全量访问。`RdcObservation.assertObservable` 会拒绝能够改变 replay 或其运行时、但没有审批的操作；write path_inputs 永远替换为主机选择的临时 staging path。

### Artifact scope 严格受控
没有 parent session 时，引用 artifact 的委托会被拒绝。子 session 只能读取显式 grant 的 URI；不传 URI，仅传 sessionId 不能自动读父数据。DelegationMaterials 会把 `subjectIds` 指向的调查记录和独立的 source Task settled result 加入 `inputArtifactRefs`，并通过 `delegationAdmissionNotes` 告知 parent 哪些记录是被当作 input 授予而非 review subject。

### 结果不可伪造
child result 先持久化为 session artifact，再通过 `grantDelegatedOutput` 向 origin session 公开；`settleSubagentTaskExecution` 的 fallback 会在持久化失败时回写 `resultRef`，防止 UI 完全看不到结果。未结构化子结果不会提升到父 input，而以 partial 或 blocked 表示缺口。

### 委派不是权限豁免通道
`task_create` 的工具描述明确要求，independentOfTaskIds 要配合 review 模式保留 profile 与 required Skills；仅设置 blockedBy 不能产生 independent review。`TaskTools` 中 `assertTaskInScope` 限制 delegated agent 只能访问自身 owning Task 下的后代，不能修改父节点。

章节来源
- [SubagentRunner.ts:80-160](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L80-L160)
- [SubagentRunner.ts:300-430](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L300-L430)
- [SubagentTool.ts:100-220](file://src/main/agent-runtime/orchestration/SubagentTool.ts#L100-L220)
- [DelegationMaterials.ts:1-198](file://src/main/agent-runtime/orchestration/DelegationMaterials.ts#L1-L198)
- [TaskTools.ts:1-200](file://src/main/agent-runtime/tasks/TaskTools.ts#L1-L200)
- [RdcObservation.ts:1-200](file://src/main/agent-runtime/orchestration/RdcObservation.ts#L1-L200)

## 常见故障与恢复

| 现象 | 可能原因 | 检查点 | 恢复动作 |
|---|---|---|---|
| subagent 没有独立 output | wait 模式下父 tool 直接返回投影结果；background 模式不直接写 UI | 检查 tool call details 是否含 executionId；检查 session artifact `subagent-${executionId}.json` | 读取 `resultRef`；确认 normalized disposition |
| 父 agent 提前结束 | 父 turn 中止、编辑重发、branch switch、timeout | 检查 `TurnHandle.isAborted`、`reason`、parent signal | wait 模式需在父层 catch；background 模式应继续直到 settle |
| task 悬挂 | execution 未 settle、process 未 join、cancellation observer 未触发 | 检查 `TaskRegistry.listExecutions`、background live map、Task status | 调用 reconciliation；检查 cancel owner；重启后依赖 interrupted-execution reconcile |
| turn 停止信号未传播 | parentSignal 未传入、detached=true 忽略父 signal、producer 未在 TurnHandle 注册 | 检查 SubagentRunner 构造 signal、parentTurn.signal、registerProducer | 确保 wait 模式连接父 turn；background 使用顶层 AbortSignal |
| error 未上抛 | error 被包裹为 failed text、structured result missing、artifact 持久化失败 | 检查子代理 error code、normalization result、`missingRequirements` | 检查 `SUBAGENT_EXECUTION_FAILED` / `SUBAGENT_STRUCTURED_RESULT_MISSING` / `Durable result artifact` |
| 重复 turn | 多次 beginTurn 未收敛或 orphaned turn 未 settle | 检查 `TurnCoordinator.activeBySession` 与 `orphanedBySession` | 等待 whenSettled；不要忽略 `TURN_ORPHANED` |
| 子代理越权 | target agent 有泄漏能力或 bypass 了 host permission | 检查 manifest、route、effective profile、access ceiling | 收紧 agent manifest；禁用不必要的 shell/RDC tools |
| result 过大卡住 UI | large outputs/scope/evidence 未被外部化 | 检查 `projectSubagentResult.externalizedFields` | 读取 result artifact；缩小 output 字段 |
| 委派跟踪显示空白 | journal 被其他 call 的 header 污染，或文件损坏 | 查看 `DelegationTracePage.errorDetail` 的 file/line | 删除或迁移损坏文件；从 head.json 或其他完整 journal 恢复 |
| child usage 统计到错误 turn | `bindUsageTurn` 的 origin 为 detached，或父 subagent 未传播 parentTurn | 检查子 scope 的 `parentSessionId` / `detached` / `UsageTurnOrigin.parentTurn` | 由 runner 在 wait 模式下传入 `UsageTurnOrigin.parentTurn`；detached 背景任务不计入 turn |
| approved goal 关闭失败 | checklist 发现 direct task 未完成、delegation 仍 active、required output 缺失 | `TurnCompletionChecklist.collectCompletionGaps`、`ClosingReviewGate.decide` | 先补齐 required output、join 委派、签名实验，再重新调用 `turn_complete` |
| 关闭审查反复拒绝 | stale state、过大的 declaration 超 context、或审查不断提出新 action | `CLOSING_REVIEW_STALL_LIMIT`、`REJECTION_CAUSE`、context limit | 缩短 summary / unresolved / evidenceRefs；响应 action；超过限制后走 `pauseNotice` 交由用户处理 |
| 背景任务在重启后显示 interrupted | 上一次进程的 `active` map 残留，但当前 process 没有对应 live controller | `currentHeader` 中 `orphaned` 判定、`LIVE_EXECUTION` | 由 `DelegationTraceStore.reconcileInterruptedTraces` 把 orphaned record 设为 interrupted，再由 Task reconciliation 恢复 |
| 委派 JSONL 无法回溯 | shape 比 cell 先写入，或尾部被截断 | `size`、`lines`、`failure.code` | 下次读取会只还原已成功落盘的 prefix；必要时丢弃损坏 journal 并重跑 |
| 委派子结果丢失在 backlog | `attachExecutionBudgetObserver` 未触发、`settleSubagentTaskExecution.rethrowOnError` 未开启 | `TaskExecutionRecord.status`、registry get/settle 返回值 | 检查 registry write race；production 应在 critical path 保留 rethrow 或 fallback partial |

章节来源
- [SubagentRunner.ts:260-563](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L260-L563)
- [TaskSubagentExecution.ts:60-176](file://src/main/agent-runtime/orchestration/TaskSubagentExecution.ts#L60-L176)
- [BackgroundSubagentService.ts:500-770](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts#L500-L770)
- [TurnCompletionChecklist.ts:120-329](file://src/main/agent-runtime/orchestration/TurnCompletionChecklist.ts#L120-L329)
- [ClosingReviewGate.ts:1-200](file://src/main/agent-runtime/orchestration/ClosingReviewGate.ts#L1-L200)
- [delegationTraceJournal.ts:120-200](file://src/main/agent-runtime/workTrace/delegationTraceJournal.ts#L120-L200)
- [DelegationTraceStore.ts:120-200](file://src/main/agent-runtime/workTrace/DelegationTraceStore.ts#L120-L200)
- [usageLineage.ts:1-40](file://src/main/agent-runtime/context/usageLineage.ts#L1-L40)
- [session-projection.md:60-129](file://docs/contracts/session-projection.md#L60-L129)

## 结论
Subagent 机制不是普通进程或线程调度器，而是一个以 Delegation Capsule 为中心、以 session-scoped artifact 为边界、以 durable Task 执行为载体、由 TurnCoordinator、TurnCompletionChecklist、ClosingReviewGate、TaskSubagentExecution 和 Budget 共同保护的 agent 委派基础设施。父 session 持有权威 owner 身份，子 agent 用独立 child session 运行，通过 structured completion 报告处置结果，把大结果落盘，再通过 `resultRef` 供上游恢复。

正确使用时应遵循：
- 明确 wait vs background 的使用场景；short-running tool-heavy 子任务优先 wait，long-running search/experiment 使用 background。
- 始终通过 effective plan、profileDelegates、accessCeiling、catalog、host permission 评估子代理能力。
- 使用 taskId 和 parentExecutionId 表达幂等任务拓扑；detached 背景任务不计入发起 turn。
- 通过 `bindUsageTurn` 保证 child provider usage 落到正确的 root turn。
- 把完整结果写在 `turn_complete.result` 中，并通过 `writtenArtifacts` 与 result artifactRef 回溯；`captureRestoreFailures` 要在捕获恢复失败时如实带上。
- 在 closed review stalls 与 rejection limits 之间尽早收缩声明，避免 turn 被审查锁死。
- 监控 parent turn、Task execution、background live task、IPC handler response、delegation trace journal 和 audit log，尽早发现悬挂或未完成状态。
- 遇到失败时，优先检查 session projection、turn status、background task queue、journal errorDetail 和 audit log，而不是只看 UI tool call detail。