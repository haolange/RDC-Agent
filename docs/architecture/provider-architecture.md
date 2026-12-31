# Provider / Model Catalog 架构

本文定义 GPU Agent 唯一的 Provider、Model、Route、能力解析和请求编译链。产品语义以根目录 `ARCHITECTURE.md` 为最高权威；机器可验证契约位于 `src/shared/provider-catalog`、`src/shared/types/providerCapability.ts`、`EffectiveCatalogService` 与 `RequestPlanner`。

## 核心不变量

- 事实只来自严格 JSON manifest；TypeScript 只实现 Schema、编译器、Registry、Resolver、Planner、Adapter、认证和 Discovery 行为。
- 唯一链路是“声明 → 构建期编译 → 运行时解析”。禁止 TS 数据 preset、factory 推导、renderer 静态表或按名称猜测形成第二真值。
- `EffectiveModel` 是能力真值；`RequestPlan` 是一次请求的冻结执行真值。Adapter 不得重算 Fast、Max、1M、route、temperature 或 context budget。
- 采样参数只有一个来源：manifest 为模型固定的 `fixedTemperature` 写入 RequestPlan 的 temperature，其余情况一律省略，交由 Provider 管理。Agent 与调用方没有 temperature、`top_p`、`top_k` 设置。
- 认证秘密不进入 manifest、`EffectiveModel`、`RequestPlan`、IPC、renderer、会话、journal 或 Trace。
- 未证实字段保持 `unknown`（Composer UI 呈现为灰掉的 `Disabled` / `禁用`，不发明档位；Settings 的能力摘要与默认档明确显示“未知”，不显示为关闭）；不得补写 256K、按后缀关联 variant，或按 provider 名、上游 SDK 包元数据、endpoint hostname 推断分类与协议。
- 当前账号 discovery、policy 和 entitlement 只能收窄账号可用性，不能把 manifest 中已证实的结构能力改成全局不支持。

## Manifest 分层

Catalog Kernel 位于 `src/shared/provider-catalog`，不依赖 Electron。

```text
manifests/identities/*.json
  固定 models.dev identity、上游 revision/hash、原始 provenance

manifests/profiles/*.json
  可复用的 protocol/auth/discovery/wire mechanics 引用
  不声明分类、operator、endpoint ownership 或模型能力默认值

manifests/surfaces/*.json
  GPU 展示 surface、分类、operator、endpoint、route、models、controls、bindings
  以及字段级 fact source
```

Manifest 使用 Zod strict schema。未知字段、重复 ID、失效引用、未注册实现、敏感 header/body key 或不闭合的执行路径均使构建失败。禁止 YAML、继承、anchor、动态模块路径、任意脚本和隐式名称规则。

Canonical identity 输入固定为 models.dev 的固定快照（见 manifest 中的 hash）。GPU 专属 OAuth、Cloud 与 Coding Plan surface 可以额外存在，但必须有独立 provenance；每个 models.dev identity 恰好有一个明确 surface owner。

## 编译与加载

Catalog compiler 负责：

- Schema 与跨文件闭集引用校验；
- identity 快照精确覆盖；
- route、adapter、auth、discovery、wire implementation 覆盖；
- stable surface 的 endpoint、Connection Test 和最终操作 URL 闭环；
- model-level route matrix、internal target、协议兼容与 binding 冲突校验；
- selectable control 的确定执行路径；
- 分类、`serviceOperator`、`endpointOwnership`、`surfaceKind` 的显式性；
- 确定排序与 `catalogRevision` SHA256。

Electron Vite 构建调用同一编译器，产出轻量 summary index 和按 surface 分割的 lazy chunk，不向源码提交 generated 文件。编译失败时 fail-closed，不生成旧 Catalog fallback。Launcher 指纹覆盖 manifest 与 compiler；Browser `/health` 同时返回 build fingerprint、Settings schema、Effective Catalog schema 与 Catalog revision。

运行时只使用 `ProviderCatalogRegistry`：

- `listProviderSummaries()` 同步返回 Settings 首屏所需轻量字段；
- `loadProviderSurface(id)` 异步加载并缓存单一 surface；
- renderer/preload/browser bridge 只接收 revisioned projection，不读取 raw manifest；
- surface/model/route 变化只失效对应缓存，不广播完整 Catalog。

## 分类与 Route

主分类固定为 OAuth/Login、第一方直连、Cloud、兼容接入、Coding/Token Plan、Local、Image。分类按具体 surface，而不是公司品牌：

- 第一方直连必须同时具备官方运营 endpoint 与该运营方自有原生 wire；
- 厂商自营 endpoint 若使用 OpenAI Chat/Responses 或 Anthropic Messages 兼容 wire，仍属于兼容接入；
- Vertex、Azure、Bedrock 始终属于 Cloud；
- Google AI Studio 原生 Gemini 可以属于第一方直连；
- Kimi API、Kimi Coding Plan、ChatGPT OAuth、Copilot 等分别建模；
- MOA 是客户端编排，Copilot ACP 是外部进程，均不伪装为普通 HTTP Provider。

`serviceOperator`、`endpointOwnership`、`endpointClass`、`surfaceKind`、`protocolOwner` 与 catalog ownership 独立保存，禁止互相推导。

协议选择只来自 model-level `routeOptions`。

- 多协议模型显示 enum，单协议显示只读值，不支持的组合禁用并 fail-closed。
- 偏好按 provider surface + account + model 保存 `preferredRouteOptionId`。
- Provider 列表行对 `routes.length > 1` 的 surface 只摘要「多协议 · 默认 {protocol}」，不提供 Provider 级协议切换。
- LongCat 属于兼容接入，并显式提供 OpenAI Chat 与 Anthropic Messages；Vertex 属于 Cloud，Vertex Gemini、Vertex Anthropic 与精确获准的 OpenAI-compatible route 分开声明。
- Vertex Gemini 只有从 OpenAI-compatible `/models` 实际发现的模型才投影该兼容 route；Vertex Anthropic 从原生 Model Garden publisher catalog 发现候选，项目 entitlement 未经验证时保持 `unknown`，禁止借 Gemini OpenAI endpoint 伪造 Claude 可用性。

可编辑地址的用户自管本地服务，在没有显式 model-level 地址时，将已保存的服务地址冻结进默认 `EffectiveModel` 与 `RequestPlan`；不得在发现模型时使用已保存地址、执行时退回目录默认地址。显式 model-level route 仍优先，Cloud 与其他带模板的 endpoint 沿用各自已声明的路由规则。

