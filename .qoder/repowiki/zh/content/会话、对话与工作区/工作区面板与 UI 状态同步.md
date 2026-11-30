# 工作区面板与 UI 状态同步

<cite>
**本文引用的文件**   
- [layoutStore.ts](file://src/renderer/stores/layoutStore.ts)
- [projectStore.ts](file://src/renderer/stores/projectStore.ts)
- [sessionStore.ts](file://src/renderer/stores/sessionStore.ts)
- [terminalStore.ts](file://src/renderer/stores/terminalStore.ts)
- [settingsNavigationStore.ts](file://src/renderer/stores/settingsNavigationStore.ts)
- [conversationStore.ts](file://src/renderer/stores/conversationStore.ts)
- [contextUsageProjectionModel.ts](file://src/renderer/stores/contextUsageProjectionModel.ts)
- [sessionProjectionStore.ts](file://src/renderer/stores/sessionProjectionStore.ts)
- [captureStore.ts](file://src/renderer/stores/captureStore.ts)
- [workflowStore.ts](file://src/renderer/stores/workflowStore.ts)
- [composerModelDraftStore.ts](file://src/renderer/stores/composerModelDraftStore.ts)
- [composerSessionContextStore.ts](file://src/renderer/stores/composerSessionContextStore.ts)
- [session-projection.md](file://docs/contracts/session-projection.md)
- [captureSubscriptions.ts](file://src/renderer/app/bootstrap/captureSubscriptions.ts)
- [RightRail.tsx](file://src/renderer/features/right-rail/RightRail.tsx)
- [transcript/index.tsx](file://src/renderer/features/transcript/index.tsx)
</cite>

## 目录
1. [介绍](#介绍)
2. [项目结构定位](#项目结构定位)
3. [核心状态仓库职责](#核心状态仓库职责)
4. [架构总览](#架构总览)
5. [关键组件深度分析](#关键组件深度分析)
6. [会话上下文切换与共享 session](#会话上下文切换与共享-session)
7. [依赖关系分析](#依赖关系分析)
8. [渲染输入到界面更新的完整数据流](#渲染输入到界面更新的完整数据流)
9. [性能建议](#性能建议)
10. [故障排查指南](#故障排查指南)
11. [结论](#结论)

## 介绍
本文说明 RDC Agent 前端工作区的五个“布局/项目/会话/设置导航/终端”Zustand-like store，以及它们如何与 Transcript、Composer、右侧 Tasks/Artifacts/Outputs/Context/Capture 面板和工作进程一起构成 UI 状态同步系统。重点是：

- `layoutStore` 负责视觉布局；
- `projectStore` 负责项目与当前活跃会话选择；
- `sessionStore` 负责当前会话的上下文用量投影与准备阶段；
- `settingsNavigationStore` 负责 Settings 弹窗导航请求；
- `terminalStore` 负责运行时日志过滤、追加和刷新。

同时，本文从 IPC 事件出发，解释 conversation projection、trace projection 与 capture snapshot 如何在多 session 并行时只影响 active session，以及 General、Debugger、Analyzer、Optimizer 等 agent 如何在同一个会话上下文中切换，而不是复制一份私有历史。

## 项目结构定位
这些功能集中在以下区域：

- renderer stores：Zustand state 定义与副作用入口；
- features/transcript：会话消息与工作进程的转录展示；
- features/composer：用户输入、模型、技能、停止与发送流程；
- features/right-rail：按 project/session 目标切换的右栏；
- app bootstrap：IPC 订阅、IPC payload 校验、active session 门控。

```mermaid
graph TB
  A["主进程<br/>会话/工作流/工具执行"]
  B["IPC 通道<br/>conversation/trace/session/capture"]
  C["Zustand 层<br/>project/session/capture/conversation/workflow"]
  D["Transcript / WorkProcess"]
  E["Composer"]
  F["右侧面板<br/>Tasks / Artifacts / Outputs / Context / Capture"]

  A --> B
  B --> C
  C --> D
  C --> E
  C --> F
```

[此图为概念性架构图，不直接映射具体源码文件]

## 核心状态仓库职责

| 仓库 | 主要 state | 主要职责 | 与其他 store 的关系 |
|---|---|---|---|
| `layoutStore` | 左侧栏折叠/宽度、右侧面板折叠/宽度、终端高度 | 管理桌面布局，读取并持久化 AppSettings.layout | 被 shell 与窗口布局消费，不持有业务 state |
| `projectStore` | projects/sessions/currentProject/currentSessionId/rightRailTarget/projectInputs | 管理侧栏项目列表、活跃 session、右侧目标 | 提供当前上下文给 Transcript、RightRail、会话装载流程 |
| `sessionStore` | currentRun、上下文用量投影、对话准备阶段 | 聚合当前会话的运行态与 token/cost 使用信息 | 被 composer、Transcript 右侧面板与 session projection 更新 |
| `settingsNavigationStore` | agentRequest/sectionRequest 及序列号 | 以幂等 sequence 打开 Settings 某 section/agent | 是纯导航意图，无 IPC 直接写入 |
| `terminalStore` | 过滤器、日志 entries、是否加载 | 过滤 app/session/run 日志，支持流式追加与刷新 | 通过 Electron API 拉取 runtime log，不依赖其它 UI store |

### layoutStore
`layoutStore` 保存左右侧栏与终端栏的折叠状态、展开宽度与最小/最大边界，并把最新布局作为 `layout` 配置持久化到 settings。`hydrateFromSettings` 在应用启动时把已保存布局还原到内存。它不会监听 IPC 布局事件；布局变更主要由用户在 UI 上拖拽或折叠触发。

**章节来源**
- [layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)

### projectStore
`projectStore` 不是“所有运行中会话”的唯一权威；它是“侧栏显示 + renderer 活跃会话”。它保存：

- `projects`：侧栏项目行；
- `sessions`：侧栏会话行；
- `currentProject` / `currentSessionId`：当前选中项目与会话；
- `rightRailTarget`：右侧面板显示项目还是会话；
- `projectInputs`：当前项目的输入清单与变更防抖逻辑；
- `addProjectRequest`：触发侧栏“添加项目”对话框。

特别重要的一点：会话事实（Agent、模型、turnControls）不在这里整体拥有；`projectStore.currentSessionId` 只是一个活跃会话 id，实际会话记录来自独立的 `sessionRecordStore` 视图。项目输入变更时使用 `areProjectInputsEqual` 进行浅比对，避免重复渲染。

**章节来源**
- [projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [session-projection.md:12-37](file://docs/contracts/session-projection.md#L12-L37)

### sessionStore
`sessionStore` 聚焦“当前活跃会话的运行态上下文”，主要包括：

- `currentRun`：当前运行的摘要；
- `currentRunUsage` / `lastKnownUsage` / `usageStale`：token 与成本使用快照；
- `preparedTurnContext` / `conversationPreparationPhase` / `conversationTerminalTurnId`：当前轮次在 preparing/current/actual 阶段的投影；
- `setPreparedTurnContext`、`markConversationTurnTerminal`：与主进程的对话准备协议交互；
- `reset`：切换会话时清空项目会话选择、右侧目标、capture、conversation 与 workflow。

**章节来源**
- [sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)
- [contextUsageProjectionModel.ts:1-139](file://src/renderer/stores/contextUsageProjectionModel.ts#L1-L139)

### settingsNavigationStore
这是一个非常轻量的导航状态仓库：

- `openAgent`、`openSection` 以单调自增 `sequence` 生成一次性导航请求；
- `clearAgentRequest`、`clearSectionRequest` 要求调用者携带预期 sequence，从而防止重复打开或迟到响应再次弹框。

它不是 Settings 值的全局 store，而是一个“请求一次弹窗并确认已消费”的控制面。

**章节来源**
- [settingsNavigationStore.ts:1-35](file://src/renderer/stores/settingsNavigationStore.ts#L1-L35)

### terminalStore
`terminalStore` 是一个本地渲染器日志视图：

- 支持“当前会话/当前 run/应用/全部会话”范围过滤；
- 支持 namespace 与 severity 过滤；
- `appendEntry` 会先判断 scope 匹配，否则丢弃该日志；
- `refreshEntries` 向主进程申请日志快照，但合并时保留刷新期间新收到的条目，并跳过已被覆盖的最新上下文；
- 上下文变化时会清空已有 entries，避免旧会话日志混入新会话视图。

**章节来源**
- [terminalStore.ts:1-188](file://src/renderer/stores/terminalStore.ts#L1-L188)

## 架构总览
UI 状态同步的核心契约是“renderer 只投影 active session”，而主进程可以维持多个并行 session turn。IPC 推送在进入 UI store 之前必须经 `isActiveSessionEvent` 门控，否则走后台 session 的投影缓存。

```mermaid
flowchart TD
  Start["主进程事件<br/>conversation/stream/trace/session/capture"] --> Gate{"sessionId 是否等于当前活跃会话？"}
  Gate -->|"是"| Active["upsert 活跃会话<br/>conversation/session/capture/projection"]
  Gate -->|"否"| Background["写入后台会话缓存<br/>session projection map"]
  Active --> Store["Zustand store 与 selector"]
  Background --> Hydrate["激活该会话时再 hydrate"]
  Store --> UI["Transcript / Composer / 右侧面板 / Work Process"]
```

**图表来源**
- [session-projection.md:1-37](file://docs/contracts/session-projection.md#L1-L37)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)

**章节来源**
- [session-projection.md:1-37](file://docs/contracts/session-projection.md#L1-L37)

## 关键组件深度分析

### 左侧导航、项目与会话选择
左侧导航由 sidebar 模块驱动，但最终决定渲染的是：

- `projectStore.projects`：项目行；
- `projectStore.sessions`：每个项目下的会话行；
- `projectStore.currentProject` / `currentSessionId`：当前选中对象；
- `layoutStore.leftSidebarCollapsed`：控制左栏是否收起；
- `projectStore.rightRailTarget`：决定右侧是项目视角还是会话视角。

当 `currentSessionId` 存在且 `rightRailTarget === 'session'` 时，右侧面板显示 `SessionRightRail`；否则显示项目级 capture/import 面板。这保证了“选项目”和“选会话”产生不同的右栏投影。

**章节来源**
- [projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [RightRail.tsx:1-18](file://src/renderer/features/right-rail/RightRail.tsx#L1-L18)
- [layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)

### Transcript 与 Conversation Store
Transcript 并不直接维护一个大型树，而是消费 `useConversationStore` 的两个 selector：

- `selectConversationMessageCount`：决定滚动与空状态；
- `selectLatestMessageActivityAt`：用于自动滚到最新的辅助标识。

conversation store 维护：

- `allConversationMessages`：排序后的全量消息；
- `conversationMessages`：分支投影后的可见消息；
- `branchState`：用于分支/根可见性过滤；
- `monotonicStoppedTurnIds` / `monotonicStoppedRequestIds` / `revokedRequestIds`：处理单调停止与撤回。

`addConversationMessage`、`upsertConversationMessage`、`updateAssistantMessageByTurnId` 都会经过 `mergeConversationMessages` 与 `sortConversationMessages`，然后再做 branch projection。这意味着 UI 看到的顺序和位置由主进程生成的 message id/turnId/requestId 控制，而不是由 React key 漂移重建整条聊天。

**章节来源**
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [transcript/index.tsx:1-39](file://src/renderer/features/transcript/index.tsx#L1-L39)

### 右侧面板：Tasks/Artifacts/Outputs/Context/Capture
右侧面板的数据来源分为两条主线：

1. **Trace projection 与 rightPanel**  
   `workflowStore.tracePresentation` 包含 `rightPanel.tasks/artifacts/outputs/context`，并通过 `sameTracePresentation` 比较，仅在 right panel 内容确实变化时触发 re-render。

2. **Capture 资源**  
   `captureStore.captures` 与 `captureStore.contextSnapshot`、`openedCapture` 描述设备捕获和 context snapshot。capture 更新既写入 session projection（后台可恢复），也写入当前 capture store（active path）。

因此，右侧面板在不同 target 下会呈现：

| 面板 | 数据来源 |
|---|---|
| Tasks | `tracePresentation.rightPanel.tasks` |
| Artifacts | `tracePresentation.rightPanel.artifacts` |
| Outputs | `tracePresentation.rightPanel.outputs` |
| Context | `tracePresentation.rightPanel.context` |
| Capture | `captureStore` 与 `tracePresentation.rightPanel.context` |

**章节来源**
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)
- [captureStore.ts:1-46](file://src/renderer/stores/captureStore.ts#L1-L46)
- [session-projection.md:1-37](file://docs/contracts/session-projection.md#L1-L37)

### Composer：输入、模型与发送流程
Composer 的状态不只在一个 store 里，而是跨多个 store：

- `composerModelDraftStore`：无 session 时的项目级 model/agent draft；
- `composerSessionContextStore`：当前活跃 turn 的 ownership、最后一条发送文本、技能与附件草稿；
- `conversationStore`：乐观或 streaming 的消息；
- `sessionStore`：会话准备阶段、模型覆盖与 turn controls；
- `projectStore`：当前 project/session；
- `workflowStore`：工作进程暂停/运行状态对按钮 disabled 的影响。

关键规则：

- Composer draft 按 `{projectId}:{sessionId}` scope 隔离；
- Markdown 编辑器以 scope key 为 remount key，避免 CodeMirror 文档残留；
- 首次发送后，draft 由主进程写入真实会话；
- Agent 胶囊由会话视图推导；当前未建立会话时返回项目草稿 agent。

```mermaid
sequenceDiagram
  participant User as "用户"
  participant Composer as "Composer"
  participant Conv as "conversationStore"
  participant Proj as "projectStore"
  participant Main as "主进程会话服务"
  participant Trace as "workflowStore.tracePresentation"

  User->>Composer: 编辑输入、选择模型/技能
  Composer->>Conv: 乐观插入用户/assistant 消息
  User->>Composer: 点击发送
  Composer->>Main: sendMessage(含 requestId, sessionId, projectId)
  Main-->>Conv: assistant streaming patch
  Main-->>Trace: trace:projectionChanged(Tasks/Artifacts/Outputs/Context)
  Composer->>Composer: 停止/撤销或标记已完成
```

**图表来源**
- [composerSessionContextStore.ts:1-106](file://src/renderer/stores/composerSessionContextStore.ts#L1-L106)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [session-projection.md:38-100](file://docs/contracts/session-projection.md#L38-L100)

## 会话上下文切换与共享 session

### General、Debugger、Analyzer、Optimizer 的上下文共享
产品文档明确指出，General、Debugger、Analyzer、Optimizer 不是各自拥有独立会话历史的副本，而是“在共享 session 的前提下切换上下文”。这一点体现在：

1. 没有针对每个 agent 新建或拷贝 transcript：
   - conversation store 只有单个 `allConversationMessages`；
   - 切换 context 不应触发 `setConversationSnapshot([])` 之外的整份历史重建；
2. 会话记录层允许模型覆盖与 turn controls 随 agent 切换而生效：
   - session record 提供 `modelOverride`、`turnControls`；
   - `useCurrentSessionView()` 暴露当前 agent/模型的视图；
3. composer 的 agent 胶囊由会话视图派生，而不是在 layoutStore 或 projectStore 单独镜像；
4. 切换会话时才清理 transcript、trace、workflow、capture 和 composer active turn，这说明“换会话”和“在单会话内换 agent”是不同的语义。

也就是说，agent 切换更偏向于“改变后续请求的有效模型/参数/能力集”，而不应该让 Transcript 误以为整个历史属于新的 agent。

**章节来源**
- [session-projection.md:12-37](file://docs/contracts/session-projection.md#L12-L37)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)

### 捕获、context、knowledge、skill 资源的加载时机
根据仓库证据，当前明确实现的关键链路如下：

1. **context snapshot 与 capture 列表**  
   - IPC 推送 `context:changed` 后，`captureSubscriptions` 将快照写入 `sessionProjectionStore.projectContextSnapshot`；
   - 若事件属于 active session，则写入 `captureStore.contextSnapshot`；
   - 若有 snapshot，则从 snapshot 同步 captures；若无，则清空 captures。

2. **session 激活**  
   - `sessionProjectionStore.activateSession` 通过 `hydrateSessionProjection` 把后台缓存中的消息、workflow、trace、context、capture 恢复到活跃 session。

3. **knowledge 与 skill**  
   - skill 通常由 Composer 的 pending skills / agent manifest 与指令驱动，不在本组的核心 stores 直接表达；
   - knowledge 索引和资源加载在主进程知识子系统中组织，renderer 一般通过 command/knowledge IPC 访问，而不是在通用“session context”中承载完整知识库；
   - 因此，如果某个面板期望在 session 激活时自动重载特定 knowledge，必须在对应的 bootstrap 或 hook 中显式发出 IPC 请求，而不能假设它由 session store 统一托管。

```mermaid
flowchart TD
  Snapshot["IPC: context:changed"] --> Projected["sessionProjectionStore.projectContextSnapshot"]
  Projected --> Guard{"是否 active session？"}
  Guard -->|"是"| CaptureStore["captureStore.setContextSnapshot"]
  CaptureStore --> SyncCaptures["从 snapshot 同步 capture 列表"]
  Guard -->|"否"| BackgroundCache["仅保存在后台投影缓存"]
  Activate["activateSession"] --> Hydrate["hydrateSessionProjection"]
  Hydrate --> Restore["恢复消息/trace/capture/context"]
```

**图表来源**
- [captureSubscriptions.ts:1-46](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L46)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)

**章节来源**
- [captureSubscriptions.ts:1-46](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L46)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)

## 依赖关系分析

```mermaid
graph LR
  Layout["layoutStore"] --> UI["布局相关组件"]
  Project["projectStore"] --> RightRail["RightRail"]
  Project --> Transcript["Transcript 选择上下文"]
  Session["sessionStore"] --> Composer["Composer 模型与用法"]
  Session --> RightPanel["右侧面板用量投影"]
  Conversation["conversationStore"] --> Transcript
  Workflow["workflowStore"] --> RightPanel
  Capture["captureStore"] --> RightPanel
  Projection["sessionProjectionStore"] --> Conversation
  Projection --> Workflow
  Projection --> Capture
```

**图表来源**
- [layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)
- [projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)
- [captureStore.ts:1-46](file://src/renderer/stores/captureStore.ts#L1-L46)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)

**章节来源**
- [layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)
- [projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)
- [captureStore.ts:1-46](file://src/renderer/stores/captureStore.ts#L1-L46)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)

## 渲染输入到界面更新的完整数据流

### 典型一次 Composer 输入到 UI 更新
```mermaid
flowchart TD
  Enter["用户输入 Markdown"] --> Draft["composerModelDraftStore / composerSessionContextStore"]
  Draft --> Send["beginTurn() + lastSent()"]
  Send --> IPC["IPC sendMessage(requestId, sessionId)"]
  IPC --> Conv["conversationStore.addConversationMessage/upsertConversationMessage"]
  IPC --> Trace["trace:projectionChanged"]
  Trace --> Workflow["workflowStore.setTracePresentation"]
  Trace --> Right["右侧面板 Tasks/Artifacts/Outputs/Context"]
  IPC --> Usage["sessionStore.setCurrentRunUsage"]
  Usage --> RightUsage["用量与准备阶段投影"]
  IPC --> Capture["context/capture snapshot"]
```

### IPC 订阅与门控
- 带 session id 的事件在进入 UI store 前经 `isActiveSessionEvent`；
- conversation stream 先组装完整消息，再按 active/background 分发；
- trace projection 的 `updatedAt` 用于去重重建，避免每次 streaming 都重新计算 trace；
- capture 与 context 事件写入 session projection 的同时，若属于 active session 则写 `captureStore`。

**章节来源**
- [session-projection.md:1-37](file://docs/contracts/session-projection.md#L1-L37)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)
- [captureSubscriptions.ts:1-46](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L46)

## 性能建议

### 1. 避免在每次 streaming 事件中创建新 large object
- conversation 增量应先组装为局部 patch，再交给 `conversationStore.mergeConversationMessages`；
- trace presentation 应复用相同引用或保证 `sameTracePresentation` 能识别不变部分；
- 不要在每个 streaming delta 中重新序列化 artifact list、tool evidence 或 entire right panel。

### 2. 使用 stable id/key
- Transcript 消息以 message id 为身份；
- work trace 子项以输出项 id 或 toolCallId 原位落位；
- Composer 的 request/turn/id 派生必须保持确定性；
- CodeMirror 编辑器使用 `{projectId}:{sessionId}` scope 作为 key，避免文档残留。

### 3. 只在投影真正变化时重绘 transcript
- use conversation store 的 selector 要精确选择必要字段；
- `workflowStore.setTracePresentation` 已经做了 right panel 相等判断，应尽量利用这一行为；
- 对于大量 streaming delta，尽量批量 upsert，减少多次 react batch。

### 4. 使用稳定 session/project id
- `projectStore.updateProjectInputs` 已通过 index + 字段比较减少不必要更新；
- session 切换应避免因字符串比较失败导致整棵树重建。

[本节为通用性能指导，不直接分析具体代码文件]

## 故障排查指南

### 常见问题一：branch 切换后 transcript 不刷新
可能原因：

- branch state 未更新：`setBranchState` 需要重新投影 `conversationMessages`；
- 后端只更新了 `allConversationMessages`，但 UI 使用的是 projected view；
- 分支过滤函数没有考虑新分支的可见消息集合。

检查点：

- 确认切换 branch 时调用的是 `setBranchState`，而不是只重置 conversation messages；
- 确认 `ConversationThread` 依赖的是 `conversationMessages`，而非 raw history；
- 确认 no-session 情况下不会误把其他会话的消息挂载进来。

**章节来源**
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [transcript/index.tsx:1-39](file://src/renderer/features/transcript/index.tsx#L1-L39)

### 常见问题二：capture 未加载
可能原因：

- `context:changed` 事件的 sessionId 不属于当前 active session；
- snapshot 为空时被写入 `captureStore` 并清空 captures；
- 切换回后台 session 时未调用 `activateSession`；
- 某个 panel 直接使用旧的 `openedCapture` 而没有响应新的 context snapshot。

修复方向：

- 验证 IPC event gate 是否在调用处正确传递；
- 确保 activateSession 能在 session 回到前台时重放投影；
- 检查 capture panel 是否在 opened capture 变化时重新选择 resource。

**章节来源**
- [captureSubscriptions.ts:1-46](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L46)
- [sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)
- [captureStore.ts:1-46](file://src/renderer/stores/captureStore.ts#L1-L46)

### 常见问题三：artifacts 重复
可能原因：

- artifact 的 identity 不稳定，每次 streaming 都产生新 key；
- 右侧面板组件用 index 作为 React key；
- main 产生的 artifact 列表与 renderer 合成列表不一致，导致合并策略失效。

修复方向：

- artifact、task、output 都应带有稳定 id；
- right-rail 列表应使用 id 而非数组索引；
- 若 artifact 列表需要 client 端排序，应在 selector 中按稳定键排序，不要在每次渲染时创建新排序结果。

**章节来源**
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)

### 常见问题四：右栏投影不一致
可能原因：

- `tracePresentation` 与 `workflowState` 分别更新，造成右栏不同来源读到不同步状态；
- 权限模式改写右栏 context task permission 时没有一致地替换引用；
- 后台 session 投影未被激活时，右栏仍显示上一次 hydrate 的结果。

修复方向：

- 优先消费 `tracePresentation` 的 right panel；
- 检查是否出现多次 `setWorkflowState` 与 `setTracePresentation` 交叉；
- 确认切换回 active session 后调用了 projection hydration。

**章节来源**
- [workflowStore.ts:1-64](file://src/renderer/stores/workflowStore.ts#L1-L64)
- [session-projection.md:1-37](file://docs/contracts/session-projection.md#L1-L37)

### 常见问题五：Composer 按钮被禁用
可能原因：

- `isPromptSending` 尚未被清理；
- 上一个 `activeTurn` 没有被 `clearActiveTurnIfOwned` 清除；
- 停止回执覆盖了仍在流的 draft/streaming patch；
- 模型不可用、provider 断连或 plan review 未完成；
- `requestId` 或 sessionId 不匹配，导致 owner 检查失败。

修复方向：

- 检查 monotonic stop 是否以 `requestId` 为主、`turnId` 为辅；
- 检查 `ownsActiveTurn` 是否需要额外字段；
- 禁止在非当前 session 上停止或结束请求；
- 区分“正在取消”“已停止”“草稿保留”三种状态。

**章节来源**
- [composerSessionContextStore.ts:1-106](file://src/renderer/stores/composerSessionContextStore.ts#L1-L106)
- [conversationStore.ts:1-157](file://src/renderer/stores/conversationStore.ts#L1-L157)
- [session-projection.md:100-129](file://docs/contracts/session-projection.md#L100-L129)

### 常见问题六：停止后仍有 draft
可能原因：

- prepare 阶段停止应恢复草稿并移除本轮 optimistic 消息；
- running/committing 阶段停止应保持公开工作记录并留停止状态；
- 停止回执可能是后台 session 的迟到应答；
- `preserveDraft` 语义被错误使用。

修复方向：

- 严格区分 preparing vs committing/running；
- 使用 session-scoped `lastSent` 恢复，并校验 owning sessionId；
- 对已提交的 assistant 消息不能再用乐观 draft 覆盖。

**章节来源**
- [composerSessionContextStore.ts:1-106](file://src/renderer/stores/composerSessionContextStore.ts#L1-L106)
- [session-projection.md:100-129](file://docs/contracts/session-projection.md#L100-L129)

## 结论
工作区 UI 同步的关键不是“每个面板一个 store”，而是：

- `projectStore` 提供“当前项目和活跃会话”的选择；
- `conversationStore` 维护有序、可分支、可单调停止的消息投影；
- `workflowStore` 驱动右侧 Tasks/Artifacts/Outputs/Context 投影；
- `captureStore` 与 session projection 共同管理 capture 与 context 资源；
- `sessionStore` 负责 token/cost、会话准备阶段与当前 run 的使用上下文；
- `terminalStore` 负责运行时日志视图，是观察 IPC 行为的辅助工具；
- `layoutStore` 只负责 UI 几何，不参与业务投影；
- `settingsNavigationStore` 只做一次性弹窗导航。

一切“UI 显示旧值”或“停止后仍有 draft”的问题，通常可以归为三类：

1. Zustand selector 或 component key 不稳定，导致更新未触达正确节点；
2. IPC message ordering 或 active session gate 错误，把后台事件当作前台事件；
3. projection 尚未 hydrate，或在切换 session 时没有调用正确的清理/恢复路径。

在开发新功能时，应先确认数据是落在哪个 store、是否通过 IPC 门控、是否使用稳定 id、以及是否在 session 切换时保持共享 session 的历史不变。