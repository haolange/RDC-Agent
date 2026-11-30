# Agent 架构与公共入口

<cite>
**本文引用的文件**   
- [AgentManifestService.ts](file://src/main/settings/agent-manifests/AgentManifestService.ts)
- [effectiveAgentSnapshot.ts](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts)
- [general.agent.md](file://resources/agent-runtime/agents/general.agent.md)
- [debugger.agent.md](file://resources/agent-runtime/agents/debugger.agent.md)
- [analyzer.agent.md](file://resources/agent-runtime/agents/analyzer.agent.md)
- [optimizer.agent.md](file://resources/agent-runtime/agents/optimizer.agent.md)
- [agent.ts](file://src/shared/types/agent.ts)
- [agents.ts](file://src/shared/constants/agents.ts)
- [agentRuntimeRoot.ts](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts)
- [AgentOrchestrator.ts](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts)
- [AgentSlotRegistry.ts](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts)
- [createRendererApi.ts](file://src/shared/renderer-api/createRendererApi.ts)
- [conversationConfigurationCommit.ts](file://renderer/stores/conversationConfigurationCommit.ts)
- [createRendererApi.test.ts](file://src/shared/renderer-api/createRendererApi.test.ts)
- [settings/check-settings-agents.mjs](file://scripts/check-settings-agents.mjs)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：扩展清单](#附录扩展清单)

## 引言
本文围绕 Agent slot 解析、Agent manifest 加载和渲染层到运行时执行的最小路径进行说明。重点包括：

- **builtin / user / project 三层 Agent manifest 的加载顺序与覆盖语义。**
- **general、debugger、analyzer、optimizer 四个公共入口及其对应 internal builtin agent 的关系。**
- **其他内部 agent（reading、planning、editing、searching、shell、tool call、handoff、memory、subagent）的职责差异。**
- **AgentOrchestrator 与 composition root（agentRuntimeRoot）的角色，以及 model route、effort、agentModels、skill binding、handoff 入口的组装方式。**
- **Renderer 选择 Agent 后，调用 chain 第一个 turn 之前的前置检查。**
- **agent manifest 关键字段参考与最小使用路径。**
- **常见问题诊断与扩展规范：新增公共入口不是只改 manifest，需要同时更新 registry、UI、IPC handler 和测试。**

## 项目结构
仓库中与本文直接相关的代码主要集中在以下区域：

- `resources/agent-runtime/agents/*.agent.md`：内置 agent manifest，定义每个 agent 的 id、描述、工具、技能、目标模型等声明。
- `src/main/settings/agent-manifests/`：manifest 解析、缓存、合并、权限上限约束、用户/项目覆盖、有效性快照。
- `src/shared/types/agent.ts`：顶层 public agent id 类型与默认值。
- `src/shared/constants/agents.ts`：公共入口的展示名、图标、色值和模式配置。
- `src/main/agent-runtime/orchestration/`：运行时组合根、orchestrator、slot registry、turn runner 等。
- `src/shared/renderer-api/createRendererApi.ts`：renderer 侧对外 IPC API 装配。
- `renderer/stores/conversationConfigurationCommit.ts`：renderer 把选择的 agentId 写入 conversation configuration。

```mermaid
graph TB
    Renderer["渲染层<br/>Conversation UI"] --> Api["renderer-api IPC 封装"]
    Api --> MainIPC["主进程服务层"]
    MainIPC --> Manifest["AgentManifestService<br/>manifest 加载/合并"]
    Manifest --> Builtin["内置 manifest<br/>general / debugger / analyzer / optimizer"]
    Manifest --> User["用户 manifest"]
    Manifest --> Project["项目 manifest"]
    MainIPC --> Orchestrator["AgentOrchestrator"]
    Orchestrator --> Runtime["agentRuntimeRoot 组合根"]
    Runtime --> Slot["AgentSlotRegistry<br/>slot 解析与运行态缓存"]
```

**图表来源**
- [AgentManifestService.ts:266-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L266-L474)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)
- [AgentSlotRegistry.ts:48-111](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L48-L111)
- [createRendererApi.ts:49-95](file://src/shared/renderer-api/createRendererApi.ts#L49-L95)
- [conversationConfigurationCommit.ts:13-46](file://renderer/stores/conversationConfigurationCommit.ts#L13-L46)

**章节来源**
- [general.agent.md:1-36](file://resources/agent-runtime/agents/general.agent.md#L1-L36)
- [debugger.agent.md:1-49](file://resources/agent-runtime/agents/debugger.agent.md#L1-L49)
- [analyzer.agent.md:1-48](file://resources/agent-runtime/agents/analyzer.agent.md#L1-L48)
- [optimizer.agent.md:1-48](file://resources/agent-runtime/agents/optimizer.agent.md#L1-L48)
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)

## 核心组件
| 组件 | 职责 | 关键输入 | 输出或影响 |
|---|---|---|---|
| Agent manifest 文件 | 行为契约：id、tools、skills、model route 来源、访问上限、handoff 入口 | `.agent.md` frontmatter | Effective profile 列表和诊断 |
| AgentManifestService | 按 builtin → user → project 读取、合并、覆盖、验证 | 应用路径、可选 projectRoot | Effective snapshot、settings definition、diagnostics |
| effectiveAgentSnapshot | 按 agentId 快速查找启用条目 | agentId、projectRoot | 单个有效 profile 与 overlay diagnostics |
| shared types/agent | 定义公共 agent id 类型与默认 entry | 无 | `general`、`debugger`、`analyzer`、`optimizer` |
| shared constants/agents | 公共入口 UI 表现：名称、图标、色值、mode 配置 | public agent ids | AGENT_MODES、AGENT_ROLES、display name |
| agentRuntimeRoot | 运行时组合根，构建 AgentOrchestrator 协作对象 | settings、tools、slots、MCP、tasks | AgentOrchestrator 实例 |
| AgentOrchestrator | 面向外部的编排门面 | prepared turn、session scope | LLM provider、tools、profile turns、子 agent |
| AgentSlotRegistry | 管理 AgentConfig、AgentState、AgentSlot | agentId、会话/作用域标识 | 槽位、provider/model 绑定、消息生命周期 |
| createRendererApi | renderer 对主进程的接口装配 | ipc transport | 暴露 conversation、settings、runtime 等 API |

**章节来源**
- [AgentManifestService.ts:200-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L200-L474)
- [effectiveAgentSnapshot.ts:1-21](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts#L1-L21)
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)
- [agentRuntimeRoot.ts:1-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L1-L90)
- [AgentOrchestrator.ts:1-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L1-L119)
- [AgentSlotRegistry.ts:48-159](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L48-L159)
- [createRendererApi.ts:49-95](file://src/shared/renderer-api/createRendererApi.ts#L49-L95)

## 架构总览
下图展示从 UI 选择 Debugger 到具体 runtime agent 的最小链路。注意：这里“选定 Debugger”选择的是 public agent id；实际执行的 agent 是由 manifest、settings model route、handoff 和 skill/tool 能力共同决定的运行期实体。

```mermaid
sequenceDiagram
    participant UI as "渲染层 UI"
    participant Store as "conversation store"
    participant RendererApi as "createRendererApi"
    participant Service as "主进程设置/会话服务"
    participant Manifest as "AgentManifestService"
    participant Orchestrate as "AgentOrchestrator"
    participant Root as "agentRuntimeRoot"
    participant Slot as "AgentSlotRegistry"

    UI->>Store: "选择公共入口 Debugger"
    Store->>Store: "记录 selectedAgentId"
    Store-->>RendererApi: "通过 IPC 提交会话配置"
    RendererApi-->>Service: "conversation API 调用"
    Service->>Manifest: "获取 enabled 定义 / effective snapshot"
    Manifest-->>Service: "Debugger 的有效 profile + model 路线"
    Service->>Orchestrate: "准备第一个 turn"
    Orchestrate->>Root: "复用组合根中的 slots/tools/credentials"
    Root->>Slot: "初始化或绑定 Debugger slot"
    Slot-->>Orchestrate: "已注册的 Debugger agent + tool signature"
    Orchestrate-->>UI: "开始调试调查链路与 handoff 流程"
```

**图表来源**
- [conversationConfigurationCommit.ts:13-46](file://renderer/stores/conversationConfigurationCommit.ts#L13-L46)
- [createRendererApi.ts:49-95](file://src/shared/renderer-api/createRendererApi.ts#L49-L95)
- [AgentManifestService.ts:266-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L266-L365)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)
- [AgentOrchestrator.ts:64-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L64-L119)

## 详细组件分析

### Agent manifest 加载顺序与覆盖语义
AgentManifestService 将三个来源合并为一份有效 snapshot：

1. **builtin**: 来自内置 `resources/agent-runtime/agents/*.agent.md`。加载失败会抛出错误，因为内置 manifest 是应用的基础契约。
2. **user**: 来自用户 `agentsPath`。用户可以添加新的 agent，但不能复用保留 id；解析失败以诊断形式保留，不会阻止启动。
3. **project**: 来自项目的 `Project RDC agentsPath`。仅当项目 trust 被接受后加载；并且其 access ceiling 会被限制，不能大于它覆盖的更低一层 profile。

三者最终通过 `scopedResourceResolver.resolve(candidates)` 完成合并。同名 agent id 的高层覆盖低层，但项目层只能缩小权限而不能扩大。

```mermaid
flowchart TD
    Start["开始加载 manifest"] --> Builtin["扫描并解析内置 manifest"]
    Builtin --> User["扫描并解析用户 manifest"]
    User --> ProjectCheck{"是否提供 projectRoot?"}
    ProjectCheck -- "否" --> Merge["合并 candidate 列表"]
    ProjectCheck -- "是" --> ProjectTrust["检查项目信任"]
    ProjectTrust --> ProjectParse["解析项目 manifest"]
    ProjectParse --> Ceiling["裁剪 accessCeiling"]
    Ceiling --> Merge
    Merge --> Resolve["scopedResourceResolver 合并同名 agentId"]
    Resolve --> Snapshot["生成 effective snapshot"]
```

**图表来源**
- [AgentManifestService.ts:300-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L474)

**章节来源**
- [AgentManifestService.ts:1-211](file://src/main/settings/agent-manifests/AgentManifestService.ts#L1-L211)
- [AgentManifestService.ts:300-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L474)
- [AgentManifestService.ts:500-739](file://src/main/settings/agent-manifests/AgentManifestService.ts#L500-L739)
- [effectiveAgentSnapshot.ts:1-21](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts#L1-L21)

### general / debugger / analyzer / optimizer 四个公共入口
这四个 entry 在代码层面有明确边界：

- `shared/types/agent.ts` 定义了 `AgentId` 类型，只包含 `'general' | 'debugger' | 'analyzer' | 'optimizer'`。
- `TOP_LEVEL_AGENT_IDS` 和 `DEFAULT_AGENT_ID` 都是 `general`。
- `shared/constants/agents.ts` 通过 `AGENT_ROLES` 和 `AGENT_DISPLAY_NAMES` 把四个 id 映射成 UI 入口。
- 它们的 behavior 则由四个 `.agent.md` manifest 描述：
  - `general`：普通读写、搜索、Shell 与工具编排的执行者。
  - `debugger`：以调查规划为目标，最小化渲染结果错误的根因不确定性。
  - `analyzer`：让未知渲染系统尽可能可解释的调查规划者。
  - `optimizer`：保持正确性和质量前提下降低成本的调查规划者。

它们共同点是都声明了调查规划相关 skills，并允许 handoff 给 `general` 去“执行计划”。不同点在于协调 skill 和工具集合：debugger 侧重因果分析工具，analyzer 侧重系统解释方法，optimizer 侧重优化实验和度量。

| 公共入口 | id | 主要职责 | 典型完成产物 |
|---|---|---|---|
| General | `general` | 日常对话、读写、搜索、Shell 与工具工作 | 执行与交付 |
| Debugger | `debugger` | 针对不正确渲染结果的调查规划 | 调查计划、审查证据、报告 |
| Analyzer | `analyzer` | 解释未知渲染系统的调查规划 | 关系观察、重建证据、分析报告 |
| Optimizer | `optimizer` | 在范围和质量前提下减少成本的调查规划 | 基线、噪声、成本定位与验证 |

**章节来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)
- [general.agent.md:1-36](file://resources/agent-runtime/agents/general.agent.md#L1-L36)
- [debugger.agent.md:1-49](file://resources/agent-runtime/agents/debugger.agent.md#L1-L49)
- [analyzer.agent.md:1-48](file://resources/agent-runtime/agents/analyzer.agent.md#L1-L48)
- [optimizer.agent.md:1-48](file://resources/agent-runtime/agents/optimizer.agent.md#L1-L48)

### 其余内部 agent 的职责对比
仓库中还存在大量以 agent 行为为中心的 skill 和子系统，例如 reading、planning、editing、searching、shell、tool call、handoff、memory、subagent。它们不是 public agent entry，而是构成 runtime 的可组合能力：

| 类别 | 在架构中的位置 | 主要职责 | 与通用入口的区别 |
|---|---|---|---|
| reading | 数据读取层、artifact/tool | 安全读取 capture、文件系统、知识库 | 不提供整体任务编排 |
| planning | investigation planner、plan submission | 提交计划、等待审批、支持 handoff | 通常作为 debugger/analyzer/optimizer 的规划阶段 |
| editing | write/edit/git/file-manage | 对项目和文件进行变更 | 是 general 的 action 能力之一 |
| searching | search、rdc probe、tool_search | 查询代码、capture、工具列表 | 辅助各入口发现上下文 |
| shell | rdc-tool-shell、system shell | 运行命令、探测运行时状态 | 危险工具，受 policy 控制 |
| tool call | ToolExecutorFactory / RuntimeToolAssembly | 统一执行已授权工具 | 是所有入口的工具执行抽象 |
| handoff | plan handoff / approved execution handoff | 审批后的计划移交 | 不是一条普通 message，而是 gate |
| memory | MemoryStore / memory tools | 短期上下文、跨 turn 提示记忆 | 不是持久知识入口 |
| subagent | BackgroundSubagentService / SubagentRunner | 后台或受限子任务 | 由 agent runtime 调度，不直接等价于 public agent entry |

**章节来源**
- [AgentTurnRunner.completion.test.ts](file://src/main/agent-runtime/orchestration/AgentTurnRunner.completion.test.ts)
- [ToolExecutorFactory.test.ts](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.test.ts)
- [background subagent / subagent runner 引用路径见 AgentRuntimeRoot]
- [general/debugger/analyzer/optimizer manifest 中 tools/skills 声明]

### AgentOrchestrator 与 composition root 角色
`AgentOrchestrator` 是一个编排门面：它本身不解析文件，也不负责 UI 注册。真正做组合的是 `agentRuntimeRoot.createAgentOrchestrator()`，它负责：

- 创建 `AgentSlotRegistry` 并初始化默认 roles。
- 创建 MCP 连接协调器、MCP/deferred 工具激活追踪。
- 构建 `RuntimeToolAssembly`、`ToolExecutorFactory`、`TurnPreparationService`。
- 构建 `AgentTurnRunner`，注入 completion 校验规则，并与 investigation mission 合约挂钩。
- 构建 `ProviderRouteCredentials`，把 model route 落到 slot 上。
- 构建 `ProfileTurnRunner`，并让 subagent runner 复用同一个 profile turn runner，避免第二套执行路径。
- 返回统一对外 API：prepareTurnContext、sendProfileMessage、abortAndJoin、MCP 管理等。

```mermaid
classDiagram
    class AgentOrchestrator {
        - AgentSlotRegistry slots
        - McpConnectionCoordinator mcp
        - DeferredToolActivationTracker deferredActivation
        - ProviderRouteCredentials credentials
        - ToolExecutorFactory toolExecutors
        - TurnPreparationService turnPrep
        - ProfileTurnRunner profileTurns
        - BackgroundSubagentService backgroundSubagents
        + prepareTurnContext(input)
        + sendProfileMessage(turn)
        + abortAndJoin(sessionId, options)
    }

    class AgentSlotRegistry {
        + initializeDefaults()
        + getOrCreateAgentConfig(agentId)
        + applyLlmConfig(compiledRoutes)
        + setSlot(slotKey, slot)
        + syncSession(sessionId)
    }

    class AgentRuntimeRoot {
        + createAgentOrchestrator() AgentOrchestrator
    }

    AgentRuntimeRoot --> AgentOrchestrator : "创建"
    AgentOrchestrator --> AgentSlotRegistry : "使用"
```

**图表来源**
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)
- [AgentOrchestrator.ts:21-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L21-L119)
- [AgentSlotRegistry.ts:48-159](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L48-L159)

**章节来源**
- [agentRuntimeRoot.ts:1-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L1-L90)
- [AgentOrchestrator.ts:1-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L1-L119)
- [AgentSlotRegistry.ts:48-159](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L48-L159)

### Model route、effort、agentModels、skill binding 和 handoff 入口的组装
#### model route 与 effort
- 根据注释和 `resolveEffectiveSnapshot`，agent manifest 不携带 model choice；model route 来自 Settings。
- `bindAgentModelSettings(read)` 将 setting 读取函数绑定到 manifest service。
- `AgentSlotRegistry.applyLlmConfig` 把 compiled route 的 `providerId` 和 `modelId` 落回 slot config。
- `compiledRoute.agentId/providerId/modelId` 出现在 effective profile 中，用于 UI 和后续运行时绑定。
- effort/reasoning level 也是基于 agent model setting 叠加进 effective profile。

```mermaid
flowchart TD
    Settings["Setting：llm.agentRoutes"] --> ManifestService["AgentManifestService.bindAgentModelSettings"]
    ManifestService --> Snapshot["effective snapshot：compiledRoute"]
    Snapshot --> Registry["AgentSlotRegistry.applyLlmConfig"]
    Registry --> Slot["slot.modelProvider / modelId"]
```

**图表来源**
- [AgentManifestService.ts:219-264](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L264)
- [AgentManifestService.ts:266-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L266-L365)
- [AgentSlotRegistry.ts:130-148](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L130-L148)

#### skill 绑定
- 每个 agent manifest 声明自己可用的 `skills`，例如 `execution-orchestrator`、`investigation-planning`、`debugger-coordinator` 等。
- skill method 必须在 runtime skill registry 中注册；manifest 只是声明该 agent 的行为契约。
- runtime tool assembly 会把 skill 对应的工具方法注册为运行时可执行工具，并由 tool policy 决定可授予哪些 token。

#### handoff 入口
- debugger、analyzer、optimizer 都声明了 `handoffs`，目标通常是 `general`，label 类似 “Implement Plan”，surface 是 `plan-gate`。
- 规划类 agent 先用 plan artifact 提交计划；批准后通过 handoff 交给 general 执行；完成后评估结果并发布调查证据。
- 这不是普通的 tool call，而是一条带审批的协议性转换。

**章节来源**
- [AgentManifestService.ts:219-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L365)
- [AgentSlotRegistry.ts:121-148](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L121-L148)
- [debugger.agent.md:20-49](file://resources/agent-runtime/agents/debugger.agent.md#L20-L49)
- [analyzer.agent.md:20-48](file://resources/agent-runtime/agents/analyzer.agent.md#L20-L48)
- [optimizer.agent.md:20-48](file://resources/agent-runtime/agents/optimizer.agent.md#L20-L48)

### 调用第一个 turn 之前：前置检查链
Renderer 选择某个 agent 后，chain 的第一个 turn 前至少应经过以下检查维度：

1. **public agent 可用性**
   - agentId 必须来自 `TOP_LEVEL_AGENT_IDS`。
   - effective manifest snapshot 中必须有 enabled 的 profile。
   - 如果 user/project manifest 覆盖了内置 id，应以最新生效为准。
2. **model availability**
   - Settings 中是否对该 agent 的 id 提供 providerId + modelId。
   - `applyLlmConfig` 是否能把 route 写回 slot。
3. **tool capability**
   - agent manifest 所声明的 tools must be available through the runtime tool policy and executor factory。
   - handoff-based 流程还需要 `planArtifact`、`investigation_*`、`subagent` 等相关工具。
4. **runtime policy**
   - agent access ceiling、project trust、capture/project scope、approved execution。
   - investigation mission 完成/就绪校验会绑定到 completion readiness。
5. **scope control**
   - session 或子 agent scope 决定 tool 和 MCP server 的使用范围。

```mermaid
flowchart TD
    Choose["渲染层选择 public agent"] --> CheckTopLevel{"是否为 TOP_LEVEL_AGENT_IDS"}
    CheckTopLevel -- "否" --> RejectPublic["拒绝不可用 public agent"]
    CheckTopLevel -- "是" --> CheckEnabled{"enabled manifest 存在？"}
    CheckEnabled -- "否" --> RejectEnabled["报告无可用 agent"]
    CheckEnabled -- "是" --> CheckRoute{"model route 是否存在？"}
    CheckRoute -- "否" --> RejectRoute["model 未映射到 provider/model"]
    CheckRoute -- "是" --> CheckTools{"required tools 可执行？"}
    CheckTools -- "否" --> RejectTools["缺少技能/工具绑定"]
    CheckTools -- "是" --> CheckPolicy{"runtime policy 是否允许？"}
    CheckPolicy -- "否" --> RejectPolicy["访问上限/范围/信任不允许"]
    CheckPolicy -- "是" --> FirstTurn["准备并提交第一个 turn"]
```

**图表来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [effectiveAgentSnapshot.ts:6-21](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts#L6-L21)
- [AgentSlotRegistry.ts:121-148](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L121-L148)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)
- [AgentOrchestrator.ts:64-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L64-L119)

### AgentOrchestrator 与 agentRuntimeRoot 的职责边界
| 关注点 | agentRuntimeRoot 做的事 | AgentOrchestrator 做的事 |
|---|---|---|
| 构造 | 创建所有 collaborator 并保持引用 | 持有已经构造好的 narrow interface |
| 生命周期 | 一次创建 orchestrator 实例 | 暴露 turn 准备、发送、中止等入口 |
| Model | 通过 ProviderRouteCredentials 间接消费 | 不直接修改 route，而是转发配置刷新 |
| Skill binding | 通过 RuntimeToolAssembly 组装 skill/tool | 通过 TurnPreparationService 和 ProfileTurnRunner 使用 |
| Handoff | 将 plan review / approved execution 合约注入 turn runner | 把 plan-handoff 表现为一个受控转场 |
| Scope | 把 active turn lookup 包给 subagent | 同步 session slot，清理 session 工具状态 |

**章节来源**
- [agentRuntimeRoot.ts:1-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L1-L90)
- [AgentOrchestrator.ts:1-119](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L1-L119)

### Renderer 选择 Debugger 的最小路径
这是从 UI 选择 “Debugger” 到选中具体 builtin agent 的最短路径：

1. UI 保存 `selectedAgentId = 'debugger'`。
2. conversation store 将其写入 `conversationConfigurationCommit` 的 `selectedAgentId`。
3. renderer-api 通过 IPC 把 session configuration 发送到主进程。
4. 主进程从 `AgentManifestService.getEffectiveProfiles / definitions` 拿到 enabled 的 debugger profile。
5. manifest 的 compiled route 决定该 agent 使用的 provider 和 model。
6. 如果当前 task 要求进入调查规划，运行时再根据 debugger manifest 的 handoff 选择具体执行 agent。

```mermaid
sequenceDiagram
    participant View as "Debugger 视图"
    participant Commits as "conversationConfigurationCommit"
    participant Settings as "settings API"
    participant Manifest as "effective profiles"
    participant Chain as "LLM chain"

    View->>Commits: "selectedAgentId = 'debugger'"
    Commits->>Settings: "提交会话选择"
    Settings->>Manifest: "查询 enabled agent 定义"
    Manifest-->>Settings: "Debugger profile + compiledRoute"
    Settings->>Chain: "准备第一个 turn"
    Chain->>Chain: "校验 model、tools、policy、scope"
```

**图表来源**
- [conversationConfigurationCommit.ts:13-46](file://renderer/stores/conversationConfigurationCommit.ts#L13-L46)
- [createRendererApi.ts:49-95](file://src/shared/renderer-api/createRendererApi.ts#L49-L95)
- [AgentManifestService.ts:300-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L365)

**章节来源**
- [conversationConfigurationCommit.ts:13-46](file://renderer/stores/conversationConfigurationCommit.ts#L13-L46)
- [createRendererApi.test.ts](file://src/shared/renderer-api/createRendererApi.test.ts)
- [AgentManifestService.ts:300-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L365)

## 依赖分析
```mermaid
graph LR
    Types["shared/types/agent.ts"] --> Constants["shared/constants/agents.ts"]
    Constants --> RendererUI["渲染层 agent mode 配置"]
    Resources[".agent.md manifest"] --> ManifestSvc["AgentManifestService"]
    Settings["Settings：llm.agentRoutes"] --> ManifestSvc
    ManifestSvc --> Effective["Effective snapshot"]
    Effective --> Runtime["agentRuntimeRoot / AgentOrchestrator"]
    Runtime --> Slots["AgentSlotRegistry"]
    Slots --> Tools["RuntimeToolAssembly / ToolExecutorFactory"]
```

**图表来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)
- [AgentManifestService.ts:219-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L365)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)
- [AgentSlotRegistry.ts:121-159](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L121-L159)

**章节来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)
- [AgentManifestService.ts:219-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L365)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)

## 性能考虑
- manifest 按项目缓存：同一项目目录和 trusted state 下，重复查询不会重新读所有文件。
- file stamp + trust revision 触发 revalidate，适合大仓库增量感知。
- effective snapshot 是冻结对象，便于下游只读使用。
- model route 单独绑定，不需要重新解析所有 manifest。
- slot registry 只在 session 级别维护执行状态，历史由 conversation.jsonl 承担，避免 slot 膨胀。
- 对于大规模 agent manifest，应避免同名频繁覆盖导致 diagnostic 增多；建议保持 builtin 稳定、user/project 显式且少量。

[本节为一般性能建议，不直接分析特定代码片段]

## 故障排查指南

### 问题一：public agent 不可用
**可能原因：**
- agentId 不在 `TOP_LEVEL_AGENT_IDS`。
- effective snapshot 中没有 enabled 的 profile。
- user/project manifest 虽然同名但没有启用或被标记为 invalid。
- UI 显示的 agent 与 effective manifest 不同步。

**诊断步骤：**
1. 确认 selected agent 是否在 `general`、`debugger`、`analyzer`、`optimizer` 中。
2. 检查 `AgentManifestService.getEffectiveProfiles` 返回值是否有对应 enabled 条目。
3. 检查 user/project manifest 的 `enabled` 字段和 parsed validity。
4. 检查 settings UI 是否把新 manifest 保存为 effective definition。

**章节来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [effectiveAgentSnapshot.ts:6-21](file://src/main/settings/agent-manifests/effectiveAgentSnapshot.ts#L6-L21)
- [AgentManifestService.ts:300-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L474)

### 问题二：model route 不匹配
**可能原因：**
- Settings 中没有为该 agent id 设置 `providerId` / `modelId`。
- credential refresh 没有触发 `applyLlmConfig`。
- UI 显示旧 compiledRoute，setting 变更后未刷新。

**诊断步骤：**
1. 查看 effective snapshot 中 `compiledRoute.providerId`、`modelId` 是否为空。
2. 检查 `AgentSlotRegistry.applyLlmConfig` 是否正确映射。
3. 调用 `AgentOrchestrator.applyLlmConfig` 或等效刷新路径。
4. 检查 LLM provider 是否已连接并拥有可用模型。

**章节来源**
- [AgentManifestService.ts:219-365](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L365)
- [AgentSlotRegistry.ts:121-148](file://src/main/agent-runtime/orchestration/AgentSlotRegistry.ts#L121-L148)
- [AgentOrchestrator.ts:64-90](file://src/main/agent-runtime/orchestration/AgentOrchestrator.ts#L64-L90)

### 问题三：skill method 未绑定
**可能原因：**
- manifest 声明了 skill，但 runtime 未注册对应 skill method。
- 所需 tool 没有被 RuntimeToolAssembly 或 ToolExecutorFactory 暴露。
- tool token 被 policy 拒绝。

**诊断步骤：**
1. 对照 manifest 的 `skills` / `tools` 字段，确认运行时确有需要的方法。
2. 检查 `RuntimeToolAssembly` 是否装配了对应工具。
3. 检查 tool policy 是否把对应 token 视为合法。
4. 通过 unit test 确认 skill/tool 绑定。

**章节来源**
- [debugger.agent.md:20-49](file://resources/agent-runtime/agents/debugger.agent.md#L20-L49)
- [analyzer.agent.md:20-48](file://resources/agent-runtime/agents/analyzer.agent.md#L20-L48)
- [optimizer.agent.md:20-48](file://resources/agent-runtime/agents/optimizer.agent.md#L20-L48)
- [agentRuntimeRoot.ts:44-79](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L79)

### 问题四：project-level agent 被 user/builtin 覆盖
**期望语义：**
- 同名 agent 中，更高层覆盖低层。
- project 层只能 narrowing access ceiling，不能 widen。
- project manifest 需要 trusted。

**诊断步骤：**
1. 确认同名 agentId 是否在多个 layer 出现。
2. 检查 effective snapshot 的 provenance 是否指向预期的 source。
3. 检查 coverage of accessCeiling 的诊断，确认是被 narrowing 而非意外 widening。
4. 确认 project trust 已打开，否则 project manifest 只产生 warning。

**章节来源**
- [AgentManifestService.ts:338-422](file://src/main/settings/agent-manifests/AgentManifestService.ts#L338-L422)
- [AgentManifestService.ts:219-264](file://src/main/settings/agent-manifests/AgentManifestService.ts#L219-L264)

### 重要原则：agent manifest 是行为契约，不是可执行权限开关
- manifest 声明 agent 的行为能力和意图，但不独立授予执行权限。
- 实际权限由 access ceiling、project trust、approved execution、MCP policy、tool policy、session scope 共同决定。
- 仅改变 manifest 不会自动允许危险工具、任意 MCP server、或未授权的 write 操作。

**章节来源**
- [AgentManifestService.ts:300-474](file://src/main/settings/agent-manifests/AgentManifestService.ts#L300-L474)
- [agentRuntimeRoot.ts:44-90](file://src/main/agent-runtime/orchestration/agentRuntimeRoot.ts#L44-L90)

## 结论
Agent 系统的核心并不是一份单例可执行程序，而是一组契约和运行时组装层：

- manifest 定义行为契约。
- Settings 决定模型路由。
- AgentManifestService 负责三层加载与覆盖。
- agentRuntimeRoot 组装 orchestrator、slots、tools、credentials 和 subagent。
- AgentOrchestrator 对外暴露编排接口，内部依赖 slot 和 turn pipeline。
- Debugger/Analyzer/Optimizer 是公开调查入口，General 是批准的计划执行者。
- 新增公共入口需要同时更新类型、constants、UI、IPC 和测试，仅改 manifest 不足以成为 UI 入口。

[本节为总结性内容，不直接分析具体代码行]

## 附录：扩展指南

### 新增公共入口的最小清单
1. **确定是否需要新的 public agent id**  
   只有 `general`、`debugger`、`analyzer`、`optimizer` 是当前顶层入口。如果需要新入口，则修改：
   - `shared/types/agent.ts`：加入新 type union 和 top-level list。
   - `shared/constants/agents.ts`：加入 display name、description、icon、accent 和 mode。
2. **编写或复制 manifest**  
   新建 `.agent.md`，确保 id、name、tools、skills、intent、handoffs 一致。
3. **更新 public agent registry 或 settings check script**  
   检查脚本与类型契约必须认可新 agent；否则 manifest 可解析，但 UI/settings 不识别。
4. **更新 settings UI**  
   如果没有新的 mode config，settings modal 仍只显示现有 entry。
5. **注册 IPC handler（如需要）**  
   若 new entry 需要额外 renderer→main 通道，必须在 `createRendererApi` 和相关 IPC handler 中加入。
6. **更新测试用例**  
   类型测试、manifest schema 测试、settings 一致性测试都需要覆盖新 entry。
7. **必要时注册 skill/method/tool**  
   如果 new entry 引入新能力，需要确认 runtime 确实暴露这些 skill/tool。

### 为什么“只改 manifest 不足以让 new entry 成为 UI 入口”
- UI 入口由 `TOP_LEVEL_AGENT_IDS` 和 `AGENT_MODES` 控制。
- `AgentOrchestrator` 和 `AgentSlotRegistry` 以 `AGENT_ROLES` 初始化默认 slot config。
- `createRendererApi` 只暴露已注册的 IPC 通道；新增业务通道必须同时改动 renderer 端 wrapper 和 main 端 handler。
- check 脚本和 snapshot 测试可以阻止不一致的 manifest 与 UI/类型定义之间走散。

**章节来源**
- [agent.ts:1-15](file://src/shared/types/agent.ts#L1-L15)
- [agents.ts:1-32](file://src/shared/constants/agents.ts#L1-L32)
- [createRendererApi.ts:49-95](file://src/shared/renderer-api/createRendererApi.ts#L49-L95)
- [createRendererApi.test.ts](file://src/shared/renderer-api/createRendererApi.test.ts)
- [settings/check-settings-agents.mjs](file://scripts/check-settings-agents.mjs)