# 冻结执行计划、Prompt 与 Token 预算

<cite>
**本文引用的文件**   
- [EffectiveRuntimePlan.ts](file://src/main/agent-runtime/EffectiveRuntimePlan.ts)
- [PromptPlanBuilder.ts](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts)
- [TurnPreparationService.ts](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts)
- [PromptPlanForTurn.ts](file://src/main/agent-runtime/orchestration/PromptPlanForTurn.ts)
- [TokenizerService.ts](file://src/main/agent-runtime/core/TokenizerService.ts)
- [runtime-kernel.md](file://docs/contracts/runtime-kernel.md)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与关键入口](#项目结构与关键入口)
3. [核心组件职责](#核心组件职责)
4. [系统架构概览](#系统架构概览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系与一致性约束](#依赖关系与一致性约束)
7. [性能与预算特性](#性能与预算特性)
8. [安全语义](#安全语义)
9. [故障诊断与排错](#故障诊断与排错)
10. [结论](#结论)

## 引言
本文件聚焦于 `EffectiveRuntimePlan`（有效运行时计划）的冻结语义，以及它与 Prompt 构建、Token 预算之间的协作关系。目标包括：

- 解释 `planId`、`fingerprint`、`catalogRevision` 为什么必须在 turn 开始或 tool assembly 完成后冻结。
- 说明后续 tool catalog、policy、prompt 变化如何不扩大当前 turn 的执行集。
- 记录 `PromptPlanBuilder` 的全部输入来源，并区分进入 Reasoning CoT 的内容和正式 instruction。
- 记录 `gpt-tokenizer` 与 ai SDK tokenizer 的使用位置，以及 token budget 超限时的降级、截断和错误分类。
- 解释 freeze execution 的安全意义：prompt 可以增强“能力”，但不能扩大“权限”；tool access 由 catalog、scope 和 frozen plan 共同控制。
- 提供一个 planId 在 `prepareTurn` 时生成并在 tool execution 过程中保持不变的示例流程。
- 补充常见问题与调试建议。

## 项目结构与关键入口
本主题相关代码集中在主进程 agent runtime 中，关键路径如下：

```mermaid
graph TB
    subgraph "回合准备层"
        TPS["TurnPreparationService.prepareTurnContext"]
        PPT["buildTurnPromptPlan<br/>TurnPromptPlan.ts"]
        PPB["PromptPlanBuilder.build"]
    end

    subgraph "冻结计划层"
        ERP["buildEffectiveRuntimePlan<br/>EffectiveRuntimePlan.ts"]
    end

    subgraph "执行与工具层"
        EXEC["Tool Executor / Tool Call Admission"]
        PLAN_USE["activeToolNamesForPlan / visibleToolNames"]
    end

    subgraph "Token 预算层"
        TKN["TokenizerService<br/>gpt-tokenizer"]
        CTOO["charsToTokens<br/>@shared/utils/tokens"]
    end

    TPS --> PPT --> PPB
    TPS --> TPS --> ERP
    TPS -->|initialMessages + system message| EXEC
    EXEC --> PLAN_USE
    TPS --> TKN
    PPB --> CTOO
```

**图示来源**
- [TurnPreparationService.ts:220-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L220-L557)
- [EffectiveRuntimePlan.ts:1-200](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L200)
- [EffectiveRuntimePlan.ts:201-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L201-L385)
- [PromptPlanBuilder.ts:1-200](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L200)
- [TokenizerService.ts:1-60](file://src/main/agent-runtime/core/TokenizerService.ts#L1-L60)

**章节来源**
- [runtime-kernel.md:1-60](file://docs/contracts/runtime-kernel.md#L1-L60)
- [TurnPreparationService.ts:1-120](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L1-L120)

## 核心组件职责

### EffectiveRuntimePlan：冻结的执行快照
`EffectiveRuntimePlan` 是一个为单个 turn 生成的只读冻结结构，它把以下维度统一成一个稳定的执行上下文：

- profile、skills、handoffs、delegates、completion contract。
- tool allowlist、skill intersection、visible tool names、activated deferred tools。
- policy、permission constraints、knowledge read roots。
- request plan fingerprint、prompt plan fingerprint、attachment manifest fingerprint。
- MCP descriptor hash、RDC binding fingerprint。
- context compaction percent、route capability。
- subagent/RDC lease 排除标记、delegation capsule。
- 唯一 `planId` 与跨模块共享的 `fingerprint`。

它的构造函数会对多个字符串数组进行冻结、排序、去子代理、按 ceiling 过滤；同时计算策略指纹、请求指纹和 prompt 指纹，最终生成不可变的计划对象。

**章节来源**
- [EffectiveRuntimePlan.ts:1-120](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L120)
- [EffectiveRuntimePlan.ts:201-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L201-L385)

### PromptPlanBuilder：Prompt 分段构建器
`PromptPlanBuilder.build` 负责把 profile、技能、工作空间事实、权限边界、可用工具和运行期信息组合成 PromptPlan。它会：

- 加载内置 core contract 文件。
- 注入 agent profile、scoped instructions、preloaded skills。
- 根据 skill catalog 预算决定是否加入技能目录索引。
- 根据 route capability 决定 effective tools。
- 追加 runtime facts、identity、approved execution offer。
- 要求稳定段必须构成前缀连续块。
- 产出 stablePrefix、systemPrompt、totalTokenEstimate、metrics 和 diagnostics。

**章节来源**
- [PromptPlanBuilder.ts:1-200](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L200)
- [PromptPlanBuilder.ts:201-447](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L201-L447)

### TurnPreparationService：turn 准备的唯一入口
`prepareTurnContext` 是会话回合 prepare 的主路径。它承担：

- 编译 policy。
- 应用 max turns。
- 构建 effective profile。
- 解析 skill allowed-tools 交集。
- 解析 runtime tools、deferred tools、MCP 连接。
- 计算 prompt overhead、conversation token budget 和 compaction threshold。
- 调用 worker 进行对话压缩。
- 组装 initial messages 和用户消息。
- 构建 request envelope snapshot。
- 检查最后一条消息是否仍为用户输入。
- 构建 `effectivePlan`。
- 回写 turn 元数据摘要。

这是 turn 中 planId 和 effective plan 被冻结的关键位置。

**章节来源**
- [TurnPreparationService.ts:220-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L220-L557)

### PromptPlanForTurn：调试与普通 turn 的 Prompt 构建辅助
`PromptPlanForTurn` 用于非完整 runtime 场景，比如发送 profile 消息或调试 sendMessage。它会复用已解析的 effective plan，避免重新读取 settings，保证 prompt 构建侧和执行侧使用同一 profile、permissions、tools 和 projectRootPath。

**章节来源**
- [PromptPlanForTurn.ts:1-89](file://src/main/agent-runtime/orchestration/PromptPlanForTurn.ts#L1-L89)

### TokenizerService：gpt-tokenizer 真实计数与校准
`TokenizerService` 基于 `gpt-tokenizer.encode` 做真实 token 计数，并维护 text cache、image estimation、block token 汇总、以及按执行 scope 和 model 的请求 token 校准。当模型不存在或编码失败时回退为 `chars / 4`。

**章节来源**
- [TokenizerService.ts:1-193](file://src/main/agent-runtime/core/TokenizerService.ts#L1-L193)

## 系统架构概览
从一次正常会话 send 到 tool 执行结束，冻结执行计划和 prompt/token 预算的典型数据流如下：

```mermaid
sequenceDiagram
    participant User as "用户"
    participant Prep as "TurnPreparationService"
    participant Planner as "buildTurnPromptPlan"
    participant Builder as "PromptPlanBuilder"
    participant Kernel as "requestEnvelopeBuilder"
    participant Plan as "EffectiveRuntimePlan"
    participant Exec as "Tool Execution / Admission"

    User->>Prep: "prepareTurnContext(content)"
    Prep->>Planner: "构建 prompt plan"
    Planner->>Builder: "聚合 profile / skills / runtime facts"
    Builder-->>Planner: "PromptPlan(systemPrompt, segments, estimates)"
    Prep->>Prep: "计算 conversation budget 与 compaction"
    Prep->>Kernel: "构建请求快照"
    Prep->>Plan: "buildEffectiveRuntimePlan"
    Plan-->>Prep: "planId + fingerprint + effective snapshot"
    Prep-->>Exec: "initialMessages + frozen user content + effectivePlan"
    Exec->>Exec: "工具名称由 visibleToolNames / toolAllowlist 控制"
    Exec-->>User: "final answer 或受保护终止"
```

**图示来源**
- [TurnPreparationService.ts:330-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L330-L557)
- [PromptPlanBuilder.ts:1-200](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L200)
- [EffectiveRuntimePlan.ts:250-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L250-L385)

## 详细组件分析

### 冻结语义：planId、fingerprint、catalogRevision
#### planId
`buildEffectiveRuntimePlan` 每次构建都会分配一个新的 `planId`：

- 格式以 `plan_` 开头；
- 后缀来自随机字节序列；
- 它唯一标识“本次 prepareTurn 阶段生成的冻结计划”。

这意味着同一 agent 在不同 turn 通常拥有不同 planId，同一个 prepareTurn 返回的计划会在后续执行步骤中被复用，而不是每轮工具调用再生成新 planId。

#### fingerprint
`fingerprint` 是由以下重要字段稳定哈希得到的结果：

- agentId、projectRootPath、projectId；
- profile provenance、skills、maxTurns、handoffs、enabled profiles；
- toolAllowlist、skillIntersection、visibleToolNames、activatedDeferredTools；
- MCP descriptor hash；
- permissionConstraints、knowledgeReadRoots；
- policyFingerprint；
- contextCompactionPercent；
- routeCapability.toolCallingMode；
- requestPlanFingerprint；
- promptPlanFingerprint；
- attachmentManifestFingerprint；
- rdcBindingFingerprint；
- excludeRdcLeaseTools、excludeSubagent、delegationCapsule。

因此，任何影响这些字段的准备输入发生变化，fingerprint 就会变化，这能暴露“后续 catalog/policy/prompt 变了但仍沿用旧执行逻辑”的问题。

#### catalogRevision 的位置
在 `PrepareTurnContextSummary.route` 中，`catalogRevision` 来源于 `input.requestPlan.catalogRevision`。它不是 frozen plan 的组成部分，而是对请求规划所使用的 provider catalog 版本的可见标注。配合 requestPlan.fingerprint、promptPlan.fingerprint，三者一起回答“这次请求基于哪些外部版本”。

```mermaid
flowchart TD
    Start(["prepareTurnContext 入口"]) --> Policy["编译 policy<br/>应用 max turns"]
    Policy --> Profile["构建 effective profile"]
    Profile --> Tools["解析 runtime tools / deferred tools"]
    Tools --> Budget["估算 prompt overhead 与 conversation budget"]
    Budget --> Compaction["调用对话压缩"]
    Compaction --> Envelope["构建 request envelope"]
    Envelope --> Plan["buildEffectiveRuntimePlan"]
    Plan --> Summary["写入 prepared summary<br/>catalogRevision / route / usage"]
```

**图示来源**
- [TurnPreparationService.ts:240-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L240-L557)

#### 为什么不能在 turn 结束后继续扩展权限
如果允许在 tool execution 期间根据新 catalog、新 policy 或新 prompt 扩大能力，就可能发生：

- prompt 原本没有某个 tool，但 catalog 变更后 agent “发现”该工具；
- prompt 原本声明 final answer，但 policy变更后允许更多循环；
- 同一次 LLM 流式输出已经基于旧的 planning 语义生成 partial thought。

有效解决方案就是冻结：`EffectiveRuntimePlan` 在 prepareTurn 中生成，并把 tool allowlist、visible tool names、policy fingerprint、prompt fingerprint 等一起锁定，executor 不得再重新读取 settings 扩大权限。

**章节来源**
- [EffectiveRuntimePlan.ts:120-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L120-L385)
- [TurnPreparationService.ts:380-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L380-L557)
- [runtime-kernel.md:60-130](file://docs/contracts/runtime-kernel.md#L60-L130)

### PromptPlanBuilder 输入来源与输出划分
`PromptPlanInput` 定义的主要输入及含义如下：

| 输入 | 来源 | 进入系统的目的 |
|---|---|---|
| `profile` | agent manifest resolved by profile resolver | agent 的名称、描述、handoff、instructions、skills |
| `profileCatalog` | 已 enabled 的 profile 列表 | 提供已知 profile loop ceilings 事实，不授予额外权限 |
| `scopedInstructions` | 运行时 scoped resource resolution | 按 scope、sourcePath、sourceHash 注入指令 |
| `preloadedSkills` | 预加载 skill 的 load result | 作为 preloaded-skill segment 进入 prompt |
| `skillCatalog` | skill metadata | 按 budget 裁剪技能索引 |
| `tools` | routeCapability 决定的 effective tools | 写入 runtime tool capability |
| `workDir` | work process root | 提示 agent shell cwd、project root 事实 |
| `sessionId` | session / run context | 可选地注入身份与 RDC context |
| `approvedExecutionOffer` | approved plan offer | 将已批准的 frozen plan uri/hash 加入 prompt |
| `routeCapability` | route resolver / provider capability | 决定 tool calling mode、vision、structured output 等 |
| `requestPlan` | provider-capability wire request plan | 附加执行事实，不改变稳定性缓存前缀 |
| `permissionConstraints` | settings / effective runtime permissions | 可读写目录、命令白名单/黑名单 |
| `currentDate/timeZone` | host runtime | 时间事实 |
| `contextWindowTokens` | model capability | skill catalog 预算缩放 |
| `extraSegments` | 例如 delegation capsule | 追加 volatile 段 |

PromptPlanBuilder 的最终产物包含：

- `segments`：按 precedence 顺序排列的所有段落；
- `systemPrompt`：所有 segment.content 拼接后的完整 instruction；
- `stablePrefix`：仅稳定段的前缀哈希与指标；
- `totalTokenEstimate`；
- `metrics.systemPrompt/scopedInstructions/skills`；
- `diagnostics`；
- 在存在 requestPlan 时附加执行事实。

#### Reasoning CoT 与正式 instruction 的划分
需要澄清一个关键点：**PromptPlanBuilder 本身不直接判断哪些内容进 reasoning，哪些进最终文本回复**。reasoning visibility 和 reasoning delivery 主要由路由契约与请求控制决定，典型字段包括 `reasoningContract`、`reasoning.visibilityRequest`。

然而，文档中有两个重要设计点：

1. PromptPlan 中的 stable/volatile segment 只表示“是否适合做 prompt cache 稳定前缀”，不能等同于“thinking vs final text”。
2. `TokenizerService.countMessagesTokens` 对 thinking continuation payload 单独建模：有 continuation 时用序列化字节估算，否则用可读文本估算。这说明推理内容可能在模型提供方上下文中被当作独立 block，但仍然参与总 token 统计。

因此：

- 正式 instruction 主要来自 agent profile、scoped instructions、preloaded skills、tool capabilities、runtime facts、approved execution offer、user message。
- Reasoning CoT 内容由 **provider routing + adapter wire request + output stream blocks** 控制。
- 预算侧会覆盖 text、image、toolCall、thinking 四类内容块。
- reasoning 的输出不会扩大 prompt 的稳定缓存前缀，除非其上游 stable segments 变化。

**章节来源**
- [PromptPlanBuilder.ts:1-200](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L200)
- [PromptPlanBuilder.ts:201-447](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L201-L447)
- [TokenizerService.ts:60-193](file://src/main/agent-runtime/core/TokenizerService.ts#L60-L193)
- [runtime-kernel.md:130-220](file://docs/contracts/runtime-kernel.md#L130-L220)

### Token 预算、tokenizer 与降级行为
Token 预算涉及三个层次：

1. **Prompt 构建层估计值**：`PromptPlanBuilder` 用 `charsToTokens` 估算每个 segment。
2. **prepareTurn 层的 conversation 预算**：`TurnPreparationService` 用 `charsToTokens` 估算 tool schemas，并使用对话压缩 worker 估算 history tokens。
3. **真实计费层统计**：`TokenizerService` 使用 `gpt-tokenizer`，并通过 calibration 把本地估计对齐 provider 报告的 inputTokens。

```mermaid
flowchart TD
    Input["prompt plan + conversation messages"] --> Estimate["charsToTokens 快速估计"]
    Estimate --> Worker["compaction worker 估算 with modelId"]
    Worker --> Check{"消息预算 <= 0?"}
    Check -->|是| Overhead["抛出 PROMPT_OVERHEAD_EXCEEDS_BUDGET"]
    Check -->|否| Messages["压缩历史 + 保留用户消息"]
    Messages --> Request["构建 request envelope"]
    Provider["Provider 实际计数"] --> Calibration["TokenizerService calibration"]
    Request --> Run["执行 / retry / fallback"]
    Calibration --> Run
```

**图示来源**
- [TurnPreparationService.ts:330-430](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L330-L430)
- [TokenizerService.ts:1-193](file://src/main/agent-runtime/core/TokenizerService.ts#L1-L193)

#### 具体降级、截断、强制 final answer 和 error classification

| 情况 | 行为 | 错误/状态分类 |
|---|---|---|
| system prompt、skills、tool schema 超过上下文窗口 | 准备阶段提前失败 | `PROMPT_OVERHEAD_EXCEEDS_BUDGET` |
| conversation history 过大 | 通过 compaction 压缩历史记录；若压缩后仍可容纳原始用户消息则继续使用 | 无异常，但有 `compactionApplied` 与 usage breakdown |
| 压缩后仍无法放入用户消息 | 准备阶段抛错 | `CONTEXT_CANNOT_FIT`，因为 last message 必须是用户输入 |
| provider 报告 input tokens 高于估计 | 通过 calibration 调整未来估计比例，范围限制在 0.5~2.0 | 不静默截断，也不放宽权限 |
| maxTurns 接近上限 | 临时提示剩余轮数；倒数第二轮停止 tool call；最后一轮只提供 final answer | 若 provider 仍 continuation，则终止 |
| 三次相同工具轮次无进展 | 第二轮注入 no-progress signal，第三轮抛出终止 | `AGENT_NO_PROGRESS` / `AGENT_MAX_TURNS_EXCEEDED` |

#### gpt-tokenizer 与 ai SDK tokenizer 的使用位置
- 当前仓库中 `TokenizerService` 明确导入并使用 `gpt-tokenizer` 的 `encode`。
- 文档需求中提到 ai SDK tokenizer，但在已检索源码范围内未发现显式 import ai SDK tokenizer 的匹配条目；实际实现以 `gpt-tokenizer` 为主。
- 跨 provider 时，真正的 token 消费可能由 provider SDK 报告；本地估算通过 calibration 校准，而不是每次都重算。

注意：即使 provider 有自身的 tokenizer，本地估算和 budget guard 也必须保守；不能依赖 provider 报告来绕过 local preparation 的错误处理。

**章节来源**
- [TurnPreparationService.ts:330-420](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L330-L420)
- [TokenizerService.ts:1-193](file://src/main/agent-runtime/core/TokenizerService.ts#L1-L193)
- [runtime-kernel.md:60-130](file://docs/contracts/runtime-kernel.md#L60-L130)

### 工具访问控制链：catalog、scope、plan
工具的授权不是单一环节：

1. **Tool Catalog / Capability**：provider 暴露的工具集合。
2. **Scope / Permission Constraint**：readable/writable roots、command prefix allow/deny、policy denial。
3. **Agent Manifest Ceiling & Completion Contract**：access ceiling、final-answer/investigation-report。
4. **Skill Allowed-Tools Intersection**：技能主动收窄工具集。
5. **Visible Tool Names / Effective Tools**：发送给 provider 的实际工具。
6. **Frozen `EffectiveRuntimePlan`**：turn 内执行时必须使用的权威 plan。

`activeToolNamesForPlan` 还特别处理 RDC lease tool 剔除和 subagent 排除，防止外部 catalog 中残留通配符突破本轮冻结计划。

**章节来源**
- [EffectiveRuntimePlan.ts:201-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L201-L385)
- [PromptPlanBuilder.ts:201-447](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L201-L447)

## 依赖关系与一致性约束

```mermaid
classDiagram
    class TurnPreparationService {
        +prepareTurnContext(input) PreparedAgentTurnContext
        -resolveSkillIntersection()
        -bindRdcTurn(effectivePlan, rdcBinding)
    }

    class PromptPlanBuilder {
        +build(input) PromptPlan
        -push(segment) void
        -buildEffectiveToolContent(tools) string
    }

    class EffectiveRuntimePlan {
        +string planId
        +string fingerprint
        +string[] toolAllowlist
        +string[] visibleToolNames
        +CompiledPolicy policy
        +number contextCompactionPercent
        +string requestPlanFingerprint
        +string promptPlanFingerprint
    }

    class TokenizerService {
        +countTokens(text, modelId) number
        +countMessagesTokens(messages, modelId) number
        +calibration(scopeId, modelId) TokenCountCalibration
    }

    TurnPreparationService --> PromptPlanBuilder : "构建 prompt plan"
    TurnPreparationService --> EffectiveRuntimePlan : "冻结 effective plan"
    TurnPreparationService --> TokenizerService : "token 预算/估算"
    EffectiveRuntimePlan <.. TurnPreparationService : "被 executor 引用"
```

**图示来源**
- [TurnPreparationService.ts:220-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L220-L557)
- [PromptPlanBuilder.ts:1-447](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L1-L447)
- [EffectiveRuntimePlan.ts:1-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L385)
- [TokenizerService.ts:1-193](file://src/main/agent-runtime/core/TokenizerService.ts#L1-L193)

### 主要依赖方向
- `TurnPreparationService` 向上依赖 prompt builder、tool resolver、MCP coordinator、settings、session context journal。
- `TurnPreparationService` 向下游产生 `effectivePlan`、initialMessages、summary。
- `EffectiveRuntimePlan` 不反向依赖执行器，从而确保 execute 阶段不会被 prompt 或 tool catalog 的变化重新解析。
- `TokenizerService` 是纯计数服务，不修改 conversation state。

## 性能与预算特性

### 预算判断发生在冻结之前还是之后？
预算估算发生在构建 effective plan 之前，但最终 effective plan 会把 compacted input tokens、usage percent、compactionThreshold、promptBudgetTokens 一起写入 summary。这样做的好处是：

- 过早超预算可以在 prepareTurn 失败，避免创建 MCP lease、process、WAL 副作用。
- effective plan 保存的是“成功 prepareTurn 时的最终视图”，执行器不应再次读 settings 重新计算。

### 压缩与 token 分布
prepareTurn 会给出 context usage breakdown，至少包含：

- system_prompt
- memory_files（scoped instructions）
- skills
- system_tools
- mcp_tools
- deferred mcp/builtin tools
- subagent definitions
- summarized_conversation
- conversation
- free space

这种细粒度指标可用于定位 prompt 膨胀来源。

**章节来源**
- [TurnPreparationService.ts:360-520](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L360-L520)

## 安全语义

### Prompt 不能扩大权限
prompt 可以作为 instruction 告诉 agent “如何思考”，但不能让它获得未批准的能力。安全边界是：

- 工具访问由 catalog、permission constraints、policy、allowlist、skill intersection 共同决定。
- effective plan 中的 `policyFingerprint`、`promptPlanFingerprint` 让后续流程能够检测 prompt 或 policy 变化。
- approved execution offer 把持久化 plan 的 uri、hash、批准时间写入 prompt，但不授予工具、权限或设备访问。
- rebuildEffectiveRuntimePlan 只能替换 `rdcBindingFingerprint` 与 systemPrompt，其他权限维度全部从已有 frozen plan 继承。

### 冻结 execution 的关键原因
- 防止 LLM 流式推理期间 catalog 变化导致 tool set 漂移。
- 防止 settings 刷新使当前 turn 获取新的 writable root、command prefix 或 MCP server。
- 防止 prompt 模板更新改变 current turn 的目标：instruction 应保持一致，直到下一个 turn。
- 支持 replay、checkpoint 和 handoff 时使用权威 frozen plan，而不是“当前最新版本”。

### tool access 的三重控制
| 层次 | 控制内容 | 失效风险 |
|---|---|---|
| catalog | provider 暴露的工具 | 若只靠 catalog，可能误引入隐藏工具 |
| scope/policy | 命令前缀、根路径、deny list | 不包含 model 可见工具集合 |
| plan | visibleToolNames、toolAllowlist、skillIntersection | 如果动态重读，可能被后续变更影响 |

**章节来源**
- [EffectiveRuntimePlan.ts:120-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L120-L385)
- [PromptPlanBuilder.ts:201-447](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L201-L447)
- [runtime-kernel.md:60-130](file://docs/contracts/runtime-kernel.md#L60-L130)

## 故障诊断与排错

### 常见问题清单

| 问题现象 | 可能原因 | 诊断重点 |
|---|---|---|
| plan fingerprint 变化导致后续执行异常 | policy、permissionConstraints、toolSet、promptPlan、attachmentManifest、MCP descriptors、RDC binding 任一变化 | 比较前后 effectiveRuntimePlan 的字段差异 |
| tool set 与 snapshot 不一致 | executor 从当前 catalog 重取工具，而非使用 activeToolDefinitions | 检查执行入口是否使用 prepareTurn 产出的 runtimeTools |
| tokenizer 预估超预算 | system prompt、skill catalog、tool schemas 太大；history 未被充分压缩 | 查看 breakdown 中 system_prompt / skills / system_tools |
| reasoning delivery 过长 | thinking block、continuation payload 计入 token | 检查 reasoningContract、thinking 输出、continuation 序列化大小 |
| max turns 与 no-progress guard 冲突 | 同一工具重复无进展触发终止，或者模型忽略最后一次不带工具的消息 | 查看 workTrace 和 termination reason |

### 建议的诊断步骤

1. **检查 effective runtime plan 输出**
   - 确认 `planId` 是否在单次 prepareTurn 内稳定。
   - 确认 `fingerprint` 符合预期，尤其是 toolAllowlist、skillIntersection、promptPlanFingerprint。
   - 确认 `requestedPlanFingerprint`、`catalogRevision` 与当前 provider 配置一致。

2. **inspect tool catalog revision**
   - 查看 summary.route.catalogRevision 和 route.routeRevision。
   - 如果这两个值变化，说明请求规划基础发生了变化；当前 turn 不应复用旧 execution logic。

3. **查看 prompt envelope 大小**
   - 参考 summary.preparedInputTokens、uncompactedInputTokens、promptBudgetTokens。
   - 检查 breakdown：system_prompt、memory_files、skills、system_tools、mcp_tools、conversation。
   - 关注 free 是否为负或非预期零值。

4. **验证 max turns 与 no-progress guard 的关系**
   - 确认 compiled policy.maxTurns 与 profile.maxTurns 的最小值是否正确。
   - 确认 LoopProgressGuard 是否在工具调用轮次上生效。
   - 确认倒数第二次禁止工具、最后一次只允许 final answer。

5. **检查 approved execution offer**
   - 确认 prompt 中存在 runtime:approved-execution-offer segment。
   - 确认 offer.plan.hash 与会话期望的 plan 一致。
   - 确认不会因 prompt 重建而重置审批时间和计划预算。

6. **排查 reasoning 与 token 预算**
   - 如果 thinking 导致 token 爆表，先检查 reasoningContract 与 provider wire request。
   - 检查 TokenizerService 的 calibration 是否出现极端 ratio（已被 clamp）。
   - 确认 continuation payload 没有被意外转成可读 text。

**章节来源**
- [TurnPreparationService.ts:330-557](file://src/main/agent-runtime/orchestration/TurnPreparationService.ts#L330-L557)
- [EffectiveRuntimePlan.ts:201-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L201-L385)
- [TokenizerService.ts:60-193](file://src/main/agent-runtime/core/TokenizerService.ts#L60-L193)
- [runtime-kernel.md:60-130](file://docs/contracts/runtime-kernel.md#L60-L130)

## 结论
本项目的关键安全与稳定性机制可以概括为一句话：**prompt 负责引导能力，frozen plan 负责限制执行；budget 先估算、后压缩、最后由 provider 真实计费并校准。**

- `planId` 在 `prepareTurn` 生成，代表本轮执行的唯一计划身份。
- `fingerprint` 把所有权限相关、prompt 相关和执行相关维度固定为一个校验签名。
- `catalogRevision` 标注请求规划的外部 base 版本，帮助诊断“规划基础已变化”的问题。
- `PromptPlanBuilder` 的输入覆盖 agent manifest、skill context、knowledge、work process、conversation、system prompt、user message，但最终 prompt 的分段稳定性和 token 估计要与 provider 行为和 budget guard 协调。
- `gpt-tokenizer` 是本地真实估算的主体，provider reporting 通过 calibration 修正长期比率。
- tool access 必须由 catalog、scope、policy 和 frozen plan 共同约束，prompt 绝不能成为绕过限制的通道。
- 遇到异常时，优先看 effective runtime plan、catalog revision、prompt envelope 和 token breakdown，其次再考虑 provider-side 行为。