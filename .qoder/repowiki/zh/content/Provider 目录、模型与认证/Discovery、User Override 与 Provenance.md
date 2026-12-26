# Discovery、User Override 与 Provenance

<cite>
**本文引用的文件**   
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [src/main/settings/provider-catalog/effectiveCatalogMerge.ts](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts)
- [src/main/settings/provider-catalog/persistedCatalogStateSchema.ts](file://src/main/settings/provider-catalog/persistedCatalogStateSchema.ts)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts)
- [src/main/settings/provider-catalog/DeclarativeCatalogDiscovery.ts](file://src/main/settings/provider-catalog/DeclarativeCatalogDiscovery.ts)
- [src/main/settings/provider-catalog/LiveProviderCatalogParsers.ts](file://src/main/settings/provider-catalog/LiveProviderCatalogParsers.ts)
- [src/shared/types/providerCapability.ts](file://src/shared/types/providerCapability.ts)
</cite>

## 目录
1. [目标与范围](#目标与范围)
2. [项目结构与定位](#项目结构与定位)
3. [核心组件](#核心组件)
4. [系统架构总览](#系统架构总览)
5. [详细实现分析](#详细实现分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能特征](#性能特征)
8. [常见问题与排障流程](#常见问题与排障流程)
9. [结论](#结论)
10. [附录：models.json 覆盖规范](#附录modelsjson-覆盖规范)

## 目标与范围
本文围绕三个相互关联的实现主题展开：
- **Discovery**：说明模型发现如何从 provider catalog 表面定义、manifest projected catalog、用户维护的 remote catalog 或后端服务端收集候选模型，并保证失败时不把 `unknown` 暴露给用户。
- **User Model Override**：说明 UserModelOverride 如何解析、合并和持久化用户的 models.json 覆盖配置。
- **Provenance**：说明 effective catalog 中每条模型记录的 provenance 生命周期，以及认证凭据变化、catalog 刷新和用户配置修改如何触发可见变化，同时保护 protocol、adapterId、compatibilityGroup 等受保护字段不被 user override 覆盖。

需要特别说明的是，当前仓库未直接暴露名为 `DiscoveryService` 的类；真正的集中式 discover service 由 `ProviderModelDiscovery.ts` 中的 `discoverProviderModels` 和 `EffectiveCatalogService.ts` 中的 `EffectiveCatalogService` 协同承担。文档将据此给出与实际代码完全对应的实现指南。

## 项目结构与定位
相关实现主要位于主进程的设置层：
- **模型发现逻辑**集中在 `src/main/settings/provider-catalog/ProviderModelDiscovery.ts`。
- **有效目录的缓存、刷新、失效与持久化**在 `src/main/settings/provider-catalog/EffectiveCatalogService.ts`。
- **provenance 标记、分层合并、受保护字段校验**在 `effectiveCatalogMerge.ts` 和 `effectiveCatalogTypes.ts`。
- **declarative catalog discovery**通过 `DeclarativeCatalogDiscovery.ts` 支持远程或本地 JSON catalog。
- **live catalog parsers**（OpenAI、Anthropic、Ollama 等）在 `LiveProviderCatalogParsers.ts`。
- **effective catalog 快照类型**在 `src/shared/types/providerCapability.ts`。

```mermaid
graph TB
    UserSettings["用户设置<br/>models.json / settings"] --> EffectiveCatalogService
    ProviderSurface["Provider Catalog Surface<br/>provider surface + discovery strategy"] --> ProviderModelDiscovery
    AccountCredentials["账号凭据<br/>API Key / Google Vertex / AWS Bedrock / SAP AI Core"] --> ProviderModelDiscovery
    EffectiveCatalogService --> MergedCatalog["合并后有效目录<br/>EffectiveCatalogSnapshot"]
    ProviderModelDiscovery --> LiveParsers["Live Provider Catalog Parsers"]
    DeclarativeCatalog["Declarative Catalog URL<br/>JSON Catalog"] --> LiveParsers
    MergedCatalog --> UI["设置界面与对话运行时"]
```

**图表来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:269-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L269-L562)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L200)

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:1-120](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L1-L120)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)

## 核心组件
本节聚焦两个入口点和一个关键服务：

| 组件 | 职责 | 关键方法或字段 | 风险点 |
|---|---|---|---|
| `ProviderModelDiscovery.discoverProviderModels` | 根据 provider protocol 与 discovery strategy 调用真实模型列表源，产出 `LlmProviderModel[]` 及其 contributions。 | `resolveDiscoveryStrategy`、`createDiscoveryHeaders`、各策略分支、`validateCandidateModels` 系列函数。 | 无 base url、缺失 discovery config、认证失败、返回空模型。 |
| `EffectiveCatalogService` | 缓存并持续刷新 discover result，提供 `getSnapshot`、`firstLoad`、`invalidateDiscovery`，并将状态写入 runtime state。 | `bindRequest`、`resolveDiscovery`、`refreshDiscovery`、`getSnapshot`、`invalidateDiscovery`、`projectionClock`。 | snapshot 过旧、请求变更导致回退、refresh 未完成时暴露部分数据。 |
| provenance 与合并逻辑 | 将 builtin、projected、discovered、managed、user override 按来源标注并合并到 effective catalog。 | `mergeEffectiveCatalog`、`enforceDiscoveryAdmission`、`revisionFor`。 | provenance 污染、protected field 被覆盖、重复 provider、provenance 不可变。 |

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:269-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L269-L562)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:80-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L80-L200)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L200)

## 系统架构总览
下图描述一次 effective catalog 刷新时的端到端流程：UI 或运行时装载器发起请求 → `EffectiveCatalogService` 判断是否已有快照 → 若需刷新则调用 discovery loader → `ProviderModelDiscovery` 选择策略并请求真实 source → 结果进入缓存并投影成 `EffectiveCatalogSnapshot`。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Service as "EffectiveCatalogService"
    participant Loader as "DiscoveryLoaderResolver"
    participant Discovery as "ProviderModelDiscovery"
    participant Source as "Provider 或服务端"
    participant Snapshot as "EffectiveCatalogSnapshot"

    Caller->>Service: getSnapshot(request)
    Service->>Service: bindRequest(request)
    Service->>Service: resolveDiscovery(request)
    alt 有缓存且未过期
        Service-->>Caller: 返回缓存快照
    else 需要刷新
        Service->>Loader: 解析 discovery loader
        Loader-->>Service: 返回 discovery loader
        Service->>Discovery: discoverProviderModels(...)
        Discovery->>Source: 读取模型列表或验证候选模型
        Source-->>Discovery: 模型或诊断信息
        Discovery-->>Service: 模型列表及 contributions
        Service->>Service: mergeEffectiveCatalog
        Service-->>Snapshot: 创建有效目录快照
        Service-->>Caller: 返回快照
    end
```

**图表来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:269-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L269-L562)

## 详细实现分析

### 发现候选 Provider 与 Candidate Models

`discoverProviderModels` 是本次实现的真正“发现中心”。它按如下顺序处理输入：

1. **禁止对 account 模式直接使用此 API**。如果 provider authMode 为 `account`，会抛出连接错误。这是正确行为：account flow 应使用独立的认证测试路径，而非直接传 apiKey draft。
2. **加载 provider surface**。surface 中定义了 discovery strategy、route headers、默认 base url、catalog ownership 等信息。
3. **区分 managed 模型来源**。如果 catalog 所有权不是 `user-managed`，会从内置 manifest 拉取 managed model list；否则使用 provider entry 中推荐的 candidate model ids。
4. **选择 discovery strategy**。`resolveDiscoveryStrategy` 先检查自定义 parser id，再按协议做默认映射：
   - OpenAI-compatible 协议通常走 `openai-compatible`。
   - AnthropicMessages 走 `anthropic-candidate-validation`。
   - Ollama 走 `ollama-tags`。
   - Azure deployment、Google Vertex、SAP AI Core、GitLab Duo、coding plan 等有独立分支。
5. **构造认证头并访问模型来源**。不同 strategy 对应不同的 endpoint 与解析方式。

| Strategy 类型 | 数据来源 | 返回值特征 |
|---|---|---|
| OpenAI-compatible | `{baseUrl}/models` | `parseModelsPayload` 输出标准模型条目。 |
| Anthropic candidate validation | `/messages` 探测候选模型 | 只保留可响应的候选，避免 unknown。 |
| Azure deployment | `/chat/completions` 探测 candidate | 同上。 |
| Google Vertex | publisher models 或 OpenAI-compatible models 子集 | 可能包含 Gemini 过滤或路由投影。 |
| Ollama tags | local `/api/tags` 与 `/api/show` | 能力缺失不会导致整个 discovery 失败。 |
| Manifest projected catalog | cline、openrouter、opencode-go、kimi-code、cline-pass | 解析 catalog contributions 与 entitlements。 |
| FreeModel 目录 | freemodel.dev 两个源 | 合并 OpenAI 与 Claude free models。 |
| Google AI Studio | `/models?key=...` | 开放 API。 |
| Declarative JSON catalog | 配置的 remote/local JSON URL | 用户声明模型列表。 |
| SAP AI Core / GitLab Duo | 专用 SDK 或部署端点 | 返回 managed models 并执行部署校验。 |

```mermaid
flowchart TD
    Start["调用 discoverProviderModels"] --> AuthCheck{"authMode 是否为 account？"}
    AuthCheck -->|是| FailAccount["抛出账户模式错误"]
    AuthCheck -->|否| LoadSurface["加载 provider surface"]
    LoadSurface --> Ownership["确定 managed 模型"]
    Ownership --> Strategy["解析 discovery strategy"]
    Strategy --> UnknownStrategy{"strategy 为空？"}
    UnknownStrategy -->|是| HandleOwnership{"catalog 是否 user-managed？"}
    HandleOwnership -->|是| FailMissing["抛出缺少 discovery 配置"]
    HandleOwnership -->|否| ReturnManaged["返回内置 managed models"]
    UnknownStrategy -->|否| RouteBranch["按 strategy 分支访问来源"]
    RouteBranch --> ValidateCandidates["可选：验证候选模型"]
    ValidateCandidates --> RequireModels["requireModels 校验"]
    RequireModels --> ManagedMerge{"是否需要 merged managed availability？"}
    ManagedMerge -->|是| MergeManaged["合并 managed availability"]
    ManagedMerge -->|否| ReturnResult["返回模型与贡献"]
    MergeManaged --> ReturnResult
```

**图表来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:269-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L269-L562)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:1-120](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L1-L120)

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:72-120](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L72-L120)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:269-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L269-L562)

### 为什么发现失败时不会把 unknown 暴露给用户

实现中多处明确拒绝未知模型：
- `requireModels` 用于强制校验每个 discovered/model entry 的必要字段；无效模型不应进入下游。
- Anthropic 的 candidate validation 只对探测成功的 model id 加入有效集合。
- Azure 的 candidate validation 同样只接受 HTTP 响应为 ok 的模型。
- coding plan validation 在匹配不到任何可用模型时抛出 `no-routable-models`。
- Ollama 特殊处理：无法读取某个模型的 facts 不会让整个 discovery 失败，但该模型的 capability 降级；这属于本地 runtime 观测场景，而不是 remote 提供者注入未知模型。

因此，典型失败路径包括：
- API key 不存在或被拒绝。
- base url 缺失或不可达。
- strategy 缺失且 catalog 不是 user-managed。
- `/models` 返回空或不可解析。
- candidate validation 未得到任何可路由模型。

这些错误最终会通过 `ProviderConnectionError` 表达，并由上游 caller 决定是显示诊断还是隐藏该 provider。

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:120-223](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L120-L223)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:208-223](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L208-L223)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:452-527](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L452-L527)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:536-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L536-L562)

### EffectiveCatalogService：快照、缓存、失效与重试

`EffectiveCatalogService` 负责把一次 discovery 变成稳定可用的 effective catalog 快照：

- **statePath**：快照状态保存在应用 state 根下的 `provider-catalog/catalog.json`。
- **cacheKey**：由 `providerId`、`accountId` 与 `protocol` 构成，用于隔离不同账户和协议。
- **bindRequest**：记录最新请求，并使用 `CatalogProjectionClock` 感知请求参数变化。当请求变化时，会删除旧 refresh promise，防止 stale 值继续复用。
- **getSnapshot**：如果有符合 projection clock 的 snapshot 就返回；否则尝试解析 discovery loader 并在非 backoff 窗口内发起刷新。
- **firstLoad**：仅在没有已缓存 discovery 时返回等待 Promise，用于首次加载场景。
- **invalidateDiscovery**：认证凭据变化或 catalog 刷新时可以调用该方法；它会清理 cache、observation、backoff、latest request 并触发最新快照发射。
- **configurationIsCurrent**：可用于在外部 settings 或 conversation scope 变更时认为请求配置不再“当前”，从而触发重建。

```mermaid
classDiagram
    class EffectiveCatalogService {
        -state: PersistedCatalogState
        -refreshes: Map<string, Promise<Snapshot>>
        -listeners: Set<Listener>
        -lastEmitFingerprints: Map<string, string>
        -projectionClock: CatalogProjectionClock
        -stateNeedsRewrite: boolean
        +subscribe(listener) void
        +setConfigurationValidator(validate) void
        +invalidateDiscovery(input) void
        +getSnapshot(request, loader) Snapshot
        +firstLoad(request) Promise~Snapshot~
        -bindRequest(key, request) string
    }

    class PersistedCatalogState {
        +discoveries: Record
        +entitlements: Record
        +observed: Record
    }

    class CatalogProjectionClock {
        +bind(key, request) object
        +invalidate(key) void
    }

    EffectiveCatalogService --> PersistedCatalogState : "读写"
    EffectiveCatalogService --> CatalogProjectionClock : "投影版本管理"
```

**图表来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L200)

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:80-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L80-L200)

#### 单次请求弱引用快照缓存

为了在“同一轮 turn”多次解析同一个 provider configuration 时不重复跑 merge，`EffectiveCatalogService` 用一层基于请求对象的 `WeakMap` 缓存构建结果：

```ts
private readonly snapshots = new WeakMap<EffectiveCatalogRequest, CachedSnapshot>();
```

其设计前提是 resolver 每次为一份 provider configuration 创建的是**同一个冻结 request 对象**——一旦传入后不再被修改，那么“同样的 request 对象 = 同样的 configuration”这一等价关系就成立，可以用身份代替结构比较作为缓存键。这样一轮对话里反复 `getSnapshot` 只会命中同一个 `CachedSnapshot`，跳过后续 merge。

缓存条目的输入由 `snapshotInputs(key, request)` 汇总，涵盖快照的完整语义面：

| 输入项 | 含义 |
|---|---|
| `discovery` | 来自 `state.discoveries[key]` 的 discovery 层。 |
| `entitlement` | 来自 `state.entitlements[key]` 的 entitlement 层。 |
| `observed` | `state.observed[evidenceKey(...)]`，即 per-provider/account 的观测证据数组。 |
| `lastError` | 最近一次 refresh 失败的消息与是否鉴权被拒。 |
| `refreshing` | 当前 key 是否存在活跃 refresh promise。 |
| `quotaVersion` | transient quota 的全局版本号。 |
| `generation` | `CatalogProjectionClock` 为该 key 生成的 generation。 |
| `normalizer` | 当前生效的 `DiscoveryLayerNormalizer` 引用。 |

`sameInputs(left, right)` 对上述每一项逐一做 `===` 深比较——其中 `discovery`、`entitlement`、`observed`、`lastError`、`normalizer` 都是不可变引用，一旦内容变化，上层就会重新生成新的对象/数组，因此引用相等即可判定“inputs 未变”。命中条件在 `createSnapshot` 中统一校验：

```ts
const cached = this.snapshots.get(request);
if (
  cached &&
  sameInputs(cached.inputs, inputs) &&
  this.now().getTime() < cached.validUntilMs &&
  cached.snapshot.projectionVersion === this.projectionClock.version(key)
) {
  return cached.snapshot;
}
```

四个条件缺一不可：inputs 全等、未过 `validUntilMs`、`projectionVersion` 仍与当前 clock 一致。任一不满足则调用 `buildSnapshot` 重建，并把新快照与重新采样的 inputs 一起写回 `snapshots.set(request, ...)`。注意 inputs 是在 build 之后再次读取的，因为 build 过程中可能已经丢弃了过期 quota 条目，需要让缓存条目反映“构建完成后的实际输入”，避免下一次误判命中。

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:96-131](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L96-L131)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:153-156](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L153-L156)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:259-289](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L259-L289)

#### 过期时间由多层 expiry 推导

单次请求快照不能只看 discovery 自己的 TTL。它可能在构建时被三类会独立到期的输入影响：

1. **cached discovery** 的 `expiresAt`；
2. **persistedObserved** 各观测层的 `expiresAt`；
3. **transient quota** 条目的 `exhaustedUntil`。

`firstExpiryAfter(nowMs, expiries)` 从中挑出“严格晚于 now 的最小值”，若无任何未到期项则返回 `Number.POSITIVE_INFINITY`。`buildSnapshot` 末尾据此计算 `validUntilMs`：

```ts
const validUntilMs = firstExpiryAfter(nowMs, [
  cachedDiscovery?.expiresAt,
  ...persistedObserved.map((layer) => layer.expiresAt),
  ...quotaExpiries,
]);
return { snapshot: deepFreeze(snapshot), validUntilMs };
```

其中 `quotaExpiries` 仅在 quota 条目仍未过期时收集；一旦某条 quota 到期，遍历会将其从 `transientQuota` map 中 `delete` 并把 `this.quotaVersion += 1`——这会打破下一次 `sameInputs` 的相等性，使 `createSnapshot` 走到重建分支，从而自然驱动快照重算。这种“版本号自增代替主动 invalidate”的设计使得无需显式通知就能让 quota 生命周期变化传导到 visible provenance。

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:127-136](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L127-L136)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:319-336](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L319-L336)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:387-392](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L387-L392)

#### 幂等 observed 写入

`recordObserved` 承载 capability probe 等观测证据的落盘。为避免每一轮 turn 都无谓地重写磁盘，它在追加前先查找同 `protocol` + `evidenceKey` 的既有层，并对“永不失效且内容完全相同”的情况短路：

```ts
const recorded = this.state.observed[key]?.find(
  (layer) => layer.protocol === request.protocol && layer.evidenceKey === evidenceId,
);
if (
  !ttlMs &&
  recorded &&
  !recorded.expiresAt &&
  recorded.detail === detail &&
  isDeepStrictEqual(recorded.models, models)
) {
  return;
}
```

只有当以下任一条件成立才会真正写入：
- 本次带 `ttlMs`（表示这是一条有时效性的证据，需要重新计时）；
- 之前没有同 key 的记录；
- 之前的记录带有 `expiresAt`；
- `detail` 字符串发生变化；
- `models` 数组经 `isDeepStrictEqual` 判定不相等。

写入路径本身也不做增量 diff：它将旧数组中“已过期的层 + 同 protocol/evidenceKey 的旧层”一并剔除，再把新层追加进去，然后交给 `writeFileAtomicLatest` 全量覆盖整个 `PersistedCatalogState`。这里的“atomic”指的是文件名级的 latest-swap 语义（写临时文件后 rename 替换），并非原地 partial overwrite；也就是说每一次写入都会重写整份 JSON，成本换来了任意时刻读到的都是一份完整合法的 state。

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:473-510](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L473-L510)

#### state 目录懒创建

`persistState` 只在真正要写盘时才创建父目录，且只做一次：

```ts
private persistState(): void {
  if (!this.stateDirectoryReady) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    this.stateDirectoryReady = true;
  }
  writeFileAtomicLatest(this.statePath, JSON.stringify(this.state, null, 2));
}
```

`stateDirectoryReady` 是实例级标志位，意味着进程内第一次 persist 后就不再重复 `mkdir`，后续写入直接调用 `writeFileAtomicLatest`。这也是 `readState` 能对损坏文件保持容错的前提：如果 state 文件从未存在，`stateDirectoryReady` 保持 false，直到第一次成功写入才落地目录，不会因为构造阶段就尝试建目录而抛错。

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:628-641](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L628-L641)

### UserModelOverride 解析、合并与持久化

仓库中没有单独名为 `UserModelOverride` 的类文件，但 `EffectiveCatalogService` 与 effective catalog merging 体系共同实现了对用户 models.json 覆盖的配置：

1. **解析**：settings store 将 models.json 映射到 effective catalog 请求对象，特别是 `request.catalog.models`。
2. **合并**：`mergeEffectiveCatalog` 将多个 layered contribution 合并为一个 snapshot，并对每条模型补充 provenance。
3. **持久化**：`PersistedCatalogState` 保存 `discoveries`、`entitlements`、`observed` 三部分状态。`sanitizePersistedCatalogState` 会对所有层执行 `enforceDiscoveryAdmission`，剔除无效或不受信任的模型贡献。
4. **可见性变化规则**：用户覆盖可以改变 enabled、capabilities、routes、effect、reason 等可编辑字段；但 protected fields，例如 protocol、adapterId、compatibilityGroup，应由 discovery 或 manifest layer 设定并被 override 保护。

```mermaid
flowchart TD
    Settings["用户 settings<br/>models.json"] --> Parse["解析 catalog.models"]
    Parse --> Merge["mergeEffectiveCatalog"]
    Merge --> Annotate["标注 provenance"]
    Annotate --> Validate{"是否修改受保护字段？"}
    Validate -->|是| Reject["丢弃该条受保护变更"]
    Validate -->|否| Snapshot["生成 EffectiveCatalogSnapshot"]
    Reject --> Snapshot
    Snapshot --> Store["写入 PersistedCatalogState"]
```

**图表来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L200)
- [src/main/settings/provider-catalog/persistedCatalogStateSchema.ts:1-200](file://src/main/settings/provider-catalog/persistedCatalogStateSchema.ts#L1-L200)

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L200)
- [src/main/settings/provider-catalog/persistedCatalogStateSchema.ts:1-200](file://src/main/settings/provider-catalog/persistedCatalogStateSchema.ts#L1-L200)

### Provenance 生命周期与 Protected Field

Effective catalog 的 provenance 应当反映“这条模型配置来自哪里”：

| 来源 | 典型 provenance 语义 | 可编辑性 |
|---|---|---|
| builtin / manifest | 内置 provider catalog、managed models。 | 通常不应被 user override 改写。 |
| project | 项目在 project settings 中引入的配置。 | 可按项目策略合并，但不应破坏 schema。 |
| user | users.json/models.json 中显式添加或启用的模型。 | 可开启/关闭、改 route、改 capability、改 effect/reason。 |
| discovered | 通过 discovery 获得的模型。 | 通常是只读来源，但 may be overridden by user。 |

生命周期要点：
- **认证凭据变化**：调用 `invalidateDiscovery(providerId, accountId, protocol?)` 会清空对应 cache 和 observation evidence，使 visible provenance 重新计算。
- **catalog 刷新**：remote declarative catalog 或 server-side catalog 更新后，需要让 `configurationIsCurrent` 认为请求不合法，或直接 invalidate，从而重建 effective catalog。
- **用户配置修改**：settings store 修改 models.json 后，应导致 rebuild effective catalog。
- **受保护字段**：协议、adapterId、compatibilityGroup 等标识型字段必须由权威层提供，不能被 user override 覆盖；否则会影响路由一致性。

**小节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L200)

### 具体 models.json 覆盖示例语义

由于仓库没有提供单个固定示例文件，下面以接口语义说明 models.json 中常见覆盖项的含义：

| 字段 | 含义 | 建议用法 |
|---|---|---|
| `enabled` | 启用或禁用某个 model 或 provider 中的模型。 | 临时关闭不可用模型，不影响 protocol 或 adapterId。 |
| `modelRoute` | 指定使用的后端路由。 | 新增自定义 route 时使用。 |
| `capability.fast` | Fast capability。 | 适合低延迟任务或代理工具。 |
| `capability.max` | Max capability。 | 适合长上下文或高容量任务。 |
| `effect` | 模型行为的 effect。 | 与 prompt routing、tool selection 配合使用。 |
| `reason` | 用户对启用的解释。 | 帮助其他开发者理解为什么这个模型可用。 |
| `aliases` | 别名。 | 用于 managed alias index 与模型归一化。 |

覆盖时应遵循以下约束：
- 不要覆盖 `protocol`、`adapterId`、`compatibilityGroup`。
- 不要添加不符合 `requireModels` 校验的模型。
- 新发现的 model 必须经过 discovery 或 declarative catalog 的 admission 控制。
- effect 与 reason 是 user-level 元数据，可以持久化；但它们不能影响底层 transport。

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:536-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L536-L562)
- [src/main/settings/provider-catalog/effectiveCatalogTypes.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogTypes.ts#L1-L200)

## 依赖关系分析

Effective catalog 链路涉及多层依赖：

```mermaid
graph LR
    Surface["Provider Surface<br/>loadProviderSurface"] --> Discovery["ProviderModelDiscovery"]
    CredentialSchema["Auth Schema<br/>authSchemaResolvesAmbientCredentials"] --> Discovery
    HeadersResolver["resolveProviderConnectionHeaders"] --> Discovery
    UrlResolve["URL 解析器"] --> Discovery
    Parsers["LiveProviderCatalogParsers"] --> Discovery
    DeclarativeCatalog["DeclarativeCatalogDiscovery"] --> Discovery
    ManagedModels["requireManagedModels / buildManagedAliasIndex"] --> Discovery
    EffectiveCatalogService --> Discovery
    EffectiveCatalogService --> Merge["effectiveCatalogMerge.ts"]
    Merge --> Types["effectiveCatalogTypes.ts"]
    Merge --> State["persistedCatalogStateSchema.ts"]
```

**图表来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:1-120](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L1-L120)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)
- [src/main/settings/provider-catalog/effectiveCatalogMerge.ts:1-200](file://src/main/settings/provider-catalog/effectiveCatalogMerge.ts#L1-L200)

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:1-120](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L1-L120)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-80](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L80)

## 性能特征
- `EffectiveCatalogService` 对同一 `cacheKey` 只做一次 active refresh，并用 `refreshes` map 防抖多次刷新。
- 首次加载可使用 `firstLoad`，仅在确实没有 discovery 时才等待。
- Backoff 机制避免对连续失败的 provider 频繁刷新。
- Ollama discovery 使用并行请求观察已安装模型的事实，但某一条事实失败不会中断整体 discovery。
- Projection clock 确保相同 configuration 不会因重复订阅触发不必要的重建。
- sanitize 与 enforce admission 会在 state 持久化前裁剪无效数据，减少脏快照体积。
- `snapshots` 以 request 对象为键做弱引用缓存，同一 configuration 的多次 `getSnapshot` 不重复 merge。
- `sameInputs` 依赖不可变层对象的引用相等来判定 inputs 未变，避免深层结构比对开销。
- `recordObserved` 在同 protocol/evidenceKey 且内容 `isDeepStrictEqual` 时直接 return，不落盘。
- `persistState` 通过 `stateDirectoryReady` 保证 state 目录只在进程内创建一次。

优化机会：
- 对于频繁刷新的 network catalogs，应考虑请求去重与并发上限控制。
- 对远端 provider 探测应保持统一 timeout，避免个别候选拖慢整批验证。
- 大型 declarative catalog 应限制单批 model 数量并做分页或截断。
- provenance 比较应基于 fingerprint 或 revision，避免深度对象比对导致的额外开销。

## 常见问题与排障流程

### 常见场景

| 场景 | 可能原因 | 修复建议 |
|---|---|---|
| 新增 remote catalog 不生效 | declarative catalog URL 未刷新，或 `configurationIsCurrent` 未返回 false。 | 确认 URL、method、headers 正确；手动触发 invalidate 或 rebuild。 |
| 删除重复 provider 后 UI 仍显示 | snapshot 未失效；或者 user override 仍保留该模型。 | 清理 user overrides 并调用 `invalidateDiscovery`。 |
| 编辑 models.json 后无效 | 没有触发 rebuild；或覆盖违反 schema。 | 检查 settings store save 与 effective catalog rebuild 调用。 |
| provenance 未刷新 | state 未被重新写入；或 projection clock 未感知请求变化。 | 检查 `invalidateDiscovery`、`bindRequest`、`rebuild` 调用路径。 |
| UI 与 EffectiveCatalog 不一致 | UI 使用旧 snapshot，而 service 已切换到新 generation。 | 监听 effective catalog 事件，检查 last emit fingerprint。 |
| Subagent 看到错误模型 | per-conversation override 被错误传递到 subagent；或 settings store 中保留了不该携带的覆盖。 | 区分 user-level 与 per-conversation 覆盖，不向 subagent 透传会话级临时覆盖。 |

### 推荐排障步骤

1. **检查 catalog manifest hash**  
   如果是 remote declarative catalog，确认清单 hash 已更新，并且客户端已观察到新版本。

2. **检查 discovery 返回体**  
   查看实际返回的 `/models` 或 catalog payload，确认其结构能被相应 parser 正确解析。  
   相关实现可参考：
   - [OpenAI compatible parsing](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L501-L527)
   - [Google Vertex 解析与过滤](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L470-L501)
   - [Ollama installed models](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L536-L562)

3. **检查 user overrides store**  
   确认 user-level 的 models.json 中包含期望的 model、enabled、capability、route、effect、reason。  
   如果期望 behavior 是 per-conversation，则该覆盖不应进入长期 settings stores。

4. **检查 effective catalog snapshot**  
   通过 `EffectiveCatalogService.getSnapshot` 取得当前快照，并对比 expected provenance。  
   如果 snapshot.stale 为 true，说明需要刷新。此外，排查 `snapshots` 弱引用缓存是否被复用：只要 inputs 全部引用相等且未过 `validUntilMs`，service 就会返回上一轮的冻结快照而不重新 merge，此时问题往往不在缓存本身，而在 inputs 是否真的变了。

5. **检查 rebuild effective catalog 调用点**  
   确保 settings 写入后调用了 effective catalog 的重建或 invalidate。  
   关键位置可参考：
   - [invalidateDiscovery](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L180)
   - [getSnapshot + refresh logic](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L150-L200)

6. **通过 catalogRevision 或 provenance 定位 root cause**  
   - 如果 `catalogRevision` 没有变化，但 UI 已更新，说明可能是 UI 订阅或 snapshot 引用不一致。  
   - 如果 provenance 仍为 `builtin`，而期望是 `user`，说明 merge 阶段没有正确覆盖；优先检查 protected field 冲突与 layer priority。  
   - 如果 provenance 变成 `discovered`，但实际模型来自 catalog or user override，说明 discovery 覆盖了原始声明；应检查 `authoritative-list`、`enforceDiscoveryAdmission` 与 `mergeEffectiveCatalog`。  
   - 如果发现 provenance 长时间不随 quota 变化，检查 `recordTransientQuota` 是否递增了 `quotaVersion`，以及快照是否在 quota 到期后被重建。

7. **排除 unknown 模型泄漏**  
   若用户能看到 `unknown` 模型，检查：
   - `requireModels` 是否被跳过；
   - candidate validation 是否误判成功；
   - Ollama facts 缺失是否退化为 unknown capability；
   - effective catalog 是否允许 unverified model 穿过 admission。

**小节来源**
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:208-223](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L208-L223)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:452-527](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L452-L527)
- [src/main/settings/provider-catalog/ProviderModelDiscovery.ts:536-562](file://src/main/settings/provider-catalog/ProviderModelDiscovery.ts#L536-L562)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:259-289](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L259-L289)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:473-510](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L473-L510)

## 结论
本项目的模型发现与有效目录机制分为两层：
- **发现层**由 `ProviderModelDiscovery` 承担，根据 provider surface 定义的 discovery strategy 选择后端源，完成 credential resolution、HTTP probe、candidate validation 与 model normalization。
- **有效目录层**由 `EffectiveCatalogService` 承担，提供带 provenance、snapshot、缓存、TTL、失效和持久化的能力视图。

对用户覆盖的正确处理方式应是：
- 允许用户开关模型、添加 route、设置 Fast 或 Max capability、标注 effect 与 reason。
- 禁止用户覆盖 protocol、adapterId、compatibilityGroup 等协议与路由标识字段。
- 将 user-level 配置持久化到 settings store，并使其影响全局 effective catalog。
- 将 per-conversation 临时覆盖限制在当前对话作用域，不写进 settings stores，也不传给 subagent。

认证凭据变化、catalog 刷新和用户配置修改都应导致 visible provenance 重新计算；但计算过程必须保证 protocol 相关字段不变，以避免出现“同一个模型走错协议或后端”的问题。在服务层，这套“重新计算”由三条互补机制保障：以 request 对象身份为键的 `WeakMap` 快照缓存、由 discovery/observed/quota 多层 expiry 推导出的 `validUntilMs`，以及 `recordObserved` 的幂等短路与 `persistState` 的懒建目录——它们共同保证了既能在无变化时零成本复用快照，又能在任一输入真变时立刻反映到可见的 provenance 上。