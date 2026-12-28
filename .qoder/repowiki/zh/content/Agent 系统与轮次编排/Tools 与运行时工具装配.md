# 工具与运行时工具装配

<cite>
**本文引用的文件**
- [RuntimeToolAssembly.ts](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts)
- [AgentTurnRunner.ts](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts)
- [ToolCallAdmission.ts](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts)
- [ToolExecutorFactory.ts](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts)
- [PlanArtifactSubmission.ts](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts)
- [ApprovedCaptureController.ts](file://src/main/agent-runtime/orchestration/ApprovedCaptureController.ts)
- [EffectiveRuntimePlan.ts](file://src/main/agent-runtime/EffectiveRuntimePlan.ts)
- [toolAccess.ts](file://src/shared/constants/toolAccess.ts)
- [RdcCliInvokerService.ts](file://src/main/rdc/RdcCliInvokerService.ts)
- [RdcRecoveryClassification.ts](file://src/main/rdc/RdcRecoveryClassification.ts)
- [WorkbenchTools.ts](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts)
- [skillReferenceList](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L457-L471)
- [AiSdkStreamingProvider.ts](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts)
- [AccountStreamRetry.ts](file://src/main/agent-runtime/providers/AccountStreamRetry.ts)
- [check-agent-tool-capability.mjs](file://scripts/check-agent-tool-capability.mjs)
- [generate-rdc-tool-guides.mjs](file://scripts/generate-rdc-tool-guides.mjs)
- [workProcessCatalogContent.ts](file://src/renderer/features/transcript/workProcessCatalogContent.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目范围与边界](#项目范围与边界)
3. [核心组件与职责](#核心组件与职责)
4. [体系结构概览](#体系结构概览)
5. [工具令牌允许执行的五道门](#工具令牌允许执行的五道门)
6. [Approved tools 生命周期](#approved-tools-生命周期)
7. [Provider Streaming：流重试与失败归因](#provider-streaming流重试与失败归因)
8. [详细组件分析](#详细组件分析)
9. [Skills 目录结构与 RDC-Tool 工具引用约定](#skills-目录结构与-rdc-tool-工具引用约定)
10. [依赖关系分析](#依赖关系分析)
11. [性能与可观测性](#性能与可观测性)
12. [常见问题排查](#常见问题排查)
13. [扩展指南：如何注册新工具](#扩展指南如何注册新工具)
14. [结论](#结论)

## 引言

本文围绕“运行时工具装配”和“工具审批闸门”，解释从模型产生 `tool_call` 到用户或策略批准后，一个 tool token 如何最终转化为受控的执行结果，以及失败时为何以及如何恢复。

本项目的关键规则是：**模型不能直接决定执行哪些工具**。真正可运行的工具集合由 profile、skills、permissions、policy、deferred（含 MCP）、fingerprint 以及主进程的批准流程共同决定；渲染器侧对 tool usage 的可见性也严格受限，避免把实现细节泄露给普通观察者。

本节为概览说明，完整证据见第 7 章与第 8 章。

## 项目范围与边界

在开始深入代码之前，必须先区分四类“工具来源”。它们虽然都会出现在智能体运行链路中，但入口、契约和信任边界不同：

| 类别 | 典型位置 | 作用 | 是否通过工具审批闸门 | 说明 |
|---|---|---|---:|---|
| Catalog tool | `BUILTIN_AGENT_TOOL_IDS` / workbench catalog / RDC-Tool CLI catalog | 声明可用工具、能力描述、权限等级、MCP 名称空间 | 是 | Catalog 定义“能看见什么”和“可能调用什么”，不是权限本身。 |
| RDC-Tool CLI | RDC Python 子进程（`version`、`tools`、`call` 等） | 提供 RenderDoc 原生操作清单并执行具体命令 | 间接是 | CLI 目录先被加载、校验指纹、验证工具定义，再通过主进程的 RDC 会话与 replay 控制执行。 |
| MCP tool | `mcp__*` 延迟激活工具 | 暴露外部 MCP server 的 tool | 是，且延迟激活 | MCP 工具默认不可用，必须先使用 `tool_search` 显式发现并激活。 |
| Custom skill method | Skill manifest 中的方法 | 将业务逻辑封装为 Agent tool | 是 | Skill 可以扩大 discovery 行为，但不能绕过 runtime allowlist、policy 和参数校验。 |

`scripts/check-agent-tool-capability.mjs` 检查了 agent route preflight、session model gate 必须走共享的工具能力门禁，并且 catalog audit、picker 及 preflight 契约都保持一致。这体现了设计原则：**不要把工具注册散落到 agent prompt 文本中**。

```mermaid
flowchart TD
    A["模型生成 tool_call"] --> B{"工具名属于运行时装配集合？"}
    B -- "否" --> D["拒绝：不在 allowlist、未激活或被 policy/skill 排除"]
    B -- "是" --> C["进入 ToolExecutorFactory 审批闸门<br/>参数校验 → 权限审查 → 实际执行"]
    C --> E{"是否需要人类或计划审批？"}
    E -- "plan_review" --> F["写入 plan_artifact 并暂停等待用户审批"]
    E -- "user_input" --> G["发起用户交互请求"]
    E -- "普通工具" --> H["执行工具效果"]
    H --> I{"RDC 回放租约是否可疑？"}
    I -- "是" --> J["尝试自动恢复后附加诊断"]
    I -- "否" --> K["返回工具结果"]
```

**图表来源**
- [ToolCallAdmission.ts:50-138](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L50-L138)
- [ToolExecutorFactory.ts:134-247](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L134-L247)

**本节引用来源**
- [check-agent-tool-capability.mjs:7-109](file://scripts/check-agent-tool-capability.mjs#L7-L109)

## 核心组件与职责

| 组件 | 所在文件 | 主要责任 |
|---|---|---|
| `RuntimeToolAssembly` | `RuntimeToolAssembly.ts` | 组装 turn 的可运行工具集、计算签名、判断允许列表、合并 primitive/tools/knowledge/investigation/MCP/skills 等。 |
| `AgentTurnRunner` | `AgentTurnRunner.ts` | 管理 one-turn 生命周期、绑定 `ToolExecutor`、维护 fingerprint、提示词上下文、完成回调中的 approvedPlan。 |
| `ToolExecutorFactory` | `ToolExecutorFactory.ts` | 创建 `ToolExecutor`，协调 admission、预算、参数校验、捕获访问、特殊交互（ask user / plan review）、RDC 恢复。 |
| `ToolCallAdmission` | `ToolCallAdmission.ts` | 提供运行时 allowlist、skill intersection、policy denied、deferred activation、参数校验等前置门槛。 |
| `PlanArtifactSubmission` | `PlanArtifactSubmission.ts` | 执行 `plan_artifact`：读提交、冻结任务需求、冻结调查 capture scope，交给主进程计划审批桥。 |
| `ApprovedCaptureController` | `ApprovedCaptureController.ts` | 负责已批准 capture 的生命周期：基线、选择、quarantine、恢复、设备状态。 |
| `EffectiveRuntimePlan` | `EffectiveRuntimePlan.ts` | 构建一次性生效的计划：fingerprint、allowlist、visible tools、skillIntersection、policy fingerprint、prompt plan fingerprint 等。 |
| `RdcCliInvokerService` | `RdcCliInvokerService.ts` | RDC-Tool CLI 的统一入口：版本/目录校验、catalog identity、失败返回、流式 call。 |
| `AiSdkStreamingProvider` | `AiSdkStreamingProvider.ts` | 基于 AI SDK 的 streamText 流式协议，统一归因超时与取消异常。 |
| `streamWithUnauthorizedRefresh` | `AccountStreamRetry.ts` | 按账号维度的一次额外刷新重试，仅当尚未产出内容前遇到 401 才重试。 |
| `toolAccess.ts` | `toolAccess.ts` | 内置工具的访问分级和 ceiling 过滤。 |

**本节引用来源**
- [RuntimeToolAssembly.ts:30-130](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L30-L130)
- [AgentTurnRunner.ts:24-144](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L24-L144)
- [ToolExecutorFactory.ts:41-247](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L41-L247)
- [ToolCallAdmission.ts:22-179](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L22-L179)
- [PlanArtifactSubmission.ts:21-141](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L21-L141)
- [ApprovedCaptureController.ts:33-184](file://src/main/agent-runtime/orchestration/ApprovedCaptureController.ts#L33-L184)
- [EffectiveRuntimePlan.ts:118-255](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L118-L255)
- [RdcCliInvokerService.ts:53-360](file://src/main/rdc/RdcCliInvokerService.ts#L53-L360)
- [AiSdkStreamingProvider.ts:48-92](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts#L48-L92)
- [AccountStreamRetry.ts:27-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L27-L71)
- [toolAccess.ts:12-104](file://src/shared/constants/toolAccess.ts#L12-L104)

## 体系结构概览

下面这个图表达一次 agent turn 的工具流转。其中“主进程批准”不仅指 plan approval，还包括：turn.before-start hook 批准、turn budget/policy 批准、capture 基线签署、以及 replay 的 quarantine/rebuild 决策。

```mermaid
sequenceDiagram
    participant Provider as "模型提供方"
    participant Runner as "AgentTurnRunner"
    participant Executor as "ToolExecutorFactory"
    participant Admission as "ToolCallAdmission"
    participant Assembly as "RuntimeToolAssembly"
    participant Plan as "PlanArtifactSubmission"
    participant Capture as "ApprovedCaptureController"
    participant Rdc as "RdcCliInvokerService"

    Provider->>Runner: 调用 provider 并收到 tool_calls
    Runner->>Executor: createToolExecutor(agentId, toolAllowlist, runtimeContext)
    Executor->>Assembly: resolveRuntimeTools(frozen allowlist + skills)
    loop 每个 tool_call
        Executor->>Admission: admitToolCall()
        Admission-->>Executor: 准入通过或拒绝
        alt plan_review
            Executor->>Plan: executePlanArtifact(submission)
            Plan-->>Runner: toolResult(等待用户审批)
            Runner-->>Provider: plan_artifact 结果
        else user_input
            Executor-->>Provider: 用户输入交互
        else 正常工具
            Executor->>Capture: 检查 capture 状态
            opt RDC 工具
                Executor->>Rdc: executeCLI(call/command)
                Rdc-->>Executor: operation result
            end
            Executor-->>Runner: tool result
        end
    end
```

**图表来源**
- [AgentTurnRunner.ts:270-421](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L270-L421)
- [ToolExecutorFactory.ts:147-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L147-L321)
- [ToolCallAdmission.ts:57-138](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L57-L138)
- [PlanArtifactSubmission.ts:53-141](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L53-L141)
- [RdcCliInvokerService.ts:306-360](file://src/main/rdc/RdcCliInvokerService.ts#L306-L360)

**本节引用来源**
- [AgentTurnRunner.ts:240-421](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L240-L421)
- [ToolExecutorFactory.ts:134-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L134-L321)

## 工具令牌允许执行的五道门

一个 tool token 要被执行，通常要经过以下顺序检查：

1. **运行时 allowlist**  
   `RuntimeToolAssembly.isAllowedForRuntime` 基于 `isToolAllowedByFrozenAllowlist`、agent role、工具规范化名和 RDC lease tool 白名单判断。wildcard、前缀匹配和 canonical token expansion 均在此处理。

2. **运行时装配表**  
   `admitToolCall` 会检查该名称是否在当前 turn 的 `tools` Map 中。只有被 `getPrimitiveTools`、task/runtime 工具、knowledge、investigation、workbench、subagent 等组合进来的工具才存在。

3. **Skill allowed-tools 交集**  
   如果本次 run 构建了 `activeSkillAllowlist`，工具还必须落在技能声明的非空交集中。这是“只收窄不扩展”的关键限制。

4. **策略拒绝**  
   编译后的 policy 可以显式把某个工具加入 `deniedTools`。

5. **延迟工具激活**  
   MCP tool 以 `mcp__*` 命名，默认处于 deferred 状态；除非已被 plan 固定激活或在本 turn 中通过 `tool_search` 激活，否则返回 `TOOL_NOT_ACTIVATED`。

此外还有参数校验、预算限额、capture 可用性、权限审查、以及特定交互路径；这些属于“准入通过后”的执行阶段门。

```mermaid
flowchart TD
    Start["进入 ToolExecutor.execute"] --> Admit["admitToolCall"]
    Admit --> Allowlist{"运行时 allowlist 允许？"}
    Allowlist -- "否" --> Denied["策略/平台拒绝"]
    Allowlist -- "是" --> Exists{"工具存在于装配表？"}
    Exists -- "否" --> Unknown["未知或未装配工具"]
    Exists -- "是" --> Skill{"Skill allowed-tools 包含？"}
    Skill -- "否" --> SkillDenied["超出 active skill 声明"]
    Skill -- "是" --> Policy{"policy deniedTools？"}
    Policy -- "是" --> PolicyDenied["明确拒绝该工具"]
    Policy -- "否" --> Deferred{"是延迟工具？"}
    Deferred -- "是" --> NotActivated["需先使用 tool_search 激活"]
    Deferred -- "否" --> Budget["分配调度预算"]
    Budget --> Args["参数 schema 校验"]
    Args --> Capture["capture live/quarantined 检查"]
    Capture --> Execute["调用工具效果"]
```

**图表来源**
- [ToolCallAdmission.ts:57-179](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L57-L179)
- [ToolExecutorFactory.ts:183-247](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L183-L247)

**本节引用来源**
- [ToolCallAdmission.ts:57-179](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L57-L179)
- [RuntimeToolAssembly.ts:36-65](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L36-L65)

## Approved tools 生命周期

### 完整生命周期

Approved tools 不是一个永久启用开关，而是一个按 turn 冻结并在执行路径上持续校验的序列：

| 阶段 | 行为 | 可能拒绝的位置 |
|---|---|---|
| 候选 tool | 模型在响应中包含 `tool_call` | LLM 路由、provider capability、model picker gate |
| 权限/范围检查 | runtime allowlist + skill intersection + policy | `ToolCallAdmission` |
| 参数校验 | JSON 类型与工具定义的 parameter schema | `validateToolArguments` |
| 人类或策略审批 | `plan_review` 或 `user_input` | `PlanArtifactSubmission`、hook engine、plan review bridge |
| 实际执行 | shell、knowledge、investigation、MCP、RDC CLI | `ToolExecutorFactory.executeToolEffect` |
| 结果写入 conversation artifact | 成功/错误结果作为 message，plan 写入 plan artifact 存储 | `ToolResultArtifactizer`、session plan artifact writer |

特别注意：`plan_artifact` 的 executor 返回“必须在对话计划审查桥中执行”的错误，并由 `executePlanArtifact` 接管真正流程。这意味着渲染器不能自行决定执行 plan 提交。

```mermaid
stateDiagram-v2
    [*] --> 候选工具
    候选工具 --> 许可检查 : "allowlist + skill + policy"
    许可检查 --> 拒绝 : "不在 allowlist / 被策略拒绝"
    许可检查 --> 参数校验 : "准入通过"
    参数校验 --> 拒绝 : "schema 不合法"
    参数校验 --> 人类审批 : "plan_review / user_input"
    人类审批 --> 等待批准 : "plan_artifact 已写入计划"
    等待批准 --> 已批准 : "主进程批准"
    等待批准 --> 拒绝 : "计划变更 / 未完成 Task"
    已批准 --> 实际执行
    实际执行 --> 已完成 : "成功"
    实际执行 --> 异常恢复 : "capture 隔离或 RDC 问题"
    异常恢复 --> 已完成 : "恢复后可继续"
    拒绝 --> [*]
    已完成 --> [*]
```

**图表来源**
- [ToolExecutorFactory.ts:183-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L183-L321)
- [PlanArtifactSubmission.ts:53-217](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L53-L217)
- [ApprovedCaptureController.ts:143-222](file://src/main/agent-runtime/orchestration/ApprovedCaptureController.ts#L143-L222)

**本节引用来源**
- [ToolExecutorFactory.ts:147-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L147-L321)
- [PlanArtifactSubmission.ts:21-217](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L21-L217)

## Provider Streaming：流重试与失败归因

AI SDK 提供的流式调用拥有自己的 HTTP 传输层，其取消语义与普通网络错误不同。因此 `AiSdkStreamingProvider` 没有直接把原始异常交给上层重试逻辑，而是通过内部函数 `sdkStreamFailure` 先把异常归因为三种原因之一：

| `signal` 状态 | 判定条件 | 归因结果 | 含义 |
|---|---|---|---|
| 携带 `ProviderTimeoutError` | `signal.reason instanceof ProviderTimeoutError` | `{ error: signal.reason, reason: 'error' }` | watchdog 主动触发超时，不应视为中断 |
| 已取消 | `signal.aborted === true` | `{ reason: 'aborted' }` | 请求被上层主动取消 |
| SDK 自身报 Abort | 非超时信号且 `error.name === 'AbortError'` | `{ reason: 'aborted' }` | SDK 以 AbortError 上报中断 |
| 其它 | 以上都不满足 | `{ reason: 'error' }` | 普通网络或协议异常 |

这种区分至关重要：流监控器根据 `reason` 决定后续动作——`aborted` 代表“这条记录已经完成（被取消），无需重试”，而 `error` 才进入普通失败分支，交由更高层的按账号粒度重试策略决定是否重新拉取。同时 `streamText({ maxRetries: 0 })` 显式关闭 AI SDK 自带的本地重试，让整体重试决策权集中在框架层。

`AccountStreamRetry.streamWithUnauthorizedRefresh` 是基于上述失败信息的按账号重试策略的典型消费者：它接收一个 `createAttempt` 工厂和 `refresh` 凭证刷新函数，最多构造两条下游流。其行为要点如下：

- 第一条流的 `start` 事件只会转发一次，防止重复出现上游 start。
- 若尚未产出任何非 start/done/error 的内容，且遇到 401 类错误，则跳过该事件而不是立刻短路。
- 一旦已经向前推送过内容（`hasStreamContent`），就不再认为这次失败可以用 refresh 解决，直接向下报错。
- `attempt === 0` 期间捕获到的 401 才会调用 `refresh()` 并 continue 第二次循环；刷新失败会把错误推入下游。
- 第二次失败不会继续重试，直接结束。

```mermaid
flowchart TD
    Create["createAttempt()"] --> StartEvent["收到 start 事件"]
    StartEvent --> Loop["逐条读取 upstream event"]
    Loop --> CheckErr{"event.type === error<br/>且 attempt === 0<br/>且 hasStreamContent === false<br/>且 isUnauthorized(error)？"}
    CheckErr -- "是" --> Next["continue，等待下次 or 抛错"]
    CheckErr -- "否" --> Push["downstream.push(event)"]
    Push --> More{"更多数据？"}
    More -- "是" --> Loop
    More -- "否" --> Done{"downstream 已完成？"}
    Done -- "否" --> Complete["complete(await upstream.result())"]
    Complete --> AttemptCheck{"attempt === 0 && !hasStreamContent<br/>&& catch 到 isUnauthorized(error)？"}
    AttemptCheck -- "是" --> Refresh["await input.refresh()<br/>→ continue"]
    AttemptCheck -- "否" --> DownError["downstream.error(error)"]
    Refresh --> Done
    DownError --> End["结束"]
```

**图表来源**
- [AccountStreamRetry.ts:36-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L36-L71)

这两个模块的配合关系如下图所示：`AiSdkStreamingProvider` 负责把“谁取消了请求、什么是超时、什么是真实异常”讲清楚；`streamWithUnauthorizedRefresh` 在此基础上只对 401 在未产出内容前做一次凭据刷新重试。

```mermaid
graph LR
    Stream["AiSdkStreamingProvider.stream"] --> Driver["startProviderStream(request,<br/>failure = sdkStreamFailure)"]
    Driver --> Retry["streamWithUnauthorizedRefresh"]
    Retry --> Account{"isUnauthorized ?"}
    Account -- "是且无内容" --> Refresh["input.refresh()"]
    Refresh --> Recreate["createAttempt()"]
    Account -- "否或已有内容" --> Error["downstream.error(error)"]
    Recreate --> Retry
    Driver --> Consume["consumeFullStream"]
```

**图表来源**
- [AiSdkStreamingProvider.ts:48-92](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts#L48-L92)
- [AccountStreamRetry.ts:27-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L27-L71)

**本节引用来源**
- [AiSdkStreamingProvider.ts:1-92](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts#L1-L92)
- [AccountStreamRetry.ts:1-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L1-L71)

## 详细组件分析

### `RuntimeToolAssembly`：运行时工具装配器

`RuntimeToolAssembly` 是“工具宇宙”的中心。它不负责具体业务逻辑，而是决定 turn 期间有哪些工具可以被找到：

- 基础 primitives：如 read_file、glob、grep、shell、runtime_context 等。
- task 运行时工具：`task_get`、`task_update`、`task_create`、`task_stop`、`subagent` 相关。
- workbench 工具：`ask_user`、`memory_*`、`plan_artifact`、`output_register`、`skills_catalog`、`skill_read`、`mcp_catalog`。
- knowledge 工具：browse、search、read、compile、candidate_create。
- investigation 工具：read、write、list 等。
- subagent/background 工具：由外部依赖注入。

关键方法：

- `createToolSignature`：对 tool name 排序并拼接，用于签名比较。
- `matchesToolAllowlist`：支持 exact match、`*.prefix.*`、`prefix.*` wildcard。
- `isAllowedForRuntime`：基于 frozen allowlist 与 agent role 放行。
- `resolveRuntimeTools`：组装最终的 tool map 和 active tool definitions。

`toolSearch` 的行为尤其重要：它不应把整个配置目录全部暴露给模型，而应过滤来自 allowlist 和 runtime policy 的工具。脚本审计专门断言该闭包对 availableTools 做 filter，体现“catalog/tool 注册优于 prompt 指令”的原则。

**本节引用来源**
- [RuntimeToolAssembly.ts:24-130](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L24-L130)
- [check-agent-tool-capability.mjs:21-109](file://scripts/check-agent-tool-capability.mjs#L21-L109)

### `ToolExecutorFactory` 与 `AgentTurnRunner`

`AgentTurnRunner` 负责“one turn 的大循环”，`ToolExecutorFactory` 负责“单个 tool_call 的中继器”。两者职责清晰分离：

- `AgentTurnRunner.runAgentTurn` 把 turn 拆成 begin → setup → subscribe → prompt → finalize。
- setup 阶段构造 turn slot、事件 sink、runnable tools、approved capture、executor，并设置 terminal callback，其中最后一个参数就是 `turnHandle.approvedPlan`。
- `ToolExecutorFactory.createToolExecutor` 返回统一的 `ToolExecutor` 接口：`execute`、`shouldEndTurnAfterToolResult`、`isConcurrencySafe`、`reserveDispatchBudget`。
- `ToolExecutorFactory.executeToolCall` 统一编排 admission、budget、validation、capture access、special interactions、effect execution 和 recovery。

特别值得注意的两个分支：

| 分支 | 行为 |
|---|---|
| `interaction === 'plan-review'` | 转为 `plan_artifact` 提交并等待主进程批准；成功后 `shouldEndTurnAfterToolResult` 才会认为本轮结束。 |
| capture 健康但随后变为 quarantined | 不直接把错误交给模型，而是尝试运行时恢复并把恢复诊断追加到原结果中。 |

```mermaid
flowchart TD
    Entry["tool_call 进入 execute"] --> Scope["createExecutorScope"]
    Scope --> Admit["admitToolCall<br/>allowlist + skill + policy + deferred"]
    Admit --> Budget["reserveCallBudget"]
    Budget --> Validate["validateToolArguments"]
    Validate --> Capture["captureAccessDenial"]
    Capture --> Interaction{"特殊交互？"}
    Interaction -- "plan_review" --> Plan["executePlanArtifactTool"]
    Interaction -- "user_input" --> AskUser["executeAskUserTool"]
    Interaction -- "普通" --> Effect["executeToolEffect"]
    Effect --> Quarantine{"capture 变 quarantined？"}
    Quarantine -- "是" --> Recovery["recoverQuarantinedCapture 附加诊断"]
    Quarantine -- "否" --> Result["返回 toolResult"]
```

**图表来源**
- [AgentTurnRunner.ts:240-421](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L240-L421)
- [ToolExecutorFactory.ts:183-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L183-L321)

**本节引用来源**
- [AgentTurnRunner.ts:240-421](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L240-L421)
- [ToolExecutorFactory.ts:147-321](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L147-L321)

### `PlanArtifactSubmission`：计划提交流水线

`executePlanArtifact` 的设计非常谨慎：

1. 读取 title、summary、content、handoff options、sessionId、turnId。
2. 确认当前 planning turn 仍活跃，且所有 direct tasks 已结算。
3. 冻结 required tasks 与 proposed task revisions。
4. 针对 investigation-report 合约，冻结 investigation mission 和 capture scope。
5. 调用审批界面服务并提交 live plan。
6. 任何错误都转换为 tool error result，而不是向上抛错中断 turn。

```mermaid
flowchart TD
    Read["解析 plan_artifact 参数"] --> TurnCheck["检查 planning turn 是否为当前 active turn"]
    TurnCheck --> Tasks["冻结 requiredTaskIds 与 taskRevisions"]
    Tasks --> Investigation{"是否调查计划？"}
    Investigation -- "否" --> Submit["提交到 plan review service"]
    Investigation -- "是" --> FreezeCapture["冻结 capture inputId/device/sha"]
    FreezeCapture --> Submit
    Submit --> Result["返回工具结果"]
    TurnCheck -->|非法| Error["返回工具错误"]
    Tasks -->|非法| Error
```

**图表来源**
- [PlanArtifactSubmission.ts:53-217](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L53-L217)

**本节引用来源**
- [PlanArtifactSubmission.ts:21-217](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L21-L217)

### `ApprovedCaptureController`：已批准 capture 控制器

该控制器保护的是“用户已经批准的 replay 与 capture”这条证据链。其关键状态包括：

- original：用户原始 position。
- baseline：上次记录的 receipt。
- lastVerified：上一次由 host verified 的 lifecycle point。
- pendingRecovery：是否正在沿用上一条 turn 的 pending 恢复链。

若 pending record 存在且不匹配当前 plan，或在 quarantined context 下无法恢复，就会抛出错误阻止继续执行。对于 capture select，还要校验 target 是否在 approved plan 内，并再次验证 destination。

**本节引用来源**
- [ApprovedCaptureController.ts:33-222](file://src/main/agent-runtime/orchestration/ApprovedCaptureController.ts#L33-L222)

### `EffectiveRuntimePlan`、`toolAccess` 与 fingerprint

`EffectiveRuntimePlan` 是把 profile、skill、permission、policy、prompt plan、MCP descriptors 打包成一个“frozen snapshot”的地方。它最重要的输出之一是 `fingerprint`，并被记录在 turn 开头、completion receipt 和多个子系统里。

关键字段包括：

| 字段 | 含义 |
|---|---|
| `fingerprint` | turn 级运行计划稳定哈希 |
| `toolAllowlist` | 经 accessCeiling 过滤后的 allowlist |
| `skillIntersection` | 非空 skills 的 allowed-tools 交集 |
| `visibleToolNames` | 注入到 provider 请求中的 visible tools |
| `activatedDeferredTools` | 已激活的 MCP / deferred 工具 |
| `policyFingerprint` | policy 的稳定哈希 |
| `promptPlanFingerprint` | prompt plan 的系统提示哈希 |
| `excludeRdcLeaseTools` | 子计划/离线场景剥离 rdc lease 工具 |
| `rdcBindingFingerprint` | RDC binding 指纹 |

`toolAccess.ts` 把工具分为 observe、record、mutate、execute 四级，并配合 ceiling（read-only、workspace-write、full）做静态过滤。未知的、MCP 和 wildcard 工具默认视为 execute，体现 fail-closed 倾向。

**本节引用来源**
- [EffectiveRuntimePlan.ts:118-255](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L118-L255)
- [EffectiveRuntimePlan.ts:257-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L257-L385)
- [toolAccess.ts:12-104](file://src/shared/constants/toolAccess.ts#L12-L104)
- [AgentTurnRunner.ts:416-451](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L416-L451)
- [AgentTurnRunner.ts:573-620](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L573-L620)

## Skills 目录结构与 RDC-Tool 工具引用约定

### 三层职责边界

仓库中 Skill、工具目录和运行时工具装配是三个相互独立的概念：

| 层级 | 内容 | 由谁消费 |
|---|---|---|
| Skill 元数据（`SKILL.md` front-matter） | `name`、`description`、`audience`、`investigation-mission`、`allowedTools` 等 | `skillsCatalog` / `skill_read` 载入，作为“能力说明书” |
| Skill 正文 | 面向模型的人类可读步骤、约束、示例 | prompt 中按需引入的方法引用（`$skill-name`） |
| Tool 引用资料（`references/tools.md`） | 由 `generate-rdc-tool-guides.mjs` 生成的 RDC-Tool 操作参考 | `skill_read` 安全读取，仅供知识，不授予权限 |

这一分层保证“知识 ≠ 权限”。`skill_read` 只能读取 skill 目录下 `references/` 内的文件，禁止绝对路径、上层遍历和符号链接解析；它不会改变已冻结的工具授权边界，也不能提供编辑访问。

### 当前 Skill 目录布局与 RDC-Tool 工具来源

当前资源目录中同时存在两类 skill 组织方式：以 `SKILL.md` 为主的知识手册，以及配套 `references/tools.md` 中的自动生成 RDC-Tool 参考。RDC-Tool 相关 skill 的具体分布如下：

| Skill 目录 | 知识入口 | 工具参考来源 | 约定 |
|---|---|---|---|
| `analyzer-rdc-tools/` | `SKILL.md` | `references/tools.md`（由 generate-rdc-tool-guides 生成） | Analyzer 规划前先核对 `$rdc-tool-shell`，再读取 `references/tools.md` 相关条目 |
| `debugger-rdc-tools/` | `SKILL.md` | `references/tools.md`（由 generate-rdc-tool-guides 生成） | Debugger 定位故障时挑选 RDC 操作，现场观察委派给 Executor |
| `optimizer-rdc-tools/` | `SKILL.md` | `references/tools.md`（由 generate-rdc-tool-guides 生成） | Optimizer 同样遵循“引用参考但不获权”约定 |

所有 `references/tools.md` 都以 `<!-- Generated by scripts/generate-rdc-tool-guides.mjs. Do not edit by hand. -->` 开头，并随 catalog fingerprint 一起报告当前操作的快照版本。因此新增或变更 RDC-Tool 行为时，不应手工修改 `references/tools.md`，而应更新对应的 catalog/manifest，再重新生成。

### knowledge-retrieval 的来源重命名

`resources/agent-runtime/skills/knowledge-retrieval/SKILL.md` 描述了 Knowledge 检索技能的搜索—读取—汇总流程，其 `name` 为 `knowledge-retrieval`，对应知识库 lane 上的 `knowledge_search`、`knowledge_read`、`knowledge_compile` 等能力的用户面约定。该 skill 由原先的 `knowledge-scout` 角色重命名为 `knowledge-retrieval`，因此旧名称不能再被视为公开 skill id；任何仍指向 `knowledge-scout` 的 prompt、profile、skill 清单或测试都需要一并迁移。

### skill_reference_list 与 references 安全读取

`WorkbenchTools.ts` 中的 `skillReadTool` 在读取 `references/...` 时使用 `skillReferenceList` 做白名单校验。路径首段必须是 `references`，不允许 `/` 以外的相对路径组合、符号链接和跨 skill 解析；违规时会返回 `references/` 根目录中可用的文件列表，帮助模型收敛查询而非暴力枚举。这一设计与上文“知识 ≠ 权限”一致：即使模型知道 `references/tools.md` 的存在，也不足以跳过 catalog、allowlist 与 plan 审批。

```mermaid
flowchart LR
    A["skill_read(skill_id, path)"] --> B["校验 path 以 references/ 开头"]
    B --> C{"path 仅含 relative tokens？"}
    C -- "否" --> E["返回 references/ 可用文件列表"]
    C -- "是" --> F["按 Skill 根下的 references/ 拼接读取"]
    F --> G["以只读方式返回内容 + SHA-256"]
    G --> H["不得改变冻结工具权限"]
```

**图表来源**
- [WorkbenchTools.ts:355-393](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L355-393)
- [WorkbenchTools.ts:457-471](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L457-L471)

**本节引用来源**
- [WorkbenchTools.ts:346-471](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L346-L471)
- [generate-rdc-tool-guides.mjs:205-230](file://scripts/generate-rdc-tool-guides.mjs#L205-L230)
- [SKILL.md](file://resources/agent-runtime/skills/analyzer-rdc-tools/SKILL.md#L1-L24)
- [SKILL.md](file://resources/agent-runtime/skills/debugger-rdc-tools/SKILL.md#L1-L29)
- [SKILL.md](file://resources/agent-runtime/skills/knowledge-retrieval/SKILL.md#L1-L17)

## 依赖关系分析

下图展示核心模块之间的依赖方向。注意依赖主要是自上而下：orchestration → permission/capability/catalogs → rdc → shared constants，同时 provider streaming 位于 orchestration 之外，只提供流式协议适配与重试包装。

```mermaid
graph TB
    Runner["AgentTurnRunner"] --> Executor["ToolExecutorFactory"]
    Executor --> Admission["ToolCallAdmission"]
    Executor --> Assembly["RuntimeToolAssembly"]
    Executor --> Plan["PlanArtifactSubmission"]
    Runner --> Plan
    Executor --> Capture["ApprovedCaptureController"]
    Assembly --> Policy["Policy compiler & effective plan"]
    Runner --> EffectivePlan["EffectiveRuntimePlan"]
    Runner --> Rdc["RdcCliInvokerService"]
    Executor --> Rdc
    Provider["AiSdkStreamingProvider"] --> InternalDriver["startProviderStream"]
    InternalDriver --> Retry["streamWithUnauthorizedRefresh"]
    Retry --> Refresh["凭据 refresh()"]
    Policy --> ToolAccess["toolAccess.ts"]
```

**图表来源**
- [AgentTurnRunner.ts:64-144](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L64-L144)
- [ToolExecutorFactory.ts:41-147](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L41-L147)
- [RuntimeToolAssembly.ts:30-130](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L30-L130)
- [AiSdkStreamingProvider.ts:74-92](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts#L74-L92)
- [AccountStreamRetry.ts:36-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L36-L71)

**本节引用来源**
- [AgentTurnRunner.ts:64-144](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L64-L144)
- [ToolExecutorFactory.ts:41-247](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L41-L247)

## 性能与可观测性

### 性能特性

- 工具装配发生在 setup 阶段，不是每次 tool_call 重新构建整个仓库目录。
- RuntimeToolAssembly 使用 Map 缓存 normalized tool name，单次查找为 O(1)。
- Deferred tools 通过 `activateDeferredTools` 做 COW revision，只刷新后续轮次读取的 activeTools。
- MCP / RDC-Tool CLI 的 catalog 会按 settings 深度克隆后的 key 缓存。
- `RdcCliInvokerService.getRuntimeSummary` 使用 try/catch 快速降级 unavailableReason，而不让 UI 崩溃。

### 可观测性与渲染器可见性

渲染器不会直接看到底层 tool 内部数据；它看到的是经过 content presenter 处理的摘要。例如：

- memory 工具显示 subject、scope 和预览行。
- MCP 工具显示 server 和目标工具名，但不必暴露 MCP request/response 内部。
- tool_search 只显示“找到几个工具”和相关可读名称。
- runtime_context 显示“replayReady / requiresRecovery / noCapture”等人类可读状态，而非会话身份 payload。

```mermaid
flowchart TD
    Tool["tool result"] --> Presenter["workProcessCatalogContent presenter"]
    Presenter --> Renderer["渲染器 transcript/UI"]
    note1["隐藏：原始二进制、内部 path、identity payload、调试栈"]
    note1 -.-> Presenter
    Renderer --> Human["人可理解预览"]
```

**图表来源**
- [workProcessCatalogContent.ts:17-113](file://src/renderer/features/transcript/workProcessCatalogContent.ts#L17-L113)

**本节引用来源**
- [ToolExecutorFactory.ts:101-140](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L101-L140)
- [RdcCliInvokerService.ts:132-194](file://src/main/rdc/RdcCliInvokerService.ts#L132-L194)
- [workProcessCatalogContent.ts:17-160](file://src/renderer/features/transcript/workProcessCatalogContent.ts#L17-L160)

## 常见问题排查

| 现象 | 可能原因 | 对应逻辑位置 | 建议处理 |
|---|---|---|---|
| “工具不在 catalog” | 工具未加入 `BUILTIN_AGENT_TOOL_IDS`，未由 primitive/workbench/knowledge/investigation 装配，或被 `excludeSubagent` 过滤 | `RuntimeToolAssembly.resolveRuntimeTools` | 注册到 catalog/skill/manifest，而不是修改 agent prompt。 |
| “缺少 tool capability” | model 不支持 tool calling，或 agent 模型 eligibility gate 未通过 | `check-agent-tool-capability.mjs` 所审计的 gate/preflight | 改用支持 tool-calling 的 agent 模型。 |
| “approval denied” | tool 被 policy denied、skill allowed-tools 不包含、deferred 未激活、capture 未认证 | `ToolCallAdmission.admitToolCall` | 修正 policy/yaml、skill 声明、先 tool_search 激活 MCP。 |
| “RDC CLI 不存在或版本不一致” | command 未启用、找不到 Python/entry、binding 跨安装 | `RdcCliInvokerService.getAvailabilityFailure` / `loadCatalog` | 检查 Settings 中 RDC CLI 路径、版本与绑定安装的一致性。 |
| “fingerprint 变更后工具失效” | turn fingerprint 与 approved plan 或 capture baseline 不一致 | `EffectiveRuntimePlan.fingerprint` / `ApprovedCaptureController` | 重建 turn，不要复用旧 plan 执行新 profile。 |
| “tool_search 之后仍报 not activated” | MCP tool 未被 deferred activation tracker 接受 | `ToolCallAdmission.deferred check` | 确保在相同 turn/slot 中正确激活，并确认 deferredTools 前缀。 |
| “plan_artifact 无手冲选项” | 当前 profile/handoff 没有 declared continue action | `PlanArtifactSubmission.readPlanSubmission` | 在 agent manifest profile 中声明合法的 continue handoff。 |
| “recovery attempts exhausted” | 超过每 turn 最多两次 recover attempt 限制 | `RdcRecoveryClassification.RDC_RECOVERY_ATTEMPT_LIMIT` | 人工介入或重启应用，避免无限重试同一个损坏的 replay。 |
| “读取 skill 内 references 报错” | 路径使用了绝对路径、`..` 越界、或不在目标 Skill 的 `references/` 下 | `WorkbenchTools.skillReadTool` / `skillReferenceList` | 改为 `references/tools.md` 这类 skill-relative 精确路径。 |
| “旧的 `knowledge-scout` 不再命中” | skill 已由 `knowledge-scout` 更名为 `knowledge-retrieval` | `resources/agent-runtime/skills/knowledge-retrieval/SKILL.md` | 把 prompt、profile 或 skill 索引中的旧名称替换为新名称。 |
| “流结束但看不到任何 assistant 内容” | 流在收到第一个 `text-start` / `reasoning-start` 之前就报 401，已被 `streamWithUnauthorizedRefresh` 消费并重试一次 | `AccountStreamRetry.isUnauthorized` / `isStreamContent` | 检查凭据刷新是否成功；刷新失败会以 error 形式推送到下游。 |
| “timeout 被当作 aborted 上报” | 信号携带的是 `ProviderTimeoutError` | `AiSdkStreamingProvider.sdkStreamFailure` | 这是预期行为：watchdog 超时会被标记为 `'error'`，交由上层决定重试。 |
| “stream retry 只发生了一次” | `accountStreamRetry` 最多两次 `createAttempt()`，`attempt === 1` 之后不再刷新 | `AccountStreamRetry.streamWithUnauthorizedRefresh` | 如需更多轮次应扩容重试策略，不要在此处静默吞掉失败。 |

```mermaid
flowchart TD
    A["诊断故障"] --> B{"是否在 allowlist？"}
    B -- "否" --> C["检查 catalog / skill / manifest"]
    B -- "是" --> D{"fingerprint 一致？"}
    D -- "否" --> E["重建有效计划"]
    D -- "是" --> F{"RDC CLI 可用？"}
    F -- "否" --> G["检查命令行、Python、安装路径"]
    F -- "是" --> H{"capture 是否 quarantine？"}
    H -- "否" --> I["查看参数 schema 与 permission policy"]
    H -- "是" --> J{"recover 次数已达上限？"}
    J -- "是" --> K["需要人工处理或重启"]
    J -- "否" --> L["尝试恢复并观察诊断"]
```

**图表来源**
- [RdcCliInvokerService.ts:76-152](file://src/main/rdc/RdcCliInvokerService.ts#L76-L152)
- [RdcRecoveryClassification.ts:13-44](file://src/main/rdc/RdcRecoveryClassification.ts#L13-L44)

**本节引用来源**
- [check-agent-tool-capability.mjs:21-109](file://scripts/check-agent-tool-capability.mjs#L21-L109)
- [ToolCallAdmission.ts:57-179](file://src/main/agent-runtime/orchestration/ToolCallAdmission.ts#L57-L179)
- [RdcCliInvokerService.ts:76-360](file://src/main/rdc/RdcCliInvokerService.ts#L76-L360)
- [RdcRecoveryClassification.ts:13-175](file://src/main/rdc/RdcRecoveryClassification.ts#L13-L175)
- [PlanArtifactSubmission.ts:79-217](file://src/main/agent-runtime/orchestration/PlanArtifactSubmission.ts#L79-L217)
- [WorkbenchTools.ts:355-471](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L355-L471)
- [AccountStreamRetry.ts:36-71](file://src/main/agent-runtime/providers/AccountStreamRetry.ts#L36-L71)
- [AiSdkStreamingProvider.ts:48-92](file://src/main/agent-runtime/providers/AiSdkStreamingProvider.ts#L48-L92)

## 扩展指南：如何注册新工具

优先采用以下方式，**而不是向 agent prompt 添加文本指令**：

1. **如果是 native RDC-Tool 能力**  
   通过 RDC-Tool catalog 和 manifest 声明。主进程通过 `RdcCliInvokerService.loadCatalog` 校验 version、envelope、fingerprint 和 identity，再对外暴露 namespaced tool 列表。对应的操作说明应放在对应 skill 的 `references/tools.md` 中，由 `generate-rdc-tool-guides.mjs` 生成；不得手工编辑。

2. **如果是 built-in agent tool**  
   - 新增工具 ID。
   - 更新 `BUILTIN_AGENT_TOOL_IDS`。
   - 指定 `TOOL_ACCESS` 等级：observe、record、mutate、execute。
   - 注册到 `RuntimeToolAssembly`，通常放在 workbench、knowledge、investigation、task 或 primitives 层。
   - 如需 MCP，确保以 `mcp__` 前缀注册并使用 deferred 工具机制。

3. **如果属于业务 skill**  
   - 在 skill manifest 中注册方法和工具行为。
   - 如果希望收缩其他 skill 的可见面，仅在必要时使用 `allowedTools`，并注意交集语义。
   - 不要在 skill 中绕过 allowlist。
   - Skill 文档中应引用 `references/tools.md` 而不是重复粘贴参数定义。

4. **如果要对外部 MCP server 暴露工具**  
   - 启用 MCP server。
   - 通过 `tool_search` 发现目标。
   - 在 prompt 中引导模型先搜索再调用；或通过 plan 的 `activatedDeferredTools` 固定激活已知工具。
   - 永远保持 `mcp__` 前缀规则。

5. **完成后验证**  
   - 运行 `scripts/check-agent-tool-capability.mjs`，确保 agent route preflight、session model gate、catalog audit、picker 及 preflight 契约仍然通过。
   - 确认 catalog 中的 id 与 display catalog 一致。
   - 确认 new tool 不会落入 `REJECTED_TOOL_TOKENS`。
   - 验证 parameter schema 与 `ToolValidator`。
   - 验证结果呈现是否合适：renderer 只会看到 presenter 选择的摘要内容。
   - 如果新增了 RDC-Tool 操作，重新生成 `references/tools.md` 并确认 catalog fingerprint 与 skill 文档一致。

```mermaid
flowchart TD
    Need["新增功能需要新 tool"] --> Type{"类型？"}
    Type -- "RDC native" --> RdcReg["RDC catalog / manifest 声明<br/>→ 生成 references/tools.md"]
    Type -- "built-in" --> CoreReg["注册到 catalog / access tier / RuntimeToolAssembly"]
    Type -- "skill logic" --> SkillReg["skill manifest 注册 method<br/>并引用 references/tools.md"]
    Type -- "external service" --> McpReg["MCP server + mcp__ + deferred"]
    CoreReg --> Verify["capability gate + schema + renderer preview"]
    RdcReg --> Verify
    SkillReg --> Verify
    McpReg --> Verify
```

**图表来源**
- [toolAccess.ts:12-104](file://src/shared/constants/toolAccess.ts#L12-L104)
- [RuntimeToolAssembly.ts:71-130](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L71-L130)
- [RdcCliInvokerService.ts:132-194](file://src/main/rdc/RdcCliInvokerService.ts#L132-L194)
- [check-agent-tool-capability.mjs:21-109](file://scripts/check-agent-tool-capability.mjs#L21-L109)

**本节引用来源**
- [toolAccess.ts:12-104](file://src/shared/constants/toolAccess.ts#L12-L104)
- [check-agent-tool-capability.mjs:21-109](file://scripts/check-agent-tool-capability.mjs#L21-L109)
- [RuntimeToolAssembly.ts:71-130](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L71-L130)
- [RdcCliInvokerService.ts:132-194](file://src/main/rdc/RdcCliInvokerService.ts#L132-L194)
- [generate-rdc-tool-guides.mjs:205-230](file://scripts/generate-rdc-tool-guides.mjs#L205-L230)

## 结论

该系统的核心思想是：**工具是可执行的潜在能力，不是自由指令**。

- catalog/skill/manifest 告诉系统“有什么能力”。
- `EffectiveRuntimePlan` 把它冻结成带 fingerprint 的一次性运行快照。
- `RuntimeToolAssembly` 决定 turn 内装配出哪个工具集合。
- `ToolCallAdmission` 执行 allowlist、skill、policy、deferred、参数和 capture 等多重门控。
- `ToolExecutorFactory` 承担副作用、权限、恢复与结果映射。
- `PlanArtifactSubmission` 确保计划类工具由主进程审批后才能推进。
- `RdcCliInvokerService` 保证 RDC-Tool 的子进程入口始终经过版本、catalog identity 和 availability 检查。
- `skill_read` 与 `skillReferenceList` 使 Skill 能安全引用 `references/tools.md`，但知识本身不授予权限。
- 渲染器只展示 presentation 层摘要，不暴露内部身份信息。
- `AiSdkStreamingProvider.sdkStreamFailure` 把 AI SDK 的取消、超时与异常归因统一为 `aborted`/`error`，再由 `AccountStreamRetry` 在尚未产出内容时只做一次按账号维度的 401 刷新重试。

最安全的做法是：新增能力时更新 catalog、manifest、skill 或 RDC-Tool catalog；在 Skill 中通过 `$skill-name` 和方法引用引入说明，并通过 `references/tools.md` 声明参数详情；流式失败只在确实可修复（如 401）时才刷新，其余一律如实上报；永远不要在 agent prompt 中编写隐式的“我可以直接调用某外部程序”的自然语言指令。这样，每一次 tool_call 都能被审计、拦截、恢复和解释。