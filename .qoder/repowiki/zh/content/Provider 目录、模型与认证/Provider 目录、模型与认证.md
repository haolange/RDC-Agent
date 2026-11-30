# Provider 目录、模型与认证

<cite>
**本文引用的文件**
- [ARCHITECTURE.md](file://ARCHITECTURE.md)
- [ProviderCatalogRegistry.ts](file://src/main/provider-catalog/ProviderCatalogRegistry.ts)
- [catalogCompiler.ts](file://src/main/provider-catalog/catalogCompiler.ts)
- [modelsOverrideSchema.ts](file://src/shared/provider-catalog/modelsOverrideSchema.ts)
- [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [effectiveCatalogMerge.ts](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts)
- [EffectiveModelResolver.ts](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts)
- [RequestPlanner.ts](file://src/main/settings/provider-catalog/RequestPlanner.ts)
- [compiledAgentRoutes.ts](file://src/main/settings/provider-catalog/compiledAgentRoutes.ts)
- [ConversationRoutePreflight.ts](file://src/main/conversation/ConversationRoutePreflight.ts)
- [modelControls.ts](file://src/shared/utils/modelControls.ts)
- [ProviderProbeBatchService.ts](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与分层职责](#项目结构与分层职责)
3. [事实分层：Manifest、Discovery 与用户覆盖](#事实分层manifestdiscovery-与用户覆盖)
4. [核心组件总览](#核心组件总览)
5. [Provider Catalog 与 Manifest 编译器](#provider-catalog-与-manifest-编译器)
6. [Effective Catalog 合成与证据链](#effective-catalog-合成与证据链)
7. [Agent 路由、模型选择与 Settings 覆盖](#agent-路由模型选择与-settings-覆盖)
8. [能力探测、Fast 与 Max](#能力探测fast-与-max)
9. [认证适配器边界](#认证适配器边界)
10. [失败传播策略](#失败传播策略)
11. [典型配置流程](#典型配置流程)
12. [依赖关系分析](#依赖关系分析)
13. [性能与可取消性](#性能与可取消性)
14. [故障排查指南](#故障排查指南)
15. [结论](#结论)

## 引言
本文从“事实分层”出发，完整说明 RDC-Agent 的 Provider Catalog、Model Route、Effort/Fast/Max 控制面与 Auth Adapter 的职责边界。重点解释以下架构不变量：

- `manifests` 是基线真值（baseline truth）。
- discovery 是候选验证（candidate validation）。
- 用户 `models.json` 是显式覆盖，自带 provenance。
- 三者按固定顺序合成为 EffectiveCatalog。
- 安全字段如 `route.protocol`、`authSchemaId`、`adapterId`、`compatibilityGroup`、`carrier` 不得被用户覆盖。
- provider 连接状态和模型启用偏好分离。
- Fast 与 Max 必须通过 execution binding 与能力判定，不是短请求推测。
- 批量 capability probing 任务支持内存内串行、可按账号分组并可取消。
- Agent 模型路由由 Settings → Agents 决定；会话内 `/model` 或 Composer 修改只产生 session-scoped model override，不污染 Settings。
- `unknown`/`unsupported` 不是选择项；fail-closed 应返回同 provider 验证候选。

该文档既面向代码读者，也面向需要理解模型路径、认证身份和能力验证的产品与技术协作人员。

**章节来源**
- [ARCHITECTURE.md:1-120](file://ARCHITECTURE.md#L1-L120)

## 项目结构与分层职责
仓库中 Provider 目录逻辑分布在主进程实现、共享类型与 manifest 资源三个层次：

| 层次 | 主要位置 | 职责 |
|---|---|---|
| Manifest 资源 | `src/shared/provider-catalog/manifests/**` | 声明 identity、profile、surface、presentation 等不可变事实 |
| Schema 与 Registry | `src/shared/provider-catalog/*`、`src/main/provider-catalog/*` | 校验 manifest、编译 index、读取 bundled surface |
| Compiler | `src/main/provider-catalog/catalogCompiler.ts` | 合并 profile/route contract、验证 binding、生成 compiled catalog |
| Effective Catalog | `src/main/settings/provider-catalog/*` | 合并 catalog/discovery/user 层，产出 EffectiveModel |
| Planning 与控制面 | `RequestPlanner.ts`、`modelControls.ts` | 选择 context tier、计算 budget、确定 Fast/Max |
| Agent 路由 | `compiledAgentRoutes.ts`、`ConversationRoutePreflight.ts` | 把 Agent manifest 转成 `providerId + modelId`，做执行可用性检查 |
| Capability Probe | agent-runtime capabilities | 运行显式能力探测并回填 observed evidence |
| Auth Adapter | settings/provider-auth | 解析 provider 的 auth schema、保存凭据、驱动账户登录与连接 |

```mermaid
graph TB
    Manifest["Manifest JSON<br/>identity/profile/surface/presentation"] --> Compiler["CatalogCompiler<br/>编译/校验/索引"]
    Compiler --> BundledIndex["Bundled Catalog Index"]
    BundledIndex --> Registry["ProviderCatalogRegistry"]
    UserOverrides["用户 models.json<br/>explicit override with provenance"] --> Merger["EffectiveCatalogMerger<br/>三层合成"]
    Discovery["Discovery<br/>candidate validation"] --> Merger
    Manifest --> Merger
    Merger --> Service["EffectiveCatalogService<br/>缓存/刷新/观察"]
    Service --> Planner["RequestPlanner<br/>预算/绑定/协议契约"]
    Planner --> Controls["Model Controls<br/>Fast/Max/Reasoning"]
    AgentRoute["Compiled Agent Route<br/>providerId+modelId"] --> Preflight["ConversationRoutePreflight<br/>Executable 检查"]
    Preflight --> Planner
    AuthAdapter["Auth Adapter<br/>schema/account/session"] --> Service
```

**图表来源**
- [catalogCompiler.ts:1-60](file://src/main/provider-catalog/catalogCompiler.ts#L1-L60)
- [ProviderCatalogRegistry.ts:1-60](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L60)
- [EffectiveCatalogService.ts:1-40](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L40)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)
- [RequestPlanner.ts:1-40](file://src/main/settings/provider-catalog/RequestPlanner.ts#L1-L40)

**章节来源**
- [ARCHITECTURE.md:90-120](file://ARCHITECTURE.md#L90-L120)
- [catalogCompiler.ts:1-60](file://src/main/provider-catalog/catalogCompiler.ts#L1-L60)
- [ProviderCatalogRegistry.ts:1-60](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L60)

## 事实分层：Manifest、Discovery 与用户覆盖
ARCHITECTURE.md 明确定义了三层事实的顺序与语义：

1. **Manifest 基线真值**  
   `manifests` 中的 schema、adapter、auth schema、discovery policy、route 和 model 定义构成受编译约束的发布面。TS 代码不能直接作为 provider 事实，只能实现 schema、compiler、registry、resolver、planner、adapter、auth 和 discovery。

2. **Discovery 候选验证**  
   discovery 不创造未 admission 的模型；它提供 runtime 可见性、可用性与 entitlement 等运行时信号。

3. **用户覆盖显式覆写**  
   用户 `models.json` 只允许覆盖业务语义字段，例如上下文窗口、最大 token、是否开启 reasoning、输入能力、成本与状态。security-sensitive 字段在 schema 中用 `strict()` 禁止覆盖。

### 用户可覆盖字段与禁止字段
| 类别 | 示例字段 | 含义 |
|---|---|---|
| 行为能力 | `contextWindow`、`maxTokens`、`reasoning` | 描述模型能力预算 |
| 输入格式 | `input` | 文本或图像 |
| 经济成本 | `cost.input/output/cacheRead/cacheWrite` | 计划与展示用预算 |
| 发布生命周期 | `status: active | retiring` | 供展示与清理参考 |
| 自定义模型 | `id/name/api/baseUrl/contextWindow/maxTokens/input/cost` | 用户自定义入口，仍需 adapter/auth 配合 |
| 禁止字段 | `route.protocol/authSchemaId/adapterId/endpointClass/catalogOwnership/compatibilityGroup/carrier` | 安全与连续性字段 |

注意：custom model schema 强制声明 protocol 和 adapter，避免绕过 registry 的 adapter/auth 约束。

**章节来源**
- [modelsOverrideSchema.ts:1-71](file://src/shared/provider-catalog/modelsOverrideSchema.ts#L1-L71)
- [ARCHITECTURE.md:90-115](file://ARCHITECTURE.md#L90-L115)

## 核心组件总览
下表给出关键模块的职责边界与输出产物。

| 组件 | 输入 | 输出 | 重要规则 |
|---|---|---|---|
| catalogCompiler | identities/profiles/surfaces | CompiledCatalogIndex、surface contracts、validation errors | route 合约继承自 profile；公开 patch 不能包含密钥 |
| ProviderCatalogRegistry | 已编译索引 | summary/load provider surface | 表面不可变，冻结复用 |
| effectiveCatalogMerge | catalog/discovery/overlay/entitlement/observed/user/userOverride | EffectiveModel[] | 固定 merge 顺序，严格 provenance |
| EffectiveCatalogService | request + discovery loader | EffectiveCatalogSnapshot | 缓存 stale、TTL、backoff、审计指纹 |
| RequestPlanner | EffectiveModel + controls | RequestPlan 或 planning error | 先 eligibility 后 route/binding/budget |
| Model Controls | controls + model bindings | resolved Fast/Max/reasoning | fast 短路时不清 max，mutual blocked 记录错误 |
| compiledAgentRoutes | Agent manifest definition | LlmAgentRoute | 缺少 id/providerId/modelId 即丢弃 |
| ConversationRoutePreflight | effective model selection | 可执行诊断 | unknown/unsupported 不暴露为选择 |
| Auth Adapter | auth schema / account state | credentialless | connection revision = identity hash |

```mermaid
flowchart TD
    Compile["编译 manifest<br/>校验 adapter/auth/discovery"] --> Registry["加载 bundled surface"]
    Registry --> Resolver["构造 catalog contribution"]
    Resolver --> Merge["三层合并"]
    Merge --> Snapshot["EffectiveCatalogService 快照"]
    Snapshot --> Planner["计划 model/contract/tier/budget"]
    Planner --> Execution["Agent 执行或探针"]
```

**图表来源**
- [catalogCompiler.ts:1-60](file://src/main/provider-catalog/catalogCompiler.ts#L1-L60)
- [ProviderCatalogRegistry.ts:110-160](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L110-L160)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

**章节来源**
- [catalogCompiler.ts:1-60](file://src/main/provider-catalog/catalogCompiler.ts#L1-L60)
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

## Provider Catalog 与 Manifest 编译器
Manifest compiler 不只是 JSON 聚合器：它会合并 profile 与 route、校验协议契约、限制公开 patch、检查 execution binding、保护敏感字段并生成稳定索引。

### 关键职责
- 将 identity/profile/surface 校验后写入编译索引。
- 为每条 route 继承 profile 的 provider contract，再叠加 `contractOverrides`。
- 拒绝在 manifest 中隐藏 credentials：匹配 `authorization`、`api-key`、`bearer-token`、`client-secret` 等键会报错。
- 对每个 model 校验：
  - tool calling 与 structured-tool adapter 的关系；
  - execution binding 目标 route、target model、protocol 兼容；
  - Fast/Max 控制与其 binding 的一致性；
  - context tiers 有效性、Max tier 要大于默认 tier；
  - live projection 与 selected binding 的对应关系；
  - route matrix 是否完整。
- 保证 adapter 与 auth schema 来自 implementationRegistry。

### 复杂度与稳定性
- `stableJson` 通过排序对象键与稳定序列化产生确定性哈希，用于 diff 与 revision。
- binding conflict 检测比较 binding specificity，并报告同等特异性下 actions 不一致的候选。
- duplicate id、missing route/target/tier/source、invalid protocol owner 等都会直接产生错误。

```mermaid
classDiagram
    class CatalogCompiler {
        +compile()
        +materializeSurfaceContractInput()
        +validateBindingTargets()
        +validateModel()
        +validateSurface()
        +validatePublicPatch()
    }

    class ProviderCatalogRegistry {
        +loadProviderSurface()
        +getProviderModelDefinitions()
        +isRetiredProviderModel()
    }

    class ModelManifest {
        +modelId
        +route
        +routeOptions
        +executionBindings
        +controls
        +contextTiers
        +selection
    }

    CatalogCompiler --> ModelManifest : "校验/合并"
    ProviderCatalogRegistry --> CatalogCompiler : "消费编译索引"
```

**图表来源**
- [catalogCompiler.ts:200-330](file://src/main/provider-catalog/catalogCompiler.ts#L200-L330)
- [catalogCompiler.ts:330-544](file://src/main/provider-catalog/catalogCompiler.ts#L330-L544)
- [ProviderCatalogRegistry.ts:160-260](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L160-L260)

**章节来源**
- [catalogCompiler.ts:120-200](file://src/main/provider-catalog/catalogCompiler.ts#L120-L200)
- [catalogCompiler.ts:200-544](file://src/main/provider-catalog/catalogCompiler.ts#L200-L544)

## Effective Catalog 合成与证据链
EffectiveCatalogService 不是简单字典合并，而是带 TTL、失效、backoff 与证明链的状态服务。它按固定顺序应用多层贡献，并为每个字段记录 provenance。

### 合并顺序
```mermaid
flowchart LR
    A["catalog"] --> B["discovery"]
    B --> C["overlay"]
    C --> D["entitlement"]
    D --> E["observed"]
    E --> F["maintainedSurface"]
    F --> G["user"]
    G --> H["userOverride"]
    H --> I["EffectiveModel[]"]
```

**图表来源**
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

### 合并规则要点
- 已退休模型会被 drop。
- discovery 可以重 key 到 catalog alias 或同名匹配。
- 用户仅能 patch 已 admit 的 app-managed model；`custom` 覆盖可引入新行。
- discovery 默认不会覆盖 catalog 中明确的 defaultBudgetTokens，除非其值为正。
- 如果 catalog 已将某 model 标记为 unavailable，则后续层不能把它恢复为 available。
- 最终 projected model 会计算 preferredRouteOptionId、默认 context tier、默认预算、bindingResolutions 和 resolvedControls。
- fail-closed 场景包括：executable context budget ≤ 0、provider 不可用。

### 修订号与安全语义
`catalogRevision` 不是仅反映时间戳变化的快照，而是反映 providerId、accountId、protocol、models 的可执行/可选择语义。只在 provenance 时间刷新而语义不变时，revision 可保持稳定，从而减少渲染侧预检无效化。

**章节来源**
- [effectiveCatalogMerge.ts:1-120](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L120)
- [effectiveCatalogMerge.ts:240-590](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L240-L590)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)
- [EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)
- [EffectiveCatalogService.ts:200-260](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L200-L260)

## Agent 路由、模型选择与 Settings 覆盖
### Agent 模型路由来源
Agent 的模型路由不是对话级别临时设置，而是从 agent manifest 编译而来，并保存在 Settings → Agents。

- `compiledRouteFromDefinition` 要求 `id`、`providerId`、`modelId` 同时存在，否则返回 null。
- `resolveCompiledRouteForAgent` 调用 AgentManifestService 获取有效 snapshot，再投影出 LlmAgentRoute。
- Routes 只是推荐来源，不代表实际会话选择；最终执行需经 conversation preflight 与 plan confirmation。

### 会话内模型覆盖
ARCHITECTURE.md 规定：
- Composer 底栏与 `/model` 选择的是当前对话模型，不写回 Settings。
- Agent 模型的种子来自 Settings → Agents；逐字段覆盖属于 user-scope。
- `/model` 无 session 时只记 Composer 草稿，随 `configurationCommit` 进入预检，落地 session 后粘至 `SessionRecord.modelOverride`。
- 切 Agent 不清模型；父 session 模型不传给 sub agent。
- 未 override 是显式可选状态；session 中清除覆盖等价于 set `SessionRecord.modelOverride = null`。
- invalid model 或 agent route 指向 `unknown`/`unsupported` 应 fail-closed，并返回同 provider 已验证候选。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant Composer as "Composer"
    participant Session as "SessionRecord"
    participant Settings as "Settings/Agents"
    participant Preflight as "ConversationRoutePreflight"
    
    User->>Composer: 选择或输入 "/model"
    alt 有当前会话
        Composer->>Session: 写入 modelOverride
    else 无当前会话
        Composer->>Composer: 保存草稿
    end
    Preflight->>Settings: 解析 Agent default 模型
    Preflight->>Preflight: 解析会话 modelOverride
    Preflight-->>User: 可执行模型 或 同 provider 候选
```

**图表来源**
- [compiledAgentRoutes.ts:1-33](file://src/main/settings/provider-catalog/compiledAgentRoutes.ts#L1-L33)
- [ConversationRoutePreflight.ts:330-410](file://src/main/conversation/ConversationRoutePreflight.ts#L330-L410)

### Conversation Preflight 行为
当 provider 已验证但模型不可选时：
- 若 effective model 缺失，返回 `CONVERSATION_LLM_ROUTE_MISSING`。
- 若 effective model 存在但不可执行，分类 eligibility，并根据 availability 状态区分诊断码。
- `unknown`/`unsupported` 不会出现在 UI 选择项中。

**章节来源**
- [compiledAgentRoutes.ts:1-33](file://src/main/settings/provider-catalog/compiledAgentRoutes.ts#L1-L33)
- [ConversationRoutePreflight.ts:330-410](file://src/main/conversation/ConversationRoutePreflight.ts#L330-L410)

## 能力探测、Fast 与 Max
### 连接与启用偏好分离
`ARCHITECTURE.md` 强调：**连接身份与模型启用偏好相互独立**。启用列表为空不会清空 provider connection 的验证状态；但 Agent 与 Composer 可执行列表可为空。同一服务的端点、协议、账号或凭据变化后，目录按新身份重新读取。

### Explicit capability probing
显式能力探测使用冻结后的 RequestPlan/凭据与 PromptPlan。这意味着：
- 探测不会泄露未冻结 secret。
- 探测结果作为 observed evidence 写入 effective catalog。
- 探测批次按账号与配置身份在内存中串行执行。
- 探测可取消并等待请求释放。

### Fast 与 Max 的判定
- Fast 不是短请求成功就推断隐式 Fast；必须有 binding 中 `when.fast === true` 且 binding 可解析。
- Max 也不是 short call 成功即可推断；必须由 `when.maxContext === true` 的 binding 指向更大的 context tier。
- `resolveExecutionBinding` 会比较 controls 与 binding specificity；冲突时标记 blocked 并携带原因。
- `resolveModelControls` 会把 requestedFast/requestedMax 评估为 final value；blocked 时会返回 `FAST_BLOCKED` 或 `MAX_CONTEXT_BLOCKED`。

```mermaid
flowchart TD
    Start(["开始评估 controls"]) --> FastCheck{"请求 Fast?"}
    FastCheck -->|否| MaxCheck["评估 Max"]
    FastCheck -->|是| FindFastBinding["查找 when.fast=true 的 binding"]
    FindFastBinding --> FoundFast{"找到 binding?"}
    FoundFast -->|否| BlockFast["Fast blocked: no execution binding"]
    FoundFast -->|是| ResolveFast["解析 execution binding"]
    ResolveFast --> FastResolved["得到 fast.value/state"]
    BlockFast --> FastResolved
    FastResolved --> MaxCheck
    MaxCheck --> MaxState{"Max selectable/fixed?"}
    MaxState -->|否| EvaluateDone["完成"]
    MaxState -->|是| CheckTier["检查 context tier 权限与大小"]
    CheckTier --> MaxValid{"tier valid & larger?"}
    MaxValid -->|否| BlockMax["Max blocked"]
    MaxValid -->|是| SelectMax["选择 max tier binding"]
    SelectMax --> EvaluateDone
```

**图表来源**
- [modelControls.ts:39-88](file://src/shared/utils/modelControls.ts#L39-L88)
- [modelControls.ts:260-346](file://src/shared/utils/modelControls.ts#L260-L346)

**章节来源**
- [ARCHITECTURE.md:105-120](file://ARCHITECTURE.md#L105-L120)
- [ProviderProbeBatchService.ts](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts)
- [modelControls.ts:39-88](file://src/shared/utils/modelControls.ts#L39-L88)
- [modelControls.ts:260-346](file://src/shared/utils/modelControls.ts#L260-L346)
- [RequestPlanner.ts:60-140](file://src/main/settings/provider-catalog/RequestPlanner.ts#L60-L140)

## 认证适配器边界
Auth adapter 负责：
- 根据 surface 的 `authSchemaId` 和 `authModes` 选择合适的认证方式。
- 维护 provider connection 的 identity 和 credentialless 标志。
- 驱动 OAuth/device/account 登录流程。
- 将连接 identity 参与 provider connection revision，从而触发 catalog 重读。

关键点：
- `createProviderEntryFromCatalog` 基于默认 route、默认 auth mode、auth mode availability 构建初始 provider entry。
- auth mode 映射包括 oauth/device 到 account，none/environment/local/api-key 等。
- `getProviderAccountAuth` 返回 surface 定义的账户登录描述符，若无账户登录则为 null。
- provider connection 身份变化后会以新身份读取目录，避免旧凭据继续影响新目录视图。
- 认证失败的 discovery refresh 会标记 `authenticationRejected`，并把对应 provider 的所有模型暂时置为 unavailable，但不删除配置引用。

**章节来源**
- [ProviderCatalogRegistry.ts:60-210](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L60-L210)
- [EffectiveCatalogService.ts:410-460](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L410-L460)
- [EffectiveCatalogService.ts:200-330](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L200-L330)

## 失败传播策略
### Provider 不可用对 composer、agent route、execution list 的影响
| 受影响位置 | 行为 |
|---|---|
| Composer 模型菜单 | 不可选；不自动清除用户的 session model override |
| Agent route 预检 | provider 未 verified 时返回提供者不可用诊断 |
| Execution list | 若 effective model 不可用或未执行，返回 MODEL_UNAVAILABLE 或工具不可用诊断 |
| catalog snapshot | 记录 lastRefreshError，必要时对所有 listeners emit |
| 模型可见性 | authenticationRejected 时，available 模型也会被强制标为 unavailable |

### Fail-closed 原则
- 已选模型不可执行时，不静默降级到其他 provider。
- 应返回同 provider 的其他已验证候选。
- `unknown` 和 `unsupported` 不被视为有效选择。
- provider 运行时不可用时，所有 models 的 availability 被上层 gate 强制改为 unavailable。

```mermaid
sequenceDiagram
    participant UI as "Composer/Agent UI"
    participant Preflight as "ConversationRoutePreflight"
    participant Catalog as "EffectiveCatalogService"
    participant Planner as "RequestPlanner"

    UI->>Preflight: 解析 agent + model route
    Preflight->>Catalog: 获取 effective model
    alt provider 未验证
        Preflight-->>UI: 提供者不可用
    else effective model 不存在
        Preflight-->>UI: 路由缺失 + 同 provider 候选
    else model 不可执行
        Preflight-->>UI: 工具不可用或能力未验证 + 候选
    else 可执行
        Preflight->>Planner: 规划请求
        Planner-->>Preflight: 预算/合同/失败
        Preflight-->>UI: 计划确认区或执行
    end
```

**图表来源**
- [ConversationRoutePreflight.ts:330-410](file://src/main/conversation/ConversationRoutePreflight.ts#L330-L410)
- [RequestPlanner.ts:100-200](file://src/main/settings/provider-catalog/RequestPlanner.ts#L100-L200)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

**章节来源**
- [ConversationRoutePreflight.ts:330-410](file://src/main/conversation/ConversationRoutePreflight.ts#L330-L410)
- [RequestPlanner.ts:100-200](file://src/main/settings/provider-catalog/RequestPlanner.ts#L100-L200)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

## 典型配置流程
以下流程覆盖常见端到端场景。

### 启用 AWS/SAP/GitLab provider、发现服务
1. 在 Settings 中添加对应的 provider，填写 endpoint、authMode、credentials。
2. 若 provider 配置了 discoveryAuthority 且实现 DiscoveryLoader，则在首次 getSnapshot 时触发刷新。
3. EffectiveCatalogService 将 discovery layer 写入持久化的 `discoveries`，并带上 observedAt 与 expiresAt。
4. catalogProjectionClock 根据 request generation 判断是否 stale。
5. UI 订阅 latest snapshots，显示 discovered models。

### 选择模型并验证能力
1. 从 EffectiveCatalog 中选择 approved model。
2. Planner 校验 availability、enabled、Agent executable。
3. resolveModelControls 计算 Fast/Max/Reasoning。
4. 如需显式验证，提交 capability probe batch；结果写入 observed evidence。
5. effective catalog 合并 observed 层，更新 provenance 与 possibly available/unavailable。

### 批准 Plan Confirmation Area
- 计划确认区与 Composer 共用会话模型覆盖与回合参数。
- 批准前，模型与 Effort/Fast/Max 保存到同一 SessionRecord。
- 保存中或失败时禁止批准。
- 授权交接后等待最新保存并核对模型仍可执行。
- 相同模型切换、目录刷新、控件重挂不重置参数；换模型才重新合法化。

**章节来源**
- [EffectiveCatalogService.ts:180-330](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L180-L330)
- [EffectiveCatalogService.ts:460-525](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L460-L525)
- [RequestPlanner.ts:60-140](file://src/main/settings/provider-catalog/RequestPlanner.ts#L60-L140)
- [EffectiveModelResolver.ts:1-120](file://src/main/settings/provider-catalog/EffectiveModelResolver.ts#L1-L120)

## 依赖关系分析
### 模块耦合关系
```mermaid
graph LR
    Manifest["Manifests"] --> Compiler["catalogCompiler"]
    Compiler --> Registry["ProviderCatalogRegistry"]
    Registry --> Resolver["EffectiveModelResolver"]
    Resolver --> Merger["effectiveCatalogMerge"]
    Merger --> Service["EffectiveCatalogService"]
    Service --> Planner["RequestPlanner"]
    Planner --> Controls["modelControls"]
    Service --> Discovery["Discovered layers"]
    Service --> Observed["Observed probes"]
```

**图表来源**
- [ProviderCatalogRegistry.ts:1-120](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L1-L120)
- [EffectiveCatalogService.ts:1-120](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L120)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)

### 直接依赖
- catalogCompiler 依赖 implementationRegistry 的 adapter、auth schema、discovery policy ids。
- effectiveCatalogMerge 依赖 deep-freeze 外的 stable JSON、context tiers、providerConnectionIdentity。
- EffectiveCatalogService 依赖 persistence、app path、error code、audit reporter。
- ConversationRoutePreflight 依赖 agentToolCapability 的分类与 isExecutable。

### 潜在环路与隔离
- 目录层数据流单向：manifest → compiler → registry → effective catalog → planner → execution。
- Auth 不直接反向写 effective model facts，只能通过 connection revision 触发新的 directory snapshot。
- Renderer subscription 回调异常不会中断 catalog persistence，而是走 process fault reporting。

**章节来源**
- [catalogCompiler.ts:1-40](file://src/main/provider-catalog/catalogCompiler.ts#L1-L40)
- [effectiveCatalogMerge.ts:1-60](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L60)
- [EffectiveCatalogService.ts:460-525](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L460-L525)
- [ConversationRoutePreflight.ts:330-410](file://src/main/conversation/ConversationRoutePreflight.ts#L330-L410)

## 性能与可取消性
- **Immutable snapshots**：ProviderCatalogRegistry 对 loaded surfaces 进行 deep freeze，多次消费者共享冻结对象，避免 clone 开销。
- **Lazy surface loading**：单个 surface 异步加载并加 pending Promise 去重，避免并发重复加载。
- **EffectiveCatalogService**：
  - 通过 cacheKey、projection clock、latest requests 管理 request generations。
  - 首加载时返回 firstLoad promise，后续 stale 快照立即可用。
  - discovery refresh 失败使用指数 backoff，上限为 10 分钟基础窗口。
  - emit 去重 fingerprint，避免重复通知渲染侧。
- **Capability probe**：批量任务按账号与配置身份运行，内存中串行，可取消并等待请求释放。
- **Revision 设计**：`catalogRevision` 冻结可执行语义而非仅时间戳，减少因 provenance timestamp 变化引起的 UI 抖动。

**章节来源**
- [ProviderCatalogRegistry.ts:10-40](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L10-L40)
- [ProviderCatalogRegistry.ts:120-160](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L120-L160)
- [EffectiveCatalogService.ts:120-220](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L220)
- [EffectiveCatalogService.ts:330-460](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L330-L460)
- [ProviderProbeBatchService.ts](file://src/main/agent-runtime/capabilities/ProviderProbeBatchService.ts)

## 故障排查指南

### 问题一：Provider 可用但 Model 不可用
**现象**：添加 provider 后可见连接状态，但 model 菜单为空、执行时报 `MODEL_UNAVAILABLE`。  
**可能原因**：
- catalog 中 model 被标记 unavailable。
- discovered models 未 admission。
- discovered/default budget tokens 为正数未恢复。
- provider availability gate 将整体设为不可用。
- model 未实现 toolCalling adapter 或 required fact source。

**排障步骤**：
1. 检查 manifest 中 model 的 `availability` 和 `unavailableReason`。
2. 检查 discovery layer 是否 admitted。
3. 查看 effective catalog provenance，确认 unavailable 来自哪一层。
4. 若依赖 discovery 提供 defaultBudgetTokens，确认 provider 响应包含正数字段。
5. 确认 model 的 toolCalling 与 structured-tool adapter 一致。

**章节来源**
- [effectiveCatalogMerge.ts:380-590](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L380-L590)
- [effectiveCatalogMerge.ts:590-626](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L590-L626)
- [catalogCompiler.ts:330-450](file://src/main/provider-catalog/catalogCompiler.ts#L330-L450)

### 问题二：Fast/Max 误判
**现象**：短期请求成功但 Fast 仍 blocked；Max 开关禁用。  
**可能原因**：
- 没有 matching execution binding。
- binding 冲突导致 block。
- Max tier 未被 entitlement 授予。
- Max tier 不大于默认 context window。
- 短时请求不能证明隐式 Max。

**排障步骤**：
1. 查看 model.controls.fast/maxContext 的 state 和 reason。
2. 检查 executionBinding 中是否有 `when.fast=true` 或 `when.maxContext=true`。
3. 查看 resolveExecutionBinding 的选择与冲突信息。
4. 检查 contextTiers 中 Max tier 的 activation、entitlement 和数值 window。
5. 如有能力探测结果，确认 probing evidence 是否覆盖了 binding 所需的 field。

**章节来源**
- [modelControls.ts:39-88](file://src/shared/utils/modelControls.ts#L39-L88)
- [modelControls.ts:260-346](file://src/shared/utils/modelControls.ts#L260-L346)
- [catalogCompiler.ts:200-260](file://src/main/provider-catalog/catalogCompiler.ts#L200-L260)

### 问题三：provenance 刷新但目录内容未变化
**现象**：发现层刷新后，UI 出现短暂差异但模型选择、budget、route 未改变。  
**可能原因**：
- refresh only updates observedAt/refreshedAt。
- `catalogRevision` 不包含 timestamp，语义不变时保持不变。
- EffectiveCatalogService 已过滤纯 timestamp 差异，避免频繁 revalidation。

**排障步骤**：
1. 对比前后 snapshot 的 catalogRevision。
2. 检查 provenance 中 observedAt/refreshedAt 是否变化。
3. 确认 UI 没有将 provenance timestamp 当作执行语义变化。

**章节来源**
- [RequestPlanner.ts:40-70](file://src/main/settings/provider-catalog/RequestPlanner.ts#L40-L70)
- [EffectiveCatalogService.ts:200-260](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L200-L260)

### 问题四：catalogRevision 不变但 UI 仍变化
**现象**：用户期望 revision 稳定，但界面仍然闪烁或预检被取消。  
**可能原因**：
- Discovery load、stale 标志、refreshing、error message 或 scopeGeneration 发生变化。
- listener fingerprint 由 multiple fields join 组成。
- 用户触发了 invalidateDiscovery 或 settings commit 造成 request generation 变化。

**排障步骤**：
1. 打印 snapshot 生成的 fingerprint 各部分。
2. 检查 refreshes 是否仍存在。
3. 检查是否在 backoff 窗口内失败。
4. 检查是否因为 discover 的 catalogProjectionRevision 变化清除了 cached discovery。

**章节来源**
- [EffectiveCatalogService.ts:200-330](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L200-L330)
- [EffectiveCatalogService.ts:460-525](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L460-L525)

### 问题五：更换认证凭据后目录身份变化
**现象**：同一个 provider，更换凭据后 models 列表或 identity 发生变化。  
**可能原因**：
- provider connection identity 由 baseUrl、authMode、accountId 等派生。
- Identity hash 变化导致 catalog cache key 变化。
- catalog 按新 identity 重新加载 discovery/entitlement。
- authenticationRejected 时 model 临时 unavailable，直到下次 successful 刷新。

**排障步骤**
1. 对比新旧 provider 连接的 connectionIdentity。
2. 检查 effectiveCatalogService 的 cacheKey。
3. 查看 lastRefreshError 是否标注 authenticationRejected。
4. 等待或手动 invalidateDiscovery，使新凭证生效。

**章节来源**
- [effectiveCatalogMerge.ts:60-80](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L60-L80)
- [EffectiveCatalogService.ts:260-410](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L260-L410)

## 结论
RDC-Agent 的 Provider Catalog、Model Route、Effort/Fast/Max 与 Auth Adapter 围绕一个清晰的“事实分层”展开：manifest 是权威 baseline，discovery 提供 candidate validation，用户覆盖带来可审计显式意图，三者严格按顺序合成 EffectiveCatalog。安全性体现在：
- adapter、auth schema、route.protocol、carrier、compatibilityGroup 等字段受 registry 与 schema 约束。
- user overrides 受 strict schema 保护。
- unknown/unsupported 不作为正常选择项。
- fail-closed 优先返回同 provider 验证候选，而不是跨 provider 或跨 adapter 静默退化。
- connection identity 与 model enablement preference 分开维护，避免凭据变更意外扩大目录范围或破坏稳定性。

在实际使用中，应当先正确配置 provider、认证和模型；再通过 discovery、capability probe 与 plan confirmation area 逐步确认；最后把 Fast、Max、Reasoning 的控制落到 effective catalog 与 execution binding，而不是假设一次短请求成功就等于能力成立。