# Stores 与 IPC 事件同步

<cite>
**本文引用的文件**
- [preload/index.ts](file://src/preload/index.ts)
- [App.tsx](file://src/renderer/app/App.tsx)
- [bootstrap/useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [bootstrap/captureSubscriptions.ts](file://src/renderer/app/bootstrap/captureSubscriptions.ts)
- [services/conversationTimeline.ts](file://src/renderer/services/conversationTimeline.ts)
- [stores/layoutStore.ts](file://src/renderer/stores/layoutStore.ts)
- [stores/projectStore.ts](file://src/renderer/stores/projectStore.ts)
- [stores/sessionStore.ts](file://src/renderer/stores/sessionStore.ts)
- [stores/captureStore.ts](file://src/renderer/stores/captureStore.ts)
- [stores/terminalStore.ts](file://src/renderer/stores/terminalStore.ts)
- [stores/appSettingsStore.ts](file://src/renderer/stores/appSettingsStore.ts)
- [stores/sessionRecordStore.ts](file://src/renderer/stores/sessionRecordStore.ts)
- [stores/sessionProjectionStore.ts](file://src/renderer/stores/sessionProjectionStore.ts)
</cite>

## 目录
1. [简介](#简介)
2. [整体数据流模型](#整体数据流模型)
3. [项目结构概览](#项目结构概览)
4. [核心 Store 职责](#核心-store-职责)
5. [IPC 事件同步机制](#ipc-事件同步机制)
6. [捕获快照同步逻辑](#捕获快照同步逻辑)
7. [架构总览图](#架构总览图)
8. [依赖关系分析](#依赖关系分析)
9. [性能约束与优化建议](#性能约束与优化建议)
10. [常见问题排查](#常见问题排查)
11. [结论](#结论)

## 简介
本文面向 Renderer 层的状态管理接口，围绕五个重点 store —— `layoutStore`、`projectStore`、`sessionStore`、`settingsStore`、`terminalStore` —— 及其与 preload bridge、主进程 IPC 事件的同步路径进行 API 级说明。目标是让读者能够准确理解：哪些状态由用户操作直接更新，哪些状态来自 main 进程推送；为什么每个 store 都是一种“投影”而不是对 main object 的引用代理；以及当 capture、session、settings、runtime log 等数据变化时，Zustand-like store 和组件如何安全地重渲染。

## 整体数据流模型
整个 UI 状态更新遵循统一路径：

```mermaid
flowchart TD
    User["用户交互<br/>按钮、拖拽、输入、设置变更"] --> Action["store action<br/>立即写入本地 Zustand store"]
    Action --> Persist{"是否需要持久化或回写 main？"}
    Persist -->|是| Bridge["调用 window.electronAPI / rdcIpc<br/>触发 preload IPC invoke 或 subscribe"]
    Persist -->|否| Render["Zustand store 通知订阅者"]
    Bridge --> Main["main IPC handler<br/>domain service / session / capture / knowledge"]
    Main --> Event["IPC event / 反向查询结果"]
    Event --> Handler["事件处理函数<br/>conversation / capture / settings / terminal subscriptions"]
    Handler --> Projection["局部 store 投影更新"]
    Projection --> Selector["selector 派生视图或缓存投影"]
    Selector --> Render
    Render --> Component["React 组件重新渲染"]
```

要点：
- user interaction → local store action 必须是幂等且尽快可见的乐观写入。
- IPC 是副作用边界：invoke 用于命令，subscribe 用于流式事件。
- store 不是 main object 的引用代理；它可以是一次快照、一次增量 patch、一次按会话分键的投影，或被 intent overlay 覆盖的结果。

**图表来源**
- [bootstrap/useIpcEventBridge.ts:45-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L45-L105)
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [services/conversationTimeline.ts:1-77](file://src/renderer/services/conversationTimeline.ts#L1-L77)

**章节来源**
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

## 项目结构概览
Renderer 端的 state 和事件通道分为三类：

- **Domain stores**：保存可直接被 UI 消费的状态，如布局、当前项目、会话上下文、设置投影、终端日志。
- **Sync & bootstrap**：位于 `app/bootstrap`，负责注册、去重、生命周期清理 ipc 事件订阅。
- **Services / helpers**：不持有 React state，只做纯计算，例如 capture 快照合并、会话记录视图组合。

```mermaid
graph TB
    App["renderer/app/App.tsx<br/>应用入口"] --> Bootstrap["app/bootstrap/useIpcEventBridge.ts<br/>事件桥"]
    Bootstrap --> Subs["captureSubscriptions.ts<br/>sessionSubscriptions.ts<br/>shellSubscriptions.ts"]
    Subs --> Layout["stores/layoutStore.ts"]
    Subs --> Project["stores/projectStore.ts"]
    Subs --> Session["stores/sessionStore.ts"]
    Subs --> Capture["stores/captureStore.ts"]
    Subs --> Settings["stores/appSettingsStore.ts"]
    Subs --> Terminal["stores/terminalStore.ts"]
    Subs --> Projection["stores/sessionProjectionStore.ts"]
    Preload["preload/index.ts<br/>rdcIpc bridge"] --> ElectronAPI["window.electronAPI"]
    Browser["浏览器组件 selector"] --> Store["Zustand-like store"]
    Store --> Components["UI 组件"]
```

**图表来源**
- [App.tsx](file://src/renderer/app/App.tsx)
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

**章节来源**
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

## 核心 Store 职责

### layoutStore：布局投影

`useLayoutStore` 维护左右侧边栏、右侧面板和终端的高度状态，并提供折叠、宽度调整、高度调整以及持久化方法。它通过调用设置补丁将布局写入持久化配置，但在浏览器自动化测试场景下写入失败时仍保持内存可用。

| 字段 | 类型 | 职责 | 更新来源 | 主要使用者 |
|---|---|---|---|---|
| `leftSidebarCollapsed` | `boolean` | 左侧边栏是否折叠 | 用户操作；从 AppSettings hydrate | 工作区容器、侧边栏控件 |
| `rightPanelCollapsed` | `boolean` | 右侧面板是否折叠 | 用户操作；从 AppSettings hydrate | 右侧面板容器 |
| `leftSidebarWidth` / `rightPanelWidth` | `number` | 当前面板宽度 | 用户拖拽；hydrate + clamp | 工作区尺寸计算 |
| `leftSidebarExpandedWidth` / `rightPanelExpandedWidth` | `number` | 展开宽度记忆 | 用户拖拽 | 取消折叠后恢复大小 |
| `terminalHeight` | `number` | 终端抽屉高度 | 用户拖拽；hydrate + clamp | 终端抽屉、工作区布局 |
| `hydrateFromSettings` | function | 用 AppSettings 中的 layout 投影填充 store | 设置初始值 | 应用启动 |
| `persistLayout` | async function | 调用 settings.patch 持久化布局 | action 之后异步保存 | 所有布局 mutation |

**设计要点**：
- 所有 width/height 都会做 min/max clamp，避免非法布局。
- `hydratFromSettings` 不仅赋值，还会把 collapsed 分支映射到固定收起宽度。
- `persistLayout` 调用 `window.electronAPI.settings.patch([op:'layout', value])`；异常仅 warn，不影响内存状态。
- 此 store 不持有 project/session/capture 业务数据，只负责可视布局。

**章节来源**
- [stores/layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)

### projectStore：活跃项目、会话与工作区目标

`useProjectStore` 维护项目列表、会话列表、当前选中项目和当前激活会话 id，并暴露 `RightRailTarget`（project 或 session）以控制右侧栏的目标视图。它还缓存当前会话的项目输入项。

| 字段 | 类型 | 职责 | 更新来源 | 主要使用者 |
|---|---|---|---|---|
| `projects` | `ProjectRecord[]` | 已知项目集合 | main 推送 / sidebar 加载 | 侧边栏、导航 |
| `sessions` | `SessionRecord[]` | 已知会话集合 | main 推送 / sidebar 加载 | 侧边栏、历史记录 |
| `currentProject` | `ProjectRecord \| null` | 当前选中项目 | 用户选择、sidebar loader | 会话加载、权限 scope |
| `currentSessionId` | `string \| null` | 当前活动会话 | 用户切换、reset flow | 事件 gate、conversation、capture |
| `rightRailTarget` | `'project' \| 'session'` | 右侧面板聚焦项目还是会话 | 用户切换 | right rail 组件 |
| `projectInputs` | `ProjectInputRecord[]` | 当前项目的输入项投影 | main 事件或 setProjectInputs | transcript 面板 |
| `addProjectRequest` | `number` | 触发打开“添加项目”对话框的 bump | 用户点击 add | sidebar |

`updateProjectInputs` 做了增量比较：只有当 projectId 匹配、输入内容实际变化时才会更新 `projectInputs`、当前 `currentProject.inputs` 以及全局 `projects`。

**重要语义**：这个 store 是项目域在 renderer 的一次投影，不是 remote project object 的引用代理。main 可能随时重置 `projects/sessions/currentProject`，所以每次 update 都应视为新的状态片段。

**章节来源**
- [stores/projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)

### sessionStore：会话运行期投影

`useSessionStore` 聚焦当前活动会话的运行期投影，包括：

- 当前 run summary；
- context usage projection；
- 对话准备阶段；
- 已准备 turn 的 context 摘要；
- turn terminal 标记；
- 跨 store reset 协调（project、capture、conversation、workflow）。

| 字段 | 类型 | 职责 | 更新来源 | 主要使用者 |
|---|---|---|---|---|
| `currentRun` | `RunSummary \| null` | 当前 active run 的呈现信息 | run status / usage events | transcript、trace |
| `currentRunUsage` / `lastKnownUsage` / `usageStale` | context usage fields | token usage 增量投影 | usage event | usage display |
| `preparedTurnContext` | context 摘要投影 | 准备阶段可被使用的上下文 | conversation prepare events | composer、transcript |
| `conversationPreparationPhase` | enum | 对话准备阶段 | conversation event | 进度条、提示 |
| `conversationTerminalTurnId` | string? | 最后一个已 terminal 的 turn | markConversationTurnTerminal | terminal usage marker |

**重置行为**：`reset()` 会清空当前 session id、right rail target，并重设 capture、conversation、workflow 及自身 usage 状态。它是会话切换时的重要协同点。

**章节来源**
- [stores/sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)

### settingsStore：设置投影与 intent 叠加

`useAppSettingsStore`（简称 settings store）是当前文档中最重要的投影型 store 之一。它不仅存储最终设置的投影 `settings`，还维护：

- `providerCatalog`：模型 provider 目录；
- `hydrated`：是否完成初次装载；
- `systemTheme`：系统主题；
- `intents`：待确认的设置修改覆盖层；
- `viewSync`：settings view 的 stale/fresh/ownWrite 同步器；
- `settings`：always-projected 的最终设置视图。

| 字段 | 类型 | 职责 | 更新来源 |
|---|---|---|---|
| `settings` | `AppSettings` | 已 adopted view + in-flight intent 的最终投影 | adopt / patch / change / refresh |
| `providerCatalog` | `LlmProviderCatalogResponse \| null` | LLM provider catalog | initial read / background refresh |
| `hydrated` | `boolean` | 首次 hydration 完成标志 | hydration actions |
| `systemTheme` | `dark | light` | 系统主题 | system theme event |

关键 API：
- `hydrate(view, providerCatalog, systemTheme)`：应用主进程下发的初始 settings。
- `patchSettings(ops)`：乐观 begin intent → 立刻更新 `settings` → 调用 `window.electronAPI.settings.patch` → commit 或 fail。
- `adoptView(view)`：接纳主进程推来的完整 settings view。
- `adoptSettingsChange(change)`：增量 merge 一个 changed view。
- `reloadSettings(forProjectId?)`：如果 view stale，则按需读取最新 settings。
- `refreshSettings()`：强制拉取 fresh view。
- `updateProfile`、`setCustomPermissionRules`、`setCompactionThresholdPercent`：高层意图封装。

**投影语义**：store 的 `settings` 永远是对 main 发来的 `SettingsView` 做一次 join，并以本地 pending intents 做 overlay。它不是对 main Settings object 的引用代理，而是一个可以 snapshot 替换或增量合并的投影。

**章节来源**
- [stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

### terminalStore：运行时日志终端投影

`useTerminalStore` 是一个带过滤、分页、滚动跟随能力的运行时日志 store。它会按 scope（app / current-session / current-run / all-sessions）、namespace、severity、query 和 density 展示日志条目，并通过 `window.electronAPI.runtimeLog.list` 刷新。

| 字段 | 类型 | 职责 | 更新来源 |
|---|---|---|---|
| `isOpen` | `boolean` | 终端抽屉开关 | 用户点击、command palette |
| `scopeFilter` | `TerminalScopeFilter` | app / current-session / current-run / all-sessions | 过滤器 UI |
| `namespaceFilter` / `severityFilter` | enums | 日志命名空间和严重级别过滤 | 过滤器 UI |
| `density` | `compact | expanded` | 日志密度 | 工具栏 |
| `sessionId/projectId/runId` | string? | 当前终端作用域上下文 | `setActiveContext` |
| `entries` | `RuntimeLogEntry[]` | 当前过滤后的日志列表 | append / refresh |
| `isLoading` | `boolean` | 列表刷新态 | refreshEntries |
| `followOutput` | `boolean` | 自动跟随新日志 | 终端 UI |
| `expandedEntryIds` | string[] | 展开的日志行 | toggle |

**刷新语义**：`refreshEntries` 会先记录请求时的 scope 和项目上下文，再判断响应返回时是否为“最晚请求”；如果是，则将服务器返回列表与会话期间追加的条目合并；如果响应失败，也会保留追加项但不中断 UI 显示。

**章节来源**
- [stores/terminalStore.ts:1-188](file://src/renderer/stores/terminalStore.ts#L1-L188)

## IPC 事件同步机制

### preload bridge：`rdcIpc`

preload 脚本是唯一向 renderer world 暴露的安全 IPC 能力：

- `platform`：运行平台字符串。
- `invoke(channel, ...args)`：调用 channel-checked 的主进程方法。
- `subscribe(channel, callback)`：订阅 channel-checked 的主进程事件；返回 cleanup 函数。
- `getPathForFile(file)`：安全包装的 webUtils 文件路径读取。

任何未声明为 `isRendererInvokeChannel` 或 `isRendererEventChannel` 的 channel 都会被拒绝，从而防止任意字符串 channel 绕过校验。

| 维度 | 实现说明 |
|---|---|
| 通道校验 | invoke 和 subscribe 都使用 shared channels guard |
| invoke 错误处理 | electron 底层 reject 会通过 Promise reject 传到上层 typed error |
| subscribe 清理 | 返回移除监听器的回调，供上层在 cleanup 中调用 |
| Node 导入 | preload 不直接引入 fs/path/child_process |

**章节来源**
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

### `useIpcEventBridge`：唯一的事件安装与释放协调入口

`useIpcEventBridge(options)` 是 renderer bootstrap 的核心：它收集一组 subscription factory，建立所有 IPC 订阅，触发初始 hydration，并保证在所有生命周期结束后释放订阅。

```mermaid
sequenceDiagram
    participant App as "应用"
    participant Bridge as "useIpcEventBridge"
    participant Perms as "permissionSubscriptions"
    participant SessionSubs as "sessionSubscriptions"
    participant Conv as "conversationSubscriptions"
    participant CapSubs as "captureSubscriptions"
    participant Shell as "shellSubscriptions"
    participant Store as "各 zustand store"

    App->>Bridge: 调用 useIpcEventBridge(options)
    Bridge->>Perms: subscribePermissionState()
    Bridge->>SessionSubs: subscribeSessionRecordChanged(), subscribeRunUsageChanged(), subscribeTraceProjectionChanged()
    Bridge->>CapSubs: createCaptureProjection(syncCapturesFromSnapshot)
    CapSubs->>Store: deviceStore.loadDevices / project/capture hydration
    Bridge->>Conv: subscribeConversation(), subscribeToolExecutionComplete()
    Bridge->>CapSubs: subscribeCaptureStatusChanged(), subscribeDeviceStatusChanged()
    Bridge->>Shell: subscribeRuntimeLogAppended(), subscribeShellCommands(), subscribeAppThemeChanged()
    Bridge->>Bridge: captureProjection.hydrate()
    Note over Bridge: useEffect cleanup<br/>先丢弃批次、再关闭订阅
```

**注册顺序与生命周期**：
- effect 内按权限、会话记录、usage、trace、上下文、对话、证据、设备、项目输入、opened-capture、runtime log、主题、shell commands 的顺序订阅。
- `conversation.disposeBatcher()` 在 cleanup 中首先处理批量对话消息，避免高频 patch 的延迟批处理泄漏。
- 返回值数组中的 unsubscribe 函数在 component unmount 时被调用。
- dependency array 包含 `activeSessionId` 等值，以便会话切换时重建桥接。

**错误处理原则**：
- 单个 subscribe 内部的 promise catch 通常 `undefined`，表示非致命错误。
- main 返回的错误通常以 typed error 形式传播给上层 setter，再由 UI 组件或 toast 展示。
- terminal store 的 `refreshEntries` 显式 `console.warn` 并在 failure path 尽量保留已追加日志。
- settings store 会将 `patchSettings` 的失败转为 intent fail 并抛出原始错误。

**与 preload API 的关系**：
- bootstrap 依赖 `window.electronAPI.events` 和 `window.electronAPI.capture/context/shell/settings/runtimeLog`。
- preload 暴露的是更底层的 `rdcIpc.invoke` 和 `rdcIpc.subscribe`；`electronAPI` 的 channel 也建立在相同通道白名单之上。

```mermaid
flowchart TD
    Hook["useIpcEventBridge"] --> Create["createCaptureProjection"]
    Hook --> SubPerm["permissionSubscriptions"]
    Hook --> SubSession["sessionSubscriptions"]
    Hook --> SubConv["conversationSubscriptions"]
    Hook --> SubShell["shellSubscriptions"]
    Create --> Hydrate["hydrate(): load devices, get context/opened capture"]
    Hook --> Cleanup["return: dispose batchers + remove listeners"]
```

**图表来源**
- [bootstrap/useIpcEventBridge.ts:45-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L45-L105)
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

**章节来源**
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

### `useSyncCapturesFromSnapshot`：捕获描述符投影更新

`useSyncCapturesFromSnapshot` 返回一个 memoized callback，用于将 `ContextSnapshot.captureDescriptors` 投影到 `useCaptureStore` 的 `captures`。

更新规则如下：

```mermaid
flowchart TD
    Start["收到 ContextSnapshot"] --> Empty{"没有 captureDescriptors？"}
    Empty -->|是| Clear["清空 captureStore.captures"]
    Empty -->|否| Run{"有 active run？"}
    Run -->|是| Replace["用 snapshot.captureDescriptors 全量替换 captures"]
    Run -->|否| Merge["mergeCapturesWithSnapshot(current, snapshot)"]
    Merge --> SetMerge["写入合并后的 captures"]
    Clear --> End["结束"]
    Replace --> End
    SetMerge --> End
```

| 场景 | 行为 | 原因 |
|---|---|---|
| snapshot 中没有 capture descriptors | 清空 capture store | 表明该 session 当前没有捕获描述符 |
| 当前存在 active run | 直接替换为快照列表 | active run 代表完整回放上下文，不需要增量合并 |
| 没有 active run | 合并已有 captures | 允许 UI 保留先前增量更新的捕获状态 |

注意：这里做的是 “projection update”，不是 lease、replay 或 device capability 的逻辑。它只影响 captures 列表，真正回放、设备能力和 replay session 则由上层 domain service 管理。

**章节来源**
- [bootstrap/useIpcEventBridge.ts:20-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L20-L44)
- [services/conversationTimeline.ts:1-23](file://src/renderer/services/conversationTimeline.ts#L1-L23)

### capture 订阅与 session scope 隔离

`captureSubscriptions.ts` 将 IPC 事件转换为 two-level 投影：

1. **session projection**：写入 `useSessionProjectionStore.projectContextSnapshot(projectId, sessionId, snapshot)`，用于非活跃会话的离线缓存。
2. **active store**：只对属于 `isActiveSessionScope(event)` 的事件写入 `useCaptureStore`。
3. 首次挂载时调用 `hydrate()` 主动拉取 opened-capture 和 context snapshot。

```mermaid
flowchart TD
    Ipc["IPC event<br/>onCaptureStatusChanged"] --> Gate{"isActiveSessionScope(scoped)？"}
    Gate -->|是| Fetch["context.get(projectId, sessionId)"]
    Gate -->|否| Skip["跳过 active store"]
    Fetch --> Map["拼装 SessionScopedPayload<ContextSnapshot|null>"]
    Map --> Projection["sessionProjectionStore.projectContextSnapshot"]
    Projection --> Active{"是活跃会话？"}
    Active -->|是| CaptureStore["useCaptureStore.setContextSnapshot"]
    Active -->|是| Sync["syncCapturesFromSnapshot"]
    Active -->|否| End
    Skip --> End
```

**图表来源**
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

**章节来源**
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

## 捕获快照同步逻辑

### 快照 vs 增量 vs 列表

| 概念 | 位置 | 含义 | 与 UI 的关系 |
|---|---|---|---|
| `ContextSnapshot.captureDescriptors` | IPC context event / 查询结果 | 某个 session/project 的捕获描述符快照 | 用于生成 `useCaptureStore.captures` |
| `CaptureDescriptor[]` | `useCaptureStore` | renderer 端的 captures 列表 | transcript 和 capture panel 的直接数据源 |
| `OpenedCaptureState` | `useCaptureStore.openedCapture` | 当前已打开捕获详情 | 详情面板展示 |
| `ContextSnapshot.contextSnapshot` | 多个 store | 最近一次快照的全局对象，可能为空 | 触发 captures sync、会话投影 |
| capture lease | 上层 domain service | 获取捕获回放权 | 决定 UI 能否进入 capture playback |
| capture replay | 上层 domain service | 回放 captured rendering | 播放画面、时间轴 |
| device capability | device store / runtime service | 当前设备能力 | 决定 UI 中可用的 capture 按钮 |

`useSyncCapturesFromSnapshot` 的职责只到第 2 项；lease/replay/device capability 不在这个 hook 中。

### mergeCapturesWithSnapshot 复杂度

- 输入：现有 `CaptureDescriptor[]` 与新快照的 `captureDescriptors[]`。
- 时间复杂度：O(n+m)，其中 n 为现有 capture 数量，m 为快照中新增数。
- 空间复杂度：O(n)，因为会构造新的合并数组。
- 策略：以 snapshot 为准更新已有 id，补充缺失 id，保留旧列表中不在快照中的元素。

对于大型 transcript/capture 数据，应避免每次 event 都无条件重建整个 store 树；应优先使用 incremental update、按 id map 查找，或者只在 active run 场景下进行明确替换。

**章节来源**
- [services/conversationTimeline.ts:1-23](file://src/renderer/services/conversationTimeline.ts#L1-L23)
- [bootstrap/useIpcEventBridge.ts:20-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L20-L44)

## 架构总览图

```mermaid
graph LR
    subgraph "Renderer State"
      LS["layoutStore"]
      PS["projectStore"]
      SS["sessionStore"]
      AS["appSettingsStore"]
      TS["terminalStore"]
      CS["captureStore"]
      PRS["sessionProjectionStore"]
    end

    subgraph "Bootstrap / Sync"
      UIB["useIpcEventBridge"]
      CCS["captureSubscriptions"]
    end

    subgraph "IPC"
      PLD["preload/index.ts<br/>rdcIpc"]
      MAIN["main IPC handlers"]
    end

    LS --> UIB
    PS --> UIB
    SS --> CCS
    AS --> UIB
    TS --> UIB
    CS --> CCS
    PRS --> CCS

    UIB --> PLD
    CCS --> PLD
    PLD --> MAIN
    MAIN --> CCS
    MAIN --> PS
    MAIN --> SS
    MAIN --> AS
    MAIN --> TS
```

**图表来源**
- [bootstrap/useIpcEventBridge.ts:45-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L45-L105)
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

## 依赖关系分析

```mermaid
classDiagram
    class UseIpcEventBridge {
        +useIpcEventBridge(options)
        +useSyncCapturesFromSnapshot()
    }
    class CaptureSubscriptions {
        +subscribeCaptureStatusChanged(electronAPI, projectScopedContext)
        +subscribeDeviceStatusChanged(electronAPI)
        +createCaptureProjection(electronAPI, syncCapturesFromSnapshot)
    }
    class ProjectStore {
        +projects
        +sessions
        +currentProject
        +currentSessionId
        +projectInputs
    }
    class SessionStore {
        +currentRun
        +contextUsageProjectionState
        +reset()
    }
    class CaptureStore {
        +captures
        +contextSnapshot
        +openedCapture
        +setCaptures(captures)
        +updateCapture(id, patch)
        +removeCapture(id)
    }
    class AppSettingsStore {
        +settings
        +providerCatalog
        +hydrated
        +patchSettings(ops)
        +adoptSettingsChange(change)
        +reloadSettings()
        +refreshSettings()
    }
    class TerminalStore {
        +entries
        +filters
        +appendEntry(entry)
        +refreshEntries()
    }

    UseIpcEventBridge --> CaptureSubscriptions : "创建和销毁"
    UseIpcEventBridge --> ProjectStore : "读取 currentSessionId"
    UseIpcEventBridge --> SessionStore : "读取 currentRun"
    UseIpcEventBridge --> AppSettingsStore : "读取 systemTheme setter"
    CaptureSubscriptions --> CaptureStore : "更新 captures"
    CaptureSubscriptions --> ProjectStore : "检查 session scope"
    UseIpcEventBridge --> TerminalStore : "通过 shell subscription 追加日志"
    UseIpcEventBridge --> AppSettingsStore : "apply settings changes"
```

**图表来源**
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)
- [stores/projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [stores/sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)
- [stores/captureStore.ts:1-46](file://src/renderer/stores/captureStore.ts#L1-L46)
- [stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)
- [stores/terminalStore.ts:1-188](file://src/renderer/stores/terminalStore.ts#L1-L188)

**章节来源**
- [bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)
- [stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

## 性能约束与优化建议

1. **大型 transcript 和 capture 不应频繁全量重建 store**  
   - `captureStore.updateCapture` 是增量 patch，应避免用无差别的 `{...state, captures: newItems}` 替换整张表。
   - `sessionProjectionStore` 用 `bySessionId` 分键缓存会话投影，并按需要 evict。
   - `mergeCapturesWithSnapshot` 已经以 Map 做 id 查找；不要在外部再复制一遍全部 descriptor。

2. **store action 应按能力粒度拆分**  
   - `appSettingsStore.patchSettings` 使用 intent overlay，不必因一次 setting 变更重建 provider catalog。
   - `projectStore.updateProjectInputs` 只在 inputs 变化时更新 current project、project list 和 renderer 投影。
   - `sessionStore.reset` 联合 reset 多个子 store，但应仅在明确切换到空会话或切换项目时使用。

3. **event handler 必须稳定**  
   - `useIpcEventBridge` 中的 subscribe 工厂集中在 bootstrap 模块；`useSyncCapturesFromSnapshot` 用 useCallback 保证签名稳定。
   - cleanup 必须成对释放：conversation 批次器、所有 unsubscribe、shell commands、permission session。

4. **异步 action 竞态**  
   - `terminalStore.refreshEntries` 用 request scope fingerprint 判断是否为最晚请求；失败时也保留追加项。
   - `sessionRecordStore` 用 revision epoch/n 保证 older snapshot 不会覆盖 newer one。
   - `appSettingsStore` 用 intents + revision tracking 处理 owner-write 与 main 推送之间的竞态。

5. **避免订阅泄漏**  
   - 不要在各组件内部独立 `ipcRenderer.on(...)`；统一走 bootstrap subscription modules。
   - 切会话时应销毁旧 session 的消息批处理器，并重新初始化 capture projection 的 project-scoped context。

[本节提供通用指导，不直接分析具体代码段]

## 常见问题排查

### 问题 1：store 状态不同步

**表现**：main 已更新，但 renderer store 仍是旧值。

**可能原因**：
- 订阅尚未连接：在 bootstrap 前直接读取 store。
- 事件被 session gate 过滤：只有 `isActiveSessionScope` 的 event 才写 active store。
- settings 变更用了 `adoptSettingsChange` 但 revision 没更新，导致 merge 被忽略。
- projectStore 的 `updateProjectInputs` 做了 shallow equality，相等 input 列表不会触发更新。

**排查方向**：
- 确认 `useIpcEventBridge` 已执行，且 `captureProjection.hydrate()` 成功。
- 检查 incoming event 的 `projectId/sessionId` 是否匹配当前 `projectStore.currentSessionId`。
- 对 settings，打印 `hydrated`、`providerCatalog`、`settings` 的 revision。

**章节来源**
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)
- [stores/projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)
- [stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

### 问题 2：IPC event 丢失或重复

**表现**：某些事件没有出现，或多次触发了相同的更新。

**可能原因**：
- 使用了未声明的 IPC channel，被 preload reject。
- 组件卸载时没有调用 `unsubscribe()`。
- 会话切换重建 bridge 时，未等待上一次的 subscription cleanup 完成。
- conversation 高频事件依赖 batcher，未在 cleanup 中 `disposeBatcher()`。

**修复建议**：
- 始终通过 `window.electronAPI` 和 shared channel 白名单调用。
- 在自定义 effect 中记住 `electronAPI.events.subscribe(...)` 的返回函数并 cleanup。
- 不在多个组件里同时订阅同一领域事件；统一使用 bootstrap subscription modules。

**章节来源**
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [bootstrap/useIpcEventBridge.ts:45-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L45-L105)

### 问题 3：snapshot 替换后组件不更新

**表现**：`ContextSnapshot` 更新后，captures 或 transcript 不变化。

**排查清单**：
- `useSyncCapturesFromSnapshot` 是否接收到了新的 snapshot？
- 是否传入 empty captureDescriptors？此时会清空 captures。
- 是否存在 active run？active run 下会直接替换 captures，而不是 merge。
- `captureStore.setCaptures` 后 selector 是否指向了 `state.captures`？

**章节来源**
- [bootstrap/useIpcEventBridge.ts:20-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L20-L44)
- [bootstrap/captureSubscriptions.ts:29-62](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L29-L62)

### 问题 4：异步 action 竞态导致乱序结果

**表现**：terminal log 刷新后丢条目，或 history 被旧回复覆盖。

**典型场景**：
- 用户在刷新过程中仍然产生新的 append entry。
- 在会话切换后旧 request 返回。
- 多个 settings patch 并发，commit 顺序不确定。

**现有防护**：
- `terminalStore.refreshEntries` 对比 latest state 的 scope、sessionId、projectId、runId。
- `sessionRecordStore` 用 revision epoch+n 过滤旧 snapshot。
- `appSettingsStore` 使用 intent id 和 result revision settle。

**建议**：
- 不要在异步回调中假设 store 仍是发起时的值；始终以 `get().*` 重新读取最新状态。
- 对 long-running 操作保存 cancellation token 或使用 isCurrent check。

**章节来源**
- [stores/terminalStore.ts:72-188](file://src/renderer/stores/terminalStore.ts#L72-L188)
- [stores/sessionRecordStore.ts:1-123](file://src/renderer/stores/sessionRecordStore.ts#L1-L123)
- [stores/appSettingsStore.ts:20-88](file://src/renderer/stores/appSettingsStore.ts#L20-L88)

### 问题 5：useEffect cleanup 遗漏

**表现**：切换会话后仍有旧会话事件继续写 store，造成越界数据。

**重点检查**：
- 是否在组件内自行订阅了 `ipcRenderer` 或 `electronAPI.events` 但没有返回 cleanup。
- 是否重复调用 `useIpcEventBridge` 但未区分活跃作用域。
- 是否在 custom subscription 中调用了 `conversation.disposeBatcher()`。

**章节来源**
- [bootstrap/useIpcEventBridge.ts:45-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L45-L105)

## 使用示例指引

### 示例 1：监听 capture progress

1. 通过 `useIpcEventBridge` 注册的 `subscribeCaptureStatusChanged` 获取 `ContextSnapshot`。
2. 事件经 `projectScopedContext` 写入 `useSessionProjectionStore` 的对应 session projection。
3. 若属于活跃会话，更新 `useCaptureStore.contextSnapshot`。
4. `useSyncCapturesFromSnapshot` 根据是否有 active run 替换或合并 `useCaptureStore.captures`。
5. 使用 `useCaptureStore((s) => s.captures)` 的 selector 触发组件更新。

**章节来源**
- [bootstrap/useIpcEventBridge.ts:20-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L20-L44)
- [bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

### 示例 2：settings changed 时刷新 provider catalog

1. 当 settings view 到达时，settings store 会通过 `adoptSettingsChange` 或 `hydrate` 更新 `hydrated` 和 `settings`。
2. provider catalog 在首次 hydration 中与 settings 一起拉取。
3. 如果 catalog 不存在且 view sync 触发读取，会并行调用 `settings.getProviderCatalog()`。
4. 需要显式刷新 catalog 时，可调用 `refreshSettings` 或在 UI 中触发设置加载流程。
5. 组件订阅 `useAppSettingsStore((s) => s.providerCatalog)` 以响应目录变化。

**章节来源**
- [stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

### 示例 3：session turn settled 时更新 transcript pointer

1. 对话事件经过 `conversationSubscriptions` 和 `sessionSubscriptions` 进入。
2. terminal 类事件（turn settled）应写入 `useConversationStore` 的时间线、reasoning summaries 或 monotonic stopped ids。
3. 如果使用 session projection，应通过 `useSessionProjectionStore.projectConversationTerminal` 标注 turn。
4. 如果后续还有 late usage，可使用 `markConversationTurnTerminal(turnId, awaitLateUsage)` 延迟结算。
5. transcript 组件通过 selector 读取 timeline 和 reasoning summaries，实现最终一致性。

```mermaid
flowchart TD
    ConvEvent["对话事件"] --> Assembler["conversation pipeline"]
    Assembler --> ConversationStore["useConversationStore"]
    Assembler --> ProjectionStore["useSessionProjectionStore.projectConversationTerminal"]
    UsageUpdate["晚期 usage event"] --> MarkTerminal["markConversationTurnTerminal"]
    MarkTerminal --> Transcript["transcript 组件 selector"]
    ConversationStore --> Transcript
    ProjectionStore --> Transcript
```

**图表来源**
- [stores/sessionProjectionStore.ts:53-114](file://src/renderer/stores/sessionProjectionStore.ts#L53-L114)
- [stores/sessionStore.ts:21-54](file://src/renderer/stores/sessionStore.ts#L21-L54)

**章节来源**
- [stores/sessionProjectionStore.ts:1-160](file://src/renderer/stores/sessionProjectionStore.ts#L1-L160)
- [stores/sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)

## 结论
renderer 的状态管理采用多层投影模型：

- **布局层**：`layoutStore` 是可视布局投影，受 AppSettings hydrate 和用户交互共同驱动。
- **项目层**：`projectStore` 是项目与当前会话的选择投影，也是大多数 bootstrap subscription 的作用域依据。
- **会话层**：`sessionStore` 是活跃 run、usage 和 conversation preparation 的运行时投影。
- **设置层**：`appSettingsStore` 是 settings view、intent overlay 和 provider catalog 的聚合投影。
- **终端层**：`terminalStore` 是过滤后的 runtime log 展示投影。
- **会话缓存层**：`sessionProjectionStore` 是历史会话 conversation、workflow、trace、capture snapshot 的键控缓存。

IPC 事件通过 `useIpcEventBridge` 集中安装与释放，通过 preload `rdcIpc` 进行通道校验。store 不是 main object 的引用代理，而是可被 snapshot 替换或增量更新的 UI 投影。为保证可靠性和性能，应以 session scope 为边界、按能力拆分 action、维护稳定的 event handler，并对异步竞争和 lifecycle cleanup 保持严格约定。