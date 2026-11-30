# 范围化内存策略实现指南与安全说明

<cite>
**本文引用的文件**   
- [MemoryStore.ts](file://src/main/agent-runtime/memory/MemoryStore.ts)
- [memoryDirectoryLock.ts](file://src/main/agent-runtime/memory/memoryDirectoryLock.ts)
- [index.ts](file://src/main/agent-runtime/memory/index.ts)
- [RuntimeToolAssembly.ts](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts)
- [WorkbenchTools.ts](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts)
- [sessionTaskStore.ts](file://src/main/agent-runtime/tasks/sessionTaskStore.ts)
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [KnowledgeDurableStore.ts](file://src/main/knowledge/KnowledgeDurableStore.ts)
</cite>

## 目录

1. [目标与适用范围](#目标与适用范围)
2. [项目结构与关键角色](#项目结构与关键角色)
3. [核心组件：Scoped Memory、持久化与作用域](#核心组件scoped-memory持久化与作用域)
4. [架构总览](#架构总览)
5. [详细实现分析](#详细实现分析)
6. [与 Knowledge Store 的区别](#与-knowledge-store-的区别)
7. [Policy 控制与读取边界](#policy-控制与读取边界)
8. [Agent 与 Skill 的引用方式](#agent-与-skill-的引用方式)
9. [实用配置示例](#实用配置示例)
10. [失败路径与可解释错误](#失败路径与可解释错误)
11. [冻结执行、审计日志与生命周期分类](#冻结执行审计日志与生命周期分类)
12. [性能与规模限制](#性能与规模限制)
13. [常见问题排查](#常见问题排查)
14. [最佳实践总结](#最佳实践总结)

## 目标与适用范围

本文面向需要在 RDC Agent 中正确使用 **范围化内存**（Scoped Memory）的实现者、维护者与安全检查人员。重点覆盖：

- `src/main/agent-runtime/memory` 下的 `MemoryStore` 与 scoped memory store。
- `user` / `project` 作用域的含义和存储位置。
- policy 如何约束 memory 的读取、写入与删除。
- memory 如何通过 agent runtime 和 skill 引用。
- memory 与 knowledge store 的职责分离。
- 审计、冻结执行与生命周期记录如何帮助解释“为什么某个 memory key 不可用”。

本指南不主张把任意 memory tool 授予任意 agent；也不假设模型“记住了”就具备系统级访问权或工具权限。

## 项目结构与关键角色

scope 定义、resource priority 和 memory/knowledge 的产品约定位于产品设计文档中，而实际 I/O 和 scope 解析在 agent-runtime 主进程代码中实现。

```mermaid
graph TB
    A["Agent 声明<br/>agents/*.agent.md"] --> B["运行时工具装配<br/>RuntimeToolAssembly.ts"]
    B --> C["工作区工具集<br/>WorkbenchTools.ts"]
    C --> D["范围化记忆 API<br/>scopedMemoryStores.memoryStore()"]
    D --> E["MemoryStore<br/>按 user/project 解析目录"]
    E --> F["文件系统持久化<br/>.md + 原子替换"]
    E --> G["目录锁<br/>memoryDirectoryLock.ts"]
```

**图表来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [RuntimeToolAssembly.ts:30-120](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L30-L120)
- [WorkbenchTools.ts:90-350](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L90-L350)
- [MemoryStore.ts:300-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L300-L369)
- [memoryDirectoryLock.ts:1-36](file://src/main/agent-runtime/memory/memoryDirectoryLock.ts#L1-L36)

关键目录定位规则如下：

| 作用域 | 存储位置 | 设计意图 |
|---|---|---|
| `user` | 用户根目录 `~/.rdc-agent/memory` | 跨项目的用户级短期线索、经验摘要、全局反馈 |
| `project` | `<project-root>/.rdc-agent/memory` | 当前工程相关的诊断记录、会话上下文、调试线索 |
| knowledge | `~/.rdc-agent/knowledge` 或 `<project>/ .rdc-agent/knowledge` | 更稳定、经确认的实体知识库，不应等同于 session 临时记忆 |

产品规格明确：User 资源根为 `~/.rdc-agent`，Project 资源根为 `<project-root>/.rdc-agent`；`inputs`、`artifacts` 与 `memory` 被排除，以表明它们不是普通仓库输入。policy 只能收紧权限。

**章节来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)

## 核心组件：Scoped Memory、持久化与作用域

### ScopedMemoryStores 与两个作用域

`ScopedMemoryStores` 暴露单一工厂方法：

```mermaid
classDiagram
    class ScopedMemoryStores {
        +memoryStore(scope, projectRootPath?)
    }
    class MemoryStore {
        +getMemoryDir()
        +writeMemory(input)
        +deleteMemory(name)
        +getMemory(name)
        +listMemories()
        +searchMemories(query, limit)
        -resolveMemoryFilePath(slug)
        -readMemoryFile(slug)
        -writeMemoryUnsafe(input)
    }

    ScopedMemoryStores --> MemoryStore : "根据 scope 创建"
```

**图表来源**
- [MemoryStore.ts:300-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L300-L369)
- [MemoryStore.ts:1-159](file://src/main/agent-runtime/memory/MemoryStore.ts#L1-L159)

`scopedMemoryStores` 的核心逻辑是二选一：

1. 当 `scope === 'project'` 时，必须提供 `projectRootPath`，否则会抛错。
2. 它通过 `appPathService.getProjectRdcPaths(projectRootPath).memoryPath` 定位项目 memory 目录。
3. 当 `scope === 'user'` 时，使用用户级 `memoryPath`。

这表示作用域由调用方显式选择，而不是由 model 猜测。

### MemoryRecord 数据模型

`MemoryRecord` 是最小化的持久化实体，字段包括标识、名称、显示名、规范化名、描述、类型、正文、可选标签和创建更新时间。没有 token 预算、推理步骤、conversation id、model 参数或其他运行期元数据。

重要含义：

- `name` 是 slug 键，用于定位磁盘上的 `.md` 文件。
- `normalizedName` 用于友好匹配，但不改变文件的 path authority。
- `type` 仅允许 `user`、`feedback`、`project`、`reference` 之一。
- `content` 是 Markdown body。
- 没有权限标记：是否可见取决于 tool allowlist 与 policy，而非 record 自身的字段。

**章节来源**
- [MemoryStore.ts:7-30](file://src/main/agent-runtime/memory/MemoryStore.ts#L7-L30)
- [MemoryStore.ts:300-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L300-L369)

### 持久化机制

memory 是**文件系统驱动**的简单 Markdown 存储，不带数据库或全文索引服务。每个 memory 是一个文件：

- 文件名使用 slug 加 `.md` 扩展名。
- frontmatter 保存元数据，body 保存内容。
- 写入过程先写临时文件，再原子替换目标文件。
- 临时文件会在最终清理中被移除，即便替换失败也会尝试清理。
- 同一目录下并发写请求会通过 directory mutex 顺序化。
- 真正文件操作还受 directory lock 保护，防止不同进程或实例冲突。

```mermaid
flowchart TD
    Start["写入入口"] --> Validate["校验名称、描述与内容"]
    Validate --> CreateTemp["生成唯一临时文件名"]
    CreateTemp --> Serialize["序列化前记元数据与正文"]
    Serialize --> WriteTemp["以安全权限写入临时文件"]
    WriteTemp --> AtomicReplace["原子替换到目标 slug 文件"]
    AtomicReplace --> Cleanup["删除临时文件"]
    Cleanup --> Done(["返回 MemoryRecord"])

    WriteTemp --> TempError{"临时文件写入失败？"}
    TempError -->|是| HandleTemp["抛出错误并清理临时文件"]
```

**图表来源**
- [MemoryStore.ts:130-200](file://src/main/agent-runtime/memory/MemoryStore.ts#L130-L200)

**章节来源**
- [MemoryStore.ts:74-94](file://src/main/agent-runtime/memory/MemoryStore.ts#L74-L94)
- [MemoryStore.ts:130-200](file://src/main/agent-runtime/memory/MemoryStore.ts#L130-L200)
- [MemoryStore.ts:200-240](file://src/main/agent-runtime/memory/MemoryStore.ts#L200-L240)
- [memoryDirectoryLock.ts:1-36](file://src/main/agent-runtime/memory/memoryDirectoryLock.ts#L1-L36)

## 架构总览

以下序列图展示一个 memory 查询的生命周期：

```mermaid
sequenceDiagram
    participant A as "Agent/Skill"
    participant R as "RuntimeToolAssembly"
    participant W as "WorkbenchTools"
    participant S as "ScopedMemoryStores"
    participant M as "MemoryStore"
    participant F as "文件系统"

    A->>W: "调用 memory_search/memory_read"
    W->>S: "memoryStore(scope, projectRootPath)"
    S-->>W: "返回对应作用域的 MemoryStore"
    W->>M: "searchMemories/getMemory"
    M->>F: "读取 .md 文件"
    F-->>M: "frontmatter + body"
    M-->>W: "返回记录摘要或记录"
    W-->>A: "只读结果，不含自动注入"
```

**图表来源**
- [WorkbenchTools.ts:110-210](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L210)
- [MemoryStore.ts:230-280](file://src/main/agent-runtime/memory/MemoryStore.ts#L230-L280)

这个流程的关键约束是：memory 不会自动注入到 prompt；agent 必须通过显式 tool call 查找内容，并且该 tool 必须已获允许。

## 详细实现分析

### slugify、碰撞处理与路径安全

`slugify` 会规范化 Unicode、去除非法字符、压缩连字符并在超长时截断后附加哈希片段；如果归一化结果为空，则返回以 `mem-` 开头的短哈希 slug。这能减少因空格、标点或多语言命名导致的同名冲突，但语义重复仍可能发生，因此需要业务层控制命名。

`resolveSlugCollision` 在已有 slug 冲突时追加来源哈希或数字后缀，保证新 write 至少能落盘，同时避免覆盖他人已有的 display owner。

路径构造中：

- 拒绝 `/`、`\`、空字符串和路径遍历片段。
- 通过相对路径检查确保 slug 不会逃逸 memory 根目录。
- 如果检测到路径越界，会抛出 `MEMORY_PATH_ESCAPE`；slug 本身无效时抛出 `MEMORY_INVALID_SLUG`。

这意味着即使 policy 允许 read，恶意构造的 slug 也不能成为读取任意系统文件的路径。

**章节来源**
- [MemoryStore.ts:31-73](file://src/main/agent-runtime/memory/MemoryStore.ts#L31-L73)
- [MemoryStore.ts:74-94](file://src/main/agent-runtime/memory/MemoryStore.ts#L74-L94)
- [MemoryStore.ts:220-240](file://src/main/agent-runtime/memory/MemoryStore.ts#L220-L240)

### 读、写、列表与搜索

#### 写入

`writeMemory` 对同一 memory 目录串行化所有写操作，以避免随机临时文件、重入或并发写入破坏同一路径。核心校验是：

- `name` 非空。
- `description` 与 `content` 非空。
- type 在 accept list 中。
- 目标是基于 slug 的文件，且不允许路径逃逸。
- 写入是原子替换。

#### 读取

`getMemory` 支持三种匹配策略：

1. 直接通过 slug 查找。
2. 通过 displayName 或 normalizedName 回退扫描。
3. 对于 slug 与显示名不一致的情况，仍可能正确找回拥有者，而不覆盖文件名。

这是为了兼容历史 slug 或显示名变化，但不是让 agent 可以枚举全量 memory 正文。

#### 列表

`listMemories`：

- 最多列出 500 个文件。
- 跳过大于 512KB 的单条 memory。
- 使用有限并发加载记录。
- 最后按更新时间排序。

#### 搜索

`searchMemories` 使用前端过滤式匹配，不在 name、displayName、normalizedName、description、content、tags 上做结构化索引；匹配数量上限为 100。

这些限制是合理的短期记忆优化方向，但在大量 memory 时仍存在线性扫描成本。

```mermaid
flowchart TD
    Query["searchMemories(query, limit)"] --> List["listMemories()"]
    List --> ApplyFilter["对 name/displayName/normalizedName/description/content/tags 子串匹配"]
    ApplyFilter --> CapLimit["取最多 100 条"]
    CapLimit --> Return["返回有限搜索结果"]
```

**图表来源**
- [MemoryStore.ts:240-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L240-L369)

**章节来源**
- [MemoryStore.ts:160-240](file://src/main/agent-runtime/memory/MemoryStore.ts#L160-L240)
- [MemoryStore.ts:230-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L230-L369)

## 与 Knowledge Store 的区别

scoped memory 与 knowledge store 不应混为一谈：

| 维度 | Scoped Memory | Knowledge Store |
|---|---|---|
| 主要用途 | 当前 session/workspace/project 相关、短期、可快速查写的上下文摘要、诊断线索 | 长期稳定知识、案例章节、经过审查的实体或规范 |
| 作用域 | user / project | 通常也区分 user 与 project |
| 数据形态 | 单个 Markdown 文件 | 多 lane、以 Markdown 为主的卡片、候选、主题、评审等持久状态 |
| 写入门槛 | 需要显式 approved/confirmed 标志和用户意图或交互审批 | 需要显式人类确认；导入后走 staging/Draft/Review/Candidate 流程 |
| 注入策略 | 从不自动注入到 prompt，需 tool call 主动查询 | 不自动生成或不自动注入 prompt，读取依赖版本 hash |
| 会话边界 | memory 目录可按 project/user 组织，但无内置会话级隔离对象 | 会话内 durable state 可通过 session-scoped store 管理 |
| 典型误用 | 当作 long-term knowledge 或 secret vault | 当成每次会话都变动的临时 buffer |

knowledge store 在实现上由 `KnowledgeDurableStore` 管理 session-scoped 状态；它与 memory store 并非同一个组件。memory 应更接近运行态线索，knowledge 更像稳定经验库。

```mermaid
graph TB
    subgraph "运行时短期记忆"
        M1["user memory<br/>~/.rdc-agent/memory"]
        M2["project memory<br/>project/.rdc-agent/memory"]
    end

    subgraph "稳定知识"
        K1["user knowledge<br/>~/.rdc-agent/knowledge"]
        K2["project knowledge<br/>project/.rdc-agent/knowledge"]
        KS["KnowledgeDurableStore<br/>会话内候选/评审状态"]
    end

    Agent["Agent/Skill"] --> M1
    Agent --> M2
    Agent --> KS
```

**图表来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [KnowledgeDurableStore.ts:41-120](file://src/main/knowledge/KnowledgeDurableStore.ts#L41-L120)

**章节来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [KnowledgeDurableStore.ts:41-120](file://src/main/knowledge/KnowledgeDurableStore.ts#L41-L120)

## Policy 控制与读取边界

policy 不是 memory 内部的 ACL 标签系统，而是决定 **agent、skill 和 tool 是否能被调用**。memory store 本身不判断“这条 record 只对 project 可见”，它是靠外部工具组合和 tool allowlist 来限制读写范围。

关键原则：

- 若 agent 没有被授予 `memory_search`/`memory_read`/`memory_write`/`memory_delete`，它就看不到任何 memory。
- 若 skill 的 `allowed-tools` 包含 memory tools，也仅是允许调用相应 method；不能借此扩展到任意 system/shell/read/edit/git 等工具。
- skill 的资源能力只能收窄有效 profile 工具集合，不能放宽。
- `skill_read` 是只读方法，不影响冻结后的工具集。
- 即使 memory file 存在于磁盘上，没有对应 tool 权限的 agent 仍然无法读取。
- 不能因为 memory 已经持久化，就假定模型获得了系统级文件系统访问权。

product spec 明确指出：policy 只能收紧；放宽、无效或不可比较的配置采用 fail-closed。

```mermaid
flowchart TD
    Request["Agent 希望读取某项 memory"] --> CheckTool{"是否授予 memory tool 权限？"}
    CheckTool -->|否| Deny["拒绝调用：不可见"]
    CheckTool -->|是| ResolveScope{"传入 scope 是 user 还是 project？"}
    ResolveScope -->|project 且无 projectRoot| Error["返回缺少 active project 的错误"]
    ResolveScope -->|user| ReadUser["读取 ~/.rdc-agent/memory"]
    ResolveScope -->|project| ReadProject["读取 project/.rdc-agent/memory"]
    ReadUser --> Result["返回零条或多条记录"]
    ReadProject --> Result
```

**图表来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [WorkbenchTools.ts:110-180](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L180)
- [MemoryStore.ts:340-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L340-L369)

## Agent 与 Skill 的引用方式

Agent 的默认 tool 清单出现在 `resources/agent-runtime/agents` 下的 agent manifest 文件中；workbench tools 则由 orchestration 层组装并注入到运行时工具集中。`RuntimeToolAssembly` 持有 `ScopedMemoryStores`，并把 workbench memory tools 提供给具体任务。

workbench memory tools 对外暴露的能力为：

| Tool | 行为 | 权限属性 | 审批要求 |
|---|---|---|---|
| `memory_search` | 在指定 scope 下搜索 | 只读 | 不需要 |
| `memory_read` | 按 exact name 读取一个 scope 内的 memory | 只读 | 不需要 |
| `memory_write` | 写一条 memory | 变更 | 需要 `approved` |
| `memory_delete` | 删除一个 memory | 危险变更 | 需要 `confirmed` |

所有 memory tool 都由 `ScopedMemoryStores.memoryStore(scope, projectRootPath)` 取得对应作用域的 store。`createMemoryWriteTool` 还会验证 `type` 只在白名单中。

此外，存在一个 `remember` skill，其 `allowed-tools` 只开放 memory search、read、write，从而把“记住事实”的操作约束在一个受限范围内。

```mermaid
sequenceDiagram
    participant A as "debugger/analyzer agent"
    participant T as "Workbench Tools"
    participant P as "Policy 与 allowlist"
    participant S as "ScopedMemoryStores"

    A->>P: "请求调用 memory tool"
    P-->>T: "如果未授权，拦截"
    T->>S: "根据 args.scope 构造 MemoryStore"
    S-->>T: "返回 user 或 project 存储"
    T-->>A: "返回有限结果或直接错误"
```

**图表来源**
- [WorkbenchTools.ts:110-350](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L350)
- [RuntimeToolAssembly.ts:30-120](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L30-L120)
- [resources/agent-runtime/agents/debugger.agent.md](file://resources/agent-runtime/agents/debugger.agent.md)
- [resources/agent-runtime/agents/analyzer.agent.md](file://resources/agent-runtime/agents/analyzer.agent.md)

**章节来源**
- [RuntimeToolAssembly.ts:30-120](file://src/main/agent-runtime/orchestration/RuntimeToolAssembly.ts#L30-L120)
- [WorkbenchTools.ts:110-350](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L350)
- [resources/agent-runtime/skills/remember/SKILL.md](file://resources/agent-runtime/skills/remember/SKILL.md)
- [resources/agent-runtime/agents/debugger.agent.md](file://resources/agent-runtime/agents/debugger.agent.md)
- [resources/agent-runtime/agents/analyzer.agent.md](file://resources/agent-runtime/agents/analyzer.agent.md)

## 实用配置示例

### 示例一：限定 debugger session 的 memory 仅读取当前 project

目标：

- debugger 可以搜索和读取当前项目相关的诊断记录。
- 不能自动获得 user-level memory。
- 不能凭 memory 内容获取 shell、edit、git 等系统权限。

做法要点：

1. debugger agent 的 tool allowlist 中包含 `memory`，但仅限其封装后的 read/search 工具，不包含 `memory_write`，除非确实需要用户明确批准。
2. 调用 memory tool 时使用 `scope: 'project'`，并由 orchestrator 传入当前 `projectRootPath`。
3. 不要将绝对路径、完整 capture 字节流或密钥放入 memory 正文。
4. 如需保留问题线索，使用精简描述、时间、方法名、capture ID 或 resource id。
5. 定期清理过期 diagnostic records，不要把整个 conversation dump 作为 memory。

由于 `memory_store` 对 project scope 要求 `projectRootPath`，若环境未激活 project，调用应得到明确错误，而不是静默返回空结果。

### 示例二：限制 analyzer 的 memory 访问范围

analyzer 通常分析渲染或性能问题，适合：

- 读取 project memory 中与特定 renderer、resource 或 pass 有关的分析结论。
- 避免跨项目读取 user-level memory。
- 不对 memory 中的原始二进制捕获做 base64 转储。
- 对 memory 输出标注是推断还是证据，并给出来源。

如果 analyzer 的技能定义使用了额外的 memory tool，应该遵循 “只收窄、不放宽” 的规则，并且仅在用户明确要求回忆某项分析结论时才触发写入。

### 示例三：禁止将敏感内容写入 memory

以下内容不应进入 memory：

| 类别 | 原因 |
|---|---|
| API key、secret、token | memory 是持久文本，可能被备份或同步到项目 workspace |
| 绝对文件路径 | 可能暴露内部主机布局 |
| 原始 capture、图像 data、binary blob | 易超出文件大小限制、体积过大且不可审 |
| 未经校验的用户输入原文 | 可能与提示词拼接后泄露后续上下文 |
| 其他 agent 的认证凭据 | 凭证不应跨 agent 复用 |

替代写法是使用简短、可检索、去敏感的摘要，例如：“某 renderDoc capture 中缺少某一 draw call marker”，并把关联信息放在受控的工作空间产物中，再由 memory 仅引用其 ID 或文件名。

**章节来源**
- [WorkbenchTools.ts:190-260](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L190-L260)
- [MemoryStore.ts:240-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L240-L369)
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)

## 失败路径与可解释错误

当 policy 或 scope 阻止 access 时，agent 必须收到清晰的结果，而不能只是静默忽略。以下是主要失败分支：

| 场景 | 当前行为 | 建议解读 |
|---|---|---|
| 授予了 `memory_read` 但 name 不存在 | 返回“未找到某 memory”的只读结果 | 正常情况；不应推断为空即代表被 deny |
| 授予了 `memory_search` 但没有匹配项 | 返回计数为 0 | 应提示 policy 或 skill 可能需要调整 |
| `scope='project'` 但无 `projectRootPath` | 构造函数抛错 | 应向 caller 报告缺少 active project |
| slug 非法或路径逃逸 | 抛出 `MEMORY_INVALID_SLUG` 或 `MEMORY_PATH_ESCAPE` | 属于输入校验失败，不应继续落盘 |
| 文件不存在或大小超限 | 跳过或忽略该文件 | 应在上层日志中提示 truncated 或 oversized |
| memory 未被持久化 | `getMemory` 返回 null，或 search 无结果 | 应回溯 writer 是否正确、是否被 approval 阻止 |
| policy 拒绝了 memory tool | 工具调用不被允许或返回错误 | 应说明 denied tool 及 reason，而不是隐藏调用痕迹 |

这里有一个需要注意的实现细节：某些内存目录访问失败的分支会记录警告并返回空值，但路径或 slug 安全问题会抛出异常。实现者应避免把“找不到记忆”和“被策略拒绝”合并成同一个模糊状态码。

**章节来源**
- [MemoryStore.ts:200-240](file://src/main/agent-runtime/memory/MemoryStore.ts#L200-L240)
- [MemoryStore.ts:280-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L280-L369)
- [WorkbenchTools.ts:210-260](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L210-L260)
- [WorkbenchTools.ts:110-180](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L180)

## 冻结执行、审计日志与生命周期分类

虽然 memory store 本身不负责完整的 audit trail，但 product spec 定义了 hook lifecycle 事件，其中包括 `permission.denied`。配合 freeze execution、audit log 和 lifecycle ledger，回答 “为什么某个 memory key 不可用” 应参考以下链路：

1. **tool allowlist**：检查该 agent 是否被授予 memory tool。
2. **frozen tool set**：技能交集与 profile 冻结后是否包含该 memory tool。
3. **scope**：调用是否传入了正确的 user/project 作用域。
4. **input validation**：slug、path、approval flag、confirmed flag 是否有效。
5. **policy decision**：是否有 policy 配置收缩了 memory 能力。
6. **hook event**：权限拒绝应产生 `permission.denied` 相关生命周期事件，便于审计和诊断。

```mermaid
stateDiagram-v2
    [*] --> 等待调用
    等待调用 --> 权限检查 : "memory tool 被调用"
    权限检查 --> 可用 : "allowlist 与 frozen set 允许"
    权限检查 --> 已拒绝 : "policy 或 tool allowlist 拒绝"
    可用 --> 参数校验 : "解析 scope/name/approval"
    参数校验 --> 执行成功 : "通过"
    参数校验 --> 已拒绝 : "缺少 projectRootPath/未批准"
    执行成功 --> [*]
    已拒绝 --> [*]
```

**图表来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [WorkbenchTools.ts:190-350](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L190-L350)

**章节来源**
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)

## 性能与规模限制

MemoryStore 不是搜索引擎。它在以下方面有明确限制：

| 指标 | 当前行为 |
|---|---|
| 最大文件条目 | `listMemories` 只处理前 500 个 |
| 单文件最大内容 | 超过 512KB 的文件会被跳过 |
| 并发 worker | 列举时最多 8 个 worker |
| 搜索上限 | 返回不超过 100 条 |
| 文件权限 | 写入时设置 0o600 |
| 持久化 | 原子替换，带临时文件和重试逻辑 |

这意味着：

- memory 不适合充当大规模日志或 capture payload 数据库。
- memory 更适合“小而明确的上下文单元”，如一条问题推断、一次失败根因、一次用户确认过的规则。
- 如果 memory 数量接近 500，`listMemories` 会警告 truncation，search 也可能丢失部分结果。
- 大型 memory 文件会被跳过，但这不等于被 delete；需要运维侧清理。

优化建议：

- 保持每条 memory 简短、可读、可搜索。
- 优先把大对象放到 artifacts/capture 路径，在 memory 中只存引用。
- 定期重建或归档旧 memory，避免影响 plan 上下文大小。
- 不要在 memory 里复制 whole conversation transcript。

**章节来源**
- [MemoryStore.ts:14-25](file://src/main/agent-runtime/memory/MemoryStore.ts#L14-L25)
- [MemoryStore.ts:240-320](file://src/main/agent-runtime/memory/MemoryStore.ts#L240-L320)

## 常见问题排查

### 问题一：memory 未持久化

排查步骤：

1. 确认调用的是预期的 scope。
2. 如果是 `project` 且没有 `projectRootPath`，调用会抛出错误。
3. 检查 `memory_write` 的 `approved` 是否为 true。
4. 检查 `type` 是否在允许列表中。
5. 检查 `name` 是否通过 slug 校验且不包含路径分隔符。
6. 检查 memory 目录是否可写。
7. 检查是否存在同名 display owner 造成的 slug 变化。
8. 查看临时文件残留和系统日志中的 `MEMORY_` 开头警告。

**章节来源**
- [MemoryStore.ts:160-240](file://src/main/agent-runtime/memory/MemoryStore.ts#L160-L240)
- [WorkbenchTools.ts:190-260](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L190-L260)

### 问题二：scope 从 project 错误继承到 user

排查要点：

- 不要缓存旧的 `MemoryStore`。`ScopedMemoryStores` 每次都应通过当前 `scope` 和 `projectRootPath` 重新解析。
- 如果在 agent runtime 顶层构造 store 后复用到多个 project，可能造成跨工程泄漏。
- Workbench tools 的设计在每个 tool execute 中调用 `memoryStore(scope, context.projectRootPath)`，这比外部缓存更安全。

### 问题三：session memory 跨 conversation 泄漏

排查要点：

- memory 的默认 storage 是 user/project level，没有内置 sessionId 隔离。
- 如果需要 session 级隔离，应用层应该在 memory name 中加入 session id，并通过 policy 限制只允许本次 session 读取。
- 注意不要滥用会话 id；更推荐把高频会话状态留在 task/conversation store，只在 memory 中放稳定的推断或决策摘要。

### 问题四：memory 过多影响 plan 大小

排查要点：

- memory search 返回的文本会进入 tool result，然后参与上下文。
- 如果 query 太宽泛，单次计划可能携带过多 memory 片段。
- 应缩小 scope、缩短 description 和 content，并使用更精确的 name/tag。
- 必要时限制 memory search 的 limit，并让用户看到“已截断”的提示。

### 问题五：policy 拒绝访问却没有显式错误

排查要点：

- 检查 agent 是否被授予 memory tool。
- 检查 skill 是否错误地扩大了 allowed-tools。
- 检查 tool allowlist 是否启用了 fail-closed 策略。
- 查看 `permission.denied` 生命周期事件和相关审计记录。
- 如果 tool 被允许但 getMemory 返回 null，应明确“未找到”，而不是伪装成“已被拒绝”。

**章节来源**
- [WorkbenchTools.ts:110-260](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L260)
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)

## 最佳实践总结

1. **最小可用 memory**  
   只保留当前 investigation 需要的关键事实、推断、用户决策和诊断线索；不把完整对话、原始 capture、trace dump 写入 memory。

2. **明确区分事实与推断**  
   memory 可以是“模型认为可能的解释”，但应标明来源是证据、推断还是用户说明。knowledge 更适合存放已确认的稳定知识。

3. **严格区分作用域**  
   debugger/analyzer 等 agent 应优先使用 `project` scope；只有跨工程的通用习惯才考虑 `user` scope。

4. **只授予必要的 memory 能力**  
   不随意给所有 agent 开放 `memory_write`。只读需求用 `memory_search` 和 `memory_read` 即可；写/delete 需要用户意图、explicit approval 或 confirmation。

5. **不假设模型记住就等于有权访问**  
   memory 的存在不等于 system permission；必须通过 tool allowlist 与 policy 双重确认。

6. **保持可审计**  
   所有 memory 访问都应落在有意义的日志、audit log 或 lifecycle ledger 事件中，尤其 `permission.denied` 和 tool execution 结果。

7. **定期清理过期记忆**  
   使用 tag、name 或外层整理逻辑清理旧 diagnostics、已完成 pass 的 temporary memory，避免影响 plan 大小和 search 准确率。

8. **避免敏感数据入库**  
   不写密钥、绝对路径、完整 capture 内容和未经脱敏的用户输入。

9. **失败要可解释**  
   policy 拒绝时应返回错误或降级提示；找不到 memory 应明确返回未命中；路径或 slug 异常应抛出结构化的内存访问错误。

10. **把 memory 视为辅助输入，不是权威事实源**  
    memory 注入的位置应当辅助 agent reasoning，而不是被当作不受审计的全局真值来源。

**章节来源**
- [MemoryStore.ts:1-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L1-L369)
- [WorkbenchTools.ts:110-350](file://src/main/agent-runtime/orchestration/WorkbenchTools.ts#L110-L350)
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [KnowledgeDurableStore.ts:41-120](file://src/main/knowledge/KnowledgeDurableStore.ts#L41-L120)