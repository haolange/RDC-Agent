# Provider 事实分层与 Effective Catalog

<cite>
**本文引用的文件**   
- [ARCHITECTURE.md](file://ARCHITECTURE.md)
- [manifestLoader.ts](file://src/main/provider-catalog/manifestLoader.ts)
- [catalogCompiler.ts](file://src/main/provider-catalog/catalogCompiler.ts)
- [ProviderCatalogRegistry.ts](file://src/main/provider-catalog/ProviderCatalogRegistry.ts)
- [implementationRegistry.ts](file://src/shared/provider-catalog/implementationRegistry.ts)
- [catalogManifestSchema.ts](file://src/shared/provider-catalog/catalogManifestSchema.ts)
- [modelManifestSchema.ts](file://src/shared/provider-catalog/modelManifestSchema.ts)
- [modelsOverrideSchema.ts](file://src/shared/provider-catalog/modelsOverrideSchema.ts)
- [providerContracts.ts](file://src/shared/provider-catalog/providerContracts.ts)
- [effectiveCatalogTypes.ts](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts)
- [effectiveCatalogMerge.ts](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts)
- [EffectiveModelResolver.ts](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts)
- [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [amazon-bedrock.json](file://src/shared/provider-catalog/manifests/surfaces/amazon-bedrock.json)
- [gitlab.json](file://src/shared/provider-catalog/manifests/surfaces/gitlab.json)
- [sap-ai-core.json](file://src/shared/provider-catalog/manifests/sap-ai-core.json)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与事实边界](#项目结构与事实边界)
3. [核心概念：三层合成 Effective Catalog](#核心概念三层合成-effective-catalog)
4. [关键组件职责边界](#关键组件职责边界)
5. [装载与编译流程](#装载与编译流程)
6. [有效模型解析与安全字段](#有效模型解析与安全字段)
7. [能力探测与变更通知](#能力探测与变更通知)
8. [典型 Provider 示例](#典型-provider-示例)
9. [查询接口与常见用例](#查询接口与常见用例)
10. [性能与安全取舍](#性能与安全取舍)
11. [故障排查指南](#故障排查指南)
12. [结论](#结论)

## 引言
本文聚焦 Provider Catalog 的“事实分层”机制，解释为什么 manifest、discovery 与 user models.json 不能被视为同等事实，以及它们如何合并成 `EffectiveCatalog`。文档面向两类读者：需要理解系统不变量的开发者，以及希望正确使用 API 来查询 availableModels、supportedModels 和能力探测结果的应用层。

核心规则来自架构裁决文件：  
- **manifest 是 baseline truth（基线真值）**；  
- **discovery 是 candidate validation（候选验证）**；  
- **user models.json 覆盖是 explicit override with provenance（带来源的显式覆盖）**；  
- 三者合成 `EffectiveCatalog`。

用户覆盖不得改变安全字段，包括 `route.protocol`、`authSchemaId`、`adapterId`、`compatibilityGroup`、`carrier`，也不能改变标识类字段如 `catalog.fingerprint`。对于未知或不受支持的模型，系统采用 fail-closed：不把它们暴露为用户可选能力。

**章节来源**
- [ARCHITECTURE.md:1-200](file://ARCHITECTURE.md#L1-L200)

## 项目结构与事实边界
代码将“声明式数据”和“可执行实现”严格分离：

| 层次 | 位置 | 职责 | 是否由用户编辑 |
|---|---|---|---|
| Manifest 声明 | `src/shared/provider-catalog/manifests/**` | 身份、profile、surface、模型、路由、发现策略 | 否 |
| Schema 定义 | `src/shared/provider-catalog/*.ts` | Zod 类型与校验边界 | 否 |
| 注册表/适配器 | `src/shared/provider-catalog/implementationRegistry.ts` | 协议到适配器的闭表映射 | 否 |
| 装载与编译 | `src/main/provider-catalog/manifestLoader.ts`、`catalogCompiler.ts` | 读取 JSON、合并契约、生成索引 | 否 |
| 运行时注册表 | `src/main/provider-catalog/ProviderCatalogRegistry.ts` | 提供冻结后的 surface 快照 | 否 |
| Effective Catalog 合成 | `src/main/settings/provider-catalog/effectiveCatalogMerge.ts`、`EffectiveModelResolver.ts` | 分层合并、provenance、变更指纹 | 部分 |
| 缓存与通知 | `src/main/settings/provider-catalog/EffectiveCatalogService.ts` | 发现 TTL、订阅者、回退负载 | 否 |
| 用户覆盖 | 应用状态根下的 models.json | 仅允许白名单字段覆盖 | 是 |

```mermaid
graph TB
    Manifest["共享清单 JSON<br/>identities / profiles / surfaces"] --> Loader["清单装载器<br/>manifestLoader.ts"]
    Loader --> Compiler["清单编译器<br/>catalogCompiler.ts"]
    Compiler --> Registry["运行期注册表<br/>ProviderCatalogRegistry.ts"]
    Resolver["有效模型解析器<br/>EffectiveModelResolver.ts"] --> Registry
    Override["用户覆盖 models.json<br/>modelsOverrideSchema.ts"] --> Merge["分层合并<br/>effectiveCatalogMerge.ts"]
    Discovery["发现层 discovery<br/>EffectiveCatalogService.ts"] --> Merge
    RuntimeState["持久化状态<br/>PersistedCatalogState"] --> Merge
    Merge --> Snapshot["有效目录快照<br/>EffectiveCatalogSnapshot"]
```

**图表来源**
- [manifestLoader.ts:1-28](file://src/main/provider-catalog/manifestLoader.ts#L1-L28)
- [catalogCompiler.ts:1-70](file://src/main/provider-catalog/catalogCompiler.ts#L1-L70)
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [effectiveCatalogMerge.ts:1-60](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L60)
- [EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)

**章节来源**
- [manifestLoader.ts:1-28](file://src/main/provider-catalog/manifestLoader.ts#L1-L28)
- [effectiveCatalogTypes.ts:1-137](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L137)

## 核心概念：三层合成 Effective Catalog
`EffectiveCatalogRequest` 明确表达每个参与层：

| 层 | 字段 | 含义 | 安全性 |
|---|---|---|---|
| catalog | `catalog.models` | manifest 中已编译的模型事实 | 基线真相 |
| discovery | `discovery` | 运行时 discover 的候选模型 | 候选验证 |
| overlay | `overlay` | 其他叠加证据（如 entitlement） | 元数据增强 |
| observed | `observed` | 实际观测到的能力探针结果 | 运行时证据 |
| user / userOverride | `user`、`userOverride` | 用户的显式覆盖 | 受限白名单 |
| providerAvailability | `providerAvailability` | Provider 连接可用性 | 连接层 |

合成后每个模型都是 `EffectiveModel`：它不仅包含可用性与路由，还携带 `provenance`，说明每个字段的来源、修订版本、时间戳和冲突信息。这种设计使 UI 可以显示“模型来自 manifest、account catalog、observation 还是用户覆盖”，并让诊断工具追溯差异。

```mermaid
flowchart TD
    Start(["合成入口"]) --> BuildBase["构建基础模型贡献<br/>manifest + fallback route"]
    BuildBase --> ApplyDiscovery["应用 discovery 候选与 admission"]
    ApplyDiscovery --> ApplyOverlay["应用 overlay / entitlement"]
    ApplyOverlay --> ProbeObserved["合并 observed 能力探测证据"]
    ProbeObserved --> ApplyOverride["应用 userOverride 白名单覆盖"]
    ApplyOverride --> AuditFailClosed["未知/unsupported 时 fail-closed"]
    AuditFailClosed --> Proveance["写入 provenance 与 revision"]
    Proveance --> End(["EffectiveModel 输出"])
```

**图表来源**
- [effectiveCatalogMerge.ts:1-60](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L60)
- [effectiveCatalogTypes.ts:70-120](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L70-L120)

**章节来源**
- [effectiveCatalogTypes.ts:1-137](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L137)
- [effectiveCatalogMerge.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L200)

## 关键组件职责边界
### catalog manifest
manifest 位于 `src/shared/provider-catalog/manifests`，是只读部署产物的一部分。它声明：
- `identities`：供应商身份；
- `profiles`：路由机制、契约、控制项等共享 profile；
- `surfaces`：具体服务表面，包括 `routes`、`discovery`、`connectionSchema`、`factSources`、`models` 等。

Surface 中的路由通过 adapter、protocol 和 baseUrl 定义请求形态；发现策略则决定如何从账户或远端目录收集候选模型。

**章节来源**
- [catalogManifestSchema.ts:1-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L1-L200)
- [modelManifestSchema.ts:1-120](file://src/shared/provider-catalog/modelManifestSchema.ts#L1-L120)

### schema compiler
编译器接受 `loadProviderCatalogManifestInput` 输出的三部分清单，执行以下任务：
- 校验 identity/profile/surface JSON；
- 将 surface 的 route 契约与 profile 合并；
- 对未声明 contracts 的路由使用 `createFailClosedProviderContracts` 作为安全基线；
- 去重 id；
- 计算 `catalogRevision` 与稳定指纹；
- 产出 `CompiledProviderCatalogIndex`，并在后续按 surface id 懒加载 `CompiledProviderSurface`。

该组件是“JSON 事实 → 强类型运行时对象”的关键转换点。

**章节来源**
- [catalogCompiler.ts:1-120](file://src/main/provider-catalog/catalogCompiler.ts#L1-L120)

### registry
`ProviderCatalogRegistry.ts` 是运行期读取端：
- 通过虚拟模块加载预编译的 catalog index；
- 提供 `getProviderCatalogRevision()`；
- 提供 `listProviderSummaries()`、`getProviderSurfaceSummary()`、`getLoadedProviderSurface()`、`getProviderModelDefinitions()` 等只读接口；
- 所有返回结构被 `deepFreeze` 冻结，避免并发改写；
- surface 按 id 懒加载，并校验其 `catalogRevision` 与 index 一致。

**章节来源**
- [ProviderCatalogRegistry.ts:1-200](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L200)

### resolver
`EffectiveModelResolver` 负责根据当前 connection、catalog 定义、用户设置与覆盖构建单个 model 的贡献。它还会根据 model 在 manifest 里的 `routeOptions` 决定默认协议、baseUrl、headers 和 contracts，并调用 `planModelRequest` 进入计划阶段。

**章节来源**
- [EffectiveModelResolver.ts:1-200](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L1-L200)

### adapter
`implementationRegistry.ts` 维护协议到 `ProviderOperationBuilderId` 的闭表映射：
- `getProviderAdapterImplementation`、`providerAdapterSupportsProtocol`、`providerAdapterIdForProtocol`；
- 每个适配器有确定的 transport（http 或 sdk）与一组支持协议；
- protocol 到 adapter 的反查要求精确匹配一个实现，否则抛出错误。

这个设计确保 manifest 只能引用已知适配器，而不能随意绑定任意执行路径。

**章节来源**
- [implementationRegistry.ts:1-191](file://src/shared/provider-catalog/implementationRegistry.ts#L1-L191)

### model route
route 出现在 surface 的 `routes` 数组中，固定以下关键事实：
- `protocol`；
- `adapterId`；
- `baseUrl`；
- `headers`；
- 所属 surface 的 contracts；
- `protocolOwner`。

用户可在有限条件下覆盖 baseUrl，但不能修改上述安全关键字段；否则会破坏 adapter 选择、认证模式或契约一致性。

**章节来源**
- [catalogManifestSchema.ts:120-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L120-L200)
- [effectiveModelResolver.ts:40-120](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L40-L120)

## 装载与编译流程
### 步骤一：清单装载
`loadProviderCatalogManifestInput` 同步读取三个目录中的所有 JSON：
1. 列举 `identities`、`profiles`、`surfaces`；
2. 按文件名排序；
3. 逐个 `readFileSync` 并 `JSON.parse`；
4. 汇总为 `ProviderCatalogCompileInput`。

`listProviderCatalogManifestFiles` 用于诊断，列出所有 manifest 文件路径。

```mermaid
flowchart TD
    ReadDir["递归读取 manifests/{identities,profiles,surfaces}"] --> SortFiles["按文件名排序"]
    SortFiles --> ParseJson["逐文件解析 JSON"]
    ParseJson --> CompileInput["组装 ProviderCatalogCompileInput"]
    CompileInput --> Next["传给 compiler"]
```

**图表来源**
- [manifestLoader.ts:1-28](file://src/main/provider-catalog/manifestLoader.ts#L1-L28)

**章节来源**
- [manifestLoader.ts:1-28](file://src/main/provider-catalog/manifestLoader.ts#L1-L28)

### 步骤二：schema 编译
compiler 的主要过程：
1. 用 manifest schema 校验 identity、profile、surface；
2. 按 surface 合并 route 契约：若 route 直接声明 contracts 则报错，应继承 profile 并通过 `contractOverrides` 覆盖；
3. 若无 profile routeMechanism，则使用协议对应的 `createFailClosedProviderContracts` 构建保守契约；
4. 校验 model、alias、executionBinding；
5. 生成 `CompiledProviderCatalogIndex`，其中包含 `catalogRevision`、模型计数与各 surface summary；
6. 编译后的 surface 由 ProviderCatalogRegistry 以 `catalogRevision` 校验后释放给消费者。

**章节来源**
- [catalogCompiler.ts:1-200](file://src/main/provider-catalog/catalogCompiler.ts#L1-L200)
- [providerContracts.ts:1-65](file://src/shared/provider-catalog/providerContracts.ts#L1-L65)
- [ProviderCatalogRegistry.ts:60-140](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L60-L140)

## 有效模型解析与安全字段
### 同一 provider 下 enabled 与 capability probing 的关系
EffectiveCatalog 不是简单布尔启用列表。它对同一 model 同时维持：
- **enabled**：manifest 或覆盖决定是否把它视为候选；
- **availability**：available / unknown / unavailable；
- **capability probes**：toolCalling、visionInput、structuredOutput、fast、maxContext、reasoning；
- **route 与 routeOptions**：默认路由和多协议备选；
- **provenance**：每个值的来源、revision、时间戳与冲突信息。

因此，“enabled model 候选”不等于“已经探测成功的可执行选项”。UI 应分别展示：
- availableModels：候选集合；
- supportedModels：具有真实 supported 能力证据且可用于目标 agent 的集合；
- capabilityProbeResults：观察层证据，例如 probe 报告 toolCalling=unknown。

```mermaid
classDiagram
    class EffectiveModel {
        +string providerId
        +string modelId
        +string label
        +boolean enabled
        +string availability
        +ModelRoute[] routeOptions
        +ReasoningControl reasoning
        +CapabilityState toolCalling
        +CapabilityState visionInput
        +CapabilityState structuredOutput
        +Evidence[] provenance
        +string routeRevision
    }

    class CatalogLayerContribution {
        +string source
        +string observedAt
        +string sourceRevision
        +string protocol
        +ModelContribution[] models
    }

    EffectiveModel --> CatalogLayerContribution : "由多层合并而成"
```

**图表来源**
- [effectiveCatalogTypes.ts:20-70](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L20-L70)
- [effectiveCatalogMerge.ts:80-160](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L80-L160)

**章节来源**
- [effectiveCatalogMerge.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L200)
- [effectiveCatalogTypes.ts:1-120](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L120)

### 禁止用户覆盖的安全字段
`ModelOverrideSchema` 使用 Zod 的 strict 语义，只允许以下白名单字段：
- `contextWindow`
- `maxTokens`
- `reasoning`
- `input`
- `cost`
- `status`

注释明确记录禁止覆盖的字段：
- `route.protocol`
- `authSchemaId`
- `adapterId`
- `endpointClass`
- `catalogOwnership`
- `compatibilityGroup`
- `artifactFormat`
- `carrier`

此外，`catalog.fingerprint`、`identityId`、`surface.id` 等 identity 相关字段也属于 manifest 基准事实，不应被用户覆盖。任何非法键都会触发 schema 校验失败。

**章节来源**
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)

### fail-closed 判定逻辑
fail-closed 在本子系统中有三种主要体现：

1. **契约缺失时使用未知契约**  
   当路由没有有效的 profile mechanism 时，编译器创建 fail-closed 的 `ProviderContractBundle`：兼容性组为 `none`，reasoning 语义为 `unknown`，streaming/toolLoop/cache 等均为未知或不传播。这意味着未知契约不会自动获得宽松的行为。

2. **未知/unsupported 模型不可选**  
   架构裁决明确说明：agent 可执行模型必须满足 `toolCalling.supported` 与结构化 tool adapter 已实现；`unknown` 与 `unsupported` 不是选择项。已有持久化覆盖指向这些状态时，应 fail-closed 并给出同 provider 的已验证候选。

3. **发现条目需经 admission**  
   持久化的 discovery 与 observed 数据会由 `enforceDiscoveryAdmission` 清理，防止不受 admit 规则的模型污染目录。

```mermaid
flowchart TD
    Input["候选模型"] --> Protocol{"协议/适配器已注册?"}
    Protocol -->|否| Unknown["设为 unknown"]
    Protocol -->|是| Capability{"toolCalling 是否为 supported?"}
    Capability -->|否| NotAvailable["不可作为 Agent 可执行选项"]
    Capability -->|是| Admission{"通过 discovery admission?"}
    Admission -->|否| Remove["移除候选"]
    Admission -->|是| Available["加入 effective model"]
    Unknown --> FailClosed["fail-closed：不暴露为用户选项"]
    NotAvailable --> FailClosed
    Remove --> FailClosed
    Available --> Final["最终可选项"]
```

**图表来源**
- [providerContracts.ts:1-65](file://src/shared/provider-catalog/providerContracts.ts#L1-L65)
- [effectiveCatalogService.ts:80-140](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L80-L140)
- [ARCHITECTURE.md:100-180](file://ARCHITECTURE.md#L100-L180)

**章节来源**
- [providerContracts.ts:1-65](file://src/shared/provider-catalog/providerContracts.ts#L1-L65)
- [ARCHITECTURE.md:100-180](file://ARCHITECTURE.md#L100-L180)

## 能力探测与变更通知
### EffectiveCatalogService
`EffectiveCatalogService` 是有效目录的生命周期服务：
- 接收 `EffectiveCatalogRequest`；
- 按 `(providerId, accountId, protocol)` 生成缓存 key；
- 如果已有发现且未过 TTL，直接返回快照；
- 否则异步刷新 discovery；
- 提供 `subscribe` 与 `invalidateDiscovery`；
- 持久化状态包含 discoveries、entitlements、observed；
- 对频繁刷新使用 backoff，并为 UI 提供稳定的最新快照。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Service as "EffectiveCatalogService"
    participant State as "持久化状态"
    participant Discovery as "发现加载器"

    Caller->>Service: getSnapshot(request)
    Service->>State: 读取缓存与 TTL
    alt 缓存命中
        Service-->>Caller: 返回快照
    else 过期或缺失
        Service->>State: 尝试异步刷新 discovery
        Service-->>Caller: 返回当前快照
        Discovery-->>Service: 新 layer
        Service->>State: 写入 discoveries / observed
        Service->>Caller: 通过 listener 推送变更
    end
```

**图表来源**
- [EffectiveCatalogService.ts:80-220](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L80-L220)

**章节来源**
- [EffectiveCatalogService.ts:1-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L200)

### catalogRevision 的作用
`catalogRevision` 来自 compiler 对 manifest 的稳定哈希，而不是普通 timestamps。它参与两个关键位置：
1. 编译后的 surface 与 index 的 `catalogRevision` 必须一致，否则加载失败；
2. effective catalog merge 会为 model、route、layer 计算 `revisionFor`，用于比较变更与更新 `catalogProjectionRevision`。

注意：只有真正影响可执行/可选择语义的变更才应更新 revision。仅修改 provenance timestamp 通常不改变有效目录语义，应避免误触发大体积 UI 更新。

**章节来源**
- [catalogCompiler.ts:60-120](file://src/main/provider-catalog/catalogCompiler.ts#L60-L120)
- [effectiveCatalogMerge.ts:20-60](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L20-L60)
- [ProviderCatalogRegistry.ts:60-110](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L60-L110)

## 典型 Provider 示例

### AWS Bedrock
Bedrock surface 的核心要点：
- identity：`amazon-bedrock`；
- profile：`multi-protocol`；
- adapterIds：`openai-compatible`、`openai-responses`；
- authSchemaId：`aws-bedrock`；
- discoveryPolicyId：`openai-compatible`；
- routes：`OpenAICompatibleChatCompletions` 与 `OpenAIResponses`；
- connectionSchema 支持 bearer token、access key、profile 及环境变量组合；
- models 默认为空，依赖 custom parser 发现的 OpenAI-compatible catalog。

```mermaid
graph LR
    Identity["amazon-bedrock.identity"] --> Surface["amazon-bedrock.surface"]
    Surface --> Route1["OpenAICompatibleChatCompletions"]
    Surface --> Route2["OpenAIResponses"]
    Surface --> Adapter1["openai-compatible"]
    Surface --> Adapter2["openai-responses"]
    Surface --> Auth["aws-bedrock.auth"]
    Surface --> Discovery["custom-parser: openai-compatible"]
```

**图表来源**
- [amazon-bedrock.json:1-154](file://src/shared/provider-catalog/manifests/surfaces/amazon-bedrock.json#L1-L154)
- [implementationRegistry.ts:1-191](file://src/shared/provider-catalog/implementationRegistry.ts#L1-L191)

**章节来源**
- [amazon-bedrock.json:1-154](file://src/shared/provider-catalog/manifests/surfaces/amazon-bedrock.json#L1-L154)

### SAP AI Core
SAP AI Core surface 的核心要点：
- identity：`sap-ai-core`；
- profile：`multi-protocol`；
- adapterIds：`sap-ai-core-orchestration`、`sap-ai-core-foundation-models`；
- authSchemaId：`sap-ai-core`；
- discoveryPolicyId：`sap-ai-core-deployments`；
- routes：`SapAiCoreOrchestration` 与 `SapAiCoreFoundationModels`；
- connectionSchema 要求 AICORE 服务密钥与 API URL；
- manifest 内已包含若干 model，包括 Claude Opus 等，并区分 orchestration 与 foundation models 路由选项。

```mermaid
graph LR
    Surface["sap-ai-core.surface"] --> Orchestration["SapAiCoreOrchestration"]
    Surface --> Foundation["SapAiCoreFoundationModels"]
    Orchestration --> AdapterO["sap-ai-core-orchestration"]
    Foundation --> AdapterF["sap-ai-core-foundation-models"]
    AdapterO --> ProtocolO["SapAiCoreOrchestration"]
    AdapterF --> ProtocolF["SapAiCoreFoundationModels"]
```

**图表来源**
- [sap-ai-core.json:1-200](file://src/shared/provider-catalog/manifests/sap-ai-core.json#L1-L200)
- [implementationRegistry.ts:60-160](file://src/shared/provider-catalog/implementationRegistry.ts#L60-L160)

**章节来源**
- [sap-ai-core.json:1-250](file://src/shared/provider-catalog/manifests/sap-ai-core.json#L1-L250)

### GitLab Duo
GitLab surface 的核心要点：
- identity：`gitlab`；
- profile：`gitlab-duo`；
- adapterIds：`gitlab-duo`；
- authSchemaId：`declarative-api-key`；
- discoveryPolicyId：`gitlab-duo-direct-access`；
- routes：`GitLabDuo`；
- 模型示例中包含 duo-chat-opus-4-5、duo-chat-opus-4-8 等，并带有 toolCalling/visionInput 能力；
- discovery strategy 是自定义 parser，表示通过 GitLab 平台能力发现候选。

```mermaid
graph LR
    Surface["gitlab.surface"] --> Route["GitLabDuo"]
    Route --> Adapter["gitlab-duo"]
    Adapter --> Protocol["GitLabDuo"]
    Surface --> Discovery["gitlab-duo-direct-access"]
```

**图表来源**
- [gitlab.json:1-120](file://src/shared/provider-catalog/manifests/surfaces/gitlab.json#L1-L120)
- [implementationRegistry.ts:60-90](file://src/shared/provider-catalog/implementationRegistry.ts#L60-L90)

**章节来源**
- [gitlab.json:1-120](file://src/shared/provider-catalog/manifests/surfaces/gitlab.json#L1-L120)

## 查询接口与常见用例

### 查询 availableModels
建议流程：
1. 使用 `ProviderCatalogRegistry.getProviderCatalogModelSummaries(providerId)` 获取 compiled model summary；
2. 过滤 `selection.pickerVisibility !== 'internal'` 的模型；
3. 结合 effective catalog 的 `enabled`、`presencePolicy` 和 `availability`；
4. 对于 `account-entitled` 且 manifest 标记 available 的情况，注意有效 availability 可能降级为 `unknown`。

注意事项：
- manifest summary 不代表账户已授权；
- effective catalog 才能反映连接可用性；
- “available” 不应直接等同于“Agent 可执行”。

### 查询 supportedModels
更严格的流程：
1. 从 effective catalog 获取 `EffectiveModel`；
2. 筛选 `enabled` 且可用性不为 `unavailable`；
3. 检查 toolCalling、visionInput、structuredOutput 等是否等于 `supported`；
4. 针对 agent tool 调用，还需验证结构化 tool adapter 是否存在；
5. 对未知推理档位或未知 capability，不要盲目当作可执行。

### 查询 capability probes
能力探测结果属于 `observed` 层：
- 在 `EffectiveCatalogService` 中，observed 会被 normalizer 规范化并持久化；
- `observeModelEvidence` 或 `ProviderProbeBatchService` 等能力探针子系统会写入 `observed`；
- effective catalog merge 会把 observed 与 catalog/discovery/user 合并，并用 `CapabilityEvidence` 标注来源；
- 如果探测尚未完成，字段通常保持 `unknown`；UI 应提示“探测中”或“无法确定”，而不是把 `unknown` 渲染为成功。

```mermaid
flowchart TD
    Fetch["获取 EffectiveCatalogSnapshot"] --> CheckEnabled["筛选 enabled 模型"]
    CheckEnabled --> CheckSupported{"工具能力已证明?"}
    CheckSupported -->|是| AddCandidate["加入 supported 候选"]
    CheckSupported -->|否| KeepUnknown["保留 unknown"]
    KeepUnknown --> Observed["检查 observed 层"]
    Observed --> UI{"UI 需要即时反馈?"}
    UI -->|是| ShowProbe["显示探测进度或未决状态"]
    UI -->|否| WaitCache["等待批量探测完成"]
    AddCandidate --> Ready["可作为工具执行模型"]
```

**图表来源**
- [effectiveCatalogTypes.ts:1-120](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L120)
- [EffectiveCatalogService.ts:80-220](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L80-L220)

**章节来源**
- [ProviderCatalogRegistry.ts:180-200](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L180-L200)
- [effectiveCatalogMerge.ts:1-160](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L160)

## 性能与安全取舍
| 取舍 | 保守方案 | 风险 |
|---|---|---|
| manifest 缓存 vs 重新 discovery | 使用 cached catalog index 和 frozen surface；discovery 通过 TTL 和 backoff 控制 | 旧 manifest 未及时生效时，需依靠新的 `catalogRevision` 触发刷新 |
| 批量探测 vs UI 即时反馈 | 批量探测内存串行、按账号和配置身份组织，可取消并等待请求释放；UI 先返回未知状态 | 即时反馈可能显示 pending/unknown，需要清晰 UX |
| 未知能力 | 设为 unknown，不出现在 agent 可执行选项中 | UI 可能看起来“缺少能力”，但这是安全预期行为 |
| unsupported 模型 | 从可执行选项中剔除，保留候选但不暴露 | 用户无法选择，除非底层能力变化 |
| 用户覆盖 | 白名单限制字段 | 功能较少，但避免了协议/适配器/认证/连续性污染 |
| 缓存发现结果 | 减少重复远端请求 | state 中 observed/discoveries 必须经 admission 清洗，避免过期或恶意 entry |

EffectiveCatalogService 的 TTL 默认为一天：`DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000`。这适合大多数 account catalog 场景，但不意味着 manifest 更新也应等待 24 小时；manifest 变更应由 `catalogRevision` 驱动索引重建，并由 setting service 触发 effective catalog 刷新。

**章节来源**
- [effectiveCatalogTypes.ts:1-30](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L30)
- [EffectiveCatalogService.ts:1-120](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L120)
- [architectural rules in ARCHITECTURE.md](file://ARCHITECTURE.md#L120-L220)

## 故障排查指南

### 问题一：manifest 文件语法错误
**现象**
- 应用启动时报错；
- 某个 provider surface 不存在；
- catalog index 无效或编译失败。

**排查步骤**
1. 使用 `listProviderCatalogManifestFiles` 确认所有 manifest 路径；
2. 检查 JSON 是否完整闭合、键名是否符合 schema；
3. 检查 `identityIds`、`profileId`、`adapterIds`、`authSchemaId` 是否指向已注册的实体；
4. 检查 surface 的 `routes` 是否包含合法 `protocol`、`adapterId`、`baseUrl`；
5. 如果 route 声明 `contracts`，改为继承 profile 并使用 `contractOverrides`。

**相关实现参考**
- [manifestLoader.ts:9-27](file://src/main/provider-catalog/manifestLoader.ts#L9-L27)
- [catalogCompiler.ts:120-220](file://src/main/provider-catalog/catalogCompiler.ts#L120-L220)

**章节来源**
- [manifestLoader.ts:1-28](file://src/main/provider-catalog/manifestLoader.ts#L1-L28)
- [catalogCompiler.ts:100-220](file://src/main/provider-catalog/catalogCompiler.ts#L100-L220)

### 问题二：schema 版本不兼容
**现象**
- 编译或解析抛错；
- 某些 fieldFactSource 找不到对应 factSource；
- contractOverrides 语义不符合预期。

**排查步骤**
1. 对照 `catalogManifestSchema`、`modelManifestSchema`、`modelsOverrideSchema`；
2. 确认 manifest 使用的是受支持的 `ProviderProtocolSchema`；
3. 确认 override 文件中不包含禁止字段；
4. 检查 model 的 `routeOptions` 与 protocol 是否一致；
5. 检查 `fieldFactSourceIds` 对应的 sourceId 存在于 surface 的 `factSources`。

**章节来源**
- [catalogManifestSchema.ts:1-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L1-L200)
- [modelManifestSchema.ts:1-180](file://src/shared/provider-catalog/modelManifestSchema.ts#L1-L180)
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)

### 问题三：catalog revision 未触发更新
**现象**
- manifest 文件改动后，UI 仍显示旧模型或旧路由；
- effective catalog 多次订阅但没有 snapshot 更新。

**排查步骤**
1. 确认新的 manifest 确实改变了有效内容，而非仅改 provenance 时间戳；
2. 检查 compiler 是否正确计算 `catalogRevision`；
3. 检查 ProviderCatalogRegistry 加载 surface 时 revision 匹配；
4. 检查 effective catalog 是否在 catalog 层输入变更后重建；
5. 确认 `EffectiveCatalogService.getSnapshot` 的请求参数与之前不同，或主动调用 `invalidateDiscovery`。

**章节来源**
- [catalogCompiler.ts:40-90](file://src/main/provider-catalog/catalogCompiler.ts#L40-L90)
- [ProviderCatalogRegistry.ts:60-140](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L60-L140)
- [EffectiveCatalogService.ts:120-220](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L220)

### 问题四：安全字段被意外污染
**现象**
- user override 试图修改协议、authSchemaId、adapterId 等字段；
- runtime 无法匹配 expected adapter；
- model 可被执行但走错了 protocol 或 transport。

**排查步骤**
1. 确认 models.json 只包含 `ModelOverrideSchema` 允许字段；
2. 检查是否误用了 `CustomModelSchema` 或 `ProviderOverrideSchema` 的扩展字段；
3. 验证 surface 的 `authSchemaId` 与 `adapterIds`、`routes` 是否形成闭环；
4. 检查 `providerAdapterSupportsProtocol` 是否返回 true；
5. 如发现 identity 或 base URL 被覆盖，恢复为 manifest 或用户允许的 baseUrl 覆盖。

**章节来源**
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)
- [implementationRegistry.ts:1-191](file://src/shared/provider-catalog/implementationRegistry.ts#L1-L191)
- [effectiveModelresolver.ts:40-120](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L40-L120)

## 结论
Provider Catalog 的核心思想是分层治理事实：manifest 提供最可靠基线，discovery 补充运行时候选，user models.json 仅在最小安全边界内进行显式覆盖。`EffectiveCatalog` 是唯一对外决策视图，它既表达 enabled 候选，也保留 capability probe 证据，并通过 provenance、`routeRevision` 和 `catalogRevision` 追踪每一次语义变化。

最佳实践是：
- 将 manifest 视为权威基线，新增 protocol、adapter、auth 和 route 行为必须放在 JSON 清单并通过 compiler 校验；
- 使用 effective catalog 暴露可执行模型，不要直接用 manifest availability 代替运行时能力；
- 对 unknown/unsupported 保持 fail-closed；
- 只在白名单范围内接受 user override；
- 用 batch probing 平衡性能与准确性，用 revision 控制 UI 刷新，避免凭 time-only 触发不必要重建。