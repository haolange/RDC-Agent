# Model Route、Effort、Fast 与 Max 能力探测

<cite>
**本文引用的文件列表**   
- [providerContracts.ts](file://src/shared/provider-catalog/providerContracts.ts)
- [effectiveCatalogTypes.ts](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts)
- [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [providerCapability.ts](file://src/shared/types/providerCapability.ts)
- [agentModelOptions.ts](file://src/shared/utils/agentModelOptions.ts)
- [settings.ts（协议定义）](file://src/shared/types/settings.ts)
- [llm.ts（协议常量）](file://src/shared/constants/llm.ts)
- [RouteCapabilityResolver.ts](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts)
- [ProviderProbeBatchService.ts](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts)
- [ProviderCapabilityProbeService.ts](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts)
- [ProviderCapabilityProbeRuntime.ts](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts)
- [useComposerModelPickerOptions.ts](file://src/renderer/features/composer/useComposerModelPickerOptions.ts)
- [composerModelEffortView.ts](file://src/renderer/features/composer/composerModelEffortView.ts)
</cite>

## 目录
1. [引言](#引言)
2. [仓库结构与职责边界](#仓库结构与职责边界)
3. [核心概念：路由、模型、能力与证据](#核心概念路由模型能力与证据)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与探测调度策略](#性能与探测调度策略)
8. [UI 一致性要求](#ui-一致性要求)
9. [常见问题与诊断步骤](#常见问题与诊断步骤)
10. [结论](#结论)

## 引言
本文面向 RDC Agent 中“模型路由、努力程度、快速模式、最大上下文以及能力探测”的使用者和实现者，给出可追溯的代码级说明。重点包括：
- 在 catalog 中如何描述协议、适配器和兼容性分组；
- `Settings` 中的默认模型、逐 agent 覆盖、对话临时模型覆盖如何排序生效；
- `Effort`（包含 `fast`、`max-context`）语义是同一 provider/capability 范围内的资源、预算和并发调整，不是选择另一个 provider；
- 能力探测系统如何判定 tool calling、function calling、streaming、long context、fast path 与 max capacity；
- 批量探测、取消、去重、失败重试与降级的设计；
- UI 上计划确认区、组合器模型选择器和执行列表的一致性；
- 性能优化和常见故障诊断路径。

## 仓库结构与职责边界
RDC Agent 将能力决策分为多个层：
- 共享类型契约：定义路由、有效模型、控制项、能力状态等；
- 设置与 catalog 服务：合并多层 catalog，产生 `EffectiveCatalogSnapshot`；
- 运行时能力解析：从 provider、model route 和请求计划得出工具调用、流式、推理等行为；
- 能力探测服务：以最小真实请求探测 fast/max/tool calling 能力；
- 渲染层 UI：使用 effective catalog 生成模型选择项与 effort 视图。

```mermaid
graph TB
    Settings["设置与 Provider<br/>LlmProviderProtocol"] --> EffectiveCatalog["EffectiveCatalogService<br/>生成 EffectiveModel"]
    CatalogSchema["共享类型<br/>providerCapability.ts"] --> EffectiveCatalog
    EffectiveCatalog --> RuntimePlan["请求规划与有效路由"]
    EffectiveCatalog --> UiPicker["组合器模型选择器"]
    RuntimePlan --> CapabilityResolver["RouteCapabilityResolver<br/>流式/工具/推理"]
    RuntimePlan --> ProbeService["ProviderCapabilityProbeService<br/>批量能力探测"]
    ProbeService --> ProbeRuntime["ProviderCapabilityProbeRuntime<br/>最小真实请求"]
    ProbeRuntime --> Observation["Observed evidence<br/>写回 catalog"]
```

**图示来源** 
- [EffectiveCatalogService.ts:1-120](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L120)
- [effectiveCatalogTypes.ts:1-137](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L137)
- [providerCapability.ts:23-200](file://src/shared/types/providerCapability.ts#L23-L200)
- [RouteCapabilityResolver.ts:1-200](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L1-L200)
- [ProviderCapabilityProbeService.ts:1-120](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L1-L120)
- [ProviderCapabilityProbeRuntime.ts:1-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L1-L71)
- [useComposerModelPickerOptions.ts:1-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L1-L74)

**本节来源**
- [EffectiveCatalogService.ts:1-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L200)
- [effectiveCatalogTypes.ts:1-137](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L137)
- [providerCapability.ts:23-200](file://src/shared/types/providerCapability.ts#L23-L200)
- [useComposerModelPickerOptions.ts:1-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L1-L74)

## 核心概念：路由、模型、能力与证据
### Model Route 与 Protocol
- `CatalogModelRoute` 定义了一个具体模型的协议目标：包括 `protocol`、可选的 `baseUrl`、`headers`、`contracts` 和 source。
- 路由不等同于 provider；一个 provider 可以对应多种 protocol。
- `LlmProviderProtocol` 是实际 wire 协议的枚举，如 OpenAI Chat Completions、Responses、Anthropic Messages、Google Gemini 等，由 settings types 和 llm constants 共同管理。

```mermaid
classDiagram
    class CatalogModelRoute {
        +string protocol
        +string baseUrl
        +Record headers
        +ProviderContractBundle contracts
        +string source
    }

    class ModelRouteOption {
        +string id
        +string label
        +CatalogModelRoute route
        +string routeRevision
        +string availability
        +string unavailableReason
        +string protocolOwner
        +string endpointOwner
        +string authMode
        +string[] requiredConnectionFieldIds
    }

    class LlmProviderProtocol {
        <<enumeration>>
        "OpenAICompatibleChatCompletions"
        "OpenAIResponses"
        "AnthropicMessages"
        "OpenRouterChatCompletions"
        "AzureOpenAIChatCompletions"
        "GoogleInteractions"
        "GoogleGemini"
        "GoogleVertexGemini"
        "GoogleVertexAnthropic"
        "GitLabDuo"
        "SapAiCoreOrchestration"
        "SapAiCoreFoundationModels"
        "OllamaOpenAICompatibleChatCompletions"
        "MistralConversations"
        "BedrockConverseStream"
    }
```

**图示来源**
- [providerCapability.ts:23-66](file://src/shared/types/providerCapability.ts#L23-L66)
- [settings.ts（协议定义）:1-180](file://src/shared/types/settings.ts#L1-L180)
- [llm.ts（协议常量）:1-113](file://src/shared/constants/llm.ts#L1-L113)

### Effective Model 与 Controls
- `EffectiveModel` 是 catalog 合并后的最终模型快照，包括：
  - 唯一标识与标签；
  - `route`：当前生效路由；
  - `routeOptions`：该模型可用的多路由选项；
  - `preferredRouteOptionId`：账户/模型级别的路由偏好；
  - `contextTiers`：不同上下文库层级；
  - `controls.fast` 与 `controls.maxContext`：布尔控制项的能力与可用性；
  - `toolCalling`、`visionInput`、`structuredOutput`：能力状态；
  - `provenance`：各字段数据来源，含 catalog、discovery、observed、user 等。

```mermaid
erDiagram
  EFFECTIVE_MODEL {
    string providerId
    string modelId
    string label
    array aliases
    boolean enabled
    CatalogModelRoute route
    array routeOptions
    string preferredRouteOptionId
    string availability
    array contextTiers
    number defaultBudgetTokens
    BooleanControlDefinition fast
    BooleanControlDefinition maxContext
    ReasoningControl reasoning
    CapabilityState toolCalling
    CapabilityState visionInput
    CapabilityState structuredOutput
  }
```

**图示来源**
- [providerCapability.ts:67-184](file://src/shared/types/providerCapability.ts#L67-L184)

**本节来源**
- [providerCapability.ts:23-184](file://src/shared/types/providerCapability.ts#L23-L184)
- [settings.ts（协议定义）:1-180](file://src/shared/types/settings.ts#L1-L180)
- [llm.ts（协议常量）:1-113](file://src/shared/constants/llm.ts#L1-L113)

## 架构总览
以下序列图展示一次典型任务流程：用户在选择模型后，系统确定 effective route，再决定是否执行 capability probe，最后生成冻结的执行计划。

```mermaid
sequenceDiagram
    participant User as "用户与 Settings"
    participant Picker as "组合器模型选择器"
    participant Catalog as "EffectiveCatalogService"
    participant Plan as "请求规划"
    participant Resolver as "RouteCapabilityResolver"
    participant Probe as "ProviderCapabilityProbeService"
    participant Runtime as "ProviderCapabilityProbeRuntime"
    
    User->>Picker: "选择模型或 effort"
    Picker->>Catalog: "获取 effective catalog snapshot"
    Catalog-->>Picker: "models, controls, provenance"
    Picker->>Plan: "构造 model selection options"
    Plan->>Plan: "应用 default model / per-agent override / temporary override"
    Plan->>Resolver: "检查流式、工具调用与推理行为"
    alt "需要探测快路径或最大上下文"
      Plan->>Probe: "发起 capability probe"
      Probe->>Runtime: "构建最小 probe 请求"
      Runtime-->>Probe: "返回工具执行结果与 usage"
      Probe->>Catalog: "记录 observed evidence"
    end
    Plan-->>User: "返回冻结 execution plan"
```

**图示来源**
- [useComposerModelPickerOptions.ts:14-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L14-L74)
- [agentModelOptions.ts:1-200](file://src/shared/utils/agentModelOptions.ts#L1-L200)
- [ProviderCapabilityProbeService.ts:1-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L1-L200)
- [ProviderCapabilityProbeRuntime.ts:1-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L1-L71)
- [RouteCapabilityResolver.ts:92-184](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L92-L184)

**本节来源**
- [EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)
- [providerCapabilityProbeService.ts:1-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L1-L200)
- [providerCapabilityProbeRuntime.ts:1-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L1-L71)

## 详细组件分析

### 一、Catalog 与 Effective Model 路由
#### 1.1 如何在 catalog 中描述协议、适配器与兼容性分组
- `CatalogModelRoute.contracts` 中封装了 provider 的能力契约：
  - `reasoning.compatibilityGroup`：声明推理能力兼容性分组；
  - `state.defaultMode`、`state.supportedModes`、`state.carrier`：状态管理模式；
  - `streaming.transport`、`streaming.errors`：流式传输与错误传播方式；
  - `toolLoop.ordering`、`toolLoop.modelSwitch`：工具循环顺序与换路策略；
  - `semanticContext.history`、`overflow`：上下文处理策略。
- 当缺少真实 contract 时，`createFailClosedProviderContracts(protocol)` 提供 fail-closed 默认值，避免把 unknown 误判为 supported。

**本节来源**
- [providerContracts.ts:1-65](file://src/shared/provider-catalog/providerContracts.ts#L1-L65)

#### 1.2 Routing priority and EffectiveCatalogRequest layers
`EffectiveCatalogRequest` 定义了多层 catalog 贡献的优先级与来源：
- `catalog`：基础层；
- `discovery`：动态发现；
- `overlay`：覆盖层；
- `entitlement`：授权层；
- `observed`：运行时观察到的能力证据；
- `maintainedSurface`：平台维护表面；
- `user`：用户层；
- `userOverride.models.json`：用户覆盖层，具有最高合并优先级。

这保证了：
- 运行时观测到的不支持或不可用不会反向篡改初始 catalog；
- 用户可以显式覆盖但会留下 clear provenance；
- quota exhaustion 和 entitlement denial 通过 separate fields 表达，不污染 `effectiveModel.enabled`。

**本节来源**
- [effectiveCatalogTypes.ts:33-115](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L33-L115)

### 二、Settings 中的模型选择优先级
#### 2.1 默认排序链
在构建 agent model options 时，代码明确收集三类引用模型：
1. `AgentModels.default`：全局 agent 默认模型；
2. `AgentModels.byAgent`：每个 agent 的 per-agent 模型覆盖；
3. routes 中引用的 canonical agent model id。

随后根据 provider、effective catalog、model 状态计算候选项及其可用性。未被 catalog 匹配但被引用的模型也会被列出，并标记为 missing。

```mermaid
flowchart TD
    Start(["读取 Settings"]) --> DefaultModel["聚合全局默认模型"]
    DefaultModel --> PerAgent["聚合 per-agent 模型覆盖"]
    PerAgent --> RouteRefs["聚合 agent manifest routes 引用"]
    RouteRefs --> CatalogMatch["匹配 effective catalog 中的模型"]
    CatalogMatch --> StatusCalc["计算 provider 可用性/模型启用状态/工具能力"]
    StatusCalc --> IncludeOrNot{"是否可执行或必须保留"}
    IncludeOrNot -->|是| AddOption["加入选项集合"]
    IncludeOrNot -->|否| Discard["丢弃重复或内部 target"]
    AddOption --> Return["排序并返回 AgentModelOption 列表"]
    Discard --> Return
```

**图示来源**
- [agentModelOptions.ts:1-114](file://src/shared/utils/agentModelOptions.ts#L1-L114)

#### 2.2 Temporary conversation model override
虽然本文件的实现主体是构建 `AgentModelOption`，但结合整体设计，conversation-level temporary override 不应被视为新的 permanent settings：它应在运行请求前替换 “已冻结的 plan 所选模型”，而不去重写 default model 或 per-agent override。这一点体现在：
- planner 携带 `plan.route` 与 `plan.effectiveModelId`；
- capability probe 使用 resolved effective model 作为 target；
- runtime 再次校验 provider、model enabled、availability 后才执行请求。

因此推荐实现原则：
- `default model` 不变；
- `per-agent override` 不变；
- current conversation 只在本次 turn request envelope 内影响选择的 effective model；
- 如果 subagent沿用父模型，则必须显式继承 parent 的 effective model，但 **不继承 current conversation 的 temporary model**。

**本节来源**
- [agentModelOptions.ts:23-206](file://src/shared/utils/agentModelOptions.ts#L23-L206)
- [ProviderCapabilityProbeService.ts:47-93](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L47-L93)
- [RouteCapabilityResolver.ts:113-166](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L113-L166)

### 三、Effort、Fast 与 Max 的准确语义
#### 3.1 Effort 不是选择另一个 provider
Effort 在系统中表现为对单个 `EffectiveModel` 的控制项：
- `controls.fast`：是否进入 fast path；
- `controls.maxContext`：是否进入 max context tier；
- 两者都由 catalog 声明，并被 merge 成 resolved controls。

在 batch probe 准备阶段，会根据这三个状态决定探测项：
- 如果 state 为 selectable，则创建 pending item；
- 如果 state 为 unsupported，则创建 skipped item 并附带 detail；
- 支持同时探测 `fast + max-context` 的组合绑定。

这说明：
- Fast 和 Max 是在“同一个 model/route”范围内调整资源或上下文容量；
- 它们不会自动选择另一个 provider；
- 若某个 provider 有多个 compatible groups 或 routeOptions，那是路由选项问题，不属于 effort。

```mermaid
flowchart TD
    Entry(["准备批量探测"]) --> CheckEnabled["过滤启用的 provider 与 configured connection"]
    CheckEnabled --> LoadModels["加载 effective models"]
    LoadModels --> BuildItems["为每个 model 生成探针项目"]
    BuildItems --> DefaultItem["始终创建 default mode"]
    BuildItems --> MaxCheck{"maxContext.state == selectable?"}
    MaxCheck -->|是| AddMaxItem["添加 max-context 探测"]
    MaxCheck -->|unsupported| SkipMax["记录 max-context 不支持"]
    BuildItems --> FastCheck{"fast.state == selectable?"}
    FastCheck -->|是| AddFastItem["添加 fast 探测"]
    FastCheck -->|unsupported| SkipFast["记录 fast 不支持"]
    BuildItems --> BindCheck{"是否存在 fast+max-context binding?"}
    BindCheck -->|是| AddBindItem["添加 fast-max-context 联合探测"]
    AddDefault["default item"] --> FilterSkipped["过滤非 pending 项目"]
    AddMaxItem --> FilterSkipped
    SkipMax --> FilterSkipped
    AddFastItem --> FilterSkipped
    SkipFast --> FilterSkipped
    AddBindItem --> FilterSkipped
    FilterSkipped --> Done(["输出 batch items 并统计 modelCount/requestCount"])
```

**图示来源**
- [ProviderProbeBatchService.ts:60-150](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L60-L150)

**本节来源**
- [effectiveCatalogTypes.ts:20-55](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L20-L55)
- [ProviderProbeBatchService.ts:60-115](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L60-L115)
- [providerCapability.ts:94-158](file://src/shared/types/providerCapability.ts#L94-L158)

### 四、Capability Probing 机制
#### 4.1 如何判断 toolCalling、functionCalling、streaming、long context、fast path、max capacity
- `toolCalling`：来自 `EffectiveModel.toolCalling` 的 `supported`、`unsupported`、`unknown`。
- `functionCalling`：本仓库统一抽象为工具调用语义，并通过 adapter 支持特定 protocol；若协议无 native structured tool adapter，则不能仅凭 manifest 推断。
- `streaming`：取决于 `activeContracts.streaming.transport` 是否不是 `unknown`；否则工具调用可能被禁止。
- `long context`：由 `contextTiers` 与 `maxContext.control` 驱动；当 state 为 selectable 时才允许探测。
- `fast path`：由 `controls.fast.state` 驱动。
- `max capacity`：由 `controls.maxContext.state` 驱动。

```mermaid
classDiagram
    class RouteCapabilityResolver {
        +resolveAgentRouteCapability(provider, modelId, effectiveModel, requestPlan) AgentRouteCapability
    }
    class AgentRouteCapability {
        +string providerId
        +string modelId
        +string toolCallingMode
        +boolean supportsStreaming
        +boolean supportsToolResults
        +string toolCallingEvidence
        +boolean toolCallingUnverified
        +string visionInputMode
        +string structuredOutputMode
        +ProviderReasoningContract reasoningContract
    }

    RouteCapabilityResolver --> AgentRouteCapability : "生成"
```

**图示来源**
- [RouteCapabilityResolver.ts:113-184](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L113-L184)

**本节来源**
- [RouteCapabilityResolver.ts:1-200](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L1-L200)
- [providerCapability.ts:94-200](file://src/shared/types/providerCapability.ts#L94-L200)

#### 4.2 Unknown 与 Unsupported 的过滤规则
- `classifyAgentToolEligibility` 将模型分为 disabled、unavailable、internal、no-adapter、unsupported、budget-unknown、tools-unknown 与 executable。
- 只有 `executable` 且 picker 可见时，才会被列为 Agent/executable model；
- `Unknown` 会被视为未确认的工具调用能力，而不是 selectable 支持；
- `Unsupported` 会被明确排除；
- UI 展示时通常过滤掉不可见、internal、unavailable、unsupported 等项，而非把它们列为可选项。

**本节来源**
- [agentModelOptions.ts:63-114](file://src/shared/utils/agentModelOptions.ts#L63-L114)
- [RouteCapabilityResolver.ts:113-184](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L113-L184)

#### 4.3 Probe 执行与实际观测
`executeCapabilityProbe` 的核心流程：
1. 构建稳定的最小 promptPlan；
2. 指定 modelId；
3. 提供 `CAPABILITY_CHECK_TOOL`；
4. 限制最大 token；
5. 复用 agent route capability 中的 reasoning contract；
6. 开启 writesPromptCache；
7. 通过 `capability_probe_mode` 告知这是探测请求；
8. 最终通过 auxiliary request 管道执行，并返回 AssistantMessage。

成功或失败的观测都会被序列化并写入 observed catalog layer，用于后续 snapshot。

```mermaid
flowchart TD
    Input["CapabilityProbeExecution"] --> BuildPlan["buildProbePromptPlan()"]
    BuildPlan --> ExecuteAux["executeAuxiliaryRequest()"]
    ExecuteAux --> Result["AssistantMessage with usage"]
    Result --> RecordSuccess{"成功？"}
    RecordSuccess -->|是| WriteObserved["buildProbeSuccessPatch + recordObserved"]
    RecordSuccess -->|否| ClassifyFailure["分类失败并可能写失败观测"]
    WriteObserved --> SnapshotUpdate["下次 effective catalog 刷新中包含 observed"]
    ClassifyFailure --> SnapshotUpdate
```

**图示来源**
- [ProviderCapabilityProbeRuntime.ts:19-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L19-L71)
- [ProviderCapabilityProbeService.ts:90-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L90-L200)

**本节来源**
- [ProviderCapabilityProbeRuntime.ts:1-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L1-L71)
- [ProviderCapabilityProbeService.ts:47-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L47-L200)

### 五、任务调度：批量探测、取消、去重、重试与降级
#### 5.1 Batch 生命周期
`ProviderProbeBatchService` 维护单一内存批次：
- `prepare()`：从所有已启用且已配置的 provider 加载 saved catalog，为每个 model 构建 probe items；
- `start()`：转为 running，创建 AbortController；
- `cancel()`：ready 阶段直接标记 pending cancelled；running 阶段 abort 底层任务；
- `run()`：串行处理 items，跳过已被 denial 的 model；若 provider identity 变化则阻塞并更新 reason；
- 重试逻辑：retry run 只能重用上次未完成的结果；仅失败项可重新提交。

#### 5.2 去重与失效
- 批内使用 `${providerId}\0${modelId}` 计数唯一 model；
- 已拒绝的 account-model 会被设为 skipped；
- provider 配置变化后，旧 batch 会被 block，要求重新 prepare；
- `recordFailure` 中对 quota-exhausted 使用 60 秒瞬态配额抑制；
- entitlement denial 匹配 manifest 中的 `status/message` 规则，不会浪费网络重试。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Ready : "prepare()"
    Ready --> Running : "start()"
    Ready --> Cancelled : "cancel()"
    Running --> Cancelling : "cancel()"
    Cancelling --> Settled : "后台完成"
    Running --> Settled : "全部完成"
    Settled --> Idle : "reuse or new batch"
    Cancelled --> Idle : "dispose or restart"
```

**图示来源**
- [ProviderProbeBatchService.ts:117-249](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L117-L249)

**本节来源**
- [ProviderProbeBatchService.ts:33-249](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L33-L249)
- [ProviderCapabilityProbeService.ts:162-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L162-L200)

### 六、UI 一致性：Plan Confirmation Area、Model Selector 与 Execution List
组合器侧通过 `useComposerModelPickerOptions` 获取所有 executable providers，并对每个 provider 加载 effective catalog。模型只保留满足 `isComposerPickerModel` 的有效条目，然后映射到 `toComposerPickerOption`。

effort view 的类型与导航只区分 effort 与 models 两种视图，并不改变 underlying model/route 的选择。这意味着：
- 显示层可以切换 effort 滑块与 model list；
- 最终发送前的 execution plan 必须与 composer selected model 一致；
- 如果 catalog refresh 正在运行，should keep cached models visible 并显示 loading/failed/empty notice。

```mermaid
flowchart TD
    Providers["已连接 Provider 列表"] --> EachProvider["对每个 provider 调用 useEffectiveCatalogStore.load"]
    EachProvider --> Snapshot{"有 snapshot 吗？"}
    Snapshot -->|正在加载| ShowLoading["显示 loading 通知"]
    Snapshot -->|刷新中| KeepCached["保留缓存模型，标注 refreshing"]
    Snapshot -->|无模型且失败| ShowFailed["显示 failed 通知"]
    Snapshot -->|有模型| MapOptions["过滤并转换 ComposerPickerOption"]
    MapOptions --> FlatList["扁平化为全局选择器选项"]
    ShowLoading --> FlatList
    KeepCached --> FlatList
    ShowFailed --> FlatList
    ShowEmpty["empty notice"] --> FlatList
```

**图示来源**
- [useComposerModelPickerOptions.ts:14-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L14-L74)
- [composerModelEffortView.ts:1-8](file://src/renderer/features/composer/composerModelEffortView.ts#L1-L8)

**本节来源**
- [useComposerModelPickerOptions.ts:14-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L14-L74)
- [composerModelEffortView.ts:1-8](file://src/renderer/features/composer/composerModelEffortView.ts#L1-L8)

## 依赖关系分析
以下依赖图聚焦主流程中的模块耦合：

```mermaid
graph LR
    Types["shared/types<br/>providerCapability.ts<br/>settings.ts<br/>llm.ts"] --> SettingsSvc["EffectiveCatalogService"]
    SettingsSvc --> Picker["useComposerModelPickerOptions"]
    Picker --> Planner["agentModelOptions.ts"]
    Planner --> Resolver["RouteCapabilityResolver"]
    Planner --> ProbeBatch["ProviderProbeBatchService"]
    ProbeBatch --> ProbeSvc["ProviderCapabilityProbeService"]
    ProbeSvc --> ProbeRuntime["ProviderCapabilityProbeRuntime"]
    ProbeRuntime --> Observation["Observed evidence"]
```

**图示来源**
- [providerCapability.ts:23-200](file://src/shared/types/providerCapability.ts#L23-L200)
- [settings.ts（协议定义）:1-180](file://src/shared/types/settings.ts#L1-L180)
- [llm.ts（协议常量）:1-113](file://src/shared/constants/llm.ts#L1-L113)
- [effectiveCatalogTypes.ts:1-137](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L137)
- [AgentModelOptions.ts:1-200](file://src/shared/utils/agentModelOptions.ts#L1-L200)
- [RouteCapabilityResolver.ts:1-200](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L1-L200)
- [ProviderProbeBatchService.ts:33-150](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L33-L150)
- [ProviderCapabilityProbeService.ts:47-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L47-L200)
- [ProviderCapabilityProbeRuntime.ts:1-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L1-L71)

## 性能与探测调度策略
### 避免 O(n) 全量大目录探测
- 批量准备时，先按 provider 过滤 enabled 与 isConfigured；
- 已经 denied 或 unavailable 的 model 会提前转为 skipped；
- 只生成 pending 状态的 probe items；
- 重复调用 retry 应复用上次已完成的 item，避免重跑成功项。

### 缓存 Table 与 TTL
- EffectiveCatalogService 维护 discovery/entitlement/observed 持久化状态；
- discovery TTL 固定为 24 小时；
- transient quota exhaustion 会在 60 秒内抑制重试；
- observe layer 的 observation TTL 也为 24 小时；
- invalidation 会清理最近请求并触发 refresh；
- renderer 侧 keep cached models visible 直到 load 完成。

### 取消与卸载
- 批管理器使用 `AbortController` 和 `AbortSignal`；
- cancel ready 阶段只改状态；
- cancel running 阶段 abort 子任务；
- unmounted 或切换 tab 时应 dispose batch；
- provider identity 或 activeAccountId 变化后会 block 后续 item，提示重建 batch。

### Backoff 与 Retry
- `refreshBackoff` 与 transient quota 共同降低高频 provider 刷新成本；
- quota-exhausted 失败被分类为 defer 60s；
- entitlement denial matcher 可跳过已知状态码与消息模式；
- firstLoad 保证没有 discovery 的路由不会阻塞已有缓存响应。

**本节来源**
- [EffectiveCatalogService.ts:1-160](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L160)
- [ProviderProbeBatchService.ts:117-249](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts#L117-L249)
- [ProviderCapabilityProbeService.ts:144-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L144-L200)
- [useComposerModelPickerOptions.ts:14-74](file://src/renderer/features/composer/useComposerModelPickerOptions.ts#L14-L74)

## 常见问题与诊断步骤
### 常见问题

| 现象 | 原因 | 建议 |
|---|---|---|
| Fast 被误判为不支持 | `controls.fast.state` 已是 unsupported，或用户覆盖导致 fixed/blocked | 检查 effective catalog provenance 与控制项来源 |
| Max 表示容量但不保证工具调用 | max-context 只是上下文 tier，不是 toolCalling | 同时检查 `toolCalling` 和 reasoning/tool loop contract |
| 同一 provider 下有多个 compatible groups | 路由基于 protocol 和 compatibility group | 查看 `route.protocol`、`route.contracts.reasoning.compatibilityGroup` |
| subagent 沿用父模型但忽略对话临时覆盖 | temporary override 仅限当前 conversation turn envelope | 明确继承父 model，但不复制 current conversation temporary model |
| capability probe 被频繁重试 | quota exhaustion 或未正确分类 entitlement denial | 查看 failure kind 与 observed error patch |
| UI 选择器与执行计划不一致 | composition step 没有冻结 plan 或 reused stale selection | 在 send 前比较 selected option、plan modelId、envelope modelId |

### 推荐诊断步骤
1. 查看 EffectiveCatalog：
   - 定位目标 providerId/modelId；
   - 确认 `route.protocol`、`preferredRouteOptionId`、`availability`；
   - 查看 `controls.fast` 与 `controls.maxContext` 的 resolved state；
   - 查看 `provenance` 以确定字段来源。
2. 查看 planning logs：
   - model selection options 的来源；
   - default model、per-agent override、temporary override 是否按预期生效；
   - final route、route option、execution binding；
   - RequestPlan 携带的 frozen route 与 contracts。
3. 查看 capability probe result：
   - mode：default、max-context、fast、fast-max-context；
   - success/failure；
   - HTTP status 与 message pattern；
   - effectiveModelId、serviceTier、usage tokens；
   - observed patch 是否写入 catalog。
4. 查看最终 turn request envelope：
   - modelId 是否与 composer selected model 一致；
   - effort/fast/max-context 是否传入；
   - tool calls/streaming/reasoning contract 是否与 resolveAgentRouteCapability 一致；
   - 是否正确禁用 text-only fallback。

**本节来源**
- [agentModelOptions.ts:23-206](file://src/shared/utils/agentModelOptions.ts#L23-L206)
- [ProviderCapabilityProbeService.ts:47-200](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeService.ts#L47-L200)
- [ProviderCapabilityProbeRuntime.ts:19-71](file://src/main/agent-runtime/capabilities/ProviderCapabilityProbeRuntime.ts#L19-L71)
- [RouteCapabilityResolver.ts:92-200](file://src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts#L92-L200)

## 结论
RDC Agent 的能力探测系统将“静态 catalog”“运行时观察”“用户覆盖”“请求计划”与“真正 API 探测”解耦。路由、effort、fast、max 和能力探测分别承担不同职责：
- 路由负责协议、endpoint 与合同；
- effort 负责同一模型范围内的能力调整；
- 能力探测负责验证 provider 端真实行为；
- planning 阶段冻结执行上下文，避免 UI 继续漂移；
- observation 层把探测证据沉淀进 catalog，减少未来全量探测成本。

实现时最重要的原则是：**不猜测未知能力、不把 capacity 等价于 tool calling、不在 UI 与执行之间保留两个独立选择源。** 所有选择都应回到 EffectiveCatalog、RequestPlan 与最终 request envelope 进行比对验证。