# Agent 系统与轮次编排

<cite>
**本文引用的文件 **
- [AgentLoop.ts](file://src/main/agent-runtime/agent/AgentLoop.ts)
- [LoopProgressGuard.ts](file://src/main/agent-runtime/agent/LoopProgressGuard.ts)
- [RuntimeContinuation.ts](file://src/main/agent-runtime/agent/RuntimeContinuation.ts)
- [ToolCallDispatch.ts](file://src/main/agent-runtime/agent/ToolCallDispatch.ts)
- [ErrorRecovery.ts](file://src/main/agent-runtime/agent/ErrorRecovery.ts)
- [TurnCoordinator.ts](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts)
- [AgentOrchestrator.ts](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts)
- [AgentTurnRunner.ts](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts)
- [SubagentRunner.ts](file://src/main/agent-runtime/orchestration/SubagentRunner.ts)
- [BackgroundSubagentService.ts](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts)
- [EffectiveRuntimePlan.ts](file://src/main/agent-runtime/EffectiveRuntimePlan.ts)
- [PromptPlanBuilder.ts](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts)
- [TokenizerService.ts](file://src/main/agent-runtime/core/TokenizerService.ts)
- [ConfiguredRuntimeProvider.ts](file://src/main/agent-runtime/providers/ConfiguredRuntimeProvider.ts)
- [AgentManifestService.ts](file://src/main/settings/agent-manifests/AgentManifestService.ts)
- [accessCeiling.ts](file://src/main/settings/agent-manifests/accessCeiling.ts)
- [effectiveAgentSnapshot.ts](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts)
- [MemoryStore.ts](file://src/main/agent-runtime/memory/MemoryStore.ts)
- [HookEngine.ts](file://src/main/hooks/HookEngine.ts)
</cite>

## 目录

1. [文档目标与范围](#文档目标与范围)
2. [项目结构总览](#项目结构总览)
3. [入口层：Agent slot 解析与公共路由](#入口层agent-slot-解析与公共路由)
4. [冻结计划层：EffectiveRuntimePlan 语义](#冻结计划层effectiveruntimeplan-语义)
5. [提示层：PromptPlanBuilder 与 Token 预算](#提示层promptplannerbuilder-与-token-预算)
6. [调用适配层：RequestEnvelope 与 Provider](#调用适配层requestenvelope-与-provider)
7. [编排核心：Agent loop 完整生命周期](#编排核心agent-loop-完整生命周期)
8. [权限与工具执行：catalog、批准门控与 Handoff](#权限与工具执行catalog批准门控与-handoff)
9. [子代理与后台协调](#子代理与后台协调)
10. [记忆存储与持久化策略](#记忆存储与持久化策略)
11. [Hook 生命周期](#hook-生命周期)
12. [最小调用路径：Composer → TurnCoordinator → ToolExecutor](#最小调用路径composer--turncoordinator--toolexecutor)
13. [故障诊断与恢复建议](#故障诊断与恢复建议)
14. [扩展指南：新增 manifest、skill、hook、subagent 与 memory policy](#扩展指南新增-manifestskillskill-hooksubagent-与-memory-policy)
15. [结论](#结论)

## 文档目标与范围

本文面向两类读者：

1. **产品用户**：希望理解 Agent 系统如何把用户的意图拆成 prompt、模型调用、工具执行和最终答案。
2. **集成开发者**：需要知道在 `src/main/agent-runtime` 中扩展 Agent manifest、skill、hook、subagent、memory policy 或 provider 适配，以及这些能力的安全边界。

Agent 系统不是一个单纯的“聊天机器人”，而是一个被严格预算、权限冻结和审计边界的**主机任务编排器**。它的核心设计原则是：

- 所有 Agent profile、skills、tools 和 permissions 来自主进程；渲染进程不能直接扩权。
- 每个 turn 先构建可审计的 prompt plan 与 effective runtime plan，再请求 LLM。
- model 只能看到被批准的 tool definition；真正有 host side effect 的工具必须经过审批。
- 工具返回的结果会进入 loop 判定，而不是立即结束；只有满足条件才会给出 final answer。
- 任何 skill、prompt 内容都不得绕过权限检查、budget 限制或父级 access ceiling。

## 项目结构总览

```mermaid
graph TB
    subgraph "渲染端"
        COMPOSER["Composer<br/>发起请求"]
    end

    subgraph "主进程 Agent Runtime"
        MANIFEST["AgentManifestService<br/>builtin < user < project"]
        PLAN["EffectiveRuntimePlan<br/>冻结计划"]
        PROMPT["PromptPlanBuilder<br/>system prompt / token"]
        ROUTE["AgentOrchestrator / AgentTurnRunner<br/>轮次编排"]
        LOOP["AgentLoop<br/>prepare → LLM → tools"]
        HANDLER["TurnCoordinator<br/>turn handle / budget"]
        EXECUTOR["ToolExecutor / ToolCallDispatch<br/>已批准工具执行"]
        PROVIDER["ProviderAdapter / ConfiguredRuntimeProvider<br/>LLM 调用"]
        SUBAGENT["SubagentRunner<br/>子代理"]
        MEMORY["MemoryStore<br/>本地持久化记录"]
        HOOKS["HookEngine<br/>生命周期钩子"]
    end

    COMPOSER --> ROUTE
    ROUTE --> MANIFEST
    ROUTE --> PLAN
    ROUTE --> PROMPT
    ROUTE --> HANDLER
    ROUTE --> LOOP
    LOOP --> PROVIDER
    LOOP --> EXECUTOR
    EXECUTOR --> SUBAGENT
    EXECUTOR --> MEMORY
    ROUTE --> HOOKS
```

**图示来源**
- [AgentManifestService.ts:1-150](file://src/main/settings/agent-manifests/AgentManifestService.ts#L1-L150)
- [EffectiveRuntimePlan.ts:1-80](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L80)
- [PromptPlanBuilder.ts:1-80](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L80)
- [AgentLoop.ts:1-60](file://src/main/agent-runtime/agent/AgentLoop.ts#L1-L60)
- [TurnCoordinator.ts:1-80](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L80)
- [SubagentRunner.ts:1-60](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L60)
- [MemoryStore.ts:1-60](file://src/main/agent-runtime/memory/MemoryStore.ts#L1-L60)

**章节来源**
- [AgentManifestService.ts:1-150](file://src/main/settings/agent-manifests/AgentManifestService.ts#L1-L150)
- [AgentLoop.ts:1-60](file://src/main/agent-runtime/agent/AgentLoop.ts#L1-L60)

## 入口层：Agent slot 解析与公共路由

### Slot 分层：builtin < user < project

`AgentManifestService` 负责读取并合并三类 manifest：

| 层级 | 来源目录含义 | 行为 |
| --- | --- | --- |
| builtin | 应用内置 agent | 不可删除；如果解析失败会作为致命错误处理。 |
| user | 用户在运行时 agent 目录定义的 manifest | 可覆盖同名 builtin；但项目层仍可对其做更严格的 narrowing。 |
| project | 当前项目的 `agents` 目录 | 不会被自动启用，除非该项目被信任；访问上限默认不超过 workspace write。 |

解析顺序为 **builtin → user → project**，后加载的条目可以覆盖之前同 id 的定义。但安全约束始终从低向高收紧：

- project profile 的 access ceiling 会被 `clampProjectAccessCeiling` 限制为“它要覆盖的低层 profile 的上限”。
- project agent 未 trust 时只产生诊断，不会参与执行。
- reserved agent id 不能由 user/project 滥用。

因此，slot 覆盖不是简单“越晚越高”；它是“语法上覆盖，语义上可能被安全策略压缩”。

### 四个公共入口：general / debugger / analyzer / optimizer

public interface 暴露的主要 Agent role 包括：

| 公共入口 | 典型用途 | 产物性质 |
| --- | --- | --- |
| general | 通用调查或问答，可能输出报告、建议或中间证据。 | completion contract 通常允许 investigation-report，但具体行为仍由 profile、skill 和 permission 决定。 |
| debugger | 调试场景下的上下文收集、根因推理、断点分析等。 | 当合同要求 investigation-report 时，需由 preloaded skill 声明 debug mission。 |
| analyzer | 对已有结果进行分析、比较或统计推理。 | 同样受 profile skills、tool allowlist 和 policy 控制。 |
| optimizer | 性能优化相关的根因定位与建议。 | 与 analyzer 类似，只是 domain mission 不同。 |

在 `buildEffectiveRuntimePlan` 中，这三个 specialized mission 通过 `completionContract === 'investigation-report'` 和 `investigationMission` 字段注入。若 contract 要求调查报告，却缺少预载 skill 声明的 mission，则构建会失败。这是防止任意 profile 声称自己是某类专用 agent 的防线。

### 内部 Builtin Agent

内置 agent 不直接把“实现逻辑”写进 UI；它们提供：

- 基础 profile 定义与 instructions。
- preloaded skills。
- handoff 声明。
- 默认 model route（实际 model 选择仍由 Settings 提供）。
- 与 renderer composer 交互的约定面。

业务侧 extension（用户 manifest、project manifest、user-defined skills）只能在这个契约内扩展，而不能替换权限编译器的判断结果。

**章节来源**
- [AgentManifestService.ts:100-240](file://src/main/settings/agent-manifests/AgentManifestService.ts#L100-L240)
- [AgentManifestService.ts:260-640](file://src/main/settings/agent-manifests/AgentManifestService.ts#L260-L640)
- [EffectiveRuntimePlan.ts:200-340](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L340)

## 冻结计划层：EffectiveRuntimePlan 语义

`EffectiveRuntimePlan` 是在 prepareTurn 阶段一次构建的**冻结型执行计划**。它同时服务于 prompt 与 executor：

| 字段 | 作用 |
| --- | --- |
| `planId` | 每轮唯一的逻辑计划 id，用于 trace、快照和调试。 |
| `fingerprint` | 所有影响执行的输入签名；prompt build 与 tool execution 必须引用相同 fingerprint，否则视为不一致。 |
| `profileSkills` / `profileHandoffs` / `enabledProfileIds` / `profileDelegates` | 本次 prepare 时生效的 agent profile 元数据。 |
| `toolAllowlist` | 全局允许的 tool name；空表示全部允许，非空表示白名单过滤。 |
| `skillIntersection` | 多个 skill `allowedTools` 的交集再与 allowlist 取交集；为空表示没有 skill 做 narrowing。 |
| `visibleToolNames` | 本轮可见给 provider 的 tool name，用于提示和能力描述。 |
| `activatedDeferredTools` | 本次已激活的延迟工具。 |
| `policy` / `policyFingerprint` | 经过 PolicyCompiler 编译后的权限与 budget，包含 denied tools、approval floor、max turns、max tool calls 等。 |
| `routeCapability` | 当前 route 的 provider/model / toolCallingMode / vision / structured output 能力。 |
| `requestPlanFingerprint` / `promptPlanFingerprint` | 与外部 provider request plan、system prompt 一致性校验。 |
| `excludeRdcLeaseTools` / `excludeSubagent` | 特定上下文中排除 RDC lease tool 或禁用新 subagent 创建。 |
| `delegationCapsule` | 子代理任务的结构化 capsule，冻结后可跨边界传递。 |
| `contextCompactionPercent` | 取 user 策略与 policy 的最小值，避免策略扩大上下文破坏风险。 |
| `createdAt` | 构建时间，便于日志分析。 |

### 冻结语义

`buildEffectiveRuntimePlan` 的关键操作是：

1. 编译 effective policy（除非测试传入已编译对象）。
2. 拷贝 permissionConstraints 中的 readable/writable/command prefixes。
3. 根据 profile 计算 access ceiling 和 completion contract。
4. 用 `filterToolsWithinCeiling` 按 ceiling 过滤 allowlist。
5. 在需要时剥离 RDC lease tools。
6. 组合 skill intersection、visible tool names。
7. 冻结 handoffs、skills、delegate ids 等列表。
8. 计算 `policyFingerprint`、`requestPlanFingerprint`、`promptPlanFingerprint` 与最终 `fingerprint`。
9. 生成唯一 `planId`。

这意味着：**一旦 effective plan 构建完成，后续 prompt 与 tool call admission 都不能重新读一份更新的 scope 去绕过原计划。**

`activeToolNamesForPlan` 再次确认：provider request 中可见的工具名必须仍在 frozen allowlist 中。即使某个 tool schema 允许通配，executor 也会拒绝被 `excludeRdcLeaseTools` 或 `excludeSubagent` 禁止的名称。

### Plan Fingerprint 不匹配的含义

当 system prompt、provider request plan identity、attachment manifest、policy、skill set、tool visibility 等发生变化时，新的 plan fingerprint 会变化。下游组件如果仍然持有旧的 planId/fingerprint，说明该 turn 的 prompt、tool 与权限状态出现了偏移，不应继续执行。

常见处理方式是：

- 放弃旧 turn。
- 重新 prepare。
- 通知上层用户计划已变更。
- 不要继续使用旧工具的 result 去更新 new turn。

**章节来源**
- [EffectiveRuntimePlan.ts:1-80](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L80)
- [EffectiveRuntimePlan.ts:200-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L385)

## 提示层：PromptPlanBuilder 与 Token 预算

`PromptPlanBuilder` 并不构造 provider request 本身，而是组装 system prompt 及 stable prefix。

它按以下顺序注入 segment：

1. core-contract：身份协作、loop 契约、tool evidence、completion 等内置提示。
2. agent profile：profile name、description、handoff、instructions。
3. scoped instruction：按 `builtin`/`user`/`project` 来源分层注入。
4. preloaded skill：由技能目录决定是否加载并注入。
5. skill catalog：根据 `resolveSkillCatalogBudget` 决定是否加入可用技能索引，并裁剪到字符预算。
6. tool capability：在 native structured tool calling 模式下注入有效 tool list。
7. runtime facts：model route、tool calling mode、permission roots、日期时区、工作目录等。
8. runtime identity：sessionId、permission revision、RDC context lease。
9. profile loop ceilings：当前 snapshot 里 enabled profiles 的最大 turn limit。
10. approved execution offer：仅当主进程验证通过的执行 offer 存在时才注入。
11. extra segments：例如 delegation capsule 的动态片段。

### Stable vs Volatile

Prompt plan 分为 stable 和 volatile segment。stable prefix 的 hash 会用来检测缓存是否失效。volatile segment 不能出现在 stable prefix 之后，否则构建会抛出错误。这个约束保证缓存键稳定且不会被动态 session 信息打乱。

### Token Budget 结合点

Prompt plan 会估算 totalTokenEstimate。它还通过 `applyRequestPlanFacts` 把 provider layer 的 request plan 事实应用到 prompt plan 中。Tokenizer service 负责统一的 tokenizer 抽象；具体依赖 `ai.openai` 的 tokenizer 或 `gpt-tokenizer`，取决于 provider configuration。

这样，prompt cost、tokenizer、provider 三个层次之间通过 `requestPlan` 与 `effective runtime plan` 解耦，而不是让某个 provider adapter 自己决定整体 budget。

```mermaid
flowchart TD
    Start(["构建 PromptPlan"]) --> Core["注入 core-contract 与 file-tool-routing"]
    Core --> Profile["注入 Effective Agent Profile 与 scoped instructions"]
    Profile --> Skills["注入预载 Skill 与技能目录"]
    Skills --> Tools["按 toolCallingMode 注入有效工具能力"]
    Tools --> Facts["注入运行时事实、会话身份与许可快照"]
    Facts --> Offers["注入已批准 Execution Offer"]
    Offers --> Extra["追加扩展片段"]
    Extra --> Partition["划分 stable prefix 与 volatile segments"]
    Partition --> Estimate["汇总 tokenEstimate 并附加 requestPlan 事实"]
    Estimate --> End(["返回 PromptPlan"])
```

**图示来源**
- [PromptPlanBuilder.ts:80-384](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L80-L384)
- [TokenizerService.ts](file://src/main/agent-runtime/core/TokenizerService.ts)

**章节来源**
- [PromptPlanBuilder.ts:80-384](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L80-L384)
- [TokenizerService.ts](file://src/main/agent-runtime/core/TokenizerService.ts)

## 调用适配层：RequestEnvelope 与 Provider

虽然 RequestEnvelope 的具体构造由 prompt/request envelope builder 实现，但在高层上它承担以下职责：

- 绑定 effective plan、prompt plan、session 与 turn 信息。
- 携带 tool definitions 或工具调用能力信息。
- 携带 provider stream options、stream identity、mailbox deliveries、trace 标识。
- 被 `ProviderStrategy` 转换为底层 provider API 调用。
- 支持 streaming assistant response。

`ConfiguredRuntimeProvider` 是主进程 provider 注册与配置的核心之一；它与 `ProviderRegistry`、`TokenizerService` 协作，确保每次调用使用正确的 providerId、modelId、tokenizer、stream behavior 和 credential provider。

对于 agent loop 来说，重要结论是：

- Agent 不直接硬编码 OpenAI、Anthropic 或 Ollama 的调用格式；它通过 `ProviderStrategy` 和 `Model` 抽象调用。
- provider 的错误、流中断、length stop 都会被 AgentLoop 捕获并由 `ErrorRecovery` 决定是否重试、压缩上下文、切换策略或中止。

**章节来源**
- [AgentLoop.ts:200-400](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L400)
- [ConfiguredRuntimeProvider.ts](file://src/main/agent-runtime/providers/ConfiguredRuntimeProvider.ts)

## 编排核心：Agent loop 完整生命周期

### 循环拓扑

```mermaid
flowchart TD
    Enter(["进入 runTurns"]) --> Init["init：注入 pending 消息"]
    Init --> NextTurn["next_turn：准备一轮"]
    NextTurn --> LLM["调用 LLM 并流式输出"]
    LLM --> StopCheck{"stopReason 是否为 toolUse"}
    StopCheck -->|否| ContinueCheck{"beforeTerminalResponse 是否要求继续"}
    ContinueCheck -->|是| NextTurn
    ContinueCheck -->|否| Terminal["终止：返回 final answer"]
    StopCheck -->|是| ToolRound["执行 toolUse"]
    ToolRound --> ShouldEnd{"ToolExecutor 认为应结束？"}
    ShouldEnd -->|是| Terminal
    ShouldEnd -->|否| Progress["LoopProgressGuard 探测连续无进展"]
    Progress --> NoProgress{"连续重复次数 >= 3"}
    NoProgress -->|是| TerminateGuard["抛出 AGENT_NO_PROGRESS"]
    NoProgress -->|否| Guidance["第二次重复：注入 no-progress guidance"]
    Guidance --> NextTurn
    TerminateGuard --> Finish(["循环结束"])
    Terminal --> Finish
```

**图示来源**
- [AgentLoop.ts:200-624](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L624)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)

### 关键阶段定义

#### PrepareTurn 与 Run

顶层由 orchestrator / runner 负责 prepare：解析 manifest、skills、prompt plan、effective runtime plan、budget、task preparation、turn handle 等。然后交给 `AgentLoop` 或更低层的 loop 函数。

`AgentLoop` 不负责“选 agent、拼 permission、装配 turn”，它负责的是：

1. 把 pending messages 注入 context。
2. 调用 LLM。
3. 执行 toolUse。
4. 判定 termination。
5. 处理 no-progress 保护。
6. 处理 continuation。

#### PromptPlanBuilder

在 prepare 中生成 prompt plan，并把 `systemPrompt` 与 stability/metrics/diagnostics 传回。

#### RequestEnvelope 与 Provider

provider strategy 接收 model、messages、tools、options，并流式返回 assistant message。

#### Approved Tool Execution

`executeToolCalls` 是 `AgentLoop` 的工具调度入口；实际执行委托给 `ToolExecutor.execute`。ToolExecutor 的职责比“调一个函数”更重要：它必须在真实副作用执行前做授权检查、权限上下文注入、资源排队，并且可选择并发执行。

#### Continuation

`RuntimeContinuationGuard` 用于处理“模型已经给出 text-only 响应，但 runtime 仍需进一步动作”的情况。例如：

- 宿主要求补充结构化证据。
- 用户介入编辑后需重新执行。
- 某些 turn complete 申报尚未满足领域前置条件。

continuation 以 ephemeral instruction 的方式附带下一次 provider request，而不是无限循环。

#### Final Answer

当 assistant 的 `stopReason` 不是 toolUse，且 continuation guard 不再要求继续时，loop 返回 terminal response。此时上层 TurnCoordinator / Orchestrator 负责将其写回 conversation/session。

#### Error Settlement

错误分两类：

1. **Loop 正常终止**：达到 max turns、无 progress、abort。
2. **异常退出**：未被 recovery 吸收的 provider error、host error 等。

`ErrorRecovery` 处理 retry、reactive_compact、switch、abort 等策略；无法恢复的错误会作为 `error` 事件推送到 event stream，再由上层关闭 turn handle。

### LoopProgressGuard：连续循环停滞检测

`LoopProgressGuard` 检测最近一轮 assistant message + tool results + runtime revision 的语义指纹是否与上一轮一致。

关键点：

- 指纹排除 `callId`、`timestamp`、`duration` 等易变字段。
- 如果工具都是 `pollable`，guard 主动重置计数，不因为轮询重复报错。
- 第一次重复时注入指导；第三次重复时抛 `AGENT_NO_PROGRESS`。
- `runtimeRevision` 变化会重置重复计数，这使 deferred tool activation 能打破停滞。

| 连续匹配数 | action |
| --- | --- |
| 1 | continue |
| 2 | inject-guidance |
| ≥3 | terminate |

**章节来源**
- [AgentLoop.ts:200-624](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L624)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)

## 权限与工具执行：catalog、批准门控与 Handoff

### Tool Catalog Revision

有效 tool catalog 不是静态枚举：

- manifest 定义 tools。
- skills 可以额外 declare allowedTools。
- runtime 可以 activate deferred tools。
- effective runtime plan 在 prepareTurn 时合并 toolAllowlist、skillIntersection、visibleToolNames 和 activatedDeferredTools。
- provider request 的 tool definitions 从 `activeToolNamesForPlan` 过滤得到。
- tool call 执行时必须回到 TurnCoordinator 或 ToolExecutorFactory 的审批路径，不能只看 provider 是否接受了 toolCall。

`runChildTurn` 在子代理或 background subagent 中也会重新 apply policy budget、tool capacity and rdc binding fingerprint，而不是复用父 turn 的工具列表。

### Approval Gate

批准门控存在于多处：

1. **PolicyCompiler**：deny / approvalFloorByTool 决定哪些工具需要用户明确审批。
2. **TurnCoordinator**：保留 policy 维度上的 toolCalls、subagents、childDepth、wallTime。
3. **ApprovedCaptureHost / ApprovedCaptureController**：捕获 host-owned tool outputs，防止模型文本推断成功边界。
4. **DelegationBudget**：parent→child 的 budget chain 防止子代理放大父 turn 的能力。
5. **RDC / shell / investigation artifact**：关键 host-side-effect 工具需要主进程许可或租约。

批准不是凭 prompt 或 skill 声明获得；即使 skill 描述说“可以调用 A”，真正的 admit 仍由 policy + scope + turn policyBudget 判断。

### Handoff Flow

Handoff 是指定目标 profile、label 和 prompt 的转交协议。流程要点：

- Handoff 定义由 profile manifest 声明。
- 有效 handoff 会被写入 `profileHandoffs`。
- 请求发起后，TurnCoordinator 的 `pendingHandoff` 携带原始 intent。
- 在 target agent 中，通过 `applyDeclaredHandoff` 和 handoff skill compatibility 检查 target profile 是否符合 requiredSkillIds/requiredToolIds 等限制。
- 如果父级 delegation 还带有 RDC lease，target agent 也必须具备对应 capability，否则会抛出 RDC 相关错误。
- Approved handoff 的 artifacts 和 plan 会通过 approvedHandoffRecovery 链路保持可回放。

```mermaid
sequenceDiagram
    participant Parent as "父 Turn"
    participant Runner as "SubagentRunner"
    participant Profiles as "AgentManifestService"
    participant Child as "目标 Agent Turn"
    participant Coord as "TurnCoordinator"

    Parent->>Runner: 调用 subagent(target, capsule, parentAccessCeiling)
    Runner->>Profiles: 查找目标 profile
    Profiles-->>Runner: 返回 enable + compiledRoute
    Runner->>Runner: 计算 narrowerAccessCeiling
    Runner->>Child: 建立子代理 TurnHandle
    Child->>Coord: beginTurn(parentSignal, policyBudget)
    Coord-->>Child: TurnHandle(signal, abortAndJoin, registerProducer)
    Child->>Child: 运行 child loop
    Child-->>Runner: 返回 text/status/subagentId
```

**图示来源**
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [TurnCoordinator.ts:300-623](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L300-L623)

**章节来源**
- [EffectiveRuntimePlan.ts:200-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L385)
- [TurnCoordinator.ts:180-623](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L180-L623)
- [EffectiveRuntimePlan.ts:340-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L340-L385)

## 子代理与后台协调

### Subagent Runner

`SubagentRunner` 是“模型请求的子代理工具”对应的后端实体。它负责：

- 解析目标 profile。
- 校验 RDC lease delegate。
- 校验 `MODEL_ROUTE_REQUIRED`。
- 计算更严格的 parent access ceiling。
- 创建 parent→child budget state。
- 设置 task、scope、artifact、trace、RDC lease delegation。
- 通过 `ProfileTurnSender.runChildTurn` 启动子 agent turn。
- 在 detached/background 模式中使用 `startBackground`。
- 返回 `{ text, status, subagentId, sourceFailure }`。

### Background Subagent Coordination

background subagent 与普通 wait 模式共享预算和生命周期语义，但不阻塞父 turn 的直接结果。`BackgroundSubagentService` 将其作为 long-running task 跟踪，并在父 turn 结束时正确处理 cancellation、replay、evidence closure 和 tracing。

关键点：

- child depth、max children、aggregate toolCalls、aggregate wall time 由 `DEFAULT_SUBAGENT_BUDGET` 和 policy 共同限制。
- child wall time 只在 activeChildren > 0 时累计，避免 idle delay 偷走子代理执行预算。
- 子代理失败或取消都会记录原因；配置错误会使用明确错误码（如 `AGENT_PROFILE_UNAVAILABLE`、`MODEL_ROUTE_REQUIRED`）。

```mermaid
classDiagram
    class TurnCoordinator {
        +beginTurn(input) TurnHandle
        +abortAndJoin(options) void
        +registerProducer(producer) ()
        +emitEvent(event, generation) boolean
    }

    class TurnHandle {
        +signal AbortSignal
        +isAborted boolean
        +reason string?
        +isSettled boolean
        +isOrphaned boolean
        +whenSettled() Promise<void>
        +abortProducerForRecovery(id) Promise<boolean>
    }

    class SubagentRunner {
        +bindProfileTurns(profileTurns) void
        +setBackgroundStarter(starter) void
        +runSubagent(input) Promise<SubagentResult>
    }

    class BackgroundSubagentService {
        +startBackground(start) Promise<TaskExecutionRecord>
    }

    TurnHandle --> "1..*" Producer : "跟踪长任务"
    SubagentRunner --> TurnHandle : "继承 parent signal/budget"
    SubagentRunner --> BackgroundSubagentService : "可选后台任务"
```

**图示来源**
- [TurnCoordinator.ts:180-623](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L180-L623)
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [BackgroundSubagentService.ts](file://src/main/agent-runtime/orchestration/BackgroundSubagentService.ts)

**章节来源**
- [SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [TurnCoordinator.ts:180-623](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L180-L623)

## 记忆存储与持久化策略

`MemoryStore` 是一个基于文件的本地记忆 store，不是向量数据库也不是全局知识库索引。每条记录是独立 `.md` 文件：

| 特性 | 说明 |
| --- | --- |
| 类型 | `user` / `feedback` / `project` / `reference` |
| 存储形式 | YAML frontmatter + markdown body |
| slug 生成 | Unicode 感知规范化，最长截断并加短 hash |
| 并发写入 | 按物理目录队列 + 文件系统锁 |
| 原子替换 | 先写临时文件，再 rename；失败时清理临时文件 |
| 路径隔离 | 不允许 `/`、`\`、`\0`、`.`、`..`，并强制路径位于 memoryDir 之下 |
| 扫描限制 | 最多 500 个文件，单个文件大小 512KB，最大并行 8 |

### Persistence Policies

MemoryStore 目前体现为以下“显式策略”：

- 目录级互斥。
- 单文件原子写入。
- 扫描字节数限制。
- 文件名 slug 冲突解决。
- 前端显示名称与磁盘权威 slug 分离。
- 类型白名单校验。

代码中没有通用的 TTL、LRU 或自动清理策略；如果需要在大规模环境下清理历史 memory，应在上层维护独立 cleanup policy，并通过 MemoryStore 暴露的接口操作，而不是绕过它直接改文件。

### Path Safety

`resolveMemoryFilePath` 和 `assertMemoryPathContained` 共同防止 path escape。这是 memory store 最重要的安全属性之一，因为 memory content 可能被 prompt 或 skill 引用。

**章节来源**
- [MemoryStore.ts:1-260](file://src/main/agent-runtime/memory/MemoryStore.ts#L1-L260)

## Hook 生命周期

`HookEngine` 在 main-process hook 体系中与 agent runtime 配合，用于在关键事件处挂入可信脚本或插件。典型阶段包括：

- before turn 或 prompt 构建前。
- tool execution 前。
- tool 完成后。
- turn 完成。
- tool 出错。

安全重点是：

- hooks 由 main-process hook engine 信任管理，不在 renderer 或 agent prompt 中自由装载。
- hook 能力不能替代 permission review runtime 或 policy compiler。
- hook 可以读取 scope、辅助审计或扩展诊断，但不能直接 bypass tool authorization。

推荐扩展方式是把 hook 定位为“观察面与治理面”，而把“执行面”留给 TurnCoordinator 与 ToolExecutorFactory。

**章节来源**
- [HookEngine.ts](file://src/main/hooks/HookEngine.ts)

## 最小调用路径：Renderer Composer → TurnCoordinator → ToolExecutor

下图给出一条尽量靠近实际源码的最小代码级路径：

```mermaid
sequenceDiagram
    participant Renderer as "Renderer：Composer"
    participant IPC as "IPC / Session Service"
    participant Orchestrator as "AgentOrchestrator"
    participant Runner as "AgentTurnRunner"
    participant Coordinator as "TurnCoordinator"
    participant Loop as "AgentLoop"
    participant Executor as "ToolExecutor"

    Renderer->>IPC: 发送消息 / 提交 plan
    IPC->>Orchestrator: requestTurn / resolvePlan
    Orchestrator->>Runner: prepareTurn(profile, promptPlan, effectivePlan)
    Runner->>Coordinator: beginTurn(sessionKey, turnId, budget)
    Coordinator-->>Runner: TurnHandle
    Runner->>Loop: 启动 agentLoop
    Loop->>Loop: prepareTurn context / maxTurns
    Loop->>Loop: LLM 调用
    Loop->>Executor: execute(toolCall)
    Executor-->>Loop: ToolResultMessage
    Loop->>Loop: 判定终止 / 继续 / no-progress
    Loop-->>Runner: 新增消息集合
    Runner-->>Coordinator: 登记 completion / events
```

**图示来源**
- [AgentOrchestrator.ts](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts)
- [AgentTurnRunner.ts](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts)
- [TurnCoordinator.ts:1-200](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L1-L200)
- [AgentLoop.ts:200-624](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L624)

### 权限不随 Skill 或 Prompt 扩大的证明

这条路径中权限至少经过四层检查：

1. **manifest resolution**：builtin/user/project 三层 merge，且 project 会被 cap。
2. **effective runtime plan**：allowlist + ceiling + skill intersection 冻结。
3. **prompt layer**：prompt 只描述工具和能力，不授予真实 host permission。
4. **executor layer**：真正副作用执行前再次 admission 检查并注入 `RuntimePermissionContext`。

所以，即使 user project manifest 增加了一个 skill 描述“我可以帮你查文件”，也没有意义——如果没有 permission 批准，ToolExecutor 仍会拒绝。

## 故障诊断与恢复建议

### 1. 连续循环停滞：AGENTS_NO_PROGRESS 或 AgentLoop 无进展

| 维度 | 说明 |
| --- | --- |
| 触发条件 | 同一 tool round 反复出现相同的 tool、参数、语义结果与 outcome。 |
| 实现位置 | `LoopProgressGuard.observe`。 |
| 前两次行为 | 注入 `RUNTIME_NO_PROGRESS_INSTRUCTION`。 |
| 第三次行为 | 抛 `AgentLoopTerminationError('AGENT_NO_PROGRESS')`。 |
| 特殊豁免 | 全部 tool 都是 pollable 时会忽略重复。 |

**恢复建议：**

1. 检查是否陷入无效轮询。
2. 检查 tool 是否应该设为 non-pollable。
3. 检查是否需要引入更多 evidence 或分支。
4. 确认没有重复激活导致 runtime revision 不变。
5. 如为长期探索型任务，改用 background subagent 或显式 turn boundary，而不是让同一个 loop 无限重试。

### 2. 达到最大轮次：AGENT_MAX_TURNS_EXCEEDED

| 维度 | 说明 |
| --- | --- |
| 触发条件 | turn 计数超过 `config.maxTurns`，或在最后一个 text-only turn 又收到 toolUse。 |
| 主要实现 | `AgentLoop.beginTurn` 与 `runTurn`。 |
| 相关预算 | TurnCoordinator 的 policyBudget，含 maxWallTimeMs、maxToolCalls、maxSubagents、maxChildDepth。 |

**恢复建议：**

1. 提升 profile 或 policy 的 `maxTurns` / `maxToolCalls`，而不是改成无穷大。
2. 调整 prompt 使其更早收敛到 final answer。
3. 拆分任务为多轮或子代理。
4. 检查 wallTime 或 childDepth 是否在 parent 预算中提前耗尽。
5. 若模型在最后一步误请求 tool，优先检查是否应使用 completion contract / handoff。

### 3. Plan Fingerprint 不匹配

| 现象 | 含义 |
| --- | --- |
| prompt fingerprint 与有效 plan 不一致 | system prompt、stable segments、version 或 policy 已改变。 |
| requestPlan fingerprint 不一致 | 外部 provider request identity 已变化。 |
| visible tool names 变化 | skill、deferred tool 或 allowlist 在 prepare 之后被改写。 |

**恢复建议：**

1. 不要直接使用旧的 plan 执行新 turn。
2. 重新 run `buildEffectiveRuntimePlan`。
3. 重新 `promptPlanBuilder.build`。
4. 取消旧 TurnHandle；不要在 orphaned turn 上新建 session turn。
5. 如果是 RDC 绑定重刷，使用 `rebuildEffectiveRuntimePlan` 以继承冻结权限，只替换 rdc binding。

### 4. Tool 被拒绝

| 可能原因 | 典型信号 |
| --- | --- |
| tool 不在 effective runtime plan 的 allowlist 中 | tool name 过滤后不存在。 |
| tool 被 policy deny | PolicyCompiler 拒绝。 |
| tool 需要 approval gate | Approval flow 尚未完成。 |
| tool 是 RDC lease tool，但 exclude 开启 | `excludeRdcLeaseTools` 或子角色无 rdc capability。 |
| tool 是 subagent，但 `excludeSubagent` 开启 | 子代理创建被禁。 |
| parent access ceiling 更严 | child 侧 effective ceiling 低于所需工具权限。 |

**恢复建议：**

1. 检查 profile/tools/skills 是否声明了该工具。
2. 检查 policy 是否 denial 了该工具。
3. 对用户展示待审工具并等待批准。
4. 不要为绕过审批而在 skill/prompt 里隐藏工具调用。
5. 如目标是 RDC 能力，确保 delegated profile 包含对应 RDC tool 或具有 full ceiling。

**章节来源**
- [AgentLoop.ts:200-624](file://src/main/agent-runtime/agent/AgentLoop.ts#L200-L624)
- [LoopProgressGuard.ts:1-166](file://src/main/agent-runtime/agent/LoopProgressGuard.ts#L1-L166)
- [TurnCoordinator.ts:180-623](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L180-L623)
- [EffectiveRuntimePlan.ts:200-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L385)

## 扩展指南：新增 Manifest / Skill / Hook / Subagent / Memory Policy

### 新增 Agent Manifest

最佳实践：

1. 在用户或项目 agents 目录添加 `.agent.md`。
2. 指定 `id`、`name`、`description`、`instructions`、`tools`、`skills`。
3. 如需子代理，声明 `agents` 并使用 `narrowerAccessCeiling` 允许的目标。
4. 如需 handoff，声明 `handoffs`，并提供 label、prompt、surface、requiredSkillIds。
5. 如果需要更宽松或更严格的 access ceiling，在 builtin/base 之上谨慎扩展。
6. project manifest 首次加载时需要信任；保存后由 `ProjectAgentTrust` 标记信任。

注意事项：

- 不能覆盖 reserved agent id。
- user copy 才能编辑 builtin-derived profile。
- project profile 的 access ceiling 不能被提高到它覆盖的 base 之上。
- 若 completion contract 是 `investigation-report`，必须有 preloaded skill 声明对应 mission。

**章节来源**
- [AgentManifestService.ts:260-640](file://src/main/settings/agent-manifests/AgentManifestService.ts#L260-L640)
- [accessCeiling.ts](file://src/main/settings/agent-manifests/accessCeiling.ts)

### 新增 Skill

Skill 主要用于：

- 向 agent 注入领域指令。
- 声明 preloaded knowledge 与 workflow。
- 限定 `allowedTools`，形成 skill-level narrowing。
- 为 handoff 或 investigation mission 提供必要声明。

扩展时请记住：

- Skill 是能力描述，不是权限授予。
- `skillIntersection` 只会缩小有效工具集合，不会被其他层自动放宽。
- skill 可以读取 scope，但不能直接绕过 permission review。
- skill catalog 超出预算会被截断，并产生 `skills.catalog.truncated` 诊断。

### 新增 Hook

建议使用 HookEngine 的现有阶段，尤其是：

- 诊断增强。
- audit logging。
- safety monitoring。
- performance tracing。

不要：

- 用 hook 动态重写 policy。
- 用 hook 替代理 decision-maker 决定 tool execution。
- 从 renderer 直接加载 untrusted hook。

### 新增 Subagent

若要启用一个新的 subagent：

1. 在 effective profile 中声明 `agents`。
2. 目标 profile 必须有 `compiledRoute.providerId` 与 `modelId`。
3. 在 parent access ceiling 基础上，child 使用 `narrowerAccessCeiling`。
4. 如果子代理涉及 RDC lease，目标 profile 必须包含相应 RDC tool 或通过全量 ceiling。
5. 通过 `SubagentRunner.runSubagent` 或 `ProfileTurnSender.runChildTurn` 运行。
6. 后台模式可通过 `BackgroundSubagentService.startBackground`。

### 新增 Memory Policy

如果要为 memory 添加过期、容量、审计或归档策略，应当在上层 service 中定义 policy，再通过 `MemoryStore` 提供的写/删/扫接口实现：

1. 不要绕过 directory mutex。
2. 不要绕过 path containment。
3. 不要修改文件元数据之外的内容来绕过后缀与 slug 规则。
4. 如需自动化清理，应以批量和可审计方式进行，并保留审计 trail。

### 权限边界总结

| 能力 | 能做什么 | 不能做什么 |
| --- | --- | --- |
| Agent Manifest | 定义 profile、tools、skills、handoffs、mission。 | 绕过 permission review 或直接访问 host filesystem。 |
| Skill | 补充指令、knowledge 和 narrowed tool scope。 | 扩大权限 ceiling。 |
| Prompt | 告诉 agent 如何做决策、如何汇报。 | 把工具调用伪装成普通文本。 |
| Hook | 观察生命周期、辅助审计、扩展诊断。 | 跳过 tool admission。 |
| Subagent | 分担任务、降低单次 prompt 压力。 | 超过父级 access ceiling 或父级 policy budget。 |
| Memory Policy | 管理本地记忆文件读写、命名、清理。 | 突破 path containment 或目录锁定。 |

## 结论

Agent 系统的核心不是“让大语言模型尽可能自由地调用工具”，而是在多次推理中逐步收敛到一个可审计、可回放、权限冻结的任务结果。

`src/main/agent-runtime` 围绕五个稳定支点组织代码：

1. **Slot 解析层**：builtin/user/project 合并，权限从高到低收紧。
2. **Plan 冻结层**：EffectiveRuntimePlan 固定本次 turn 的所有能力和约束。
3. **Prompt 层**：PromptPlanBuilder 将 profile、skills、tools、policy 和 runtime facts 打包为稳定 prompt。
4. **Loop 层**：AgentLoop 明确区分 prepare、LLM、tool、termination、no-progress 和 continuation。
5. **Executor 层**：TurnCoordinator 与 ToolExecutor 负责真正的批准执行、budget 和副作用防护。

无论是 product 还是 engineering，建议都遵循同一原则：**凡是能通过 manifest、skill、prompt 或 subagent 描述的行为，都应经过 effective plan、policy、approval gate 和 executor 四道检查，不能只停留在文本层。**