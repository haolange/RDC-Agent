# Agent/Runtime 与 Builtin Profile 契约

<cite>
**本文引用文件**
- [scripts/builtin-profile-contracts.mjs](file://scripts/builtin-profile-contracts.mjs)
- [scripts/generate-rdc-tool-guides.mjs](file://scripts/generate-rdc-tool-guides.mjs)
- [resources/agent-runtime/rdc-tool-catalog-identity.json](file://resources/agent-runtime/rdc-tool-catalog-identity.json)
- [resources/agent-runtime/rdc-tool-guide-members.json](file://resources/agent-runtime/rdc-tool-guide-members.json)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts](file://src/main/agent-runtime/EffectiveRuntimePlan.ts)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts](file://src/main/agent-runtime/orchestration/SubagentRunner.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与权威数据源](#项目结构与权威数据源)
3. [核心契约概览](#核心契约概览)
4. [架构总览](#架构总览)
5. [Builtin Profile 快照、版本化与回归检测](#builtin-profile-快照版本化与回归检测)
6. [权威链：Agent Manifest → Builtin Profiles → User/Project Override → EffectiveRuntimePlan](#权威链agent-manifest--builtin-profiles--userproject-override--effectiveruntimeplan)
7. [Tool Catalog Contract 与 Tool Guide Catalog](#tool-catalog-contract-与-tool-guide-catalog)
8. [Skill 方法绑定边界与上下文注入](#skill-方法绑定边界与上下文注入)
9. [SubagentRunner 的父 Session 所有权契约](#subagentrunner-的父-session-所有权契约)
10. [兼容性断言实践示例](#兼容性断言实践示例)
11. [错误处理与 AppError 分类](#错误处理与-apperror-分类)
12. [性能与实现注意事项](#性能与实现注意事项)
13. [故障排查指南](#故障排查指南)
14. [结论](#结论)

## 引言

本文面向扩展作者、质量脚本作者和运行时消费者，梳理 RDC Agent 中公开契约的边界：**profile、model、skill、tool contract** 的定义来源如何被校验，消费方又应如何理解并约束自己的调用。文档以 `scripts/builtin-profile-contracts.mjs` 为核心，解释内置 profile 快照的生成、版本化和回归检测方式；同时建立以下权威链关系：

- **Agent manifest（`*.agent.md`）**定义 agent、tool、skill、handoff。
- **Builtin profiles** 由脚本对 manifest 进行严格解析和断言后成为“已签名”的内置能力快照。
- **User / project override** 在构造 `EffectiveRuntimePlan` 时聚合为当前运行时的最终能力集，但不能绕过冻结的 ceiling、completion contract 或 policy。
- **EffectiveRuntimePlan** 是 Prompt 提供方与 Tool Executor 共享的只读运行时计划，通过 `planId` 和 `fingerprint` 保证单次 turn 内一致性。
- **Tool catalog contract** 不是任意 RDC CLI 命令白名单，而是由工具能力签名、`fingerprint`、catalog revision 以及 host permission 共同决定的授权面。

## 项目结构与权威数据源

本项目将构建期契约定义、运行时契约类型和可执行资产分布在三个层次：

| 层次 | 文件 | 作用 |
|---|---|---|
| 契约定义 | [scripts/builtin-profile-contracts.mjs](file://scripts/builtin-profile-contracts.mjs) | 列举内置 agent、root skill、禁止 token、通用与 mission agent 的工具/技能/委托要求，并通过 Markdown 严格解析器反序列化 agent manifest。 |
| 工具引导元数据 | [resources/agent-runtime/rdc-tool-guide-members.json](file://resources/agent-runtime/rdc-tool-guide-members.json) | 声明每个 agent 指南覆盖的具体操作列表和关联 skillId。它不是执行时工具白名单。 |
| 工具目录身份 | [resources/agent-runtime/rdc-tool-catalog-identity.json](file://resources/agent-runtime/rdc-tool-catalog-identity.json) | 记录 guide 生成时使用的 catalog fingerprint 和工具总数，作为安装后 RDC Tool 提供的 catalog 的一致性锚点。 |
| 运行时契约 | [src/main/agent-runtime/EffectiveRuntimePlan.ts](file://src/main/agent-runtime/EffectiveRuntimePlan.ts) | 组合 agent manifest、policy、request plan、prompt plan、权限和 tool allowlist，生成一次性的 frozen effective plan。 |
| 子 agent 编排 | [src/main/agent-runtime/orchestration/SubagentRunner.ts](file://src/main/agent-runtime/orchestration/SubagentRunner.ts) | 负责 parent session 所有权、RDC lease、artifact delegation、budget 和任务完成契约。 |

```mermaid
graph TB
    A["Agent Manifest<br/>resources/agent-runtime/agents/*.agent.md"] --> B["内置契约断言<br/>scripts/builtin-profile-contracts.mjs"]
    C["Skill Metadata<br/>resources/agent-runtime/skills/*/SKILL.md"] --> B
    D["Tool Guide Members<br/>rdc-tool-guide-members.json"] --> E["工具引导生成<br/>scripts/generate-rdc-tool-guides.mjs"]
    F["RDC Tool Catalog Snapshot<br/>scripts/fidelity/rdc-tool-guide-catalog.json"] --> E
    E --> G["Catalog Identity<br/>rdc-tool-catalog-identity.json"]
    B --> H["EffectiveRuntimePlan<br/>EffectiveRuntimePlan.ts"]
    I["User/Project Override"] --> H
    J["Policy + Request Plan + Prompt Plan"] --> H
    H --> K["Tool Executor / Provider"]
```

**图表来源**
- [scripts/builtin-profile-contracts.mjs:1-270](file://scripts/builtin-profile-contracts.mjs#L1-L270)
- [scripts/generate-rdc-tool-guides.mjs:1-251](file://scripts/generate-rdc-tool-guides.mjs#L1-L251)
- [resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:1-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L385)

**章节来源**
- [scripts/builtin-profile-contracts.mjs:1-270](file://scripts/builtin-profile-contracts.mjs#L1-L270)
- [scripts/generate-rdc-tool-guides.mjs:1-251](file://scripts/generate-rdc-tool-guides.mjs#L1-L251)
- [resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

## 核心契约概览

### Profile / Agent Manifest 契约

Builtin profile 契约从 Markdown manifest 开始。契约脚本使用严格解析器，因此字段缺失、非法 handoff、非法 `surface`、过时字段等都会直接失败。关键约定包括：

| 维度 | 规则 | 校验入口 |
|---|---|---|
| 目标平台 | `target` 必须为 `rdc-agent` | 内置契约解析函数 |
| 工具 Token | 禁止 `todo`、`bash`、`search_codebase`、`handoff`、`agent`、`agent_handoff` 等令牌 | `FORBIDDEN_TOOL_TOKENS` 检查 |
| 内部 profile | `investigator`、`verifier`、`researcher` 等必须标记为内部 agent，且 `accessCeiling` 为 `read-only`，不允许 `shell`、`rdc_probe`、`subagent` | 内部 profile 分支 |
| General agent | 必须暴露一组基础工具，启用 `execution-orchestrator`，包含三个核心 mission agent，并且不设置默认的 `maxTurns`、`accessCeiling` 和 `completionContract` | General 分支 |
| Mission agent | 名称、必备工具、mission coordinator skill、`general` 子 agent、仅限 plan gate 的 “Implement Plan / 执行计划” handoff 都是强制要求 | Mission 分支 |
| Handoff | 每个 handoff 支持可选字段，但 `showContinueOn` 已被移除，`surface` 必须是 `turn-end`、`plan-gate` 或 `hidden` | `assertParsedHandoffs` |

这意味着：**你不能仅靠修改前端提示词让某个 internal agent 获得 shell 或 subagent 能力**。所有能力必须由 agent manifest 声明，并被契约脚本校验。

### Skill 契约

Root skill 的名称必须与其目录 id 一致；非 orchestrator 的 coordinator skill 必须声明对应 investigation mission；skill 中的 `allowed-tools` 同样不能包含 forbidden tool tokens。这是 skill 层对 tool 能力的“可见交集”入口之一。

### Tool Contract

工具可用性的权威来源并非某份纯文本白名单，而是一组分层条件：

1. **Catalog 中存在该 tool name。**
2. **Tool 所在的 snapshot 的 catalog fingerprint 必须与 installed RDC Tool 提供的目录身份匹配。**
3. **EffectiveRuntimePlan 中的 `toolAllowlist`、`skillIntersection` 和 `visibleToolNames` 允许该工具进入本轮上下文。**
4. **Agent access ceiling、permission policy、deferred approval 和 RDC lease 许可当前工具。**
5. **对于 RDC 工具，还需要当前宿主会话具备对应 capability。**

**章节来源**
- [scripts/builtin-profile-contracts.mjs:1-200](file://scripts/builtin-profile-contracts.mjs#L1-L200)
- [scripts/builtin-profile-contracts.mjs:201-270](file://scripts/builtin-profile-contracts.mjs#L201-L270)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:1-150](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L150)

## 架构总览

下面的时序图描述一次典型请求：agent 角色、manifest、用户配置被聚合成 `EffectiveRuntimePlan`，然后在该 plan 的冻结边界下执行 prompt 与工具调用。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Manifest as "Agent Manifest Service"
    participant Planner as "EffectiveRuntimePlan"
    participant Provider as "Provider / Prompt"
    participant Executor as "Tool Executor"
    
    Caller->>Manifest: "读取内置 + user/project override"
    Manifest-->>Caller: "有效 Agent 定义"
    Caller->>Planner: "buildEffectiveRuntimePlan(definition, policies, plans)"
    Planner->>Planner: "计算 toolAllowlist、policyFingerprint、fingerprint"
    Planner-->>Caller: "EffectiveRuntimePlan(planId, fingerprint)"
    Caller->>Provider: "携带 requestPlan/promptPlan fingerprint"
    Provider-->>Caller: "选择 tools / model"
    Caller->>Executor: "调用已激活 tool"
    Executor->>Executor: "核对 toolAllowlist 与 policy"
    Executor-->>Caller: "结果"
```

**图表来源**
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:150-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L150-L385)
- [src/main/agent-runtime/orchestration/TurnCoordinator.ts:242-274](file://src/main/agent-runtime/orchestration/TurnCoordinator.ts#L242-L274)

这个流程的关键点是：**planId 是随机标识符，用于区分一次 turn 的执行实例；fingerprint 是由 input 内容生成的稳定哈希，用于证明同一 turn 内的 Prompt 与 Tool Executor 使用了同一能力基线。**

## Builtin Profile 快照、版本化与回归检测

`scripts/builtin-profile-contracts.mjs` 的作用不是运行时加载 profile，而是在质量检查阶段：

1. 遍历 `BUILTIN_AGENT_IDS`，逐一读取 `resources/agent-runtime/agents/<id>.agent.md`。
2. 使用 `parseAgentMarkdownStrict` 把 Markdown 转为结构化 definition。
3. 对 tool token、handoff schema、internal agent 特殊规则、General agent 规则和 mission agent 规则逐条断言。
4. 检查 root skill 是否存在、名称是否与目录 id 相同、是否声明正确的 investigation mission。
5. 验证 skill 的 `allowed-tools` 不包含 forbidden tool token。

这个过程产生的是**静态契约快照**：如果你改了 agent manifest 但没有通过契约检查，说明你破坏了受控的内部 agent 行为模型。

对于工具引导目录，`scripts/generate-rdc-tool-guides.mjs` 的工作流更偏向“guide 生成 + identity 锁定”：

```mermaid
flowchart TD
    Start(["开始"]) --> ReadCatalog["读取 RDC Tool Catalog 快照"]
    ReadCatalog --> ValidateCount{"tool_count 与 tools.length 一致？"}
    ValidateCount -->|"否"| FailCount["报告计数不一致"]
    ValidateCount -->|"是"| Deduplicate{"无重复 tool name？"}
    Deduplicate -->|"否"| FailDuplicate["报告重复操作名"]
    Deduplicate -->|"是"| ReadMembers["读取 rdc-tool-guide-members.json"]
    ReadMembers --> BuildMap["按 name 构建工具映射"]
    BuildMap --> RenderGuides["渲染每个 agent 的操作参考"]
    RenderGuides --> RecordIdentity["写入 rdc-tool-catalog-identity.json 中的 fingerprint 和 toolCount"]
    RecordIdentity --> CheckMode{"--check 模式？"}
    CheckMode -->|"是"| RejectDrift["拒绝本地 Catalog 漂移"]
    CheckMode -->|"否"| WriteGuides["生成工具引导文档"]
```

**图表来源**
- [scripts/generate-rdc-tool-guides.mjs:1-200](file://scripts/generate-rdc-tool-guides.mjs#L1-L200)
- [scripts/generate-rdc-tool-guides.mjs:201-251](file://scripts/generate-rdc-tool-guides.mjs#L201-L251)

注意两个重要语义：

- `scripts/fidelity/rdc-tool-guide-catalog.json` 是**作者输入**，不会随应用分发。
- `resources/agent-runtime/rdc-tool-catalog-identity.json` 才是分发包中与 guide 匹配的 catalog identity，包含 `fingerprint` 和 `toolCount`。
- 引导文档会在头部写明 `Current catalog fingerprint`，并强调**知识不等于权限**，实际权限仍由 `prepareTurn` 冻结后的 CLI catalog 和主进程审批决定。

**章节来源**
- [scripts/builtin-profile-contracts.mjs:201-270](file://scripts/builtin-profile-contracts.mjs#L201-L270)
- [scripts/generate-rdc-tool-guides.mjs:1-120](file://scripts/generate-rdc-tool-guides.mjs#L1-L120)
- [resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

## 权威链：Agent Manifest → Builtin Profiles → User/Project Override → EffectiveRuntimePlan

下面用类图表达这个权威链中的关键数据结构关系。图中重点是字段含义与冻结逻辑，而不是展示完整源代码。

```mermaid
classDiagram
    class EffectiveRuntimePlan {
        +string planId
        +string fingerprint
        +string agentId
        +AgentAccessCeiling accessCeiling
        +AgentCompletionContract completionContract
        +string[] profileSkills
        +number|null profileMaxTurns
        +FrozenHandoffDefinition[] profileHandoffs
        +string[] enabledProfileIds
        +string[] profileDelegates
        +string[] toolAllowlist
        +string[]|null skillIntersection
        +string[] visibleToolNames
        +CompiledPolicy policy
        +string policyFingerprint
        +string requestPlanFingerprint
        +string promptPlanFingerprint
        +boolean excludeRdcLeaseTools
        +boolean excludeSubagent
    }

    class FrozenHandoffDefinition {
        +string agent
        +string label
        +ManifestTextTranslations labelTranslations
        +string prompt
        +ManifestTextTranslations promptTranslations
        +boolean send
        +string surface
        +string[] requiredSkillIds
        +string[] requiredToolIds
    }

    class BuildEffectiveRuntimePlanInput {
        +string agentId
        +string|null projectRootPath
        +string|null projectId
        +ResourceProvenance profileProvenance
        +AgentManifestDefinition profile
        +string[] toolAllowlist
        +AgentPermissionSettings permissionConstraints
        +RequestPlan requestPlan
        +PromptPlan promptPlan
        +AgentRouteCapability routeCapability
    }

    EffectiveRuntimePlan --* FrozenHandoffDefinition : "拥有"
    EffectiveRuntimePlan --> AgentPermissionSettings : "冻结权限约束"
    EffectiveRuntimePlan --> CompiledPolicy : "编译策略"
```

**图表来源**
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:20-90](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L20-L90)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:90-170](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L90-L170)

### 权威链顺序

1. **Agent Manifest**：`.agent.md` 提供 `skills`、`tools`、`agents`、`handoffs`、`instructions`、`accessCeiling`、`completionContract`、`maxTurns`、`model` 等。
2. **Builtin Profile 快照**：契约脚本对每个内置 agent 做 `assertParsedProfileContracts`，再对每个 root skill 做目录/名称/`allowed-tools` 检查。
3. **User/Project Override**：在 `effectiveProfiles` 中合并用户和项目配置。Override 可以改变哪些 profile 被启用、route、instruction 等，但不能随意扩大一个 read-only internal agent 的能力上限——ceiling 和 completion contract 最终在 `buildEffectiveRuntimePlan` 中被收敛。
4. **EffectiveRuntimePlan**：把以下值全部 freeze：
   - profile skills、max turns、handoffs。
   - enabled profile ids。
   - 允许的 delegates，并按 `delegableProfileIds` 裁剪。
   - toolAllowlist、skillIntersection、visibleToolNames。
   - deferred tools。
   - permission constraints。
   - policy、policy fingerprint。
   - requestPlan fingerprint、promptSystemPrompt fingerprint。
   - MCP descriptor hash。
   - RDC binding fingerprint、RDC lease exclusion、subagent exclusion。
   - Delegation capsule。

当 `rebuildEffectiveRuntimePlan` 被调用时，它会复用已经冻结的值，只替换 RDC binding fingerprint 和 systemPrompt，从而在不重新读取 settings 的前提下安全切换到新的 RDC identity。

**章节来源**
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:1-90](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L1-L90)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:170-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L170-L385)

## Tool Catalog Contract 与 Tool Guide Catalog

### Catalog 不是 RDC CLI 命令白名单

`rdc-tool-guide-members.json` 中每个 agent 条目只有 `skillId`、`title` 和 `operations`，它表达的是“本 guide 要覆盖哪些操作”，而不是“这些操作的调用方一定被允许执行”。

实际可用性由 EffectiveRuntimePlan 的多层 filter 决定：

| 层级 | 决策依据 | 失败语义 |
|---|---|---|
| Catalog 存在性 | tool name 必须在 catalog 中 | 通常表现为 tool unavailable 或 operation 未知 |
| Catalog version | 安装包的 `rdc-tool-catalog-identity.json` fingerprint 与当前 RDC Tool 提供的 catalog 一致 | 由引导生成和安装流程保证 mismatch 可被发现 |
| Allowlist | `toolAllowlist`、`skillIntersection`、`visibleToolNames` | tool 被显式排除 |
| Ceiling | `filterToolsWithinCeiling` | 低权限 agent 无法获取 full-capability 工具 |
| RDC Lease | `excludeRdcLeaseTools` 或 no RDC lease | RDC 上下文相关 tool 被移除 |
| Subagent | `excludeSubagent` | `subagent` 工具被剔除 |
| Permission | policy 的 denied/approvalFloorByTool/maxToolCalls/maxTurns | 返回政策限制错误 |

`activeToolNamesForPlan` 明确体现了上述行为：allowlist 为空时表示未限制；否则工具名经过小写 trim 比对；RDC lease tools 和 subagent 可能被强制排除。

### Tool Guide Catalog Metadata

`scripts/generate-rdc-tool-guides.mjs` 对 catalog snapshot 做强约束：

- `tools` 必须存在且非空。
- `tool_count` 必须等于 `tools.length`。
- tool name 必须唯一。
- guide operations 去重。
- 每个 example argument 都必须通过其 JSON Schema 验证。
- 文档注释会标注参数类型、枚举、min/max、必需性、prerequisites、effects、canonical error 行为。
- `fingerprint` 会写进每篇 guide 的头信息，提醒读者文档只是知识，真正授予权限的是 prepareTurn 冻结后的 catalog。

**章节来源**
- [scripts/generate-rdc-tool-guides.mjs:1-200](file://scripts/generate-rdc-tool-guides.mjs#L1-L200)
- [resources/agent-runtime/rdc-tool-guide-members.json:1-204](file://resources/agent-runtime/rdc-tool-guide-members.json#L1-L204)
- [resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:360-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L360-L385)

## Skill 方法绑定边界与上下文注入

### 方法绑定边界

Skill 本身并不是传统对象方法的接口声明。在这个项目中，“skill 的方法边界”体现为：

1. **`SKILL.md` 的 `name`**：root skill 必须与目录 id 完全一致。
2. **`allowed-tools`**：skill 可选择缩小全局 allowed tools 为“交集”。
3. **`investigation-mission`**：coordinator skill 声明它对应 debugger/analyzer/optimizer 哪一类 mission。
4. **Preload skillIds**：SubagentRunner 在启动子 agent 时把 `requiredSkillIds` 传入准备阶段。
5. **Reference files**：例如 analyzer/debugger/optimizer/rdc-tools 的 references/tools.md 是对当前 agent 可用工具的补充知识，不应理解为硬编码授权。

因此，如果你新增一个 RDC 工具：

- 需要在 RDC Tool 目录中添加操作定义和 schema。
- 需要由 `generate-rdc-tool-guides.mjs` 确认 catalog fingerprint 变化。
- 如果该工具应由某个 agent 可见，可能需要调整 agent manifest 的 tools、对应 skill 的 allowed-tools，以及 agent-role/route/permission policy。
- 不应仅在 guide 中增加操作描述就认为工具自动生效。

### 上下文注入模型

EffectiveRuntimePlan 暴露了多条与上下文有关的通道：

| 上下文字段 | 消费方 | 用途 |
|---|---|---|
| `projectRootPath`、`projectId` | 工具调用、资源路径解析 | 限域文件系统 |
| `permissionConstraints` | Policy 编译和执行 | readable/writable roots、command prefixes |
| `knowledgeReadRoots` | Knowledge 子系统 | 预解析 real path 可读根目录 |
| `mcpDescriptorHash` | MCP 服务器变更检测 | aggregate hash |
| `visibleToolNames` | Provider 请求注入 | 当前 turn 对大模型可见工具 |
| `activatedDeferredTools` | Provider 与 executor | 已激活延迟工具 |
| `session_id` / `context_id` / `capture_file_id` | Shell/RDC context 工具 | 工具引导注释明确要求不可伪造或跨会话覆盖 |

**章节来源**
- [scripts/builtin-profile-contracts.mjs:230-270](file://scripts/builtin-profile-contracts.mjs#L230-L270)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:150-250](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L150-L250)
- [scripts/generate-rdc-tool-guides.mjs:110-170](file://scripts/generate-rdc-tool-guides.mjs#L110-L170)

## SubagentRunner 的父 Session 所有权契约

SubagentRunner 是 parent session 中的代理编排者，它不只是“调另一个 agent”，还要承担 owner 生命周期和子任务预算。

```mermaid
flowchart TD
    Entry["runSubagent 入口"] --> Resolve["查找 targetProfile 有效定义"]
    Resolve --> Exists{"Profile 可用？"}
    Exists -->|"否"| ProfileError["AGENT_PROFILE_UNAVAILABLE"]
    Exists -->|"是"| Narrow["收窄 child accessCeiling"]
    Narrow --> LeaseCheck{"RDC lease 需要 live RDC 能力？"}
    LeaseCheck -->|"否"| ModelCheck{"有 providerId/modelId？"}
    LeaseCheck -->|"是"| LeaseError["RDC_LEASE_DELEGATE_DENIED"]
    ModelCheck -->|"否"| ModelError["MODEL_ROUTE_REQUIRED"]
    ModelCheck --> Budget["计算子 agent policy 和 subagent budget"]
    Budget --> SessionScope["创建独立 subagent sessionId"]
    SessionScope --> ArtifactGrant["grantDelegatedArtifactAccess"]
    ArtifactGrant --> ToolRun["通过 profileTurns.runChildTurn 执行"]
    ToolRun --> EventRoute["转发 approval/event/tool 事件"]
    EventRoute --> Finish["释放租约、清理 task scope、更新 trace"]
```

**图表来源**
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:200-518](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L200-L518)

### 关键契约

| 契约点 | 行为 |
|---|---|
| **Parent Session Ownership** | 如果有 `parentSessionId`，子 agent 使用 scoped session id，并把 artifact 访问权限绑定到 parent session；否则包含 artifact references 的 delegation 会被拒绝，因为依赖 parent session。 |
| **Access Ceiling 收窄** | 子 agent 的 ceiling 是目标 profile ceiling 与 parentAccessCeiling 的较窄者。 |
| **RDC Lease** | 如果 delegation requiresLease，子 agent 必须能使用 RDC lease tool 或具有 full ceiling 的 shell；同时 parentSessionId 和 parentTurn.turnId 不得为空。 |
| **Model Route** | 目标 agent 必须有 `compiledRoute.providerId` 和 `modelId`。 |
| **Budget** | 子 agent 继承父 policy budget，并受 maxChildDepth、maxWallTimeMs、maxSubagents 限制；超时触发 `POLICY_LIMIT_EXCEEDED`。 |
| **Task Completion Requirements** | 如果子 agent 绑定 ownedTask，系统会把任务契约加入子 agent 输入；执行准备阶段还验证 capsule hash 一致，否则抛出任务契约错误。 |
| **Event Routing** | 批准事件向上透传；普通 event 根据 parentTurn 是否 live 决定是否记录；`tool.denied` 也会计入统计。 |

`AppError` 在本契约中的重要分类包括：

- `RDC_LEASE_DELEGATE_DENIED`：子 agent 没有 RDC capability，或缺少 parent session/turnId。
- `MODEL_ROUTE_REQUIRED`：目标 profile 缺少 providerId/modelId。
- `POLICY_LIMIT_EXCEEDED`：预算超深度、wall time、subagent 数量或其他策略限制。
- `ARTIFACT_SESSION_DENIED`：没有 parent session 却尝试 delegate artifact。
- `TASK_EXECUTION_REQUIREMENT`：prepared Capsule 与 dispatch 的 capsule hash 不一致。

**章节来源**
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:1-200](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L1-L200)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:200-518](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L200-L518)

## 兼容性断言实践示例

### 示例一：读取 Builtin Profile 快照并断言结构

适合在部署流水线或测试中使用：

1. 通过 `assertBuiltinProfileContracts(repoRoot)` 驱动契约检查。
2. 该方法会读取 `resources/agent-runtime/agents/*` 下的内置 agent markdown。
3. 对每个 agent，使用 `assertManifestSourceContracts` 执行严格解析，再执行 profile 级别断言。
4. 随后检查 `ROOT_SKILL_IDS` 中的 root skill，确保 `name`、`allowed-tools`、`investigation-mission` 都满足约束。

预期结果：

- 新增 agent 或修改内置 agent manifest 前，先跑契约脚本。
- 如果手工添加 agent 而未列入 `BUILTIN_AGENT_IDS`，内置契约检查不会覆盖它，因此应同步更新清单。
- 如果某个 internal agent 意外启用了 shell 或 subagent，断言会直接失败。

代码片段路径：[scripts/builtin-profile-contracts.mjs:10-30](file://scripts/builtin-profile-contracts.mjs#L10-L30)、[scripts/builtin-profile-contracts.mjs:240-270](file://scripts/builtin-profile-contracts.mjs#L240-L270)。

### 示例二：判断某 Tool 是否在当前 EffectiveRuntimePlan 内可用

适用于 runtime-side 的可观测性或调试钩子：

1. 从已有 `EffectiveRuntimePlan` 中读取 `toolAllowlist`、`skillIntersection` 和 `visibleToolNames`。
2. 如果 `toolAllowlist` 为空，表示未按名字做 allowlist 限制，但仍需检查 other layers：
   - `excludeRdcLeaseTools` 是否为 true。
   - `excludeSubagent` 是否为 true。
   - policy 是否 deny 该工具。
   - RDC lease 或 permission floor 是否满足。
3. 如果想验证当前 turn 实际注入给 provider 的工具集合，使用 `visibleToolNames`，而不是 catalog 中的所有 tool。

关键点：`visibleToolNames` 反映的是 prepareTurn 注入给大模型的那一批 tool names；`activeToolNamesForPlan` 则基于 definition 和 plan 计算 executor 侧的实际可见集合。二者可能不同，因为 provider tool search、approval 和 executor filtering 都可能进一步剪裁。

代码片段路径：[src/main/agent-runtime/EffectiveRuntimePlan.ts:220-320](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L220-L320)、[src/main/agent-runtime/EffectiveRuntimePlan.ts:360-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L360-L385)。

### 示例三：通过 Catalog Fingerprint 与 Revision 做兼容性断言

适用于构建期和安装包验证：

1. 在 CI 中运行 `scripts/generate-rdc-tool-guides.mjs --check --catalog <path>`。
2. 比较本地 RDC Tool catalog snapshot 的 fingerprint 与 `resources/agent-runtime/rdc-tool-catalog-identity.json`。
3. 如果 fingerprint 不一致，要么需要重新生成 guide 并更新 identity，要么说明安装的 RDC Tool 不是 guide 对应的版本。
4. 对包发布产物：可以读取 `toolCount` 并结合 installed RDC Tool 的 catalog size 做二次校验，避免 catalog 结构错位。

关键语义：
- catalog fingerprint 来自 RDC Tool/spec 的 tool catalog，代表工具能力集合及其 schema 的稳定摘要。
- guide 生成的 output 中会写出 `Current catalog fingerprint`，但该值只是文档元数据；真正强制执行的是脚本和安装流程中 catalog count / duplicate name / identity 校验。

代码片段路径：[scripts/generate-rdc-tool-guides.mjs:1-60](file://scripts/generate-rdc-tool-guides.mjs#L1-L60)、[scripts/generate-rdc-tool-guides.mjs:180-251](file://scripts/generate-rdc-tool-guides.mjs#L180-L251)、[resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)。

**章节来源**
- [scripts/builtin-profile-contracts.mjs:200-270](file://scripts/builtin-profile-contracts.mjs#L200-L270)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:200-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L385)
- [scripts/generate-rdc-tool-guides.mjs:1-60](file://scripts/generate-rdc-tool-guides.mjs#L1-L60)
- [scripts/generate-rdc-tool-guides.mjs:180-251](file://scripts/generate-rdc-tool-guides.mjs#L180-L251)
- [resources/agent-runtime/rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

## 错误处理与 AppError 分类

本节把 profile、catalog、policy 和 execution 维度的错误来源归类，便于调试时快速定位。

### Profile 校验失败

| 场景 | 异常来源 | 推荐修复 |
|---|---|---|
| agent manifest YAML/frontmatter 解析失败 | `parseAgentMarkdownStrict` 返回 `ok=false` | 修正 manifest schema/frontmatter |
| 缺少 tool/token 诊断信息 | `diagnoseManifestToolTokens` | 移除 forbidden token 或修正声明 |
| internal agent 启用 shell/rdc_probe/subagent | built-in contract assert | 移除能力或改为非 internal agent |
| General agent 设置了不允许的默认值 | General branch assert | 删除 default maxTurns/access-ceiling/completion-contract |
| Mission agent 缺少 Implement Plan handoff | Mission branch assert | 添加 zh-CN 标签为“执行计划”、`send=true`、`surface=plan-gate` 的 handoff |
| Root skill name 不匹配目录 id | builtin profile contracts | 统一 directory id 和 frontmatter name |

### Catalog Mismatch

| 场景 | 异常来源 | 推荐修复 |
|---|---|---|
| catalog 文件缺失 | generate-rdc-tool-guides.mjs | 指定 `--catalog` 或在 fidelity fixture 中补齐 |
| tool_count 与 tools.length 不一致 | 脚本校验 | 更新 catalog generator 或 snapshot |
| 重复 operation name | 脚本校验 | 解决 tool name 冲突 |
| catalog fingerprint 与 identity 不一致 | CI 或安装流程断言 | 重新生成 guide 并同步 identity |

### Fingerprint 不匹配

| 场景 | 含义 | 建议动作 |
|---|---|---|
| EffectiveRuntimePlan.fingerprint 在不同模块间不一致 | Prompt 和 Tool Executor 基于不同能力快照 | 检查是否误用多个 plan 或重建了 plan 但未传递 planId |
| requestPlanFingerprint 或 promptPlanFingerprint 漂移 | 外部 executionIdentity/systemPrompt 变化导致计划变化 | 视为新 plan，不要假设旧 planId 仍有效 |
| Catalog fingerprint 漂移 | RDC Tool 提供的 catalog 与 guide 生成时所依据的版本不同 | 重新运行 guide 生成并更新 identity |
| Subagent prepared capsuleHash 不匹配 | 子任务准备阶段的 capsule 内容与调度内容不一致 | 排查任务注册、serialized input 或并发重写问题 |

### Plan Frozen 后 Tool 请求被拒绝

- 如果 tool 不在 `toolAllowlist`、`skillIntersection` 或 `visibleToolNames` 中，executor 可拒绝对它的调用。
- 如果 plan 设置了 `excludeRdcLeaseTools`，RDC lease-related tool names 会被强制移出。
- 如果 plan 设置了 `excludeSubagent`，`subagent` 工具会被移除。
- 如果 policy 到达最大轮次、最大工具调用、最多子 agent 或最大 wall time，SubagentRunner 抛出 `POLICY_LIMIT_EXCEEDED`。
- 如果 subagent 不需要 RDC lease 却请求 RDC capability，抛出 `RDC_LEASE_DELEGATE_DENIED`。
- 如果子 task completion requirements 中的 capsuleHash 与 preparation 不一致，抛出任务契约相关错误。

**章节来源**
- [scripts/builtin-profile-contracts.mjs:140-270](file://scripts/builtin-profile-contracts.mjs#L140-L270)
- [scripts/generate-rdc-tool-guides.mjs:20-80](file://scripts/generate-rdc-tool-guides.mjs#L20-L80)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:200-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L200-L385)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:100-220](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L100-L220)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:300-518](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L300-L518)

## 性能与实现注意事项

- `buildEffectiveRuntimePlan` 会对许多数组做冻结和复制，包括 skills、handoffs、allowlists、visible tools、activated deferred tools。这是为了冻结 turn 期间的执行环境，代价是一次性内存和拷贝开销，但避免后续并发或异步回调意外拓宽权限。
- `stableHash` 对 JSON.stringify 的输出做 SHA-256，取前 24 位十六进制，用来生成 plan fingerprint、policy fingerprint 和其他稳定标识。它保证即使字段顺序变化，只要序列化结果不变，指纹就一致。
- `fingerprint` 聚合了大量 plan 影响因子；任何 profile、policy、request plan、prompt plan、MCP descriptor、attachment manifest、RDC binding 变化都会改变 fingerprint。
- `planId` 是使用随机字节生成的标识符，主要用于区分执行实例；它是稳定的 within one build，但不应该作为跨 run 或跨 machine 的比较键。
- SubagentRunner 为子 agent 单独计时、分配 budget、监听父 AbortSignal 和定时 wall time 超时；这增加了子任务管理复杂度，但能保证父任务不会因为失控子任务耗尽时间或工具调用预算。

**章节来源**
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:120-170](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L120-L170)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:260-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L260-L385)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:200-350](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L200-L350)

## 故障排查指南

### 新建 agent 后发现契约失败

1. 确认新 agent id 是否属于 `BUILTIN_AGENT_IDS`。如果不是，内置契约检查不会直接覆盖该 manifest。
2. 如果是 internal profile，确认它没有被暴露为 `userInvocable`，没有被赋予 `full` ceiling，并且不包含 `shell`、`rdc_probe`、`subagent`。
3. 如果是 mission agent，确认：
   - `name` 是正确的 mission 名称。
   - tools 包含 mission 所需工具，且不包含 mission 禁用的工具。
   - skills 包含对应的 coordinator skill。
   - agents 包含 `general`。
   - handoff 中有 `agent=general` 且 `label=Implement Plan`、中文标签为“执行计划”、`send=true`、`surface=plan-gate`。

### Tool Guide Catalog 不匹配

1. 查看 `resources/agent-runtime/rdc-tool-catalog-identity.json` 中的 fingerprint。
2. 运行引导生成脚本并与本地 catalog snapshot 对比。
3. 如果只是想验证而不生成文档，使用 `--check` 模式；这会拒绝 drift。
4. 不要把 guide 中的 operations 列表当作运行时授权来源——它只是文档约束。

### EffectiveRuntimePlan 中 Tool 不可见

排查顺序：

1. `toolAllowlist` 是否为空；若不为空，tool name 是否在其中。
2. `skillIntersection` 是否定义了更窄交集。
3. `visibleToolNames` 是否在当前 provider 注入列表中。
4. `excludeRdcLeaseTools` 是否移除了 RDC lease tool。
5. `excludeSubagent` 是否移除了 `subagent`。
6. 目标 agent 的 access ceiling 是否低于工具需求。
7. permission policy 是否 denies 该 tool。

### Subagent 被拒绝或失败

按错误信号排查：

- `AGENT_PROFILE_UNAVAILABLE`：target profile 不存在或未被 enable。
- `MODEL_ROUTE_REQUIRED`：目标 agent 未配置 model route。
- `RDC_LEASE_DELEGATE_DENIED`：RDC 能力需要 parent session 和 RDC lease tool/full ceiling。
- `POLICY_LIMIT_EXCEEDED`：子 depth、wall time、subagent 数量、tool calls 超限。
- `ARTIFACT_SESSION_DENIED`：带 artifact references 的子 delegation 缺少 parent session。
- 子 task 的 capsule hash 变化：任务契约验证失败。

**章节来源**
- [scripts/builtin-profile-contracts.mjs:140-270](file://scripts/builtin-profile-contracts.mjs#L140-L270)
- [scripts/generate-rdc-tool-guides.mjs:180-251](file://scripts/generate-rdc-tool-guides.mjs#L180-L251)
- [src/main/agent-runtime/EffectiveRuntimePlan.ts:320-385](file://src/main/agent-runtime/EffectiveRuntimePlan.ts#L320-L385)
- [src/main/agent-runtime/orchestration/SubagentRunner.ts:100-518](file://src/main/agent-runtime/orchestration/SubagentRunner.ts#L100-L518)

## 结论

Agent/Runtime 与 Builtin Profile 契约的核心思想是**把能力定义上移到静态契约和结构化 profile，再用 EffectiveRuntimePlan 把所有变量冻结成一次执行的只读快照**：

- **Builtin profile** 由 manifest + strict parser + 强断言组成，防止内部 agent 能力漂移。
- **Tool catalog** 不是任意 RDC CLI 命令白名单，而是 catalog signature、fingerprint、host permission、agent ceiling 和 plan allowlist 的组合。
- **EffectiveRuntimePlan** 提供了 `planId` 和 `fingerprint`，使 Prompt 和 Tool Executor 能在同一条 turn 内对齐能力基线。
- **SubagentRunner** 不仅执行子任务，还维护 parent session ownership、artifact references、RDC lease、budget 和 task completion requirements。
- **兼容性断言**应贯穿构建期、guide 生成期和运行期：manifest 断言、catalog fingerprint 校验、EffectiveRuntimePlan fingerprint/allowlist 校验、以及子任务 capsule 哈希校验。

这套设计让 Agent Runtime 的公开契约更像“签名过的能力集”加上“冻结后的执行窗口”，而不是开放的可变权限表。