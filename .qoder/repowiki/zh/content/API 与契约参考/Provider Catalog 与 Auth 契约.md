# Provider Catalog 与 Auth 契约

<cite>
**本文引用的文件**
- [catalogManifestSchema.ts](file://src/shared/provider-catalog/catalogManifestSchema.ts)
- [modelManifestSchema.ts](file://src/shared/provider-catalog/modelManifestSchema.ts)
- [modelsOverrideSchema.ts](file://src/shared/provider-catalog/modelsOverrideSchema.ts)
- [implementationRegistry.ts](file://src/shared/provider-catalog/implementationRegistry.ts)
- [ProviderCatalogRegistry.ts](file://src/main/provider-catalog/ProviderCatalogRegistry.ts)
- [catalogCompiler.ts](file://src/main/provider-catalog/catalogCompiler.ts)
- [presentation.json](file://src/shared/provider-catalog/manifests/presentation.json)
- [EffectiveModelResolver.ts](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts)
- [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [effectiveCatalogMerge.ts](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts)
- [providerCapability.ts](file://src/shared/types/providerCapability.ts)
- [modelCapability.ts](file://src/shared/types/modelCapability.ts)
- [check-provider-system.mjs](file://scripts/check-provider-system.mjs)
- [ProviderConnectionService.ts](file://src/main/settings/provider-auth/ProviderConnectionService.ts)
- [responsesItemChannels.ts](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts)
- [toolCallAccumulator.ts](file://src/main/agent-runtime/providers/internal/toolCallAccumulator.ts)
- [deepseek-reasoning-part.sse](file://src/main/agent-runtime/providers/__fixtures__/openai-responses/deepseek-reasoning-part.sse)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [核心数据形态](#核心数据形态)
4. [系统架构概览](#系统架构概览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与一致性约束](#性能与一致性约束)
8. [Assistant Stream 与 Responses Wire 不变量](#assistant-stream-与-responses-wire-不变量)
9. [回归测试与 Fixture 基线](#回归测试-with-fixture-基线)
10. [故障排查指南](#故障排查指南)
11. [结论](#结论)

## 引言
本文定义 RDC Agent 的 **Provider Catalog 契约**、**Auth Adapter 安全边界**，以及 Assistant Stream 与 Responses Wire 中输出项（output item）和 tool call 的身份/顺序不变量。它面向三类读者：
- 需要新增 provider 或扩展 capability 的开发者；
- 需要理解 effective catalog、plan 确认和 model route 如何保持一致性的产品工程师；
- 维护 discovery、auth flow、secrets backend、stream fixture 或响应解析器的维护者。

该契约的核心观点是：
- Manifest 是 baseline truth，提供 identity、surface、model、route、capabilities 与协议契约。
- Discovery 是 candidate validation，产出带 provenance 的能力候选，但不直接创建未被声明且不可覆盖的安全字段。
- User Override 是可审计的最小能力层，只能叠加 contextWindow、cost、status、input 等字段。
- Effective Catalog 是多层合成产物，包含 `catalogRevision`、`provenance`、capability flags 及其来源链。
- Auth adapter 只暴露 display catalog 与认证流程相关字段；真正的 credential 通过 secrets backend 存储，不得以 JSON manifest 形式持久化。
- Responses wire 上的 output index / itemId / kind / complete 与 content_index 是不可变骨架，只有增量内容可以追加；同一 slot 上出现不同 id/name/args 的碰撞即视为非法帧。

## 项目结构定位
Provider Catalog 契约主要分布在 shared 类型与 schema、main 编译与运行时合成层之间：

```mermaid
graph TB
    Sub["共享契约<br/>src/shared/provider-catalog"]
    Main["主进程实现<br/>src/main/provider-catalog"]
    Settings["设置与合成层<br/>src/main/settings/provider-catalog"]
    Types["共享类型<br/>src/shared/types"]
    Script["构建期检查<br/>scripts/*"]

    subgraph "共享契约"
        S1["catalogManifestSchema.ts<br/>表面、连接、discovery、factSource"]
        S2["modelManifestSchema.ts<br/>模型路线、controls、binding、capability"]
        S3["modelsOverrideSchema.ts<br/>用户可覆盖白名单"]
        S4["implementationRegistry.ts<br/>adapterId/authSchemaId/discoveryId"]
    end

    subgraph "主进程实现"
        M1["ProviderCatalogRegistry.ts<br/>虚拟索引加载<br/>发布表面摘要"]
        M2["catalogCompiler.ts<br/>profile/routeMechanics/contract 合并<br/>执行绑定校验"]
    end

    subgraph "设置与合成层"
        E1["EffectiveCatalogService.ts<br/>发现缓存<br/>TTL<br/>刷新回退"]
        E2["effectiveCatalogMerge.ts<br/>catalog→discovery→overlay→user 合成"]
        ER["EffectiveModelResolver.ts<br/>model route / effort / plan 解析"]
    end

    subgraph "类型"
        T1["providerCapability.ts<br/>EffectiveModel / EffectiveCatalogSnapshot / provenance"]
        T2["modelCapability.ts<br/>ReasoningControl / ConversationTurnControls"]
    end

    subgraph "构建期检查"
        X1["check-provider-system.mjs<br/>禁止废弃符号<br/>仅允许编译后的 virtual 索引"]
    end

    Sub --> Main
    Main --> Settings
    Sub --> Types
    Script --> Main
    Script --> Sub
```

图表来源
- [catalogManifestSchema.ts:1-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L1-L200)
- [modelManifestSchema.ts:408-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L408-L570)
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [catalogCompiler.ts:1-90](file://src/main/provider-catalog/catalogCompiler.ts#L1-L90)
- [effectiveCatalogMerge.ts:491-509](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L491-L509)
- [providerCapability.ts:90-200](file://src/shared/types/providerCapability.ts#L90-L200)
- [check-provider-system.mjs:66-165](file://scripts/check-provider-system.mjs#L66-L165)

**章节来源**
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [catalogManifestSchema.ts:1-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L1-L200)
- [modelManifestSchema.ts:408-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L408-L570)

## 核心数据形态

### Manifest 作为 Baseline Truth
Manifest 由三部分组成：
- identities：标识 provider 的 identity，不直接携带凭据值；
- surfaces：声明 protocol、route、adapterId、authModes、availability、models；
- presentation：展示顺序、推荐分类与品牌 family，影响 UI 但不在 runtime 请求中体现。

关键约束：
- surface routes 必须拥有合法的 `protocol` 与 `adapterId`；adapterId 通过注册表验证。
- 每条路由可以继承 profile 的 `contracts`，但不能在 surface route 上直接重新声明 `contracts`；路由级差异应使用 `contractOverrides`。
- Model 声明 `toolCalling`、`visionInput`、`structuredOutput`，并使用 `CapabilityState`：`supported`、`unsupported(reason?)`、`unknown`。
- 上下文窗口以 `contextTiers` 表达，而不是单一对齐到 `contextWindow`。

**章节来源**
- [catalogManifestSchema.ts:120-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L120-L200)
- [modelManifestSchema.ts:335-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L335-L570)
- [implementationRegistry.ts:注册表与适配器校验](file://src/shared/provider-catalog/implementationRegistry.ts)

### Discovery Result Schema
Discovery result 用于把 upstream 返回的模型集合归一化为 `CatalogLayerContribution`，并带上 provenance。它包括：
- 一组 models，每个模型带有来源 `sourceKind`（如 `live-catalog`、`runtime-observation`、`models.dev` 等）、`observedAt`、`refreshedAt`、`accountScope`、`surface`、`plan` 等。
- admission：允许/拒绝模式、允许的 modality、要求上下文窗口、以及 field-level predicates。
- mapping：对 discovery response 中的 id、label、contextWindow、toolCalling、visionInput、structuredOutput 进行映射。

Important 语义：
- Discovery 结果不能突破白名单覆盖字段；例如 `modelOverride` 明确禁止覆盖 `route.protocol`、`authSchemaId`、`adapterId`、`endpointClass`、`catalogOwnership`、`compatibilityGroup`、`artifactFormat`、`carrier`。
- Discovery 会先经 admission，再进入 effective catalog 合成。
- Discovery 不会改变 user 显式写的 overlay 字段。

**章节来源**
- [catalogManifestSchema.ts:160-280](file://src/shared/provider-catalog/catalogManifestSchema.ts#L160-L280)
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)

### User Override Schema 与 Provenance
User override 由以下类型表示：
- `ModelsOverride.providers[providerId]`：可选 baseUrl、modelOverrides、custom models。
- `ModelOverride`：允许覆盖 `contextWindow`、`maxTokens`、`reasoning`、`input`、`cost`、`status`。
- `CustomModelSchema`：需要显式声明 protocol 和 adapter 信息，不能绕过 manifest 的安全面。
- `ProviderOverrideSchema` 使用 `.strict()`，任何未声明字段都会失败，从而实现 fail-closed。

Provenance 是 effective catalog 的可审计证据，类型来自 `providerCapability.ts`：
- 字段名、值快照、来源类别（`catalog`、`discovery`、`overlay`、`entitlement`、`observed`、`maintained-surface`、`user`）。
- 来源具体类型（如 `user-control-panel`、`live-catalog`、`runtime-observation`、`provider-docs`、`rdc-agent`、`user`）。
- 时间戳（`observedAt`、可选 `refreshedAt`）、revision/hash/surface/accountScope/plan 等元数据。

**章节来源**
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)
- [effectiveCatalogMerge.ts:195-300](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L195-L300)
- [effectiveCatalogMerge.ts:475-488](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L475-L488)
- [providerCapability.ts:120-200](file://src/shared/types/providerCapability.ts#L120-L200)

### Effective Catalog
Effective catalog snapshot 描述一次按 provider + account + optional protocol 投影出的 model 视图：
- `catalogRevision`：表明本次快照基于哪个编译后的 catalog index revision。
- `models`：每项都是 `EffectiveModel`，包含 model 属性、route、routeOptions、contextTiers、controls、capabilities 和 provenance。
- `stale`、`refreshing`、`lastRefreshError`：描述 discovery 是否过期、是否在刷新、最近错误。
- `catalogRevision` 会写入 effective model 和 snapshot header，便于消费者判断是否需要重算 plan。

Synthesis 顺序为：
1. catalog（manifest）
2. discovery（validation candidate）
3. overlay（user control panel 或 settings overlay）
4. entitlement（授权状态）
5. observed（运行时探测观察）
6. maintainedSurface（上游实现的权威补充）
7. user（最小覆盖层）

其中 overlay 会被门控为只允许覆盖 discovery 已 admit 的 exact model id；若 discovery 中没有某个 model，overlay 中的该 model 不会凭空生效。

```mermaid
flowchart TD
    Start(["开始计算 Effective Catalog"]) --> Catalog["读取 Manifest<br/>Baseline Catalog"]
    Catalog --> Discovery["运行 Discovery Admission 与 Normalizer"]
    Discovery --> Overlay["User Overlay 按 Exact Admitted Models 门控"]
    Overlay --> Entitlement["应用账户/套餐 Entitlement"]
    Entitlement --> Observed["应用 Runtime Observation 探测"]
    Observed --> Maintained["应用 Maintained Surface 补充"]
    Maintained --> User["应用 User Override 白名单"]
    User --> Evidence["生成每字段 provenance"]
    Evidence --> Snapshot["输出 EffectiveCatalogSnapshot"]
```

图表来源
- [effectiveCatalogMerge.ts:491-509](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L491-L509)
- [effectiveCatalogMerge.ts:475-588](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L475-L588)
- [effectiveCatalogMerge.ts:195-300](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L195-L300)
- [providerCapability.ts:90-200](file://src/shared/types/providerCapability.ts#L90-L200)

**章节来源**
- [EffectiveCatalogService.ts:28-110](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L28-L110)
- [effectiveCatalogMerge.ts:475-600](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L475-L600)
- [providerCapability.ts:140-200](file://src/shared/types/providerCapability.ts#L140-L200)

## 系统架构概览

```mermaid
sequenceDiagram
    participant UI as "UI/Settings"
    participant Registry as "ProviderCatalogRegistry"
    participant Compiler as "catalogCompiler"
    participant Service as "EffectiveCatalogService"
    participant Merge as "effectiveCatalogMerge"
    participant Resolver as "EffectiveModelResolver"
    participant Runtime as "Agent Turn Runner / Planner"

    UI->>Registry: "列出 Provider 摘要与 Surface"
    Registry-->>UI: "CompiledSurfaceSummary<br/>catalogRevision"
    UI->>Service: "getSnapshot(provider, account, protocol)"
    Service->>Service: "检查缓存 / TTL / backoff"
    Service->>Runtime: "可选 discovery loader"
    Runtime-->>Service: "Discovery contribution"
    Service->>Merge: "合成 catalog→discovery→overlay→user"
    Merge-->>Service: "EffectiveCatalogSnapshot"
    Service-->>UI: "Snapshot + models.provenance"
    UI->>Resolver: "解析 model route / effort / plan"
    Resolver-->>UI: "选定的 routeOptionId、effort、plan 区域"
```

图表来源
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [EffectiveCatalogService.ts:112-165](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L112-L165)
- [effectiveCatalogMerge.ts:491-509](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L491-L509)
- [EffectiveModelResolver.ts:659-741](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L659-L741)

## 详细组件分析

### Manifest Schema 位置与校验触发点
- Schema 定义位于 `src/shared/provider-catalog/catalogManifestSchema.ts` 和 `modelManifestSchema.ts`。
- 编译器位于 `src/main/provider-catalog/catalogCompiler.ts`，负责：
  - 将 surface、routes、profile、mechanic 合并出 final contracts；
  - 校验 execution bindings 的 overlap、target、tier；
  - 生成编译后 index 与 lazy surface chunks。
- 运行时入口通过 `virtual:rdc-provider-catalog-index` 加载 index，并使用 `ProviderSurfaceManifestSchema.parse(surface)` 验证 surface artifact。
- 构建期脚本 `scripts/check-provider-system.mjs` 禁止旧 symbol、强制 registry 引用 virtual 索引，并对 manifest 根目录做文件格式检查。

关键规则：
- `ProviderCatalogRegistry.loadProviderSurface` 会在加载后立即用 schema 校验 surface；
- 如果 surface 的 `catalogRevision` 与 index 不一致，则抛出错误；
- `compileProviderCatalog` 会在构建期间拒绝重复 binding id、冲突 route option selection、缺失 target/tier 等。

```mermaid
flowchart TD
    A["读取 manifests/*/surfaces/*.json"] --> B["catalogCompiler.compileProviderCatalog"]
    B --> C["验证 profiles/routeMechanics/contracts 合并"]
    C --> D{"executionBindings 是否合法?"}
    D -->|否| E["构造编译错误并终止"]
    D -->|是| F["生成 CompiledProviderCatalogIndex"]
    F --> G["ProviderCatalogRegistry.parseCompiledSurface"]
    G --> H{"schema 与 revision 匹配?"}
    H -->|否| I["抛出异常"]
    H -->|是| J["缓存 frozen surface"]
```

图表来源
- [catalogCompiler.ts:90-170](file://src/main/provider-catalog/catalogCompiler.ts#L90-L170)
- [catalogCompiler.test.ts:25-120](file://src/main/provider-catalog/catalogCompiler.test.ts#L25-L120)
- [ProviderCatalogRegistry.ts:20-70](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L20-L70)
- [check-provider-system.mjs:110-165](file://scripts/check-provider-system.mjs#L110-L165)

**章节来源**
- [catalogManifestSchema.ts:1-200](file://src/shared/provider-catalog/catalogManifestSchema.ts#L1-L200)
- [modelManifestSchema.ts:335-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L335-L570)
- [catalogCompiler.ts:90-170](file://src/main/provider-catalog/catalogCompiler.ts#L90-L170)
- [ProviderCatalogRegistry.ts:20-90](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L20-L90)
- [check-provider-system.mjs:110-165](file://scripts/check-provider-system.mjs#L110-L165)

### Capability Flags 与 Effort/Plan 一致性
Model 上的 capability 字段是 `toolCalling`、`visionInput`、`structuredOutput`，其值为 `CapabilityState`。Live projection 和 runtime observation 可能进一步更新它们，并记录到 provenance。

Effort 与 plan 的一致性由以下机制保障：
- `ModelControls.fast` 与 `ModelControls.maxContext` 是布尔控制，状态可为 selectable、fixed、unsupported、unknown、provider-managed。
- `ExecutionBinding` 根据 `when.fast`、`when.maxContext`、`when.reasoning` 选择目标：固定当前 model、切换 model、提升 client tier、禁用 action。
- `EffectiveModelResolver` 在处理 planner input 时会根据 mode 为 fast/max-context/granted 赋值，并在 planning 阶段确保 plan 选择的 model、route option、effort 相互一致。
- Route option 本身也携带 availability，当 preferred route option 不可用时会被清空，并在 provenance 中保留清理原因。

```mermaid
classDiagram
    class ModelManifest {
        +string modelId
        +ModelRouteSchema route
        +ModelRouteOptionSchema[] routeOptions
        +ModelControls controls
        +ExecutionBinding[] executionBindings
        +CapabilityState toolCalling
        +CapabilityState visionInput
        +CapabilityState structuredOutput
    }

    class ExecutionBinding {
        +string id
        +ExecutionBindingSelector when
        +ModelModeAction[] actions
        +EntitlementState entitlement
        +string[] routeOptionIds
        +string unavailableReason
    }

    class EffectiveModel {
        +string modelId
        +string label
        +CatalogModelRoute route
        +ModelRouteOption[] routeOptions
        +ResolvedModelControls resolvedControls
        +CapabilityState toolCalling
        +CapabilityEvidence[] provenance
    }

    class ConversationTurnControls {
        +boolean fastModel
        +boolean maxContextMode
        +string reasoningLevel
    }

    ModelManifest --> ExecutionBinding : "定义行为规则"
    EffectiveModel --> ModelManifest : "从 manifest/composition 推导"
    ConversationTurnControls --> EffectiveModel : "决定 effort 模式"
```

图表来源
- [modelManifestSchema.ts:408-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L408-L570)
- [modelCapability.ts:1-70](file://src/shared/types/modelCapability.ts#L1-L70)
- [effectiveCatalogMerge.ts:491-509](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L491-L509)
- [EffectiveModelResolver.ts:659-741](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L659-L741)

**章节来源**
- [modelManifestSchema.ts:408-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L408-L570)
- [EffectiveModelResolver.ts:659-741](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L659-L741)
- [modelCapability.ts:1-70](file://src/shared/types/modelCapability.ts#L1-L70)

### Auth Adapter 安全边界
auth adapter 契约涉及三个层次：
1. **Display Catalog**：surface、routes、authModes、connection fields、credential alternatives、headers、endpoint template；
2. **Credential Value Store**：实际 token/apiKey/copilotToken；
3. **Secrets Backend**：持久化凭据的后端依赖。

契约要点：
- `AccountAuth` 声明登录流程、loginMode、codeInput、tokenFields 和可选 baseUrlField。
- `ConnectionSchema` 声明 connection fields，支持 secret/text/url/region/path，并支持 environmentVariable、valuePrefix。
- `headerMappings` 允许将 fieldId 转换为 HTTP header，并可定义前缀；这体现了“display catalog”只描述如何映射凭据，而不是持有凭据值。
- 真正 credential value 不应出现在 manifest JSON 中；运行时通过 auth flows 获取并在 secrets backend 存储。
- `check-provider-system.mjs` 禁止 product 中仍出现旧 parser policy branch，并要求 discovery 使用 declarative manifest 而非硬编码 `provider.id === 'moonshot'`。
- 认证端点与 endpointTemplate 分离：前者由 OAuth/device/browser 流程管理，后者可由 manifest 提供默认 base URL。

```mermaid
graph LR
    UI["UI Settings<br/>显示连接表单"] --> Display["Display Connection Schema<br/>field kinds & headers"]
    Display --> Flow["Auth Flow<br/>browser/device/environment"]
    Flow --> Secrets["Secrets Backend<br/>持久化凭据"]
    Secrets --> Request["运行时请求头<br/>headerMappings"]
    UI -.->|不传递凭据值| SecretFile["JSON 配置"]
```

图表来源
- [catalogManifestSchema.ts:40-120](file://src/shared/provider-catalog/catalogManifestSchema.ts#L40-L120)
- [check-provider-system.mjs:95-145](file://scripts/check-provider-system.mjs#L95-L145)

**章节来源**
- [catalogManifestSchema.ts:40-120](file://src/shared/provider-catalog/catalogManifestSchema.ts#L40-L120)
- [check-provider-system.mjs:66-145](file://scripts/check-provider-system.mjs#L66-L145)
- [ProviderConnectionService.ts:凭证服务入口](file://src/main/settings/provider-auth/ProviderConnectionService.ts)

### JSON Manifest 与 zod/ajv Schema 的位置、校验失败策略
- Zod schema 集中于 shared：
  - `catalogManifestSchema.ts`：surface、auth、connection、discovery、factSource。
  - `modelManifestSchema.ts`：route、routeOption、model、control、executionBinding、capability。
  - `modelsOverrideSchema.ts`：用户覆盖白名单。
- AJV 未在引用片段中出现，文档仅以代码仓库现状为依据，说明本项目使用 zod 进行 schema 校验。
- 校验失败策略是 **fail-closed**：
  - `parseCompiledSurface` 遇到 invalid surface 即抛出错误；
  - `ProviderCatalogRegistry` 对 bundled catalog index 做基本结构断言，不兼容 index 直接抛错；
  - user override schema 使用 `.strict()`，不允许未知字段；
  - build-time 检查拒绝引入旧 provider system 符号，阻止绕过 manifest 的行为。

**章节来源**
- [ProviderCatalogRegistry.ts:20-70](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L20-L70)
- [modelManifestSchema.ts:495-570](file://src/shared/provider-catalog/modelManifestSchema.ts#L495-L570)
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)
- [check-provider-system.mjs:1-60](file://scripts/check-provider-system.mjs#L1-L60)

## 依赖关系分析

```mermaid
graph TB
    MS["manifests/*<br/>JSON"] --> CLS["catalogCompiler.ts"]
    REG["implementationRegistry.ts"] --> CLS
    MS --> PR["ProviderCatalogRegistry.ts"]
    PR --> SV["EffectiveCatalogService.ts"]
    SV --> ME["effectiveCatalogMerge.ts"]
    SV --> EMR["EffectiveModelResolver.ts"]
    ME --> CAP["providerCapability.ts"]
    MS --> MMS["modelManifestSchema.ts"]
    MS --> CMS["catalogManifestSchema.ts"]
    MOC["modelsOverrideSchema.ts"] --> ME
    CK["check-provider-system.mjs"] --> PR
    CK --> CLS
```

图表来源
- [catalogCompiler.ts:1-90](file://src/main/provider-catalog/catalogCompiler.ts#L1-L90)
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [EffectiveCatalogService.ts:1-110](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L110)
- [effectiveCatalogMerge.ts:195-509](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L195-L509)
- [check-provider-system.mjs:66-165](file://scripts/check-provider-system.mjs#L66-L165)

**章节来源**
- [catalogCompiler.ts:1-90](file://src/main/provider-catalog/catalogCompiler.ts#L1-L90)
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [EffectiveCatalogService.ts:1-110](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L110)

## 性能与一致性约束

### catalogRevision 与 stale 行为
- `ProviderCatalogRegistry` 通过 `loadCatalogIndex` 返回一个 frozen index，并提供 `getProviderCatalogRevision`。
- `EffectiveCatalogService` 使用 `catalogProjectionRevision` 生成请求级的 revision，并在请求变更时使缓存失效。
- Discovery 有 TTL；首次加载无 discovery 时会发起 refresh，但有缓存时可直接返回 stale snapshot 以避免阻塞 turn。

### Provenance 一致性
- Effective model 的 `provenance` 是调试能力的关键。如果 consumer 要解释为什么某个 model 支持或关闭 toolCalling，应优先查看 provenance 中的 field、sourceKind、sourceRevision、observedAt 和 conflict。
- 当 preferred route option 被清掉时，系统会追加一条 provenance，说明无效 route option 已被移除。

### ToolCalling 选择建议
- 若需求是“选择支持 toolCalling 的 model”，不要只看 manifest；应从 effective catalog 的结果中选择 `toolCalling.state === 'supported'` 的模型；若仅 `unknown`，应视为“尚未证明支持”，不能假定所有后端都返回相同 field。
- `effectiveCatalogMerge` 会将 catalog → discovery → overlay → ... → user 的多层事实融合到同一个 effective model 中，因此单一字段可能来自多个来源。

**章节来源**
- [ProviderCatalogRegistry.ts:1-90](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L90)
- [EffectiveCatalogService.ts:112-220](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L112-L220)
- [effectiveCatalogMerge.ts:555-590](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L555-L590)
- [EffectiveModelResolver.ts:715-741](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L715-L741)

## Assistant Stream 与 Responses Wire 不变量

本节针对 assistant-stream frame 与 Responses wire 增加新的不变量，供所有消费 Responses 输出流的 provider 解析器遵守。

### Responses item identity 字段

`ResponsesItemIdentity` 描述单个 output item 在流内的身份槽：
- `outputIndex`：输出槽位号。
- `itemId`：上游给出的稳定 item id。
- `kind`：item 种类（如 `reasoning`、`message`、`function_call`）。
- `complete`：该 item 已经关闭。

`identify(index | undefined, id, kind, stage)` 承担身份分配与碰撞检测，规则如下：

| 不变量 | 违反时的错误码 | 触发条件 |
|---|---|---|
| `kind` 在同一 `outputIndex` 上不可变 | `PROVIDER_STREAM_CHANNEL_COLLISION` | 同 slot 二次 identify 使用了不同 `kind` |
| 已注册的 `itemId` 不可迁移到其他 `outputIndex` | `PROVIDER_STREAM_CHANNEL_COLLISION` | `itemId` 在不同 slot 间移动 |
| 同 slot 上 `itemId` 不能变化 | `PROVIDER_STREAM_CHANNEL_COLLISION` | 非初始 open 传入新 `id` |
| `complete` 后再收到 `open` | `PROVIDER_STREAM_BLOCK_CLOSED` | item 已完成又出现 `stage === 'open'` |
| `complete` 后追加内容即报错 | `PROVIDER_STREAM_MALFORMED_FRAME` | delta 发生在已完成的 content part 之上 |
| delta 必须是历史前缀 | `PROVIDER_STREAM_MALFORMED_FRAME` | 新文本不以当前累积文本为前缀 |
| 后续 index 不得超前插入前部 | `PROVIDER_STREAM_MALFORMED_FRAME` | `previous > index` 的非单调插入 |

对于 open/open 的幂等处理：第二次见相同 key 时不会重复启动通道，而是调用 `updateToolCall(ref, id, name)` 填充此前缺失的 id/name；只有第一次才调 `start`。`close` 之后再 `close` 属于 channel collision，因为此时 ref 已经归属另一个 block。

**章节来源**
- [responsesItemChannels.ts:19-25](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L19-L25)
- [responsesItemChannels.ts:90-126](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L90-L126)
- [responsesItemChannels.ts:48-74](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L48-L74)
- [toolCallAccumulator.ts:36-66](file://src/main/agent-runtime/providers/internal/toolCallAccumulator.ts#L36-L66)

### tool_call id / name / args 稳定性

`ToolCallAccumulator` 用内部 `key → {ref, open}` 表追踪每个 slot 上的工具调用生命周期。它对外提供：
- `start(key, ref, id, name)`：仅首次 sighting 真正启动 builder 上的 tool call 通道；
- `open(key, ref, id, name)`：已有条目时调用 `updateToolCall` 回填缺失的 id/name，否则转为 `start`；
- `appendArguments(key, ref, text)`：拼接 argument 文；
- `complete(key, ref, id, name, args?)`：对已关闭的 same key 会走 `checkChannel` 再次校验 channel，然后调用 `confirmToolCall(ref, args, id, name)`；
- `addComplete(key, ref, id, name, argumentsText)`：整条消息内一次性完成。

不变量：
- 同一 slot 不得出现两个不同 `call_id` 的同 slot 碰撞；
- `open`/`complete`/`appendArguments` 都经过 `checkChannel`，一旦 ref 的 `contentIndex` 变化即报 `PROVIDER_STREAM_CHANNEL_COLLISION`；
- stream 结束时仍有 `open` 的条目会报 `PROVIDER_STREAM_TRUNCATED`；
- `count` 暴露的是已打开或已关闭的 total number。

这些约束保证下游的 tool call 槽位不会被 upstream 用乱序 frame 改写。

**章节来源**
- [toolCallAccumulator.ts:5-80](file://src/main/agent-runtime/providers/internal/toolCallAccumulator.ts#L5-L80)

### content_index 单调递增与 delta 前缀

Responses content 的 `index`/`content_index` 必须单调递增。`acceptPart(parts, index, text, complete, ref)` 维护每个 index 上已累积的文本：
- 相同完整文本视为幂等，标记为 `complete` 并返回空 delta；
- 若已有 `complete`，或新文本不是历史前缀，或存在更大下标的已存在项，则抛出 `PROVIDER_STREAM_MALFORMED_FRAME`；
- 否则追加差量，完整帧返回剩余尾部，否则返回差量 delta。

`setPhase(identity, value, complete)` 同样保持 phase 的单向收敛：partial 阶段记录 `initialPhase`，而 `confirmedPhase` 一旦确定就不能被改为不同的值；否则抛出 `PROVIDER_STREAM_MALFORMED_FRAME('Responses output item has conflicting completion phases.')`。`closeRemaining()` 只在快照层面收尾 missing parts/phase，不会再打开已关闭的 block。

**章节来源**
- [responsesItemChannels.ts:48-74](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L48-L74)
- [responsesItemChannels.ts:218-238](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L218-L238)
- [responsesItemChannels.ts:240-248](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L240-L248)

### 端到端框架位置

```mermaid
flowchart TD
    SSE["上游 SSE/frame"] --> Parser["provider 解析器"]
    Parser --> Items["ResponsesItemChannels.identify()"]
    Items --> Channel{"outputIndex/kind/itemId 合法?"}
    Channel -->|否| ErrorC["PROVIDER_STREAM_CHANNEL_COLLISION"]
    Channel -->|是| TC["ToolCallAccumulator.start()"]
    TC --> Args["appendArguments()/addComplete()"]
    Args --> Delta{"delta 是历史前缀"}
    Delta -->|否| ErrorD["PROVIDER_STREAM_MALFORMED_FRAME"]
    Delta -->|是| Content["content_index 单调 + setPhase"]
    Content --> Close{"complete 后又收到内容?"}
    Close -->|是| ErrorB["PROVIDER_STREAM_BLOCK_CLOSED"]
    Close -->|否| Builder["AssistantStreamBuilder.confirm/start/end"]
    Builder --> Finish{"stream 结束仍有 open?"}
    Finish -->|是| ErrorA["PROVIDER_STREAM_TRUNCATED"]
    Finish -->|否| Output["有效 assistant 输出"]
```

图表来源
- [responsesItemChannels.ts:90-126](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L90-L126)
- [toolCallAccumulator.ts:10-66](file://src/main/agent-runtime/providers/internal/toolCallAccumulator.ts#L10-L66)

## 回归测试与 Fixture 基线

Responses wire 的上述不变量由一系列 fixture 作为回归基线；新增 provider 时必须同步增加对应流文件与解析用例。

### 新增 fixture 清单

| Fixture | 路径 | 验证目标 |
|---|---|---|
| deepseek-reasoning-part.sse | `src/main/agent-runtime/providers/__fixtures__/openai-responses/deepseek-reasoning-part.sse` | `response.created/in_progress/output_item.added/content_part.added/delta/done/output_item.done` 链；reasoning → message → function_call 三项的顺序；itemId/itemIndex 稳定性；`phase` 最终落为 `commentary` |
| stream.sse | 各 provider 目录 | 基础 message 文本流、tool_calls、completed snapshot 三者配对 |
| stream-reasoning.sse | 各 provider 目录 | reasoning 部分的 raw/summary/opaque 分支与 `phase` |
| stream-truncated.sse | 各 provider 目录 | 提前终止时报告 `PROVIDER_STREAM_TRUNCATED` |
| stream-malformed.sse | 各 provider 目录 | 内容冲突、空响应、invalid payload 报 `PROVIDER_STREAM_MALFORMED_FRAME` |
| stream-continuation.sse | 各 provider 目录 | 跨 chunk 的幂等内容与 tool_call continuation |

deepseek-reasoning-part.sse 还包含完整的 `response.completed` snapshot，用于校验最终 output 数组中每项的 type/id/status/content/phase/call_id/arguments 均能还原。

### 如何在测试 fixture 中构造 mock catalog

- Provider manifest 放在 `resources/agent-runtime/agents/*` 或对应的 manifest 源目录下，由 `catalogCompiler.ts` 编译；
- 运行时快照与 discover 贡献通过 `EffectiveCatalogService` + `effectiveCatalogMerge.ts` 合成；
- 测试中应避免直接拼装 hard-coded JSON，而应使用 schema 定义的 shape，再通过 `*.strict()` 捕获多余字段。

### 新增 provider 的同步修改清单

新增 provider 时应至少修改下列位置：
1. **manifest**：新增 surfaces/routes/models，并确保 adapterId、authModes、route 契约完整。
2. **auth adapter**：提供匹配的 `ConnectionSchema` 与 `AccountAuth`，并把 credential value 交由 secrets backend，不在 manifest 中落盘。
3. **settings UI**：暴露必要的 connection fields 与 baseUrl 入口。
4. **catalog tests**：增加 manifest 编译用例、effective catalog synthesis 用例与 `check-provider-system.mjs` 兼容性检查。
5. **stream fixture**：至少提供 `stream.sse` 与 `stream-malformed.sse`；若 provider 发出 Responses 风格 frame，还必须提供 `stream-reasoning.sse`，并让 `identify()` 与 `accumulate()` 的不变量全部通过。

### 向后兼容性原则

- 新增 capability 必须做最小必要探测，不应假定所有后端都返回相同 field；对 `unknown` 应视为尚未证明支持，而非默认开启。
- capability flag 的演化只能通过 effective catalog 合成层记录 provenance，不能让 downstream 直接假定某字段一定存在。
- wire 格式变更必须保留对既有前缀内容的兼容判定；若上游出现前缀不匹配或重复 block start，应先上报协议错误，再回退到安全行为，绝不静默降级。

## 故障排查指南

### 新增 manifest 无法进入 effective catalog
检查清单：
1. JSON manifest 是否符合 schema：id、protocol、route、models、contextTiers 是否完整。
2. surface 是否被编译进虚拟索引；`check-provider-system.mjs` 会拒绝直接运行时 fallback 到源码 manifest。
3. discovery admission 是否禁用了该 model 或 modality。
4. overlay 是否尝试覆盖被禁止的字段。

可能的症状：
- 编译报错 duplicate binding id 或 missing target。
- effective catalog 中该 model 不存在或 availability 变为 `unavailable`。
- provenance 包含 `availability` 清理日志，提示 budget tokens 非正数或 required connection fields 缺失。

**章节来源**
- [catalogCompiler.test.ts:25-120](file://src/main/provider-catalog/catalogCompiler.test.ts#L25-L120)
- [effectiveCatalogMerge.ts:475-590](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L475-L590)
- [check-provider-system.mjs:110-165](file://scripts/check-provider-system.mjs#L110-L165)

### Auth 凭据未传入 Header
检查清单：
1. manifest 中的 `headerMappings.fieldId` 是否与 connection field id 一致。
2. 前端显示的 credentials 是否成功提交到 auth flow；
3. secrets backend 中是否确实存储了对应凭证条目；
4. 是否误以为 JSON manifest 中的 credential alternatives 是持久化值。

**章节来源**
- [catalogManifestSchema.ts:40-120](file://src/shared/provider-catalog/catalogManifestSchema.ts#L40-L120)
- [check-provider-system.mjs:95-145](file://scripts/check-provider-system.mjs#L95-L145)

### Responses 流报 channel collision 或 truncated
常见原因与修复思路：
- `PROVIDER_STREAM_CHANNEL_COLLISION`：同 slot 改动了 kind、itemId 或被移动到其它 outputIndex，或 tool_call 跨 contentIndex 传输。核对 `identify()` 的三次校验与 `checkChannel` 的 ref.contentIndex。
- `PROVIDER_STREAM_BLOCK_CLOSED`：completed 后又发 `open` 或 delta。检查 output_item.done 后是否仍转发了后续内容。
- `PROVIDER_STREAM_MALFORMED_FRAME`：content delta 不是前缀，或缺少 output_text.done 等结尾事件。
- `PROVIDER_STREAM_TRUNCATED`：stream 结束时 `ToolCallAccumulator` 仍有 open 条目，需补足 `end`/`done` 帧。

**章节来源**
- [responsesItemChannels.ts:48-126](file://src/main/agent-runtime/providers/internal/responsesItemChannels.ts#L48-L126)
- [toolCallAccumulator.ts:17-26](file://src/main/agent-runtime/providers/internal/toolCallAccumulator.ts#L17-L26)

## 结论

本契约把 Provider Catalog 从“静态 provider preset”推进为“多源可审计的合成目录”，并把 Responses wire 的身份/顺序/完整性约束纳入同一套 fail-closed 的防护体系：
- Manifest 提供稳定 baseline，定义 protocol、route、capability 与 contract 基础。
- Discovery 只做候选验证与能力观测，不接受破坏性覆盖。
- User override 是受限的可审核层，使用 `.strict()` 保证 fail-closed。
- Effective catalog 统一呈现 `catalogRevision`、`provenance` 与 `toolCalling/visionInput/structuredOutput`，避免 UI 或 runtime 对 unknown capability 过度自信。
- Auth adapter 严格区分 display catalog 与 credential store，所有凭据值交由 secrets backend 与认证流程处理。
- Responses wire 的 output index / itemId / kind / complete 与 content_index 是不可变骨架；tool_call id/name/args 必须稳定且不能在 slot 间碰撞；delta 必须是历史前缀；complete 后不能再 open 或追加内容。
- 新增 provider 时应同步修改 manifest、auth adapter、settings UI、catalog tests 与 stream fixture，并通过构建检查和 contract tests，确保 catalog、effort、plan 与 stream 一致性不被绕开。