## Plan 拆分判据

Coding/Token Plan 与 Compatible Access 按**产品表面**拆分，不按公司品牌或 wire 格式：

- 独立订阅 / coding-plan 产品，且具备独立 surface（或独立目录权威 / 模型命名空间）时，必须作为单独 `coding-token-plan` entry（例如 OpenCode Go、ClinePass、Wafer Pass、Kimi Coding Plan）。
- 同一厂商的按量兼容网关保留在 Compatible Access（例如 OpenCode Zen、Cline usage/API）。
- Cline 不提供 OpenAI 风格 `/models`：usage 目录为 `/ai/cline/models`，ClinePass 目录为 `/ai/cline/recommended-models` 的 `clinePass` 桶；连接测试必须先用 `/users/me` 校验 API Key（目录接口本身不鉴权）。
- 仅有单一 OpenAI 兼容网关、没有独立 plan 入口或目录权威的产品（如 Kilo、Poe、iFlow、v0、FreeModel）留在 Compatible Access，不得为了“看起来像订阅”而伪造 plan surface。
- NanoGPT 是 `nano-gpt.com` 第三方聚合 API（Compatible Access），与 Karpathy 教学仓库 `nanoGPT` 无关。
- Plan surface 的 live discovery 必须走 `parser -> LiveModelObservation -> liveProjection`；禁止在 parser 里写死产品标签、route 或 tier。

## Controls 与 Execution Bindings

`ControlDefinition` 只描述产品控件语义：`unsupported`、`unknown`、`selectable`、`fixed`、`provider-managed`。

Fast、1M 和 reasoning 的执行方式只在 `ExecutionBinding` 中声明一次。Selector 可以组合 Fast、context mode 与 reasoning selection；action 闭集为 `request-patch`、`model-switch`、`client-tier`、`fixed`、`unsupported`。

最具体 selector 胜出；同等具体度冲突在编译期失败。Fast 为 model variant 时，target 只存在于 `model-switch` action；Fast 为 service tier 或 request patch 时不改变模型 ID。Reasoning Max 可以是普通 wire effort，也可以由 `reasoning=max` binding 切换真实模型。固定 1M 始终解析为开启且 disabled；unsupported 始终关闭且 disabled。

编译期按 Fast / Max / reasoning / route 的组合检查实际胜出规则，跨控件的同等具体度冲突也必须拒绝；显式的更具体组合规则可以消除重叠。Grok 订阅 4.7 的 Fast + Max 组合明确执行 Fast target 切换及 Max client tier，不隐式合并两条规则，组合 entitlement 继续服从目录与执行证据。控件可用性的假设试算只影响该控件状态，未开启 Fast 时不能用 Fast 试算失败阻断当前 Max 请求。

冲突判定只检查同一实际组合下的最高具体度规则；route 不相交或被更具体规则完整覆盖的不同动作不构成冲突。不另设只按 `when` 判重的前置检查；binding ID 唯一性与 route、target、tier 引用完整性仍独立验证。

`ModelSelection.pickerVisibility` 与 execution role 解耦。Doubao Lite 可以既是 primary model，又作为其他模型的执行 target；Kimi highspeed、Opus Fast 等纯内部 target 才隐藏。关联必须来自 live metadata 或精确 manifest fact，禁止后缀猜测。Agent/Composer 可执行集合再叠加共享 `isAgentToolExecutableModel` gate：只有 source-backed `toolCalling.supported` 且 route 有已实现 structured-tool adapter 的模型可被选择；Settings catalog 仍展示完整事实。

禁止恢复 Embedding capability / Semantic lane / `settings.llm.embedding`。Discovery 继续 fail-closed 剔除非 agent modality（含 embedding/embeddings）。不得把 `EmbeddingCatalog` / `EmbeddingExecutionService` 写成现行产品能力；这些源码已删除。

`ResolvedModelControls` 由 UI 与 Planner 共用。selectable control 若没有执行路径、target 缺失或 denied、route 不兼容，则统一解析为 `blocked`；Composer 与发送阶段必须返回相同原因。`RequestPlan` 记录 selected/effective model、adapter、binding IDs、protocol、catalog/route revision 与公开 wire patch。

## Discovery 权限与模型存在性

Discovery authority 为 `authoritative-list`、`candidate-validation`、`additive`、`entitlement-overlay`。模型 presence policy 为：

- `maintained`：不会因部分目录缺席而 tombstone，只接受显式 denial；
- `discovered`：完整 authoritative list 的缺席可以判定不可用；
- `account-entitled`：由账号完整列表决定访问权。

Catalog ownership 只用于审计，不能决定 discovery 缺席语义。

- Kimi Coding Plan 的精确 model id 以 manifest 为准：其 live identity 均按 `account-entitled` 处理，缺席会 tombstone；internal Fast target 不进入 selector 或持久化配置，已引用 primary route 保持 fail-closed；K3 的 1M 是同一 model id 的 client-side context tier，禁止虚构 `[1m]` target。
- Anthropic-compatible base URL 固定为 `/coding`，OpenAI-compatible base URL 固定为 `/coding/v1`。
- 后台版本名只可进入 provenance/脱敏诊断，禁止生成 selector、alias、持久化 route 或跨 surface 映射。

Grok 订阅的 Builder `/models` 使用 `authoritative-list`。完整有效的响应才能判定已知型号缺席。分页、残缺、无法识别或没有受支持模型的响应按刷新失败处理，沿既有缓存和错误链路呈现。仍可看到基线模型及其缺席原因，Composer 只提供当前可用项。该规则独立于 xAI API 目录。
Credential-scoped live discovery follows one path: `parser -> LiveModelObservation -> manifest.liveProjection -> CatalogModelContribution -> Effective Catalog`. Parsers report only explicit upstream identity, availability, context, protocol, reasoning metadata, and capability evidence. Product labels, selection, routes, tiers, controls, bindings, and Fast targets remain compiled-manifest facts. `liveProjection` declares allowed fields and authority; it is never exposed through IPC or Settings persistence.
Missing protocol, context, or reasoning efforts remain manifest-owned or unknown; projection never guesses OpenAI-compatible, 256K, or High. `observedTierId` scopes a live capacity to one manifest tier, and `entitlementAuthority` independently selects manifest, catalog-observation, or execution-evidence authority. A default-tier 256K observation cannot erase a separate 1M tier; target presence cannot grant a Fast or Max binding.

