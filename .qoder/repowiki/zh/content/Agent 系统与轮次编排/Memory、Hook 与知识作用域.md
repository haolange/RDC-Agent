# 记忆、Hook 与知识作用域

<cite>
**本文引用的文件**   
- [Scoped Runtime Resources（产品规格）](file://docs/product/scoped-runtime-resources.md)
- [架构总览](file://docs/architecture/overview.md)
- [Agent 工作区规则](file://AGENTS.md)
- [MemoryStore 实现](file://src/main/agent-runtime/memory/MemoryStore.ts)
- [Memory Store 导出](file://src/main/agent-runtime/memory/index.ts)
- [Memory IPC 处理器](file://src/main/ipc/memoryHandlers.ts)
- [Hook Engine 实现](file://src/main/hooks/HookEngine.ts)
- [运行时 Hook 分发](file://src/main/hooks/runtimeHookDispatch.ts)
- [Hook 事件类型契约](file://src/shared/types/rdcRuntime.ts)
- [会话生命周期触发点](file://src/main/rdc/sessionLifecycle.ts)
- [Agent Turn Runner 触发点](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts)
- [Tool Executor Factory 触发点](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts)
- [上下文窗口触发点](file://src/main/agent-runtime/context/ExecutionContextWindow.ts)
- [计划审批事务注释](file://src/main/agent-runtime/interactions/PlanApprovalTransaction.ts)
- [PromptPlanBuilder 系统提示构建](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖与作用域分析](#依赖与作用域分析)
7. [性能特性](#性能特性)
8. [故障排查](#故障排查)
9. [结论](#结论)
10. [扩展指南](#扩展指南)

## 引言
本文围绕三个相互关联的运行期能力整理一份面向开发与运维的说明：

1. **内存记忆存储**：`memory store` 以 Markdown frontmatter + 正文形式保存 per-session、per-project 和 scoped runtime resource/memory 三类记忆，不提供自动索引或全量注入。
2. **Hook 生命周期**：仓库仍保留 Hook Engine 以及 `session.before-start/end`、`turn.before-start/end`、`tool.before-call/after-call`、`context.before-compact/after-compact`、`agent.before-handoff/after-handoff`、`permission.denied` 等 Canonical HookEvent；但 `resources/agent-runtime/hooks/` 下的 `artifact-integrity`、`mission-plan-handoff-check`、`rdc-shell-audit`、`report-contract` 及其对应的 `.hook.yml` 已被删除，Hook 不再作为运行时装配的一部分。
3. **知识库作用域**：Knowledge System 是 markdown-first、具备六车道组织能力的检索系统；memory 偏向 agent/session 状态，两者都必须受 scope isolation 约束。

需要特别注意：**“memory”不是浏览器或 Node.js 进程内存，也不是 LLM 推理缓存。** 它是带作用域的前端可见持久化笔记，所有写入必须经过主进程 IPC 和安全确认。真正的运行时资源隔离信息来自 scoped runtime resource 规范及 IPC 层安全边界。

## 项目结构
本项目由 main、preload、renderer、shared 四层构成：main 承担 Electron shell、IPC、agent 运行时、会话、知识系统与安全执行边界；preload 暴露受控窗口 API；renderer 呈现 UI；shared 提供跨层类型和资源作用域模型。

```mermaid
graph TB
    Renderer["渲染进程 UI"] --> Preload["预加载 Bridge"]
    Preload --> Ipc["主进程 IPC 处理器"]
    Ipc --> MemoryApi["Memory IPC<br/>session/turn/tool 等调用入口"]
    Ipc --> KnowledgeIpc["Knowledge IPC<br/>六车道知识中心"]
    Ipc --> HookDispatch["runRuntimeHooks / dispatchRuntimeHooks"]
    HookDispatch --> HookEngine["HookEngine<br/>builtin / user / project"]
    MemoryApi --> ScopedStores["scopedMemoryStores"]
    ScopedStores --> MemoryStore["MemoryStore<br/>用户/项目 memory 目录"]
```

**图示来源**
- [架构总览:7-20](file://docs/architecture/overview.md#L7-L20)
- [Memory IPC 处理器:18-122](file://src/main/ipc/memoryHandlers.ts#L18-L122)
- [Hook Engine 实现:1-40](file://src/main/hooks/HookEngine.ts#L1-L40)
- [运行时 Hook 分发:1-16](file://src/main/hooks/runtimeHookDispatch.ts#L1-L16)

**Section sources**
- [架构总览:1-39](file://docs/architecture/overview.md#L1-L39)
- [Scoped Runtime Resources（产品规格）:1-60](file://docs/product/scoped-runtime-resources.md#L1-L60)

## 核心组件
本节从职责角度区分三类 memory 语义，并说明 persistence、retention 与 cleanup 现状。

### 三类 memory 的作用域差异
| 作用域 | 根路径 | 典型用途 | 读写边界 | 隔离保证 |
|---|---|---|---|---|
| Per-session | 当前会话的运行时资源目录 | 单次调查临时备注、会话级偏好、可回收观察结果 | write 需一次性 approval token；read/list/search/delete 走主进程 IPC | 随会话结束清理；不属于全局用户记忆 |
| Per-project | 项目 `.rdc-agent/memory` | 项目级调查惯例、技能注释、与目标 capture 相关的重复性备忘 | 同样经过 IPC + 一次性使用令牌审批 | 与不同 project root 下的 `project.yaml` 物理隔离 |
| Scoped runtime resource / user-level memory | 用户 `~/.rdc-agent/memory` | 跨项目复用的提示模板、行为准则、诊断模式 | 写操作必须显式审批；只读列表/读取用于辅助判断 | 不受单个 project 覆盖关闭，但与 project memory 分离 |

仓库明确定义应用根 `~/.rdc-agent` 和项目根 `<project-root>/.rdc-agent` 两类资源目录。项目 `.gitignore` 排除 `inputs`、`artifacts`、`memory` 与运行时状态，因此默认不应把大量易变写入提交到代码仓库。

**Section sources**
- [Scoped Runtime Resources（产品规格）:3-46](file://docs/product/scoped-runtime-resources.md#L3-L46)
- [MemoryStore 实现:287-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L287-L369)
- [Memory IPC 处理器:18-56](file://src/main/ipc/memoryHandlers.ts#L18-L56)

### Persistence Policy
MemoryStore 采用显式的“前元数据 + Markdown 正文”格式，不是 JSON：

1. 写入时生成原子临时文件，再重命名为目标 `.md`。
2. 文件名 slug 必须不含路径分隔符、空字节、`.` 或 `..`；实际文件路径还会被校验是否位于当前 memoryDir 内。
3. `listMemories` 最多列出 500 个条目；超过则截断并输出警告。
4. 单条 memory 文件过大时会跳过记录而不是中断整个列表。
5. 不存在 schemaVersion 字段；损坏文件或未知字段会按失败处理，而非静默回退。

这符合仓库“持久化格式不带版本号，损坏即 fail-fast”的工程约束。

```mermaid
flowchart TD
    Start["开始 writeMemory"] --> Validate["检查 name/description/content"]
    Validate --> Dir["确保 memoryDir 存在"]
    Dir --> Slug["计算 slug 并与已有所有者合并"]
    Slug --> Atomic["写入临时文件并重命名为 .md"]
    Atomic --> Cleanup["清理临时文件"]
    Cleanup --> Done(["返回标准化 MemoryRecord"])
```

**图示来源**
- [MemoryStore 实现:201-231](file://src/main/agent-runtime/memory/MemoryStore.ts#L201-L231)

**Section sources**
- [MemoryStore 实现:99-231](file://src/main/agent-runtime/memory/MemoryStore.ts#L99-L231)
- [Agent 工作区规则:23-43](file://AGENTS.md#L23-L43)

### Retention Limit 与 Cleanup 策略
MemoryStore 没有内置 retention limit：

- 它不提供“最大数量”“最大总字节数”“存活时长”或过期删除。
- `searchMemories` 只是对 list 结果做名称、描述、内容和 tags 的低成本字符串匹配，不会重建全文索引。
- 列表上限为 500 项，但这是发现开销保护，不是统一清理策略。
- 删除需要显式调用，并通过一次性 approval token 批准。

因此，“memory 写入后丢失”通常不是因为保留策略误删，更可能是以下原因：

| 现象 | 高概率原因 | 定位方向 |
|---|---|---|
| 写完后重启消失 | 写入了预期之外的工作区或临时 path，未进入 `~/.rdc-agent/memory` 或项目 memory | persistence path、调用方传入的 projectRoot |
| 列表里看不到旧值 | 名字规范化冲突、slug 解析变化或超大文件被跳过 | normalizedName、slug collision、LIST_MAX_FILES |
| 用户 memory 找不到项目 memory | 作用域传错 | scope selector |
| 删除失败 | 路径越界校验抛出、文件已被外部删除 | AppError、ENOENT 分支 |

**Section sources**
- [MemoryStore 实现:233-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L233-L369)

## 架构总览
memory、hook 和 knowledge 三者的关系如下：

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant Ipc as "Memory IPC"
    participant Approval as "主进程一次性审批"
    participant Store as "MemoryStore"
    participant User as "最终用户"

    Client->>Ipc: "memory:list/get/search"
    Client->>Approval: "请求 memory.write/approvalToken"
    Approval->>User: "显示本地化确认弹窗"
    alt 用户同意
        User-->>Approval: "允许"
        Approval-->>Client: "approvalToken"
        Client->>Ipc: "memory:write(token,scope,projectRoot,...)"
        Ipc->>Store: "写用户或项目 memory"
        Store-->>Ipc: "标准化记录"
        Ipc-->>Client: "name"
    else 用户取消
        User-->>Approval: "拒绝"
        Approval-->>Client: "{ cancelled: true }"
    end
```

**图示来源**
- [Memory IPC 处理器:41-122](file://src/main/ipc/memoryHandlers.ts#L41-L122)
- [MemoryStore 实现:201-231](file://src/main/agent-runtime/memory/MemoryStore.ts#L201-L231)

所有 memory 写操作都经过主进程 IPC：render 或 agent skill 不能绕过 `ipcApprovalTokenService` 直接打开文件系统。这也是 memory 权限低于 knowledge 某些读取特权的合理前提——写入始终是高风险操作。

**Section sources**
- [Memory IPC 处理器:1-122](file://src/main/ipc/memoryHandlers.ts#L1-L122)

## 详细组件分析

### Memory Store
MemoryStore 是无索引的文件级存储。它将每条 memory 序列化为 YAML 风格 frontmatter 加上正文，并按 updatedAt 排序返回。

```mermaid
classDiagram
    class MemoryStore {
        -string memoryDir
        +getMemoryDir() string
        +writeMemory(input) Promise
        +deleteMemory(name) boolean
        +getMemory(name) Record
        +listMemories() Record[]
        +searchMemories(query,limit) Record[]
        -resolveMemoryFilePath(slug) string
        -readMemoryFile(slug) Record
        -writeMemoryUnsafe(input) Promise
    }

    class ScopedMemoryStores {
        +memoryStore(scope, projectRootPath) MemoryStore
    }

    ScopedMemoryStores --> MemoryStore : "按作用域实例化"
```

**图示来源**
- [MemoryStore 实现:104-141](file://src/main/agent-runtime/memory/MemoryStore.ts#L104-L141)
- [MemoryStore 实现:287-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L287-L369)

关键行为：

- **安全性**：slug 过滤掉 `/`、`\`、`\0`、`.`、`..`；绝对路径会被拒绝；已序列化内容用 mode `0o600` 写入，避免非本进程用户随意读取。
- **幂等性**：多次写入相同 source name 会复用已有 owner；normalizedName 用于处理大小写、空格和连字符碰撞；新增 slug 冲突会附加 hash 或小后缀。
- **并发写入**：同 memoryDir 使用目录队列锁，并在 `fs.realpath` 上防符号链接别名竞争。
- **读取容错**：ENOENT 返回 null，非路径安全错误会向上抛出。
- **列表与搜索**：列表按更新时间和 name 排序；搜索支持 1–100 条限制，且只做低效文本匹配。

#### 受限 Skill 访问规则
memory 不是任意 RDC CLI 工具。product spec 明确指出：

- renderer/preload 不能暴露任意工具执行。
- skills 的 `allowed-tools` 只能收窄 effective profile tool set，不能扩展。
- agent skill 不能自动获得 shell、secrets 或任意 RDC CLI 执行权。
- memory write/read/delete 必须经过 IPC 与主进程权限验证。
- hook 禁止 `shell: true`，信任指纹改变需要重新信任。

若一个 skill 只能访问 `memory_read` 而不能 `memory_write`，那么该 skill 不能发起写入；如果它还受到 `allowed-tools` 交集限制，那么即使它本身被声明可以读，也必须出现在最终冻结工具集中。

**Section sources**
- [MemoryStore 实现:141-231](file://src/main/agent-runtime/memory/MemoryStore.ts#L141-L231)
- [Scoped Runtime Resources（产品规格）:44-116](file://docs/product/scoped-runtime-resources.md#L44-L116)
- [架构总览:15-20](file://docs/architecture/overview.md#L15-L20)

### Hook Lifecycle
Hook engine 负责加载 `builtin < user < project` 作用域的 `.hook.yml`，计算 trust fingerprint，并对每个运行时事件逐个触发。当前 `resources/agent-runtime/hooks/` 已是空目录，`artifact-integrity`、`mission-plan-handoff-check`、`rdc-shell-audit`、`report-contract` 及其 YAML 描述都已移除，Hook 不再是运行时装配的默认组成部分；引擎仍可被业务层通过 `runRuntimeHooks` 或 `dispatchRuntimeHooks` 按需加载并触发。

#### 官方 Hook 事件
Canonical HookEvent 由共享契约定义：

- `session.before-start`
- `session.after-end`
- `turn.before-start`
- `turn.after-end`
- `tool.before-call`
- `tool.after-call`
- `tool.on-error`
- `context.before-compact`
- `context.after-compact`
- `agent.before-handoff`
- `agent.after-handoff`
- `permission.denied`

Hook 可以通过 matcher 限定 agentId 和 toolName。引擎加载后会过滤出启用的事件，然后逐一执行。

#### Agent Loop 与 PromptPlanBuilder
`PromptPlanBuilder` 负责构建 agent system prompt，包括 core contract、effective agent profile、scoped instructions、preloaded skills、skill catalog、effective tools、runtime facts、profile loop ceilings、approved execution offer 和 extraSegments。Hook 现在不通过 prompt plan 注入；system prompt 中的执行约束来自 `promptPlanBuilder.build` 产出的 `tool-capability`、`runtime-fact`、`profile-limits` 等稳定分段，而 hook 只通过运行期触发点进行拦截或审计。

由于 hook 已从默认 prompt 装配中移除，新的 action 不应假定“只要写了 `.hook.yml` 就会自动生成任务、注入 agent-loop 片段或授予 RDC CLI 执行权”。

#### Session Lifecycle 触发点
`createSessionWithHooks` 在创建会话前触发 `session.before-start`，payload 包含 `projectId` 和 `title`；若某个已启用 hook 返回不允许，则整体阻止新建会话。会话销毁阶段触发 `session.after-end`，携带 `sessionId` 和 payload，但不因 hook 失败回滚已提交的销毁步骤。

```mermaid
sequenceDiagram
    participant Caller as "业务触发点"
    participant Dispatch as "dispatchRuntimeHooks"
    participant Engine as "HookEngine.trigger"
    participant Proc as "受管子进程"

    Caller->>Dispatch: "event + context(payload, projectRoot...)"
    Dispatch->>Engine: "load + trigger"
    loop 匹配启用的 hook
        Engine->>Engine: "check enabled + matcher + trust"
        Engine->>Proc: "spawn(command,args,no-shell)"
        Proc-->>Engine: "stdout/stderr/exitCode"
        Engine-->>Caller: "result.allowed"
        alt block + not allowed
            Caller->>Caller: "拒绝后续动作"
        end
    end
```

**图示来源**
- [Hook Engine 实现:200-273](file://src/main/hooks/HookEngine.ts#L200-L273)
- [运行时 Hook 分发:1-16](file://src/main/hooks/runtimeHookDispatch.ts#L1-L16)
- [Hook 事件类型契约:26-49](file://src/shared/types/rdcRuntime.ts#L26-L49)
- [会话生命周期触发点:7-33](file://src/main/rdc/sessionLifecycle.ts#L7-L33)

#### Tool Execution 触发点
`ToolExecutorFactory` 在执行工具前后分别触发：

- `tool.before-call`：携带 `toolName`、`toolCallId` 与 `arguments`。若任一 hook 返回不允许，框架抛出 `HOOK_DENIED`，阻止该次工具调用。
- `tool.after-call`：携带 `toolName`、`toolCallId` 与 `isError`，用于观测成功或失败结果。

engine 内部优先检查 `hasMatchingHooks`；如果没有匹配的 hook，则快速返回 `{ allowed: true }`，避免不必要的进程 spawn。

#### Context Manager 与 Knowledge Scope
Context manager 和 `ExecutionContextWindow` 在 context compaction 期间触发 `context.before-compact` 和 `context.after-compact`。before-compact 传递 token 估算和压缩阈值；after-compact 报告实际应用的 checkpoint uri 和 sourceHash。这两个钩子适合用于在上下文窗口压缩或安装 checkpoint 时审计 knowledge 的引用变更，但不能借此扩大 tool、shell 或 knowledge 的可用范围。

knowledge scope isolation 要求 memory 不得作为 knowledge 索引的直接后备，也不能让一次 `memory_read` 变成一次全量 `knowledge_read`。memory 保存 agent/session state 快照，knowledge 提供 lane/space/version/scope 分页、contentHash 精读和 Candidate/Draft/Topic/Series 工作流。

#### Plan Handoff 触发点
计划在用户批准前强制检查 `agent.before-handoff`；如果被某个 block 策略 hook 拒绝，提交流程抛出 `HOOK_DENIED`。批准后的 `agent.after-handoff` 失败只会产生诊断消息，不会回滚已成功提交的 frozen plan、plan state、execution offer 或 session revision；这与“after-event 失败不回滚已完成交易”的一致设计保持一致。

#### Hook Payload 结构
HookContext 由触发方构造，包括：

| 字段 | 含义 | 示例值 |
|---|---|---|
| event | 固定 Canonical HookEvent | `session.before-start` |
| agentId | 当前 agent 标识 | `general`、`debugger` 等 |
| toolName | 工具名，常用于 tool.* hook | `read_file`、`memory_read` |
| sessionId | 当前会话 id | UUID 类字符串 |
| projectRoot | 活跃项目根 | 真实项目绝对路径 |
| payload | 可选的业务上下文对象 | `{ projectId, title }` 或工具参数摘要 |

session before-start 的 payload 会包含 projectId 和 title；tool.* hook 的 payload 会包含 toolName、toolCallId 与 arguments；handoff 的 payload 可能包含 toAgentId、prompt、label。这些字段由具体触发点决定，不在 HookContext 类型中静态枚举全部取值。

#### Hook 执行安全要点
- 不允许 `shell: true`。
- 子进程经由 processSupervisor 启动，标准输入传递 HookContext，输出限制最大 64 KiB。
- 默认超时 30 秒。
- 未信任的 user/project hook 会导致 allowed=false；block 策略下阻止后续匹配 hook，warn 策略下继续。
- 子进程无法通过普通 stdin 注入 payload 后接管父进程控制流。
- 信任凭证变更、PATH 解析到的可执行身份变化、definition 引用文件或 scope/provenance 变化都会导致 needsRetrust。
- builtin hook 默认信任；user/project hook 必须显式信任。

**Section sources**
- [Hook Engine 实现:1-40](file://src/main/hooks/HookEngine.ts#L1-L40)
- [Hook Engine 实现:200-457](file://src/main/hooks/HookEngine.ts#L200-L457)
- [运行时 Hook 分发:1-16](file://src/main/hooks/runtimeHookDispatch.ts#L1-L16)
- [Hook 事件类型契约:26-49](file://src/shared/types/rdcRuntime.ts#L26-L49)
- [会话生命周期触发点:1-33](file://src/main/rdc/sessionLifecycle.ts#L1-L33)
- [Agent Turn Runner 触发点:228-233](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L228-L233)
- [Agent Turn Runner 触发点:713-718](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L713-L718)
- [Tool Executor Factory 触发点:332-345](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L332-L345)
- [Tool Executor Factory 触发点:487-491](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L487-L491)
- [Tool Executor Factory 触发点:557-570](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L557-L570)
- [上下文窗口触发点:224-231](file://src/main/agent-runtime/context/ExecutionContextWindow.ts#L224-L231)
- [上下文窗口触发点:294-298](file://src/main/agent-runtime/context/ExecutionContextWindow.ts#L294-L298)
- [计划审批事务注释:62-65](file://src/main/agent-runtime/interactions/PlanApprovalTransaction.ts#L62-L65)
- [PromptPlanBuilder 系统提示构建:81-238](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L81-L238)

### Memory vs Knowledge
| 维度 | Memory Store | Knowledge System |
|---|---|---|
| 主要角色 | Agent/session 状态、临时与可复用 notes | 结构化、可检索、可评审的 markdown-first 知识库 |
| 持久位置 | `~/.rdc-agent/memory` 与项目 `.rdc-agent/memory` | `~/.rdc-agent/knowledge` 与项目 `.rdc-agent/knowledge` |
| 数据模型 | MemoryRecord：id/name/description/type/content/tags | Card/Topic/Series/Lane/Promote/Draft/Candidate |
| 索引方式 | 无全局索引；搜索是轻量字符串匹配 | 基于版本、时间、空间（lane/space）分页的索引 |
| 写入门槛 | write/delete 需要主进程原生确认 + 一次性 token | 导入/写入也需要人类确认，不会自动 Candidate |
| Agent 侧读取 | memory_read（由 IPC 与 allowance 控制） | knowledge_read 需要 contentHash 指定精确范围 |
| Scope 行为 | 用户与项目目录物理隔离 | user knowledge 与 project knowledge 也是两个独立区域 |

Product spec 强调：**memory 显式 search/read/write/delete，但没有自动抽取、整合或全量注入上下文；knowledge 才是查询-索引-编译-候选-阅读-主题-写入的完整系统，并以六 lane 模型组织内容。**

同时，memory 和 knowledge 都应受作用域隔离限制。renderer 通过 preload 读取 rdcRuntime，不应直接访问文件系统、Secret 或任意 shell。

**Section sources**
- [Scoped Runtime Resources（产品规格）:75-116](file://docs/product/scoped-runtime-resources.md#L75-L116)
- [架构总览:15-20](file://docs/architecture/overview.md#L15-L20)

## 依赖与作用域分析

```mermaid
graph LR
    ScopedResourceResolver["Scoped Resource Resolver"] --> HookFiles["Hook 候选"]
    TrustStore["Trust Store"] --> HookEngine["Hook Engine"]
    ProcessSupervisor["Process Supervisor"] --> HookChild["Hook 子进程"]
    RuntimeHookDispatch["runRuntimeHooks / dispatchRuntimeHooks"] --> Session["Session Lifecycle"]
    RuntimeHookDispatch --> Turn["Agent Turn"]
    RuntimeHookDispatch --> ToolExec["Tool Execution"]
    RuntimeHookDispatch --> ContextMgr["Context Manager Compaction"]
    RuntimeHookDispatch --> Handoff["Plan Handoff"]
    MemoryHandlers["Memory IPC"] --> ScopedStores["scopedMemoryStores"]
    ScopedStores --> MemoryStore["MemoryStore"]
```

**图示来源**
- [Hook Engine 实现:200-273](file://src/main/hooks/HookEngine.ts#L200-L273)
- [会话生命周期触发点:1-33](file://src/main/rdc/sessionLifecycle.ts#L1-L33)
- [Agent Turn Runner 触发点:228-233](file://src/main/agent-runtime/orchestration/AgentTurnRunner.ts#L228-L233)
- [Tool Executor Factory 触发点:332-345](file://src/main/agent-runtime/orchestration/ToolExecutorFactory.ts#L332-L345)
- [上下文窗口触发点:224-231](file://src/main/agent-runtime/context/ExecutionContextWindow.ts#L224-L231)
- [MemoryStore 实现:287-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L287-L369)

### Coupling 与 Cohesion
- MemoryStore 与 IPC 解耦：store 只管存储契约，IPC 管授权、scope 和参数。
- HookEngine 独立管理 load、trust、trigger；外部触发点通过 runtimeHookDispatch 注入 context。
- MemoryStore 使用 AppPathService 决定用户/project memory 目录，但不理解 session/turn/tool 的执行上下文。
- Hook execution 通过 processSupervisor 隔离 child 进程输出和超时，降低主线程阻塞风险，但不能替代权限校验。
- PromptPlanBuilder 不再依赖 hook injection；hook 与 agent prompt 现在是两条并行通道：prompt 描述有效能力和工作约束，hook 在运行时拦截或记录副作用。

### 潜在循环依赖
HookEngine 依赖 appPathService、processSupervisor、scopedResourceResolver 和 TrustStore；MemoryHandlers 依赖 ipcApprovalTokenService、appPathService 和 MemoryStore。二者互不直接 import，耦合点在主进程配置和初始化阶段，不是模块引用环。

**Section sources**
- [Hook Engine 实现:1-40](file://src/main/hooks/HookEngine.ts#L1-L40)
- [Memory IPC 处理器:1-20](file://src/main/ipc/memoryHandlers.ts#L1-L20)

## 性能特性

| 操作 | 时间复杂度 | 主要成本 | 注意点 |
|---|---:|---|---|
| `writeMemory` | 近似 O(F) 文件扫描一次 | 遍历 memoryDir 查找 owner | atomic rename + 临时文件 |
| `getMemory` | 近似 O(F) 最坏情况 | slug 命中后也可能 fallback 扫描 | 名称规范化造成多次比较 |
| `listMemories` | O(F log F) | 最多 500 条 md 文件，并行读取 | 超出 500 条会截断并发完成 |
| `searchMemories` | O(T)，T 为列表总字符 | 字符串 includes 比较 | 无倒排索引，不适合大型 memory 库 |
| hook trigger | 与匹配 hook 数量线性相关 | spawn、stdin、stdout/stderr、超时 | 默认 30s，单条输出限 64 KiB |

优化建议：

- 不要依赖 `searchMemories` 作为大规模检索后端。如果需要高性能检索，应使用 knowledge 索引或专门的索引服务。
- 控制 memory 文件大小：超过 LIST_MAX_FILE_BYTES 的记录会被跳过。
- 减少频繁 reload：hook files stamp 避免重复解析，但每次 trigger 仍会重新检查 trust 与 loaded 结果。
- 避免把大量大体积 memory 写进同一个 project 目录，否则列表操作会变慢。

[本节为通用性能讨论，不直接分析特定源码片段]

## 故障排查

### 常见问题及修复建议

| 问题 | 可能根因 | 优先检查 | 修复方向 |
|---|---|---|---|
| memory 写入后丢失 | persistence path 不对；写入的是 temp、workspace 或其他 memory dir；用户目录与 project 目录混用 | `scopedMemoryStores.memoryStore(scope, projectRoot)`、AppPathService memoryPath | 修正 scope selector 和 projectRoot；确认持久目录在 `~/.rdc-agent/memory` 或项目 `.rdc-agent/memory` |
| hook 阻塞 turn 或 session | hook 未信任、耗时过长、命令不可解析、matcher 过宽 | failurePolicy、timeoutMs、command、matcher、needsRetrust | 将 warn 改为 block 或相反；缩小 matcher；修复命令/PATH；重新信任或恢复 builtin |
| cross-project memory 泄漏 | project memory 未被正确隔离；多个 session 共享同一个 memoryStore 实例 | projectRoot、`.rdc-agent/memory` 归属 | 按 project root 重新构造 store；不要把全局 store 传给其他 project 的 task |
| knowledge 检索不到旧文档 | 旧知识未重建索引、contentHash 过期、space/lane/scope 过滤器过严 | `knowledge:index:rebuild`、scope 筛选、time window、version | 重建索引；确认 scope selector；使用正确的 contentHash 做后续章节读取 |
| 写入 memory 被拒绝 | approval token 无效、token 已消费、用户取消确认 | `MEMORY_APPROVAL_TOKEN_INVALID`、主进程确认对话框 | 先取得 approvalToken，再发送一次 use；检查 token action/scope/name/projectRoot 是否匹配 |
| 删除 memory 无效 | 文件不存在、slug 归一化后不匹配、路径越界 | ENOENT、`MEMORY_PATH_ESCAPE` | 用 getMemory 获取稳定 name；确认 slug 解析与 displayName 一致 |
| hook 子进程卡住 | 未读取 stdin 导致 stdin 积压；未退出导致 timeout；shell 解析失败 | stdout/stderr、exit code、reason | 让 hook 消费 stdin 或在有限时间内退出；避免 shell 语法，改用明确 args |
| hook 不触发 | matcher.agents 或 matcher.tools 不匹配 | Hook definition matcher | 放开 agentId/toolName 匹配；确认 event 名称完全一致 |
| hook 不再生成默认 audit 工件 | `artifact-integrity`、`mission-plan-handoff-check`、`rdc-shell-audit`、`report-contract` 已被删除 | `resources/agent-runtime/hooks` 目录是否为空 | 如需同类审计逻辑，只能在自定义 user/project hook 中实现，不能假设它由平台默认装配 |

### Hook 失败容忍与调试日志
HookEngine 的 `trigger` 对单个 hook 的异常有 try/catch：

- 失败 result 的 allowed 取决于 failurePolicy。
- untrusted 的 hook status 是 `untrusted`。
- 子进程超时 status 是 `timed-out`。
- spawn 失败、未确认终止、非零 exit code 分别形成不同 reason。
- test 方法也复用同样的容错逻辑。

调试时应关注：

1. Hook file 是否能在 builtin/user/project 优先级中被找到。
2. Hook definition 是否合法（id/event/command）。
3. Hook trust 状态是否 `needsRetrust`。
4. matcher 是否正确限定 agentId 与 toolName。
5. command 是否可由 resolveHookSpawn 解析，且 PATH 中存在可执行文件。
6. 子进程 stderr/stdout 是否截断在 64 KiB。
7. hook-trigger 上游是否把 `allowed === false` 当作阻断信号。
8. 本次调用是否发生在 `session.before-start`、`turn.before-start`、`tool.before-call` 等真正阻塞的位置，因为 `turn.after-end` 和 `context.after-compact` 属于收尾场景，失败通常不应再影响已完成 turn。

**Section sources**
- [Hook Engine 实现:200-457](file://src/main/hooks/HookEngine.ts#L200-L457)
- [MemoryStore 实现:233-369](file://src/main/agent-runtime/memory/MemoryStore.ts#L233-L369)

## 结论
- MemoryStore 是一个作用域清晰但索引简单的 Markdown-backed 持久存储器。它擅长保存少量 user/project/scoped runtime state，不适合当全文搜索或知识库使用。
- Knowledge System 才是为 markdown-first 六车道检索设计的信息系统，具备独立的索引、预览、草稿、候选和工作流。
- HookEngine 仍支持官方 canonical HookEvent，并被 session lifecycle、turn runner、tool execution、context compaction 和 plan handoff 调用；但 `resources/agent-runtime/hooks/` 中的示例 hook 已全部移除，Hook 不再默认嵌入运行时装配。
- PromptPlanBuilder 当前只产出 profile、tools、facts、limits、skills 和 approved execution offer 等 prompt segment，不在其中注入 hook。
- 安全扩展的关键原则是：只读可用，写必审批；只增收紧，不加宽；新 hook 与 skill 不会自动获得 shell、secrets 或任意 RDC CLI 执行权。

[本节总结不涉及具体源码行分析]

## 扩展指南

### 新增 Memory Policy
新增 policy 时必须评估：

1. **幂等性**：`writeMemory` 已经通过 slug + normalizedName 和现有 owner 判断尽量幂等；新增策略不应让同名不同展示名的记录互相覆盖。
2. **持久路径一致性**：policy 必须沿用 `scopedMemoryStores.memoryStore(scope, projectRoot)` 的路径，不能自行拼接 `~/.rdc-agent/memory` 以外的路径。
3. **磁盘边界**：目标必须是 memoryDir，不能允许 escape；若引入路径映射，必须重新校验 realpath 和相对位置。
4. **性能与限额**：如果新增 retention 策略，应考虑 F 文件扫描的 O(F log F) 成本，并为大目录设置渐进清理而不是同步批量删除。
5. **审计影响**：write/delete 已经通过主进程对话和 token 审计；新增 policy 应复用同一 approvalToken 通道，不能旁路。

### 新增或修改 Hook
虽然 `resources/agent-runtime/hooks/` 已清空，HookEngine 仍可按需加载 user 或 project scope 中的 `.hook.yml`。新增 hook 时应遵循：

1. **事件选择**：仅在真正安全的生命周期节点注册，避免在高频 tool 调用链路上做昂贵副作用。
2. **幂等性**：hook 可能多次触发（例如 error recovery、重试、handoff 前后），不应假定事件只在一次事务中发生。
3. **异常处理**：fail-closed 场景应使用 `failurePolicy: block`；观测性场景使用 `warn`；始终记录 stderr、exitCode 和 reason。
4. **权限最小化**：hook command 不能打开 shell；环境变量只能通过 env 显式映射；cwd 和 args 必须可控。
5. **信任审计**：任何 definition、script、parameter、realpath 或 executable identity 变化都应使 needsRetrust=true。
6. **失败容忍**：测试用例应覆盖 untrusted、timeout、spawn_failed、non-zero exit、malformed yaml 和 match 为空的情况。
7. **Hook 错误不影响无关 hook**：单个 hook 失败不应使整个 engine 崩溃，应由 trigger 收集结果并决定是否阻断。
8. **不要用 hook 替代 prompt**：agent-loop、tool-evidence、identity-collaboration 等 core contract 由 `PromptPlanBuilder` 作为 stable segments 注入；hook 适合审计、拦截和告警，不适合直接改写有效工具集。

### 新增 Agent Skill 或 Hook 的能力门禁
安全红线如下：

- 新增 skill 的 `allowed-tools` 只能收窄，绝不能扩展 effective profile tool set。
- 新增 skill 不能默认开启 `read_file`、`glob`、`grep`、shell、secrets、任意 RDC CLI action、`write_memory` 等高风险能力。
- `skill_read` 是只读方法，不得用它间接获取 execute 能力。
- hook 脚本和 agent skill 之间必须保持权限边界：hook 只能根据事件进行拦截或告警，不能通过 hook 结果直接授予 RDC CLI 执行权限。
- 如果新能力需要用户交互，应复用主进程确认和 approvalToken，而不是在 renderer 侧伪造允许。

### Memory Write/Read 参考工作流
以下以步骤说明，不包含具体代码内容：

1. 调用方确定 scope 与 projectRoot。
2. 如需写入，先请求 `memory:issueApprovalToken`。
3. 主进程弹出原生确认对话框；用户拒绝则返回 `cancelled`。
4. 用户同意后返回一次性 token。
5. 调用 `memory:write`，携带 scope、projectRoot、name、description、type、content 和 approvalToken。
6. 主进程消费 token，再用 `scopedMemoryStores` 取得对应 memoryDir 的 store。
7. store 写出前校验 slug 和目录 containment。
8. 完成后返回标准化 name；读取则返回包含 scope 的 record。

对于受限 skill：

- 如果 skill manifest 允许 `memory_read` 而不允许 `memory_write`，只能触发 read/list/search。
- 如果 effective profile 的工具允许列表经过 skill 交集进一步收窄，则未出现在最终交集中的方法一律不可用。
- 任何写操作都必须回到主进程 IPC 并重新验证 token 与作用域。

**Section sources**
- [Scoped Runtime Resources（产品规格）:44-116](file://docs/product/scoped-runtime-resources.md#L44-L116)
- [Memory IPC 处理器:41-122](file://src/main/ipc/memoryHandlers.ts#L41-L122)
- [MemoryStore 实现:201-231](file://src/main/agent-runtime/memory/MemoryStore.ts#L201-L231)
- [Hook Engine 实现:200-457](file://src/main/hooks/HookEngine.ts#L200-L457)
- [PromptPlanBuilder 系统提示构建:81-238](file://src/main/agent-runtime/prompt/PromptPlanBuilder.ts#L81-L238)