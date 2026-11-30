# 认证适配器与凭据隔离

<cite>
**本文引用的文件**   
- [src/main/provider-catalog/ProviderCatalogRegistry.ts](file://src/main/provider-catalog/ProviderCatalogRegistry.ts)
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts)
- [src/main/settings/provider-auth/ProviderConnectionService.ts](file://src/main/settings/provider-auth/ProviderConnectionService.ts)
- [src/main/settings/provider-auth/ProviderAccountAuthService.ts](file://src/main/settings/provider-auth/ProviderAccountAuthService.ts)
- [src/main/settings/provider-auth/OAuthRefreshManager.ts](file://src/main/settings/provider-auth/OAuthRefreshManager.ts)
- [src/main/ipc/settingsLlmHandlers.ts](file://src/main/ipc/settingsLlmHandlers.ts)
- [src/preload/index.ts](file://src/preload/index.ts)
- [src/shared/types/settings.ts](file://src/shared/types/settings.ts)
- [src/shared/types/providerProbe.ts](file://src/shared/types/providerProbe.ts)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [src/shared/provider-catalog/manifests/surfaces/anthropic.json](file://src/shared/provider-catalog/manifests/surfaces/anthropic.json)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能特征](#性能特征)
8. [故障排查指南](#故障排查指南)
9. [安全要求](#安全要求)
10. [结论](#结论)

## 引言

本文件说明 RDC Agent 的认证适配器设计、凭据隔离机制，以及它与目录清单、服务发现、能力探测和用户界面之间的关系。需要重点理解的是：

- **目录清单声明能力，而不是直接实现认证逻辑。** `authSchemaId` 位于 provider surface 清单中，用来声明该提供商支持哪种认证模式。
- **认证适配器通过注册表解析到具体后端。** renderer 只能看到受控接口，不能随意调用 Node API 或直接访问凭据存储。
- **用户凭据仅在 preload / main 安全边界内处理。** renderer 接收 handle、状态和提示文本，不持有明文密钥。
- **“有凭据”不等于“可以调用某个模型”。** provider 目录先决定可用的 identity 和项目配置，再通过能力探测决定哪些模型当前可用、哪些消费区域允许确认。

因此，认证失败不得回显服务端数据，unknown adapter 必须 fail-closed；而连接测试成功只表示底层目录可达，不代表后续 LLM 聊天调用已被验证。

## 项目结构

从认证相关源码来看，代码按照 Electron 安全层划分：

| 层级 | 负责内容 | 代表文件 |
|---|---|---|
| Preload | 暴露最小 IPC bridge，并校验 channel | [preload/index.ts](file://src/preload/index.ts) |
| Renderer | UI、设置表单、状态订阅、错误提示 | 未在本文档展开具体组件文件 |
| Main IPC | 路由设置命令、保护敏感字段、触发持久化 | [settingsLlmHandlers.ts](file://src/main/ipc/settingsLlmHandlers.ts) |
| Provider Catalog Registry | 加载 manifest、解析 `authSchemaId` 和账户登录描述 | [ProviderCatalogRegistry.ts](file://src/main/provider-catalog/ProviderCatalogRegistry.ts) |
| Provider Connection Service | 校验草稿、连接、刷新模型、断开连接 | [ProviderConnectionService.ts](file://src/main/settings/provider-auth/ProviderConnectionService.ts) |
| Account Auth Service | OAuth flow、账户状态、运行时 credential refresh | [ProviderAccountAuthService.ts](file://src/main/settings/provider-auth/ProviderAccountAuthService.ts) |
| Runtime Credential Service | 短时冻结凭据、按 operation 校验 lease | [ProviderRuntimeCredentialService.ts](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts) |
| Effective Catalog Service | 持久化有效目录、失效缓存、广播变更 | [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts) |
| Capability Probe | batch probe、内存结构、credential isolation | [providerProbe.ts](file://src/shared/types/providerProbe.ts) |

```mermaid
graph TB
    Renderer["渲染进程 UI"] --> Preload["Preload 桥接<br/>通道白名单"]
    Preload --> Ipc["Main IPC 处理器<br/>settingsLlmHandlers"]
    Ipc --> Conn["ProviderConnectionService<br/>连接与服务发现"]
    Ipc --> Catalog["ProviderCatalogRegistry<br/>解析 authSchemaId"]
    Ipc --> Acc["ProviderAccountAuthService<br/>OAuth 账户流程"]
    Ipc --> RuntimeCred["ProviderRuntimeCredentialService<br/>运行时限定凭据"]
    Ipc --> Efs["EffectiveCatalogService<br/>有效目录与服务"]
    Catalog --> Surfaces["Surface 清单<br/>authSchemaId / accountAuth"]
    Conn --> Models["模型发现 / 计划范围"]
    Acc --> Refresh["OAuthRefreshManager<br/>token refresh"]
```

**图示来源**
- [src/main/ipc/settingsLlmHandlers.ts:83-221](file://src/main/ipc/settingsLlmHandlers.ts#L83-L221)
- [src/main/provider-catalog/ProviderCatalogRegistry.ts:221-227](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L221-L227)
- [src/main/settings/provider-auth/ProviderConnectionService.ts:1-100](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L1-L100)
- [src/main/settings/provider-auth/ProviderAccountAuthService.ts:1-120](file://src/main/settings/provider-auth/ProviderAccountAuthService.ts#L1-L120)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:1-100](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L1-L100)
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

**章节来源**
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [src/main/ipc/settingsLlmHandlers.ts:83-459](file://src/main/ipc/settingsLlmHandlers.ts#L83-L459)

## 核心组件

### 1. 认证模式与身份声明

`LlmProviderAuthMode` 是 settings wire type，用于区分无认证、API key、本地、账户和云环境模式；surface 清单中的 `authSchemaId` 则把具体凭证解析交给 registry。

- 支持的鉴权模式：**none、api-key、local、account、environment**。
- 清单示例使用：
  - `anthropic.json` 声明 `declarative-api-key`。
  - 其他 surface 还可能出现 `oauth-account`、`aws-bedrock`、`google-vertex`、`user-endpoint`、`local-runtime` 等 schema id（以实际 manifest 为准）。

这些值共同回答三个问题：

1. **能不能连？** —— 由 `discoverProviderModels` / `discoverCatalog` 决定。
2. **怎么连？** —— 由 `authSchemaId` 及对应 credential resolver 决定。
3. **哪个账号能用什么模型？** —— 由 effective catalog、entitlement contribution 和能力探测共同决定。

**章节来源**
- [src/shared/types/settings.ts:131-131](file://src/shared/types/settings.ts#L131-L131)
- [src/main/provider-catalog/ProviderCatalogRegistry.ts:221-227](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L221-L227)
- [src/shared/provider-catalog/manifests/surfaces/anthropic.json:10-10](file://src/shared/provider-catalog/manifests/surfaces/anthropic.json#L10-L10)

### 2. 运行时限定凭据

`ProviderRuntimeCredentialService` 的核心职责是把一次运行所需的凭证 frozen 成一个短期 lease。

关键点：

- `freeze` 生成 UUID handle，并在内存 Map 中保存临时凭据。
- `get` 严格匹配 `providerId` 和 `expectedOperation`，operation 必须是 `chat` 或 `embed`。
- `refresh` 可重新获取最新 apiKey、accountId 等字段，并更新 lease。
- `release` 删除 lease。
- 超过 24 小时自动 purge。
- `LLMProviderConfig` 明确强调：**模型能力不常驻于此处**。

这意味着，即使用户在 UI 上切换了 provider 或账号，运行期组件也不能直接用旧 handle 调取凭据，必须先调用 `refresh` 或重新 `freeze`。

```mermaid
classDiagram
    class ProviderRuntimeCredentialService {
        +freeze(providerId, operation) string
        +refresh(handle, providerId) void
        +get(handle, providerId, expectedOperation) FrozenProviderRuntimeCredential
        +release(handle) void
        -leases Map~string, FrozenProviderRuntimeCredential~
        -materializeLease()
        -purgeExpired()
    }
    class FrozenProviderRuntimeCredential {
        +handle string
        +providerId LlmProviderId
        +operation ProviderRuntimeCredentialOperation
        +provider LLMProviderConfig
        +connectionValues Readonly Record
        +connectionHeaders Readonly Record
        +awsBedrockCredentials AwsBedrockCredentials
        +createdAt number
    }
    ProviderRuntimeCredentialService --> FrozenProviderRuntimeCredential : "创建并管理"
```

**图示来源**
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:27-157](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L27-L157)

**章节来源**
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:27-157](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L27-L157)

## 架构总览

认证相关交互通常经历以下阶段：

```mermaid
sequenceDiagram
    participant Ui as "设置页面"
    participant Bridge as "Preload rdcIpc"
    participant Handler as "SettingsLlmHandlers"
    participant Conn as "ProviderConnectionService"
    participant Reg as "ProviderCatalogRegistry"
    participant Acc as "ProviderAccountAuthService"
    participant Cfg as "SettingsService"
    participant Cat as "EffectiveCatalogService"

    Ui->>Bridge: "llm:testProviderDraft / llm:connectProvider"
    Bridge->>Handler: "经通道白名单校验"
    Handler->>Conn: "testProviderDraft / connectProvider"
    Conn->>Reg: "加载 surface，读取 authSchemaId"
    Conn->>Cfg: "保存连接与 model list"
    Conn->>Cat: "刷新有效目录发现"
    Cat-->>Ui: "llm:effectiveCatalogChanged"

    Ui->>Bridge: "llm:startProviderAccountLogin / finish..."
    Handler->>Acc: "开始或完成账户登录"
    Acc->>Cfg: "写入 OAuth bundle / activeAccountId"
    Acc-->>Ui: "账户状态"
```

**图示来源**
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [src/main/ipc/settingsLlmHandlers.ts:83-221](file://src/main/ipc/settingsLlmHandlers.ts#L83-L221)
- [src/main/settings/provider-auth/ProviderConnectionService.ts:1-100](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L1-L100)
- [src/main/provider-catalog/ProviderCatalogRegistry.ts:221-227](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L221-L227)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:120-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L120-L200)

## 详细组件分析

### 一、catalog manifest、adapter registry 与身份

#### 1. `authSchemaId` 的作用

`getProviderAuthSchemaId` 通过 surface summary 返回 `authSchemaId`。这使 runtime credential service 能在构建凭据时执行特定分支，例如：

- Google Vertex：如果未显式提供 apiKey，则从环境变量路径读取凭证令牌。
- AWS Bedrock：如果没有 apiKey 且没有 bearer token，则解析云环境凭据。

```mermaid
flowchart TD
    Start["收到 providerId"] --> Load["loadProviderSurface"]
    Load --> Schema["getProviderAuthSchemaId"]
    Schema --> Choice{"具体 schema？"}
    Choice -->|"google-vertex"| Gcp["解析 GOOGLE_APPLICATION_CREDENTIALS"]
    Choice -->|"aws-bedrock"| Aws["解析 AWS Bedrock 凭据"]
    Choice -->|"oauth-account"| Oauth["进入 ProviderAccountAuthService"]
    Choice -->|"declarative-api-key"| Key["使用声明式 API key"]
    Choice -->|"其他未知"| Reject["unknown adapter：fail-closed"]
    Gcp --> Materialize["materializeLease"]
    Aws --> Materialize
    Oauth --> Materialize
    Key --> Materialize
    Reject --> End["拒绝调用"]
    Materialize --> End["返回受限 handle"]
```

**图示来源**
- [src/main/provider-catalog/ProviderCatalogRegistry.ts:221-227](file://src/main/provider-catalog/ProviderCatalogRegistry.ts#L221-L227)
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:66-113](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L66-L113)

#### 2. providerId、identity 与 effective identity

- `providerId` 是清单入口 ID。
- `activeAccountId` 表示面向多账号场景下当前有效的身份。
- effective catalog discovery 会把 `providerId`、`accountId`、`protocol` 组合成缓存键。
- 当凭据更换、注销、refresh 或 logout 后，应 invalidate discovery，让 effective identity、可用模型和计费确认区域重新计算。

Effective catalog service 提供了针对 provider/account/protocol 的失效路径，并把 observed capability evidence 中与协议不一致的条目清理掉，再广播快照。

**章节来源**
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:90-160](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L90-L160)
- [src/shared/types/settings.ts:386-396](file://src/shared/types/settings.ts#L386-L396)

### 二、IPC 安全边界

Preload 不会导入 Node 内置模块，只提供 `rdcIpc.invoke` 和 `rdcIpc.subscribe`，并检查是否属于已声明的 renderer invoke/channel。

这意味着：

- renderer 不能直接 `ipcRenderer.invoke('任意 channel')`。
- 未声明 channel 会报错，避免隐藏 IPC 暴露。
- 凭据不会作为普通 JSON 在 renderer 对象中传递，而是经由 main 的 handler 处理后返回结构化结果。

**章节来源**
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

### 三、设置页面、IPC、主进程存储与 UI 状态

#### 1. 主要 IPC 通道职责

| 通道 | 含义 | 对 UI 的状态影响 |
|---|---|---|
| `llm:testProviderDraft` | 用草稿连接测试底层模型列表 | 刷新有效目录发现，但不一定提交到设置 |
| `llm:testModelCapability` | 单独测试某个模型的能力 | 返回 capability result，不做全局 catalog commit |
| `llm:connectProvider` | 连接并保存 provider | 提交后应用当前 LLM 配置、广播 catalog |
| `llm:refreshProviderModels` | 刷新已连接的 provider 模型 | 成功后广播 catalog |
| `llm:disconnectProvider` | 断开 provider | 成功后广播 catalog |
| `llm:startProviderAccountLogin` | 启动 OAuth 登录 | 返回账户登录状态 |
| `llm:getProviderAccountStatus` | 读取账户状态 | 已登录时应用当前 LLM 配置 |
| `llm:finishProviderAccountLogin` | 完成 OAuth 登录 | 已登录时应用配置并广播 catalog |
| `llm:logoutProviderAccount` | 退出账户 | 应用当前 LLM 配置并广播 catalog |
| `settings:get` / `settings:getEffectiveCatalog` | 读取设置、有效目录 | renderer 展示 providers 和有效模型 |
| `settings:hasProviderSecret` | 仅判断是否存在敏感信息 | 不返回 secret |

#### 2. setting 页面交互流程

```mermaid
sequenceDiagram
    participant UI as "设置页面"
    participant IPC as "settingsLlmHandlers"
    participant Svc as "ProviderConnectionService"
    participant Reg as "ProviderCatalogRegistry"
    participant Cat as "EffectiveCatalogService"

    UI->>IPC: "settings:getEffectiveCatalog(providerId, accountId)"
    IPC->>Reg: "loadProviderSurface(providerId)"
    IPC->>Svc: "createEffectiveCatalogDiscoveryLoader"
    Svc->>Svc: "读取 connections、authMode"
    alt "account 模式"
        Svc->>Acc: "ProviderAccountAuthService.loadEffectiveCatalog"
    else "非 account 模式"
        Svc->>Svc: "discoverProviderModels"
    end
    IPC->>Cat: "announce(snapshot)"
    Cat-->>UI: "llm:effectiveCatalogChanged"
```

**图示来源**
- [src/main/ipc/settingsLlmHandlers.ts:246-275](file://src/main/ipc/settingsLlmHandlers.ts#L246-L275)
- [src/main/settings/provider-auth/ProviderConnectionService.ts:72-120](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L72-L120)
- [src/main/settings/provider-auth/ProviderAccountAuthService.ts:153-166](file://src/main/settings/provider-auth/ProviderAccountAuthService.ts#L153-L166)

#### 3. 成功与错误的区别

- **连接测试成功但 capability 探测失败：** `llm:testProviderDraft` 只做目录可达性测试，注释明确要求“不要把它视为已验证的聊天请求”。真正的 capability 需要走 `llm:testModelCapability` 或能力探测服务。
- **capability resolution 失败：** IPC handler 记录日志，title 包含 agentId，raw 中包含 `EFFECTIVE_MODEL_CAPABILITY_RESOLUTION_FAILED`，并向上抛出错误，防止 renderer 误以为有效模型存在。
- **观察者通知失败：** committed settings 的 observer 异常被捕获，写入系统日志；保存的设置仍为权威来源，避免副作用导致持久化状态不可信。

**章节来源**
- [src/main/ipc/settingsLlmHandlers.ts:1-81](file://src/main/ipc/settingsLlmHandlers.ts#L1-L81)
- [src/main/ipc/settingsLlmHandlers.ts:210-245](file://src/main/ipc/settingsLlmHandlers.ts#L210-L245)
- [src/main/ipc/settingsLlmHandlers.ts:246-285](file://src/main/ipc/settingsLlmHandlers.ts#L246-L285)

### 四、支持的鉴权模式与典型行为

以代码和 manifest 为依据，目前明确出现的模式包括：

| 类型 | 行为说明 |
|---|---|
| 无认证 | `authMode: 'none'`，不需要密钥即可发现或服务请求。 |
| 声明式 API key | `authSchemaId` 为 `declarative-api-key`；凭据可由设置保存并通过 connection draft 使用。 |
| 账户登录 | `authSchemaId` 为 `oauth-account`；由 `ProviderAccountAuthService` 和 OAuth flows 处理。 |
| AWS Bedrock | `authSchemaId` 为 `aws-bedrock`；可通过 Bearer token 或运行期解析 AWS 凭据。 |
| Google Vertex | `authSchemaId` 为 `google-vertex`；在未提供 apiKey 时可从 `GOOGLE_APPLICATION_CREDENTIALS` 解析。 |
| 用户自定义端点 | 使用 `user-endpoint` schema，通常结合 user endpoint 类配置。 |
| 本地运行时 | 使用 `local-runtime`，适合本地部署或未远程调用时的情况。 |

实际 adapter 以清单和实现为准；文档不应把“manifest 中存在某些 schema id”解释为“所有 surface 都实现了全部 adapter”，也不应假设一个 provider 同时默认支持所有模式。

**章节来源**
- [src/shared/types/settings.ts:131-131](file://src/shared/types/settings.ts#L131-L131)
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:66-113](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L66-L113)
- [src/shared/provider-catalog/manifests/surfaces/*.json](file://src/shared/provider-catalog/manifests/surfaces/anthropic.json#L10-L10)

### 五、Provider 目录只显示“已配置的凭据身份”

当 provider 采用 `account` 模式时，`ProviderConnectionService.createEffectiveCatalogDiscoveryLoader` 会从 `ProviderAccountAuthService.loadEffectiveCatalog` 获取目录；否则使用 connection draft 进行 discovery。

这说明 UI 中看到的 provider 列表并不是“所有可能模型”，也不是所有 surface 的静态 union：

- provider 本身要 enabled、isConfigured。
- protocol 要与 request 匹配。
- activeAccountId 决定当前身份。
- account 模式的 catalog discovery 由 OAuth bundle 驱动。
- entitlement贡献会进一步影响模型授权视图。
- capability probe 还会根据每个模型的实际情况返回 supported / unsupported。

因此，“provider directory 显示身份”只是“基于当前配置和已连接身份的投影”，并不代表某个模型可以直接用于 LLM call。

**章节来源**
- [src/main/settings/provider-auth/ProviderConnectionService.ts:72-120](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L72-L120)
- [src/shared/types/providerProbe.ts:9-23](file://src/shared/types/providerProbe.ts#L9-L23)

### 六、凭据生命周期

下面按用户操作流程总结生命周期：

```mermaid
flowchart TD
    Input["输入凭据<br/>API key / OAuth code / 环境变量 / AWS credentials"] --> Validate["validate + resolveProviderConnectionDraft"]
    Validate --> Decision{"认证成功？"}
    Decision -->|否| Fail["describeProviderError<br/>不泄露服务端数据"]
    Decision -->|是| Store["encrypt/store：SettingsService<br/>connection values 分离"]
    Store --> Refresh["refresh provider models / refresh catalog discovery"]
    Refresh --> Verify["verify capabilities：<br/>capability probe 或 run-time probe"]
    Verify --> Rotate{"凭据过期 / 更换 / invalid_grant"}
    Rotate --> Invalidate["invalidate discovery<br/>remove invalid token"]
    Invalidate --> Recalc["recalculate effective catalog identity<br/>available models<br/>plan confirmation area"]
    Recalc --> Ready["UI 刷新"]
    Fail --> Ready
```

**图示来源**
- [src/main/settings/provider-auth/ProviderConnectionService.ts:140-200](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L140-L200)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:90-160](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L90-L160)
- [src/main/settings/provider-auth/OAuthRefreshManager.ts:23-87](file://src/main/settings/provider-auth/OAuthRefreshManager.ts#L23-L87)

#### 关键步骤说明

1. **输入：** user 在设置页填写 baseUrl、apiKey、connectionValues 或通过 OAuth flow 登录。
2. **验证：** `resolveProviderConnectionDraft` 与 `discoverProviderModels` 尝试连接并列举模型。
3. **加密存储：** 非测试场景下由 `saveProviderConnection` 落盘；敏感字段不在 renderer 公开 API 中回显，只通过 `hasProviderSecret` 判断是否存在。
4. **失效：** 凭据过期、被删除或 OAuth grant 失效时，调用 `EffectiveCatalogService.invalidateDiscovery`。
5. **旋转：** OAuth 场景通过 `OAuthRefreshManager` 检测 expiry 和 skew；遇到 `invalid_grant` 抛出自定义错误，上层引导用户重新登录。
6. **验证能力：** 首次连接只证明目录可达；最终可用性应由 capability probe 或运行时 probe 确认。
7. **刷新 UI：** effective catalog 变更后广播，renderer 更新 provider identity、available models 和 plan confirmation area。

**章节来源**
- [src/main/settings/provider-auth/ProviderConnectionService.ts:121-200](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L121-L200)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:90-160](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L90-L160)
- [src/main/ipc/settingsLlmHandlers.ts:385-459](file://src/main/ipc/settingsLlmHandlers.ts#L385-L459)

## 依赖关系分析

```mermaid
graph LR
    SettingsHandlers["settingsLlmHandlers"] --> ProviderConnectionService
    SettingsHandlers --> ProviderAccountAuthService
    SettingsHandlers --> EffectiveCatalogService
    ProviderConnectionService --> ProviderCatalogRegistry
    ProviderConnectionService --> SettingsService
    ProviderAccountAuthService --> OAuthRefreshManager
    RuntimeCredentialService --> ProviderCatalogRegistry
    SettingsHandlers --> ProviderRuntimeCredentialService
```

- **高内聚：** `ProviderConnectionService` 封装连接、草稿、刷新和 discovery loader。
- **低耦合：** IPC layer 只依赖业务 service，不直接操作 Node filesystem。
- **可替换：** runtime credential service 通过 dependencies 注入 `now`、`createHandle` 等，便于测试。
- **潜在循环风险：** IPC -> service -> registry/settings/catalog 是单向链路；catalog changes 反向广播给 renderer 或 effective catalog，没有直接回调回 IPC handler。

**图示来源**
- [src/main/ipc/settingsLlmHandlers.ts:1-82](file://src/main/ipc/settingsLlmHandlers.ts#L1-L82)
- [src/main/settings/provider-auth/ProviderConnectionService.ts:1-70](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L1-L70)
- [src/main/settings/provider-auth/ProviderAccountAuthService.ts:1-80](file://src/main/settings/provider-auth/ProviderAccountAuthService.ts#L1-L80)
- [src/main/settings/provider-auth/OAuthRefreshManager.ts:1-30](file://src/main/settings/provider-auth/OAuthRefreshManager.ts#L1-L30)
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:1-26](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L1-L26)

## 性能特征

| 环节 | 性能考虑 | 实现体现 |
|---|---|---|
| effective catalog 缓存 | 多次请求同 provider/account/protocol 应复用 | cacheKey + state.discoveries |
| 刷新退避 | 频繁失败不应无限重试 | backoff base/max 状态 |
| lease 有效期 | 运行期凭据不应长期驻留内存 | `MAX_LEASE_AGE_MS = 24h` + purge |
| OAuth refresh 并发 | 同一 provider/account 避免重复刷新 | inFlight map |
| capability batch | 批量探测减少反复网络开销 | ProviderProbeBatch |
| 异步失效 | change 不阻塞 UI 主路径 | subscribe 广播 |

[本节为一般性指导，未直接分析具体实现语句]

## 故障排查指南

### 常见问题与排查顺序

| 现象 | 可能原因 | 推荐排查顺序 |
|---|---|---|
| 认证成功但模型仍 unsupported | capability probe 尚未通过、模型未被 catalog 发现、计划范围不允许 | 1. 检查 `discoverProviderModels` 是否返回模型；2. 查看 capability probe；3. 检查 entitlement 和 plan confirmation area |
| `refresh_token` 失效 | OAuth grant 被撤销、server 返回 `invalid_grant` | 1. 检查 OAuth refresh manager error；2. 清除或刷新 OAuth bundle；3. 引导用户重新登录 |
| UI 仍显示旧的 provider identity | effective catalog snapshot 未 invalidate | 1. logout/switch 后是否调用 invalidate；2. 检查 subscription 是否重发；3. 确认 `applyCurrentLlmConfig` 已执行 |
| unknown adapter 被拒绝 | manifest 未声明 authSchemaId，或 surface 未加载 | 1. 确认 `loadProviderSurface` 已调用；2. 检查 catalog registry summary；3. 确保 new adapter 在 manifest 中声明 |
| 连接测试成功，但 chat 调用失败 | 连接测试不是真实 chat 调用；权限/配额/capability 差异 | 1. 执行 `llm:testModelCapability`；2. 查看 capability probe detail；3. 检查 agent route 和 plan |
| 修改凭据后 UI 未更新 | IPC handler 未 broadcast catalog | 1. 检查 connect/refresh/logout 分支；2. 确认有效 catalog 已 announce；3. 检查 settings getEffectiveCatalog |

### 推荐排查流程

1. **确认 protocol 和 providerId。**  
   很多错误来自请求的 protocol 与 saved provider 不一致。

2. **确认 manifest 是否包含该 provider。**  
   如果 surface 不存在，`loadProviderSurface` 之后也无法解析 `authSchemaId`。

3. **确认 authSchemaId 与 authMode。**  
   manifest 中的 schema id 不一定是当前 settings 使用的 authMode；两者都要检查。

4. **确认 effective catalog 是否 stale。**  
   凭据变更后应调用 invalidate，而不是只覆盖内存对象。

5. **区分连接测试和能力探测。**  
   成功连接 ≠ 可用模型。

6. **确认敏感信息未被泄露。**  
   不应在错误 detail、log、renderer payload 中输出 apiKey 或 OAuth bundle；应记录错误码、标题和摘要。

**章节来源**
- [src/main/ipc/settingsLlmHandlers.ts:210-285](file://src/main/ipc/settingsLlmHandlers.ts#L210-L285)
- [src/main/settings/provider-auth/ProviderConnectionService.ts:121-200](file://src/main/settings/provider-auth/ProviderConnectionService.ts#L121-L200)
- [src/shared/types/providerProbe.ts:1-23](file://src/shared/types/providerProbe.ts#L1-L23)

## 安全要求

1. **最小权限原则：**  
   Preload 只暴露频道白名单；renderer 不能直接调用文件系统或 Node 模块。

2. **凭据与目录 metadata 解耦：**  
   effective catalog 持久化 state 中的 model list 会经过 sanitize，移除不适合暴露的内容；runtime credential 与 catalog snapshot 是两个概念。

3. **认证失败不泄露服务端数据：**  
   `describeProviderError` 和 capability resolution 的异常日志应控制 detail，避免把上游错误原文当作通用调试字符串回显敏感响应体。

4. **Unknown adapter fail-closed：**  
   若 registry 无法识别 provider surface 或 authSchemaId，不应降级为开放权限，应拒绝或返回最小诊断信息。

5. **Handle-only 传输：**  
   runtime credential 通过 `handle` 引用，而非把 apiKey 传入所有下游组件；lease 还需校验 providerId 和 operation。

6. **OAuth 凭据最小可见面：**  
   refresh token/bundle 只由 `ProviderAccountAuthService` 和 OAuth refresh manager 持有；UI 只获得状态和诊断信息。

**章节来源**
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [src/main/settings/provider-catalog/EffectiveCatalogService.ts:24-69](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L24-L69)
- [src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts:94-157](file://src/main/settings/provider-auth/ProviderRuntimeCredentialService.ts#L94-L157)
- [src/main/settings/provider-auth/OAuthRefreshManager.ts:18-87](file://src/main/settings/provider-auth/OAuthRefreshManager.ts#L18-L87)

## 结论

RDC Agent 的认证体系以 **清单声明能力、registry 解析 adapter、main 守护凭据、UI 消费稳定状态** 为核心原则。

- `authSchemaId` 决定凭据如何解析；`providerId` 与 `activeAccountId` 决定 effective identity。
- Renderer 始终隔着一层 preload IPC 和 main handler，不应直接接触 secrets。
- 凭据生命周期包括输入、校验、存储、失效、旋转、验证；其中 refresh token 失效必须由 OAuth refresh manager 明确上报并引导重新登录。
- effective catalog 刷新时，应同步更新 available models 和 plan confirmation area，避免 UI 停留在过期的 provider identity。
- 连接测试只是第一步，真正可靠性来自 capability probe 或运行时能力验证。

新增 provider 认证时，建议优先完成以下检查：

1. manifest 正确声明 `authSchemaId` 和必要 `accountAuth`。
2. connection draft 可解析并测试目录连接。
3. account mode 能通过 `ProviderAccountAuthService` 完成登录。
4. 凭据变更后能够 invalidate discovery。
5. capability probe 能反映 unsupported 模型。
6. 错误处理不回显敏感信息，unknown adapter 不降级授权。