Discovery、overlay、entitlement、observed evidence 和 user preference 按字段合并。

- 冲突记录 provenance，不静默覆盖。
- Unknown model fallback 不创造窗口、Fast、Max mode 或 reasoning 事实。
- Max mode 的目标 tier 在每次 live overlay 合并后都必须提高完整窗口或正常输入预算；不满足时只阻断 Max mode，默认模型继续可用。
- Account discovery 只有在当前认证表面同时证明 endpoint 与协议可执行时才可贡献 route；Grok 订阅只读取 `cli-chat-proxy.grok.com` 的账号目录；不读取或合并公共 xAI `/models`，执行 route 由同一订阅 manifest/Builder catalog 掌管。
- 该 proxy 所需的非秘密客户端协议版本同样属于 route manifest；不得依赖运行机器恰好安装 Grok CLI，也不得在 adapter 中按 hostname 猜测或伪造。

`catalogRevision` 是 preflight 与冻结 `RequestPlan` 共用的语义 revision：它包含 effective model 的 route、control、availability、selection、quota 等行为事实，但排除 provenance 时间戳与快照生成时间。SWR discovery 只续期相同 evidence 时 revision 必须不变；有效模型事实变化时才使旧 preflight fail-closed。

Structural capability, account entitlement, expiring execution evidence, and transient quota are independent dimensions.

- Unknown or denied entitlement disables normal execution without hiding the explicit Retry surface.
- Observed evidence replaces the same provider/account/protocol/model/binding scope, and capability-probe denials expire or are cleared by catalog refresh and explicit Retry.
- HTTP 401/403 is not itself subscription evidence: only a strict manifest matcher scoped to the model, mode, and optional protocol may classify a rejection as entitlement denial.
- HTTP 429 is transient quota; HTTP 402 is transient quota only when the response explicitly identifies `quota_exceeded` / quota exhaustion / `insufficient_balance`, otherwise it remains unknown.
- Capability probes attach a bounded retry expiry and never downgrade structural capability.
- Probes and ordinary replies share one evidence rule (`ProviderProbeEvidence`; ordinary replies record it through `ObservedModelEvidence`, which also records structured tool calling that worked or was explicitly rejected): only a response receipt grants an entitlement — the switched-to model id that answered, an echoed `service_tier: priority` or reported `speed: fast`, or a prompt larger than every smaller tier.
- A request that merely succeeded grants nothing; receipt grants expire after seven days so a changed subscription is noticed again.


本地 Ollama（`ollama-tags`）：`/api/tags` 列出已安装模型，再逐个读 `/api/show`——`capabilities` 中的 `tools` / `vision` / `thinking` 与 `model_info` 里的 `<arch>.context_length` 是本地运行时自己的事实，经 live observation 投影为工具调用、图像输入与上下文窗口（默认输入预算）。

- 已安装即可用；读不到 `/api/show` 的模型仍列出，能力保持未知，可由显式探测补证。
- 上下文窗口是模型训练上限，Ollama 服务端实际窗口由 `OLLAMA_CONTEXT_LENGTH` 决定，需要用户调大到能容纳 Agent 提示。

## 凭据与请求事务

- 运行时投影顺序字段不修改缓存 schema。
- 版本不匹配的缓存直接失效；不保留旧字段 parser、双读或兼容 shim。
- Settings 只存用户状态，provider/model 目录事实由 manifest 组合：`SettingsService.providerConnections` 在内存里把冻结的目录事实、用户状态与凭据存在性组合一次，只在用户的 provider 状态或凭据 revision 变化时重组；目录 Registry 冻结一次后共享，不按调用克隆；稳定的 provider/model ID、账号 ID（secret ref 由它派生）与合法 route preference 继续使用当前字段；失效 route 要求用户重新选择，禁止静默回退。

发送 preflight 创建主进程内 opaque credential lease，冻结 provider 配置、typed connection values、认证 headers、OAuth/Vertex 短时 token 与 AWS Bedrock credentials。认证 header 不进入 `CatalogModelRoute` 或 `RequestPlan`。Adapter 必须持有 lease handle 才能发送；运行中不允许回读 Settings。

账号请求在尚未输出 stream 内容的 401 上只重试一次：先刷新上游凭据，再原位替换同一 lease 的 credential material，保持冻结 endpoint、route、model 与 controls 不变。Terminal、取消与异常路径统一释放 lease。

Conversation 发送状态为 `preparing → committing → running → terminal`：

1. flush 最新 Agent/Provider commit；
2. 加载 surface，刷新 credential、entitlement 与必要 live catalog；
3. 冻结 EffectiveModel、route、controls、variant、PromptPlan、tools、attachments 与 credential lease；
4. 在有界 worker 中估算 token、压缩并做 fit check；
5. 原子提交 Session、Turn、消息、assistant draft 与 requestId 映射；
6. Adapter 只消费冻结 RequestPlan/lease；
7. 写入 actual usage、脱敏 Trace 与终态。

Preflight 失败或取消不得留下 Session、Turn、branch、attachment、journal、transcript、draft 或 lease。相同 requestId 在提交后幂等。新 Session 用 staging directory 原子 rename；已有 Session 使用单 Session 锁与可恢复 journal。

## 重点事实契约

具体模型的窗口、价格、推理档位与 Fast 资格以 `src/shared/provider-catalog/manifests` 为准，本文只保留跨模型的不变量：

- 同一厂商的不同 surface 独立建模并独立维护事实：OpenAI Direct API、ChatGPT Account、Copilot、Kimi API 与 Kimi Coding Plan、xAI API 与 Grok 订阅互不继承窗口、Fast binding 或 entitlement。
- ChatGPT Account 的维护型号在 discovery 过期、401 或刷新失败时不因缺席被撤销，其余 account-entitled 型号仍按成功获取的账户目录判定；discovery 不覆盖 manifest 的视觉、工具和结构化输出基线。
- Copilot 的账号 `/models`（`supported_reasoning_efforts`、`capabilities.supports`、billing tier、endpoint、policy）是当前账户的覆盖真值，只覆盖 manifest 已列的模型：模型成员与名称以 manifest 为准，账号目录里 manifest 未列的条目不进入列表；支持扩展上下文的模型呈现“默认窗口 + 可选扩展”，不写成固定窗口，也不继承 Direct API 的 Fast。
- Fast 是否生效只认真实回执：Anthropic `speed=fast`、OpenAI/xAI `service_tier=priority` 或实际 Fast model id；请求参数不能充当 entitlement。
- 多协议模型各协议使用各自的 wire profile；兼容输入档位（如 `minimal/medium`）只在 wire 折叠，不渲染成额外档位。Thinking 开启时无效的采样参数从 wire 删除。
- canonical wire 保留 `xhigh`，产品统一显示 `Extra`；不存在 Ultra 档位，Ultra 属客户端编排能力，不写为 Provider reasoning 值。
- 已退役的模型 ID 写在 surface 的 `retiredModelIds`（小写）：discovery 解析、Effective Catalog 每一层与已持久化的模型行都丢弃它，不保留 alias；历史会话保留原模型记录，继续使用时需重选模型。

## Adapter 边界

Manifest 只能引用注册过的 `adapterId`、`authSchemaId`、`discoveryPolicyId` 与 `accountAuth.flow`；推理控件的 `wireProfile` 只能是 `ReasoningWireProfileSchema` 中已有的 kind。现有协议、认证机制、标准 discovery mapping、endpoint、route、model facts、controls、bindings 与 provenance 只改 JSON。

代码不按 provider id 分支；surface 之间的差异全部是 manifest 字段：

| 差异 | Manifest 字段 | 代码侧 |
|---|---|---|
| 账号登录 | `accountAuth`：`flow`、`loginMode`（browser/device）、`codeInput`、`credential.tokenFields` / `baseUrlField` | `ACCOUNT_AUTH_FLOWS` 按 flow id 注册实现；`ProviderAccountAuthService` 只做通用的 flow 簿记、持久化、刷新归属与状态；连接对话框读投影的 `accountLogin` |
| 固定请求 header（客户端身份、beta、UA） | `routes[].headers` | 进 `RequestPlan.headers`，各 adapter 统一经 `requestPlanHeaders` 发送；账号目录请求与 discovery 读同一路线 |
| 环境凭据解析 | `authSchemaId`（`google-vertex` / `aws-bedrock`） | `authSchemaResolvesAmbientCredentials` 与 credential lease 按 schema 选择 resolver |
| 密钥格式 | `connectionSchema.fields[].valuePrefix` | 不带该前缀的已存密钥视为不可用 |
| 非标准目录 | `discovery.strategy.parserId` | `ProviderModelDiscovery` 按 parser id 分派 |

`accountAuth` 恰好在提供 `oauth` / `device` 认证模式时声明，编译期校验。

只有新 wire protocol、请求签名、OAuth/device/refresh、非标准动态目录或外部进程集成才新增 TS 行为。GitLab Duo 与 SAP AI Core 使用专用 adapter；标准 OpenAI-compatible surface 复用统一 adapter，但不能把原生/混合 surface 强压成兼容协议。

每个 adapter 只声明自己的 wire 差异：请求（URL、认证、body）、帧 schema 与逐帧语义、stop reason 映射和 usage 字段表。各 adapter 共用的流机械在 `providers/internal/`：

- `providerStreamDriver.ts`：`startProviderStream` 持有 EventStream、`AssistantStreamBuilder`、合成的 abort signal 与终止契约，adapter 读完流后由它调用 `finish`，异常时 `fail`。HTTP adapter 的 abort 报告 signal 的原因（超时仍是超时）；AI SDK adapter 传入自己的失败映射，因为传输与 abort 由 SDK 报告。`sendProviderRequest` 以 JSON 文本发送 body（SigV4 路线对该文本签名）、记录 429 配额并 `ensureOk`；`readProviderFrames` 按 SSE 或 JSON lines 读帧，逐帧经 `parseProviderFrame` 校验。
- `http.ts` 按 [SSE 分帧规则](https://html.spec.whatwg.org/multipage/server-sent-events.html) 处理 CR、LF、CRLF 与跨块 UTF-8。空行派发事件，合并多行 data 并保留 event 名，忽略注释与未闭合的尾事件。NDJSON 可在 EOF 交付最后一行。缓冲上限约束正在组装的事件与单行，网络分块不决定上限。
- `AssistantStreamBuilder` 区分接收、收到终止信号、已交付。协议允许的统计尾帧、内部关闭和一致的终止原因可在交付前收尾。新增内容、冲突终止和重复开启已关闭块立即失败。缺终止的非空流按截断处理。
- `toolCallAccumulator.ts` 按调用索引或身份组装工具调用，参数文本归 Builder 持有。已知 id 和 name 必须稳定，完成值能补全可证明的前缀，完整对象忽略键序和无意义空白。Responses 的参数、item 和整条响应完成快照逐次核对，包括已关闭的调用。冲突使整条消息失败，`toolcall_end` 仅表示进度。单份非法 JSON 保留给工具准入报告 `TOOL_ARGUMENTS_INVALID`。
- `usageNormalizer.ts`：`normalizeUsage` 按 wire 的 `UsageFieldMap` 读取 input、output、total、cache read／write、reasoning、原生 hit／miss 与 speed，再经 `finalizeProviderUsage` 得出 hit／miss。字段表由各 adapter 声明；wire 未报告的字段没有 reader，结果里缺省。
- `chatCompletionsWire.ts`：OpenAI-compatible 与 Mistral 共用的 Chat Completions 帧 schema、流读取、消息转换与 finish_reason 映射。每个 surface 用 `ChatCompletionsDialect` 声明选 choice 的规则、usage 字段表以及是否记录 execution。

Google Interactions 的事件由 `GoogleInteractionsStreamState` 逐字段校验，帧只需是 JSON 对象，因此它沿用自己的帧解析，只共用 driver 与请求发送。

`OpenAIResponsesProvider` 与 Azure 共用 `consumeResponsesEventStream`。

- `responsesDialect` 只按 RequestPlan 的方言选择请求字段、缓存、推理载体与 Provider state。原始推理路径保留同源工具轮所需的 raw item，加密路径按计划处理 encrypted content 与状态续接。历史重放统一受 continuation 策略约束。
- `ResponsesItemChannels` 绑定 output_index、item_id 与类型。通用 `response.content_part.added` 与 `response.content_part.done` 按 `part.type` 绑定所属项，`reasoning_text` 属于推理，`output_text` 属于消息。新增只登记身份，完成文本与专用事件共用同一段的核对。未知分段类型或身份冲突即失败。正文、原始推理按 content_index 分段，摘要按 summary_index 分段。delta、分段完成、item 完成和最终快照共享一次核对。允许只在快照给出全文，完整声明与已输出前缀一致时只追加缺少的后缀，重复声明不再输出，矛盾即失败。
- 消息新增时的 phase 为暂定值，完成声明可以更正；同一消息的完成声明必须一致。最终消息和历史重放使用确认值，缺少确认时沿用暂定值。
- 每次响应的推理事件计数与各摘要段的流式/完成长度（不含正文）写入该请求快照的 `reasoningEvents`，用于对照真实上游与持久记录。
- DeepSeek 工具 loop 回放 Provider 要求的 raw reasoning/function-call item，且不使用 `previous_response_id`；Chat/Anthropic route 则按各自 continuation contract 回放 `reasoning_content`。
- Anthropic、AI SDK 与 Google Interactions 的内容通道经 `StreamChannelRefs` 分配。

`OpenAIResponsesProvider` 的 function tool 显式发送 `strict: false`，保持 canonical `parameters.required` 的可选字段语义，不依赖服务端对省略 strict 的自动规范。否则“省略”可能变为必填默认值（例如图片读取意外携带 JSON 指针）。这是模型生成格式选项，不改变主进程参数验证、权限、委派引用或操作执行门禁；不通过删除参数或静默忽略不适用字段消除错误。依据：[OpenAI function calling strict mode](https://developers.openai.com/api/docs/guides/function-calling)。

最终操作 URL 按 operation builder 构建并逐 route 测试，禁止重复追加 `/chat/completions`、`/responses` 或 Anthropic `/v1`。所有 stable surface 必须具有 adapter、auth schema、endpoint、Connection Test 与 operation URL；无凭据显示 `Unconfigured`，不得显示假 `Available`。

Connection Test、Connect 的贡献经 `refreshEffectiveCatalogDiscovery` 写入 Effective Catalog；已配置 Refresh 与自动 SWR 共用 `EffectiveCatalogService.refreshDiscovery` 和同一 discovery loader，不再先写回 Provider 设置；读取快照时只在需要刷新（无发现结果或已过期、且不在退避窗口）时才解析 loader。

一个回合会多次解析同一 Provider 的目录（路由、复核路由、子代理规划、能力证据）。`buildEffectiveCatalogRequest` 按 Provider 对象、surface 与模型覆盖文件给出同一个冻结的请求对象；`EffectiveCatalogService` 以该对象为键复用快照，直到它读过的发现、权益、观察证据、失败记录、刷新状态或临时配额有变，或其中最早的过期时间到达。请求对象传入后不得修改，需要不同字段时浅拷贝一份。一个不会过期、内容与已记录完全相同的观察证据不重写状态文件，也不广播。

- Test 成功必须就地写入已发现的 contributions 并广播，禁止为徽章另开 renderer 假状态；未提交的替换密钥写入 `anonymous:{providerId}`，不得覆盖 live `activeAccountId`。
- Settings 模型行徽章只反映 catalog `availability`：有新鲜缓存显示 OK；无缓存或 `refreshing` 显示加载中，禁止先闪「待确认」；刷新失败且可用性未知时显示「刷新失败」并以失败原因为提示，只有刷新完成而账号目录仍未确认时才显示「待确认」。
- 被新配置取代的刷新不落盘、不发布旧结果，但会广播当前配置的快照，以清除旧一代的加载状态。

首轮目录加载期间所有模型都是可用性未知。

- 回合开始、计划批准与会话换模型共用一处可执行判定 `resolveExecutableRoute`（`src/main/conversation/ExecutableRoute.ts`）：
  - 若该 Provider 尚无 discovery 且首轮加载在进行，`awaitFirstCatalogLoad` 最多等待 8 秒再做 preflight；有缓存（即使过期）时从不等待。
  - preflight 不通过且只是「未证实」时（已登录 Provider 上条目缺失、可用性／工具／预算未知，或只因上次 discovery 失败而标为不可用），静默强制刷新一次目录再判；未配置、登录失效或目录明确排除的模型不刷新。
  - 仍不可执行时以细分码失败：`PROVIDER_AUTH_EXPIRED`（登录失效，去设置重新登录）、`PROVIDER_UNAVAILABLE`、`MODEL_DISABLED`、`MODEL_TOOLS_UNSUPPORTED`、`MODEL_UNAVAILABLE`。
  - 发送时 renderer 提交的 `providerCatalogRevision` 与 `routeRevision` 对照请求到达时主进程持有的目录（判定前捕获），主进程自己的再判不会让它们失配；失配以 `MODEL_SELECTION_CHANGED` 拒绝，可重发。
- 可用性未知与工具不可执行分属两个诊断码：`CONVERSATION_LLM_MODEL_AVAILABILITY_UNVERIFIED` 与 `CONVERSATION_LLM_TOOLS_UNAVAILABLE`。
- Settings → 智能体、Composer、会话覆盖、preflight 与 RequestPlanner 共用 `isAgentToolExecutableModel`，其中包含正的 `defaultBudgetTokens`（缺失为 `budget-unknown`），不再各自追加条件。

## HAL Adapter 实现注册

实现注册表见 `src/shared/provider-catalog/implementationRegistry.ts`，adapter 清单以该文件为准，下表为概览：

| adapterId | 协议 | transport |
| --- | --- | --- |
| `anthropic-messages` | AnthropicMessages | http |
| `azure-openai-chat` | AzureOpenAIChatCompletions | http |
| `azure-openai-responses` | AzureOpenAIResponses | http |
| `bedrock-converse-stream` | BedrockConverseStream | http |
| `gitlab-duo` | GitLabDuo | sdk |
| `google-interactions` | GoogleInteractions | http |
| `google-gemini` | GoogleGemini | http |
| `google-vertex-anthropic` | GoogleVertexAnthropic | http |
| `google-vertex-gemini` | GoogleVertexGemini | http |
| `mistral-conversations` | MistralConversations | http（无 selectable surface；保持不可选） |
| `ollama-openai-compatible` | OllamaOpenAICompatibleChatCompletions | http |
| `openai-compatible` | OpenAICompatibleChatCompletions | http |
| `openai-responses` | OpenAIResponses | http |
| `openrouter-chat` | OpenRouterChatCompletions | http |
| `sap-ai-core-foundation-models` | SapAiCoreFoundationModels | sdk |
| `sap-ai-core-orchestration` | SapAiCoreOrchestration | sdk |

以下 adapter 的实现说明：

- **Mistral Conversations**（`MistralProvider.ts`）保留注册入口，实际请求 `/chat/completions`，使用 Chat Completions 解析器。不能据适配器名称认定已经验证 Conversations API。
- **Azure OpenAI Responses**（`AzureOpenAIResponsesProvider.ts`）：只保留 Azure URL（`api-version`）和 `api-key` 鉴权。Responses 请求体与 SSE 事件循环在 `providers/internal/responsesShared.ts`，与 OpenAI Responses 共用。
- **Bedrock Converse Stream**（`BedrockConverseProvider.ts`）使用 SigV4 签名和 `cachePoint`。当前解析路径及 fixture 覆盖 SSE，没有验证原生二进制 [Amazon EventStream](https://smithy.io/2.0/aws/amazon-eventstream.html)。
- **Gemini 与 Vertex** 在 functionCall 与 functionResponse 间保留上游调用 ID，同名调用按 ID 关联。上游未提供 ID 时，本地生成的 ID 仅用于内部调度。
- **AI SDK** 使用 fullStream 的明确完成信号。缺失终止、未知结束原因及不同类型占用同一输出身份均不能成功交付。
- 受控 SSE 和本地 HTTP 测试用于复现事件顺序与调度结果。DeepSeek 的 phase 更正序列按[验收账本](../product/acceptance-ledger.md)中观察到的阶段变化构造，原始流只在内存中解析。构造样本与厂商原始帧分别标注来源。

## 成本（Cost）

应用不按价格表估算费用。`Usage.cost` 只在 provider 的流里自带计费时出现：`normalizeCacheUsage` 保留它，`AssistantStreamBuilder` 原样透传；没有时为 `undefined`，UI 不显示成本字段。`Model.cost`（manifest / models.json 声明的每百万 token 价格）是目录事实，不参与运行时计算。

## 统一错误模型（Error Model）

`src/main/agent-runtime/core/providerErrors.ts` 定义 `ProviderErrorCode` 联合类型，`src/main/agent-runtime/providers/internal/errorClassifier.ts` 实现分类逻辑：

| ProviderErrorCode | 含义 | retryable |
| --- | --- | --- |
| `provider_unknown` | Provider 未注册/未找到 | ✗ |
| `auth_unconfigured` | 凭据未配置 | ✗ |
| `auth_expired` | 凭据过期/无效 | ✗ |
| `auth_scope_denied` | 权限/scope 不足 | ✗ |
| `model_source` | 模型不存在（404） | ✗ |
| `request_rejected` | 工具/参数格式被拒绝（400 invalid-argument） | ✗ |
| `rate_limit` | 速率限制（429） | ✓ |
| `quota_exceeded` | 配额/余额耗尽 | ✗ |
| `network` | 网络连接错误（5xx） | ✓ |
| `timeout` | 请求超时 | ✓ |
| `context_overflow` | 上下文超长 | ✗ |
| `stream_protocol` | 结构化流协议违规 | ✗ |
| `aborted` | 用户取消 | ✗ |
| `unknown` | 未分类 | ✗ |

结构化协议错误、拒答、过滤与工具生成失败优先判定，禁止自动重试。其余错误依次检查取消、HTTP 状态与消息模式。`isRetryableAssistantError()` 检查 `AssistantMessage.diagnostics` 判定是否可自动重试。

## models.json 用户覆盖（3 层真值合并）

模型可执行性同时核对当前 provider 的 enabled/isConfigured 与 EffectiveCatalog 的工具能力、可用性及选择权限。已缓存目录不能让停用或断连的 provider 继续出现在可选集。Settings Agent 模型、计划授权与 Composer 保留失效引用但显示“模型不可用，请重新选择”；发送和批准入口阻止执行，主进程保持 fail-closed，不自动改用其它 provider。重新连接并验证后可恢复原选择；历史请求只显示冻结时使用的模型。

Effective Catalog 的模型事实来自三层合并（优先级递增）：

1. **Manifest 基线**（`src/shared/provider-catalog/manifests`）：编译期确定的结构能力、协议、route、controls、bindings。
2. **Discovery 投影**（live catalog）：账号级 live discovery 贡献的可用性、上下文窗口、reasoning metadata；只能收窄或补充，不能覆盖 manifest 结构能力。
3. **用户覆盖**（`~/.gpu-agent/models.json`，由 `ModelsOverrideService` 管理）：最高合并优先级，自带 provenance；可覆盖定价、上下文窗口、显示名等非安全字段。**禁止**触及 `route.protocol`、`authSchemaId`、`adapterId`、`compatibilityGroup`、`carrier` 等安全/延续性字段。

合并冲突记录 provenance，不静默覆盖。`EffectiveModelResolver` 在 `userOverrideContribution()` 中执行合并。

## Prompt Cache 契约（Cache Retention）

缓存行为由 manifest 的 `ProviderCacheContract` 声明，`PromptCacheCompiler` 在回合准备时编译一次，适配器按编译结果发送：

| `keyCarrier` | 键的来源 | 发送方式 |
| --- | --- | --- |
| `prompt-cache-key` | 稳定 prompt 前缀与工具集的指纹 | 请求体 `prompt_cache_key` |
| `session-id-and-prompt-cache-key` | 执行范围（根会话或委派的子执行），派生为稳定、不透明的 UUID 形状键，与工具集无关 | 请求体 `prompt_cache_key`，同时作为 `session-id` 请求头（`promptCacheWire.promptCacheHeaders`）；ChatGPT 账号路由按 Codex 客户端的做法由该头推导缓存亲和 |
| 其余 | — | 不发送键；`mode` 为 `none`／`unknown` 时缓存关闭 |

每条路由的缓存契约按厂商官方文档声明，依据写在契约的 `evidence`：

| 文档怎么说 | 契约 | 线路 |
| --- | --- | --- |
| 重复前缀自动缓存，不需要请求字段 | `mode: implicit-prefix` | 不变，只让快照、账目与缓存分析如实反映 |
| 需要请求字段，且适配器已实现该字段 | 对应的 `mode`、`keyCarrier`、`breakpointCarrier`、`ttl` | 按编译结果发送 |
| 没有公开依据，或转售、聚合站没有说明 | `unknown` | 不发送缓存字段 |
| 没有厂商文档，但真实请求的用量里报告了缓存读取 | `mode: implicit-prefix`，`evidence` 写运行观察（模型与日期） | 不变；只声明实测过的那条路由 |

2026-12-20 的普查结果，共 223 条路由：

- 52 条声明了缓存：3 条发 Anthropic 缓存标记（Claude API、Claude 订阅账号、Vertex 上的 Claude）；49 条是自动前缀缓存，其中 14 条同时发送 `prompt_cache_key` 或执行范围键（文档写明它能提高命中）。
- 2026-12-21 的本机实测另补 1 条：GitHub Copilot 的 Chat Completions 路由（grok-4.7）报告了缓存读取，按运行观察声明为自动前缀缓存；Copilot 另两条路由未实测，保持 `unknown`。同一轮实测中 ChatGPT 账号、Google AI Studio 的命中率分别为 91–93% 与 66%，间隔 5 分钟以上的未命中为 0。
- 170 条仍是 `unknown`：117 条的厂商文档站在普查环境里无法访问，54 条的厂商没有公开说明（多为转售、聚合站和套餐入口）。
- 文档写了、适配器尚未实现的提高命中手段不声明，只在这里记下：Moonshot/Kimi 的 1 小时 `prompt_cache_options.ttl`、DeepInfra 与 Perplexity 的保留期选项、Fireworks 与 Cloudflare Workers AI 的 `x-session-affinity` 请求头、OpenRouter 的 `session_id`。OpenAI GPT-5.6 起默认缓存至少 30 分钟，不需要 `delegatingTtl`。

`delegatingTtl` 是会等委派工作的执行范围所用的 TTL：执行范围发送的工具里有 `subagent` 时（General 与三个 Mission），`PromptCacheCompiler` 用它代替 `ttl`。子执行、压缩与审核仍用 `ttl`。父 Agent 等子 Agent 常超过 5 分钟，此时 1 小时缓存是唯一划算的选择；Claude API、Claude 订阅账号与 Vertex 上的 Claude 声明 `delegatingTtl: one-hour`。自动断点与显式断点用同一个 TTL，满足长 TTL 不能排在短 TTL 之后的规则。

Anthropic 的 `cache_control` 由断点模式决定（automatic 在顶层，explicit 落在 stable system block），Claude API 与 Vertex 两种 surface 都发送。回合内 instructions 与内置工具列表保持冻结：在某次请求时才有的宿主事实（运行时续跑提示、无进展提示、获批执行的现状与 Task 检查点、余量提醒）作为尾消息追加进历史并随回合落盘，之后的请求都是纯追加（见 `docs/contracts/runtime-kernel.md`）。

Bedrock 使用 `cachePoint: { type: 'default' }` 标记 stable prefix，只在编译出的缓存计划启用时附加；manifest 的缓存契约为 `unknown` 时不发缓存标记。`partitionSystemPrompt()` 将 PromptPlan segments 按 stable/volatile 分割，stable 前缀锚定缓存断点；不匹配时 fail-closed（`PROMPT_PLAN_CONTEXT_MISMATCH`）。

## 验证门禁

- `pnpm run check:provider-catalog`：strict schema、identity 快照覆盖、确定 hash、route/control/binding/secret-free 语义。
- `pnpm run check:provider-system`：编译后的语义对象、Resolver、Discovery 与 route 契约。Agent 工具资格、Planner 与 wire fixture 由 `check:agent-tool-capability` 覆盖，`check:agent-runtime` 在门禁里调用它一次。
- `pnpm run check:agent-runtime`：冻结 RequestPlan/credential lease、PromptPlan 与 adapter 边界。
- `pnpm run check:settings-agents`：`.agent.md` 单一持久化真值与 scoped save。
- `pnpm run typecheck`、`pnpm test`、架构/保真/共享导出/仓库卫生门禁与 `pnpm run build`。

真实 UI 验收只使用连接真实 main process 的 in-app Browser。测试必须核对 Settings 与 Composer 的同一 revision projection、`selectedModelId`、`effectiveModelId`、binding IDs、adapter、protocol、route revision 与脱敏 wire patch；无凭据 provider 只能报告 mock/Connection Test，不能宣称账号级 live 可用。


## 订阅与目录投影

目录发现明确返回 HTTP 401 时，将当前 provider/account/protocol 的模型投影为不可执行，直到同一 scope 的发现成功；随后临时网络失败不能清除已知认证拒绝。这表示凭据当前不可用，不改变模型结构能力或订阅 entitlement。普通网络/5xx 目录刷新失败保留已有可执行事实并单独报告错误，不把暂时刷新失败当作账号断连；配置中的模型引用不被删除或自动替换。

Grok 订阅使用 xAI 公共 native-client + PKCE，仅保留系统默认浏览器登录一种方式，无设备码、手动粘贴或 CLI 凭据复用模式，不导入 `~/.grok/auth.json` 或共享 refresh token；xAI (Grok) API-key 是独立 provider，不作订阅失败的 fallback。

- 动态 loopback callback、同一 state、nonce 与 ES256/JWKS 身份校验；取消、替换、超时和退出释放监听器并隔离迟到提交；外部浏览器标签页不由应用管理。
- 主进程 `llm:cancelProviderAccountLogin` 仅取消待登录流程，不登出、不吊销既有凭据。
- 订阅请求携带 `X-XAI-Token-Auth: xai-grok-cli`，目录只读取订阅代理，不合并公共 API。
- 独立 xAI API Key 路径保持独立计费和权限，不互相 fallback。
- 现有令牌不满足当前协议时要求重新登录。

默认浏览器打开请求完成后返回待授权状态，不等待网页加载；打开失败通过所属 flow 投影明确错误并释放回调。待授权期间允许重新打开同一有效授权页；关闭外部标签页不等同取消，取消入口、超时与退出负责收口，迟到结果不覆盖终态。账号显示使用服务端真实身份，缺失时仅用中性账号名称；认证协议名不写入套餐字段，不推断套餐或余额。历史证据中的原始套餐名称保留来源与日期，不成为当前账号事实。

Renderer `effectiveCatalogStore` 是 main 快照的内存投影，以 provider/account/protocol 为 scope，合并在途请求，逐 provider 呈现结果；配置和账号变化精确失效，迟到响应不得覆盖新 scope 或较新事件。

- service 通过注入的 ElectronAPI 读取；组件不直调 IPC。
- Composer、能力控件和 Settings 共用该投影；Settings → Agents 的模型候选也由 renderer 从该投影计算（`src/shared/utils/agentModelOptions.ts`），目录变化不重读 settings。
- 菜单重挂载不重读完整 settings，也不等待全部 provider。
- 后台刷新保持已有内容，错误单独呈现并允许重试。
- 主进程的执行前权限与 route 校验仍为唯一权威。

目录运行时顺序独立于语义 revision：scopeGeneration 代表规范化配置代次，projectionVersion 在代次内递增，generatedAt 只审计，两字段不落目录缓存。

- 刷新登记在途后才产生首次快照；完成前复核代次和当前连接配置，旧任务不能持久化发现、广播或清除新任务状态。
- 账号 discovery 只返回贡献，不写设置；凭据续期独立核对原账号所有权。
- `llm:effectiveCatalogChanged` 只发差异：每个 scope 相对 main 最近一次交给 renderer 的快照（事件或 `settings:getEffectiveCatalog` 读取）给出新头部、新增模型、变化模型中变了的值（按路径）与移除的模型 id；只有 `catalogRevision` 变化不算模型变化。
- renderer 只把差异应用到它持有的那个快照（代次、版本与 catalogRevision 都相同），否则重读；读取在途时到达的差异在读取返回后按同一规则应用。
- 模型开关不再触发目录重读，变化随差异到达；连接身份变化才使该 scope 的目录失效。
- 菜单/会话进入只读重验证，显式 Retry 使用上述同一刷新链；不新增轮询。


## 显式能力探测与批量生命周期

Settings 的单项与批量探测共用 ProviderCapabilityProbeService 和 canonical RequestPlan / PromptPlan / adapter。

- 批次只在主进程内存中存在，准备阶段读取本地 manifest 和已保存的有效目录，列出请求数量。
- 请求发送仅始于用户确认，目录发现仍由连接管理负责；用户明确开始后串行发送短提示，只附一个无副作用工具 `capability_check`（真实回合总是带工具，探测按回合的样子检查路线）、最低合法 reasoning、64-token 输出请求上限（仍服从 surface 的参数策略）。
- 回复里对该工具的结构化调用是工具调用能力的回执，记为 `toolCalling: supported`；只回文字不改变工具调用状态；HTTP 400 且消息明确说模型不支持工具（如 Ollama 的 `does not support tools`）记为 `unsupported`，不算账号资格拒绝。
- 不发送长文本填充，不自动重试；每项 60 秒超时，账号 401 不进入普通对话的刷新重试路径。

成功必须有正常终止和文本。Fast 根据实际 binding 分别检查原生 usage.speed、响应 service tier 或响应 model id；请求参数和客户端构造的消息 model 不能冒充服务端回执。Max 的 implicit/client-tier 扩窗必须有明确当前账号目录资格，短请求成功不能独自授予更大窗口；明确 header/body 激活仍沿所属执行契约。组合 binding 独立验证，组合拒绝不撤销两个单项的资格。

Priority 探测回执分别记录冻结请求档位与服务端档位。正常终止且实际档位为 `priority` 才确认 Fast 执行。ChatGPT 订阅的 `default` 回执不足以确定实际 Fast 状态，缺少字段时单独报告。两种结果均保留既有结构能力和账号资格。Codex 维护者说明见 https://github.com/openai/codex/issues/14204 。

批次按已保存 provider/account/configuration 身份执行，禁用或 unavailable 项跳过，internal target 只作为 binding 目标。

- 固定 Max 不重复请求。
- 认证或 quota 阻塞只停止所属 Provider 后续请求；其他项继续。
- 取消、所属面板卸载及 shutdown 中止派发并 abort/join 当前请求后释放凭据；迟到结果或配置变化后的结果不入目录。
- 状态事件使用批次 id 与单调 revision，Renderer 不以旧 IPC 回包覆盖新进度。
- 实际能力证据沿 EffectiveCatalog 持久化并在 24 小时后失效，UI 结果明细只保留当前内存批次。
- 目录缓存不带格式版本：其他格式写下的缓存按损坏处理，从空开始由下次刷新重建（损坏字节旁存），不迁移。

### ChatGPT Account 窗口字段裁决

Codex 官方 [ModelInfo 定义与计算](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs) 将 max_context_window 定义为配置覆盖允许的最大窗口；[with_config_overrides](https://github.com/openai/codex/blob/main/codex-rs/models-manager/src/model_info.rs) 直接对配置值与此上限取 min。effective_context_window_percent 的推理余量及 auto_compact_token_limit 在此之后独立计算。不能仅凭 1000000−128000=872000 宣称该字段已经扣除了回复预留，也不能用 API 1.05M 覆盖账号字段。

本库将当前账号 context_window/max_context_window 作为明确 maxTotalTokens，并保留对应输入上限；声明的输出上限独立约束每次请求，由完整窗口减去实际输入和既有安全余量得到剩余输出。

- 压缩阈值只按输入预算及用户配置计算，不另套 Codex 的 95%/90%。
- 默认与 Max 分别使用同一套计算，禁止将 maxPromptTokens+maxOutputTokens 再加到已经明确的完整窗口。
- GPT-6.1 Terra 为独立维护的 OAuth 模型：Low/Medium/High/Extra/Max、默认 Low、文本/图像、Responses 工具调用、priority Fast；Ultra 不作为 wire effort。
- 窗口及资格以账号目录和 manifest 来源为准。

当前账号明确的 model-specific subscription denial 可以将该模型投影为 unavailable，并禁用其可选模式；只匹配 manifest 中精确 model/mode/HTTP status/消息片段，不由普通 403 推断。

- 单项显式 Retry 或批量重试通过观察 provenance 识别可重试的探测拒绝，仍使用原模型与结构能力，正常对话继续 fail-closed。
- Max tier 的判断以完整容量和实际默认输入预算为边界：账号目录给出较大默认容量、但正常输入预算仍为 256K 时，1M 输入预算仍是有意义的 Max 选项；不能仅比较两条容量数值便阻断探测。
