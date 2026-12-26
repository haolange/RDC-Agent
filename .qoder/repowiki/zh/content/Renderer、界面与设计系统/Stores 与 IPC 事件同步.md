# Stores 与 IPC 事件同步

<cite>
**本文引用的文件**
- [src/preload/index.ts](file://src/preload/index.ts)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts)
- [src/renderer/app/bootstrap/captureSubscriptions.ts](file://src/renderer/app/bootstrap/captureSubscriptions.ts)
- [src/renderer/app/bootstrap/permissionSubscriptions.ts](file://src/renderer/app/bootstrap/permissionSubscriptions.ts)
- [src/renderer/app/bootstrap/conversationSubscriptions.ts](file://src/renderer/app/bootstrap/conversationSubscriptions.ts)
- [src/renderer/app/bootstrap/sessionSubscriptions.ts](file://src/renderer/app/bootstrap/sessionSubscriptions.ts)
- [src/renderer/app/bootstrap/shellSubscriptions.ts](file://src/renderer/app/bootstrap/shellSubscriptions.ts)
- [src/renderer/app/storesReset.ts](file://src/renderer/app/storesReset.ts)
- [src/renderer/stores/layoutStore.ts](file://src/renderer/stores/layoutStore.ts)
- [src/renderer/stores/projectStore.ts](file://src/renderer/stores/projectStore.ts)
- [src/renderer/stores/sessionStore.ts](file://src/renderer/stores/sessionStore.ts)
- [src/renderer/stores/settingsStore.ts](file://src/renderer/stores/settingsStore.ts)
- [src/renderer/stores/terminalStore.ts](file://src/renderer/stores/terminalStore.ts)
- [src/renderer/stores/workspaceStore.ts](file://src/renderer/stores/workspaceStore.ts)
- [src/renderer/stores/sessionLru.ts](file://src/renderer/stores/sessionLru.ts)
- [src/renderer/stores/sessionTraceLoad.ts](file://src/renderer/stores/sessionTraceLoad.ts)
- [src/renderer/stores/sessionLifecycle.ts](file://src/renderer/stores/sessionLifecycle.ts)
- [src/renderer/stores/workflowStore.ts](file://src/renderer/stores/workflowStore.ts)
- [src/renderer/stores/conversationStore.ts](file://src/renderer/stores/conversationStore.ts)
- [src/renderer/stores/composerModelDraftStore.ts](file://src/renderer/stores/composerModelDraftStore.ts)
- [src/renderer/stores/planReviewStore.ts](file://src/renderer/stores/planReviewStore.ts)
- [src/renderer/hooks/useIpcEventBridge.ts](file://src/renderer/hooks/useIpcEventBridge.ts)
- [src/renderer/hooks/useSyncCapturesFromSnapshot.ts](file://src/renderer/hooks/useSyncCapturesFromSnapshot.ts)
- [scripts/session-profile.mjs](file://scripts/session-profile.mjs)
- [scripts/lib/requestSnapshots.mjs](file://scripts/lib/requestSnapshots.mjs)
- [scripts/lib/sessionCompactions.mjs](file://scripts/lib/sessionCompactions.mjs)
- [scripts/lib/sessionPermissions.mjs](file://scripts/lib/sessionPermissions.mjs)
- [scripts/lib/workProcessMotion.mjs](file://scripts/lib/workProcessMotion.mjs)
- [scripts/replay-verdicts.mjs](file://scripts/replay-verdicts.mjs)
</cite>

## 目录
1. [简介](#简介)
2. [整体数据流模型](#整体数据流模型)
3. [项目结构概览](#项目结构概览)
4. [核心 Store 职责](#核心-store-职责)
5. [工作区与会话生命周期](#工作区与会话生命周期)
6. [IPC 事件同步机制](#ipc-事件同步机制)
7. [捕获快照同步逻辑](#捕获快照同步逻辑)
8. [会话统计与回放裁决校验](#会话统计与回放裁决校验)
9. [性能约束与优化建议](#性能约束与优化建议)
10. [常见问题排查](#常见问题排查)
11. [结论](#结论)

## 简介
本文说明 renderer 层的状态管理、IPC 事件同步、工作区投影以及会话启动清理边界，覆盖 `layoutStore`、`projectStore`、`sessionStore`、settings store、`terminalStore`，并新增 `workspaceStore`、`sessionLru`、`sessionTraceLoad` 和 bootstrap 拆分组件。目标是让读者能够回答：

- 哪些状态由用户操作写入，哪些由 main 推送驱动；
- 为什么这些 store 是“投影”而不是主进程对象的引用代理；
- `useIpcEventBridge` 如何把 channel、typed event handler、初始 hydration 和 cleanup 统一到同一个 effect；
- session 切换时 workspace、usage、conversation snapshot、trace cache 如何恢复；
- 大型 transcript/capture 数据和 event handler 应如何避免全量重建、泄漏与竞态。

## 整体数据流模型
UI 更新仍遵循“交互 → local action → IPC → main domain service → event → store projection → component re-render”，但本次变更把 bootstrap 责任拆到多个模块，并由 session lifecycle 统一管理按作用域的 store 恢复。

```mermaid
flowchart TD
    User["用户交互<br/>按钮、拖拽、输入、设置、tab 切换"] --> Action["Zustand store action"]
    Action --> Persist{"需要写回主进程？"}
    Persist -->|命令或订阅初始化| Bridge["window.electronAPI / rdcIpc"]
    Persist -->|只读本地 state| Render["store selector 通知"]
    Bridge --> Main["main IPC handler"]
    Main --> Event["IPC event、查询结果或 push"]
    Event --> Surface["useSessionSurfaceBootstrap<br/>usage / workflow / conversation history"]
    Event --> ChannelBridge["useIpcEventBridge<br/>channel → subscription factory"]
    ChannelBridge --> Workspace["workspaceStore.attachWorkspace"]
    ChannelBridge --> Capture["captureProjection / useSyncCapturesFromSnapshot"]
    ChannelBridge --> Session["projectStore / sessionStore"]
    Surface --> Project["projectStore / workflowStore / conversationStore"]
    Surface --> Usage["sessionStore.usage"]
    Usage --> Terminal["terminalStore.refreshEntries"]
    Render --> Component["组件重新渲染"]
```

要点：
- 本地 action 应是快速、幂等且可被 UI 乐观消费的；只有涉及持久化、会话作用域或跨进程一致性时才跨过 bridge。
- preload 仍然维护通道白名单；renderer bootstrap 通过 `window.electronAPI` 调用 invoke/subscribe，不直接触碰 Node API。
- `useIpcEventBridge` 负责统一安装各领域 subscription，并把事件投影到 project、capture、settings、conversation、workflow、terminal、device 等 store。
- `useSessionSurfaceBootstrap` 负责一次 session id 的 usage、workflow 状态、conversation history 与 trace 加载，而不仅仅是注册 channel。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [src/renderer/app/bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

## 项目结构概览
Renderer 的状态和事件链路可归纳为五类。

| 分层 | 职责 | 主要实现位置 |
|---|---|---|
| Domain stores | 保存布局、项目、会话运行期、终端日志、工作区 tab 状态 | `stores/*.ts` |
| Bootstrap | 按 channel 安装订阅、创建 session surface 读取、收集错误日志并释放 listener | `app/bootstrap/*.ts` |
| Lifecycle | 激活、切换、遗忘 session 的 conversation/workflow/capture/usage 等 slice | `stores/sessionLifecycle.ts` |
| LRU 和 trace | 缓存多 session slice、按 session 懒加载 trace，并与 reduced motion 协作 | `stores/sessionLru.ts`、`stores/sessionTraceLoad.ts` |
| Services | 纯计算，如 capture snapshot 合并、时间线组装 | `services/*` |

```mermaid
graph TB
    App["应用入口"] --> Bridge["useIpcEventBridge"]
    App --> Surface["useSessionSurfaceBootstrap"]
    Bridge --> Perm["permissionSubscriptions"]
    Bridge --> Conv["conversationSubscriptions"]
    Bridge --> Cap["captureSubscriptions"]
    Bridge --> Sess["sessionSubscriptions"]
    Bridge --> Shell["shellSubscriptions"]
    Bridge --> LS["layoutStore"]
    Bridge --> PS["projectStore"]
    Bridge --> SS["sessionStore"]
    Bridge --> CS["captureStore"]
    Bridge --> Settings["appSettingsStore"]
    Bridge --> TS["terminalStore"]
    Surface --> Wf["workflowStore"]
    Surface --> ConvStore["conversationStore"]
    Surface --> Tl["terminalStore"]
    Workspace["workspaceStore + sessionLru"] --> Surface
    Trace["sessionTraceLoad"] --> Wf
```

**图表来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [src/renderer/stores/workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)
- [src/renderer/stores/sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [src/renderer/stores/workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)

## 核心 Store 职责
本节不再把每个 store 视为 main object 的引用代理，而是按“当前作用域的一次投影”说明字段、更新来源和主要消费者。

### layoutStore：可视布局投影
`useLayoutStore` 维护左侧栏、右侧面板、终端抽屉高度和折叠记忆，并通过 settings patch 尝试持久化。

| 字段 | 类型 | 职责 | 更新来源 | 主要使用者 |
|---|---|---|---|---|
| `leftSidebarCollapsed` | `boolean` | 左侧边栏折叠态 | 用户交互；`hydrateFromSettings` | 工作区容器、侧边栏 |
| `rightPanelCollapsed` | `boolean` | 右侧面板折叠态 | 用户交互；`hydrateFromSettings` | 右侧面板 |
| `leftSidebarWidth` / `rightPanelWidth` | `number` | 当前宽度 | 拖拽；hydrate 后 clamp | 工作区尺寸计算 |
| `terminalHeight` | `number` | 终端抽屉高度 | 拖拽；hydrate 后 clamp | 终端抽屉 |
| `hydrateFromSettings` | function | 用 AppSettings 中的 layout 填充投影 | 应用启动 | 所有布局 consumers |
| `persistLayout` | async function | 调用 settings patch | mutation 完成后 | 布局 action |

设计要点：
- width/height 会做 min/max clamp，防止浏览器自动化或异常交互产生非法尺寸。
- `hydrateFromSettings` 还会把收起分支映射为固定收起宽度。
- `persistLayout` 失败仅 warn，不影响内存中的布局投影。
- layout store 不持有 project/session/capture 业务数据。

**章节来源**
- [src/renderer/stores/layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)

### projectStore：项目选择与会话作用域
`useProjectStore` 维护 project/sessions/currentProject/currentSessionId/rightRailTarget，并以 `currentSessionId` 作为大多数 bootstrap subscription 的作用域 gate。

| 字段 | 类型 | 职责 | 更新来源 | 主要使用者 |
|---|---|---|---|---|
| `projects` | `ProjectRecord[]` | 已知项目列表 | main 推送 / sidebar loader | 侧边栏、导航 |
| `sessions` | `SessionRecord[]` | 已知会话列表 | main 推送 / sidebar loader | 侧边栏 |
| `currentProject` | `ProjectRecord \| null` | 当前选中项目 | 用户选择、sidebar loader | 权限 scope、session bootstrap |
| `currentSessionId` | `string \| null` | 当前活动会话 | 用户切换、reset | event gate、surface bootstrap |
| `rightRailTarget` | `'project' \| 'session'` | 右侧面板目标 | 用户切换 | right rail |
| `projectInputs` | `ProjectInputRecord[]` | 项目输入项投影 | main event / setter | transcript 面板 |

`updateProjectInputs` 只做 projectId 匹配与 shallow content comparison，避免相等列表反复触发 update。该 store 应被视为一次可由 main reset 的项目域投影，而不是一次 remote reference。

**章节来源**
- [src/renderer/stores/projectStore.ts:1-97](file://src/renderer/stores/projectStore.ts#L1-L97)

### sessionStore：会话运行期投影
`useSessionStore` 维护活跃 run 的呈现信息、context usage 增量、对话准备阶段、terminal turn marker，并在 session 切换时联合重置自身及其它子 store。

| 字段 | 类型 | 职责 | 更新来源 |
|---|---|---|---|
| `currentRun` | `RunSummary \| null` | 当前 run 展示信息 | run status / usage events |
| `currentRunUsage` / `lastKnownUsage` / `usageStale` | context usage fields | token usage 增量投影 | usage event |
| `preparedTurnContext` | context 摘要投影 | prepare phase 可复用上下文 | conversation prepare |
| `conversationPreparationPhase` | enum | 对话准备阶段 | conversation event |
| `conversationTerminalTurnId` | string? | 最后一个 terminal turn | markConversationTurnTerminal |

`reset()` 清空 currentSessionId、rightRailTarget，并重设 capture/conversation/workflow/usage；它是切换到空 session 时的协同重置点。

**章节来源**
- [src/renderer/stores/sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)

### settings store：最终设置投影与 intent overlay
settings store（简称 settings store）同时保存最终 settings view、provider catalog、hydration 标志、system theme、pending intent overlay 和 settings view syncer。它暴露 `patchSettings`、`adoptView`、`adoptSettingsChange`、`reloadSettings`、`refreshSettings` 等高层语义。

关键语义：
- `settings` 永远是对 main `SettingsView` 做一次 join，并按本地 pending intent overlay，因此它是一个可 snapshot 替换或增量合并的投影。
- `patchSettings` 应先乐观更新本地 view，再调用 `electronAPI.settings.patch`；fail path 要转换为 intent fail 并保留原始错误。
- 首次 hydrate 可与 provider catalog 一起初始化；catalog 缺失且 view sync 决定刷新时可并行拉取。

**章节来源**
- [src/renderer/stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

### terminalStore：运行时日志投影
`useTerminalStore` 提供按 app/session/run/all 过滤、namespace/severity 过滤、query/density 过滤和分页能力，并通过 `runtimeLog.list` 刷新。

| 字段 | 类型 | 职责 | 更新来源 |
|---|---|---|---|
| `isOpen` | `boolean` | 终端抽屉开关 | UI 点击 |
| `scopeFilter` | enum | app/session/run/all | 过滤器 |
| `namespaceFilter` / `severityFilter` | enums | 命名空间与严重级别 | 过滤器 |
| `density` | enum | 显示密度 | 工具栏 |
| `sessionId/projectId/runId` | string? | 终端作用域上下文 | `setActiveContext` |
| `entries` | `RuntimeLogEntry[]` | 当前过滤条目 | append / refresh |
| `followOutput` | `boolean` | 自动跟随新日志 | UI |
| `expandedEntryIds` | string[] | 展开行 | toggle |

`refreshEntries` 应在发起请求时记录 scope 指纹，并用它判断返回响应是否仍是“最晚请求”；success 和 failure 路径都应尽量保留会话期间追加的 entry。

**章节来源**
- [src/renderer/stores/terminalStore.ts:1-188](file://src/renderer/stores/terminalStore.ts#L1-L188)

## 工作区与会话生命周期
新增的工作区和会话切片缓存使“当前页面只有一个投影”的概念更加严格。

### workspaceStore：项目维度的 tab、active 与 views
`useWorkspaceStore.current` 保存一个 `Entry`，其中包含 sessionId、value (`SessionWorkspace`)、loaded、recent attachment、actions 和 change wrapper。

职责包括：
- `tabs` 表示打开页签；`active` 表示当前标签；`views` 保存视图级滚动、缩放等投影数据；
- `draft`、`steering`、`schema` 等属于 `SessionWorkspace`，代表会话级编辑器状态；
- `attachWorkspace(sessionId, api, fail)` 建立 session × tab 作用域，先以 empty projection 发布，再通过 `api.readWorkspace` 回填；
- `openTab/closeTab/open/select/update/view` 构成基于 `workplaceKey(tab)` 的稳定 key；view map 超过 1500 个键时会淘汰最旧视图；
- attach 返回 cleanup，用于把 `current` 置空并停止后续 save。

注意：tab 限制、view evict、readWorkspace 失败后的 blocked mode、以及 `change` 中跳过 value equality 的判断，都是减少重渲染和无效 persistence 的关键行为。

**章节来源**
- [src/renderer/stores/workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)

### sessionLru：session × slice 的多值缓存
`sessionLru.ts` 定义了 `SessionCacheState<Slice>`：`activeSessionId`、`bySessionId`、`lruOrder`，并提供：

- `activateSessionSlice`：保存 outgoing active slice，按 lru 插入 new active，然后按 `MAX_SESSION_CACHE_SIZE` 和非保护条件淘汰过期 slice；
- `updateSessionSlice`：更新 one session slice，仅在它是 active 时才把切片提升为顶层字段；
- `applyActiveSlicePatch`：active session 的普通 patch 也会落回 `bySessionId[activeSessionId]`；
- `removeSessionSlice`：删除 session，如果它是 active，则切回 empty slice。

默认最大缓存大小为 16；`isProtected` 通常用来保护 active 或当前正在使用的会话切片，避免切换回旧会话时丢失 trace、conversation 或 capture 状态。

**章节来源**
- [src/renderer/stores/sessionLru.ts:1-143](file://src/renderer/stores/sessionLru.ts#L1-L143)

### sessionTraceLoad：按需加载 trace 与 reduced motion 协作
`loadSessionTrace(sessionId, options?)` 在 `force` 未开启时去重重复读取，使用 `RevisionLanes` 保证后续 read 或 push 会让旧答案失效。成功后写入 `useWorkflowStore` 对应 session 的 trace presentation；失败则记录 `failSessionTraceLoad`，并在 finally 中删除 in-flight promise。

配合工作区阅读位置时：
- `useReadingPosition` 从 `useWorkspaceStore` 读取 sessionId 和 tab key，保存当前页面的滚动位置；
- 页面进入动画会检查 `prefersReducedMotion()`；如果启用了降低动效，则以无动画方式恢复阅读位置；
- 因此，“reduced motion 下位置计算未跳过”不是指 trace 不加载，而是指视差、animate 和过渡应被跳过，但仍需完成位置 restore。

**章节来源**
- [src/renderer/stores/sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [src/renderer/app/useReadingPosition.ts:1-75](file://src/renderer/app/useReadingPosition.ts#L1-L75)

### sessionLifecycle：会话激活、切换与 forget
`hydrateLoadedSessionSurface` 负责把后端历史 message 与 plan review 写入 conversation/planReview store，并在必要时无条件激活目标 session。

`activateSessionStores(null)` 会把 conversation/workflow/capture/session 四个 store 的 activeSessionId 置空，是“没有当前会话”的路径入口。

`switchSessionStores` 先把 previous session 标记为“已离开但仍有缓存”，再把 next session 标记为 active，随后清空 transcript 的 `surfaceSessionId`，并调用 composer context reset，避免上一个会话的临时 composer draft 影响下一个会话。

`forgetSessionStores` 依次移除 conversation、workflow、trace、capture、session slice；trace 卸载由 `forgetSessionTrace` 一并处理，从而释放 lane 和 inFlightLoads。

**章节来源**
- [src/renderer/stores/sessionLifecycle.ts:1-69](file://src/renderer/stores/sessionLifecycle.ts#L1-L69)

## IPC 事件同步机制

### preload bridge：rdcIpc 与 electronAPI 分工
preload 脚本是唯一向 renderer world 暴露的安全 IPC 桥：

- `platform`：运行平台字符串；
- `invoke(channel, ...args)`：走 shared channel guard 的调用；
- `subscribe(channel, callback)`：返回 cleanup 函数；
- `getPathForFile(file)`：对 webUtils 的安全包装。

renderer bootstrap 通过 `window.electronAPI.events.onXxx / getXxx` 调用具体通道，因此 bootstrap 不再直接访问底层 RDC agent runtime，但仍然受到共享通道白名单的保护。

| 维度 | 行为 |
|---|---|
| 通道校验 | 来自 preload 的 invoke/subscribe 受 shared channels guard 保护 |
| error 传播 | electron 底层 reject 向上抛给上层 typed error |
| 生命周期 | subscribe 返回值必须由 bootstrap 在 effect cleanup 中调用 |
| 安全性 | preload 不引入 fs/path/child_process |

**章节来源**
- [src/preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)

### useIpcEventBridge：channel → eventHandler 的统一安装点
`useIpcEventBridge(options)` 现在是一个“通道安装器”：

1. 通过 `optionsRef` 引用最新的 bootstrap options，允许 effect 内部异步 handler 访问最新 settings/modal/window handlers。
2. 从 settings store 取出 `setSystemTheme`，并用 ref 转发以避免 stale listener。
3. 订阅 permission、session record changed、run usage、trace projection。
4. 用 `createCaptureProjection(electronAPI, syncCaptures)` 建立 two-level 投影，并把 initial hydration 暂存到 `hydrateCapturesRef`。
5. 订阅 conversation、capture status changed、run status changed、device status changed、project inputs、opened capture state、runtime log appended、app theme changed、shell commands。
6. effect cleanup 依次清空 hydration reference、dispose conversation batcher、release 每一个 unsubscribe、并关闭 shell command 监听。
7. 第二个 effect 在 `activeSessionId` 变化时调用 `hydrateCapturesRef.current?.()`，使 capture/devices/context/opened capture 随 session 作用域重新获取。

值得注意的是：**它不再直接内联 conversationSubscriptions/captureSubscriptions/sessionSubscriptions 的具体订阅体**；这些模块各自负责自己的 channel、scope gate 和 release。bridge 的职责退化为按 dependency graph 组织订阅、分发项目作用域、并执行统一 cleanup。

```mermaid
sequenceDiagram
    participant Hook as "useIpcEventBridge"
    participant Perm as "permissionSubscriptions"
    participant Sess as "sessionSubscriptions"
    participant Conv as "conversationSubscriptions"
    participant Cap as "captureSubscriptions"
    participant Shell as "shellSubscriptions"

    Hook->>Perm: subscribePermissionState(electronAPI)
    Hook->>Sess: subscribeSessionRecordChanged()
    Hook->>Sess: subscribeRunUsageChanged()
    Hook->>Sess: subscribeTraceProjectionChanged()
    Hook->>Cap: createCaptureProjection(electronAPI, syncCaptures)
    Cap-->>Hook: { projectScopedContext, projectScopedOpenedCapture, hydrate }
    Hook->>Cap: hydrate()（当 activeSessionId 变化时）
    Hook->>Conv: subscribeConversation()
    Hook->>Cap: subscribeCaptureStatusChanged(projectScopedContext)
    Hook->>Sess: subscribeRunStatusChanged()
    Hook->>Cap: subscribeDeviceStatusChanged()
    Hook->>Sess: subscribeProjectInputsChanged()
    Hook->>Sess: subscribeProjectInputsError(tForward)
    Hook->>Hook: onOpenedCaptureStateChanged(projectScopedOpenedCapture)
    Hook->>Shell: subscribeRuntimeLogAppended()
    Hook->>Shell: subscribeAppThemeChanged(setSystemTheme)
    Hook->>Shell: subscribeShellCommands(options)
    Note over Hook: cleanup：丢弃 hydrateRef、dispose batcher、unsubscribe all
```

**错误处理原则**：
- 单条 subscription 内部的 promise catch 通常忽略非致命网络或权限错误。
- main 返回的错误通过上层 typed error、notify 或 toast 表达。
- terminal 的 refresh path 明确 warn 并在失败 path 尽量保留追加日志。
- settings patch 失败转为 intent fail，不吞掉原始 error。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [src/renderer/app/bootstrap/shellSubscriptions.ts:1-54](file://src/renderer/app/bootstrap/shellSubscriptions.ts#L1-L54)

### useSessionSurfaceBootstrap：session surface 读取与 usage lane
`useSessionSurfaceBootstrap(shellReady)` 与事件订阅互补：

- 第一个 effect 根据 currentProject/currentSessionId/currentRun 更新 terminal active context，并立即 `refreshEntries`。
- 第二个 effect：
  - 无 sessionId 时调用 `activateSessionStores(null)`；
  - 总是激活 workflow 的 session，避免“右轨 projection 不在任何 slice 上”的问题；
  - shell 未 ready 时不拉取 history；
  - 用 `RevisionLanes('surface')` 开始一次 workflow 状态读取、`loadSessionTrace` 和 conversation history 拉取；
  - 若 conversation 已经加载过同 session 历史则跳过；
  - cleanup 调用 `reads.forget('surface')`，并只在 `historyLoadingSessionId === sessionId` 时才清标；
- 第三个 effect 使用 `'usage'` lane 读取 session/workflow usage，并根据 current run id 决定是否传 runId。

这套 design 确保：**一次 session 的 surface load 和 usage read 是同一 bootstrap 的两个 lane，后到的 session 会使先前 read 失效**。

**章节来源**
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)

### captures 的两级投影与 opened capture
`captureSubscriptions.createCaptureProjection` 返回三个成员：

| 方法 | 职责 |
|---|---|
| `projectScopedContext` | 写入 `captureStore.setSessionContextSnapshot(sessionId, payload, captureDescriptors)`；若处于 active scope，再更新全局 contextSnapshot 并触发 `syncCapturesFromSnapshot` |
| `projectScopedOpenedCapture` | 写入 `captureStore.setSessionOpenedCapture(sessionId, payload)`，active session 同时更新 `openedCapture` |
| `hydrate` | 加载 device list，并在存在 currentProject+currentSessionId 时主动查询 opened capture 和 context snapshot |

`subscribeCaptureStatusChanged` 拿到 `scoped` 后，先用 `isActiveSessionScope(scoped)` 做 gate，再从 context API 取得完整 snapshot，包装成 `SessionScopedPayload`，交给 `projectScopedContext`。

**章节来源**
- [src/renderer/app/bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

## 捕获快照同步逻辑

### useSyncCapturesFromSnapshot：snapshot → captures 投影
`useSyncCapturesFromSnapshot` 返回 memoized callback，把 `ContextSnapshot.captureDescriptors` 投影进 capture store：

| 输入场景 | 行为 | 原因 |
|---|---|---|
| snapshot.captureDescriptors 为空 | `setCaptures([])` | 当前 session 不存在捕获描述符 |
| `sessionStore.currentRun` 存在 | 直接用 snapshot.captureDescriptors 替换 | active run 代表完整回放上下文，不需要增量 merge |
| 没有 active run | `mergeCapturesWithSnapshot(current.captures, snapshot)` | 保留 UI 已有的增量捕获状态 |

这个 hook 的职责仅限于 captures 列表；capture lease、replay、device capability 由上层 domain service 管理。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L44)

### 快照 vs 增量 vs 列表 vs lease/replay/device capability

| 概念 | 含义 | UI 关系 |
|---|---|---|
| `ContextSnapshot.captureDescriptors` | session/project 的捕获描述符快照 | 生成 captures 投影 |
| `CaptureDescriptor[]` | renderer captureStore 列表 | transcript 和 capture panel 的数据源 |
| `openedCapture` | 当前已打开捕获详情 | 详情面板 |
| `contextSnapshot` | 最近一次快照的全局对象 | 触发 captures sync、session projection |
| capture lease | 上层 domain service | 决定 UI 能否进入 playback |
| capture replay | 上层 domain service | 播放画面和时间轴 |
| device capability | device store/runtime service | 决定可用的 capture UI 按钮 |

`mergeCapturesWithSnapshot` 的复杂度为 O(n+m)，按 id 做查找和补充；不要在外层再次复制整个 descriptor 数组。

**章节来源**
- [src/renderer/hooks/useSyncCapturesFromSnapshot.ts:1-100](file://src/renderer/hooks/useSyncCapturesFromSnapshot.ts#L1-L100)

## 会话统计与回放裁决校验
本组变更在 scripts 层增加了对会话运行结果的验证面，这些校验结果会反向指导 renderer 的 session/capture/knowledge 数据消费是否正确。

### session-profile：turn 结果、delegation、capsule、knowledge/web、investment、compaction
`scripts/session-profile.mjs` 读取已导出的 session 导出，输出以下分析结果：

| 字段 / 类别 | 校验内容 |
|---|---|
| turns | 逐个 session 的 agent、status、disposition、closingReview |
| delegation | delegation 目标和 capsule 填充情况 |
| knowledge/web | knowledge 与 web search 调用记录 |
| investment records | session 投资记录 |
| WorldState | kind、validity 等投影结果 |
| failures by code | failure code 分布 |
| compactions | compaction 数量与形态 |

这些字段用于确认：renderer 通过 session projection、workflow、conversation、knowledge、capture、usage store 消费的投影是否与 main 输出的 session 产物一致。

**章节来源**
- [scripts/session-profile.mjs:1-200](file://scripts/session-profile.mjs#L1-L200)

### 拆分后的 request snapshots 与 session 校验库
renderer-contract 校验被拆分为更细的可复用脚本：

| 脚本 | 职责 |
|---|---|
| `scripts/lib/requestSnapshots.mjs` | 构建/提交 render snapshot 请求 |
| `scripts/lib/sessionCompactions.mjs` | 解析并输出 session compaction |
| `scripts/lib/sessionPermissions.mjs` | 输出 session permission 记录 |
| `scripts/lib/workProcessMotion.mjs` | work-process 呈现与 motion 相关数据的比较 |
| `scripts/replay-verdicts.mjs` | 回放 verdict 读取与对比 |

这种拆分让 `session-profile.mjs` 不必承担 snapshot 请求或回放裁决细节，也便于其它评测脚本直接复用。

**章节来源**
- [scripts/lib/requestSnapshots.mjs:1-200](file://scripts/lib/requestSnapshots.mjs#L1-L200)
- [scripts/lib/sessionCompactions.mjs:1-200](file://scripts/lib/sessionCompactions.mjs#L1-L200)
- [scripts/lib/sessionPermissions.mjs:1-200](file://scripts/lib/sessionPermissions.mjs#L1-L200)
- [scripts/lib/workProcessMotion.mjs:1-200](file://scripts/lib/workProcessMotion.mjs#L1-L200)
- [scripts/replay-verdicts.mjs:1-200](file://scripts/replay-verdicts.mjs#L1-L200)

## 性能约束与优化建议

1. **不要在每个 page 里各自创建 subscribe factory**  
   所有 `window.electronAPI.*` 订阅应集中在 `useIpcEventBridge` 和各 `*Subscriptions` module。页面只应消费 Zustand selector。

2. **避免对 large transcript/capture data 做全量重建**  
   - `captureStore.updateCapture` 是增量 patch；`sessionProjectionStore` 通过 `bySessionId` 分键缓存；`sessionLru` 默认最多缓存 16 个 session slice。
   - `sessionTraceLoad` 只把 newest read/push 的 `SessionTracePresentation` 写入 `useWorkflowStore`，旧 lane 自动丢弃。
   - workspace `views` 超过 1500 个键时淘汰最旧视图，避免 DOM 或 JSON 状态无限增长。

3. **store action 应按能力粒度拆分**  
   - settings patch 使用 intent overlay，不应重建 provider catalog。
   - `projectStore.updateProjectInputs` 只做 shallow 比较和最小集合更新。
   - `sessionStore.reset` 联合多个子 store，但应仅在会话或 project 明确 reset 时调用。
   - `sessionLifecycle.activateSessionStores(null)` 用于无 active session 的情况；真实切换应由 `switchSessionStores` 控制。

4. **event handler 必须稳定，cleanup 必须成对**  
   - `useIpcEventBridge` 在每个 effect cleanup 中释放 `unsubscribePermissionState`、`unsubscribeSessionRecordChanged`、conversation batcher、所有 session/capture/shell 订阅。
   - `useSessionSurfaceBootstrap` 分别保管 `'surface'` 和 `'usage'` 两个 lane。
   - `useReadingPosition` 会在 reduced motion 下跳过动画，但仍取消 animation handle、MutationObserver、scroll/wheel/keydown/pointerdown listeners。
   - `workspaceStore.attachWorkspace` 返回 cleanup，把 `useWorkspaceStore.current` 还原为 null。

5. **异步 action 不能假设发起时的 state 仍然有效**  
   - terminal refresh 使用 scope fingerprint。
   - `sessionRecordStore` 用 revision epoch/n 过滤旧 snapshot。
   - settings store 使用 intent id + result revision settle owner-write 与 main 推送的冲突。
   - surface bootstrap 用 `read.isLatest` 拒绝已被新 session or newer read superseded 的结果。

6. **workspace、trace、usage 的 session boundary**  
   - workspace 只属于 `attachWorkspace(sessionId)` 对应的 entry。
   - trace only belongs to `loadSessionTrace(sessionId)` / `acceptPushedSessionTrace` / `forgetSessionTrace(sessionId)`。
   - usage 在 `useSessionSurfaceBootstrap` 中与 `'usage'` lane 绑定，并在 sessionId 变为 null 时 clear usage snapshot。

**章节来源**
- [src/renderer/stores/sessionLru.ts:1-143](file://src/renderer/stores/sessionLru.ts#L1-L143)
- [src/renderer/stores/sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [src/renderer/stores/workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [src/renderer/app/useReadingPosition.ts:1-75](file://src/renderer/app/useReadingPosition.ts#L1-L75)

## 常见问题排查

### 问题 1：hydration 后缺少 session trace
**表现**：session 已切换到正确 ID，但右侧 trace 面板为空或停留在上一次 trace。

**可能原因**：
- `useSessionSurfaceBootstrap` 的 `shellReady` 仍为 false，导致 skip history 与 trace load。
- `loadSessionTrace` 返回的 promise 已被 newer read 或 pushed projection 取代。
- `forgetSessionStores(sessionId)` 已在别处调用了 trace forget，但尚未重新 load。
- `activateSessionStores(nextSessionId)` 没有把 workflow/capture/conversation/session 的 activeSessionId 同步。

**排查方向**：
- 打印 `sessionTraceLoad` 的 inFlightLoads 和 workflow store 的 trace loading/failure states。
- 确认 `useSessionSurfaceBootstrap` 依赖 `[sessionId, shellReady]`，并在 sessionId 变化后重新读取。

**章节来源**
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [src/renderer/stores/sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [src/renderer/stores/sessionLifecycle.ts:42-69](file://src/renderer/stores/sessionLifecycle.ts#L42-L69)

### 问题 2：tab 切换丢失阅读位置
**表现**：在同一 session 的 chat/evidence/investigation tab 之间切换后，滚动位置没有恢复，或发生了不必要的位置写入。

**可能原因**：
- `useReadingPosition` 的 key 不是 `workspaceKey(active tab)`；如果 key 不稳定，每次渲染都会重建 observer。
- `active` 是新的，但没有在 views 中写入，也未在 MutationObserver 恢复后写出 target scroll。
- reduced motion 被启用后只禁用了动画，却没有跳过 scroll 保存或使用初始 `initial` view。
- component unmount 后没有 removeEventListener，造成多次保存冲突。

**排查方向**：
- 检查 `key === 'chat'` 时是否正确回到 `pane.nextElementSibling`。
- 在 scroll、wheel、keydown、pointerdown 回调中添加 `!target && body.isConnected && !pane.hidden` 守卫。
- 观察 `useWorkspaceStore.current.value.views` 中是否出现大于 1500 的 keys 并提前 evict。

**章节来源**
- [src/renderer/app/useReadingPosition.ts:1-75](file://src/renderer/app/useReadingPosition.ts#L1-L75)
- [src/renderer/stores/workspaceStore.ts:78-124](file://src/renderer/stores/workspaceStore.ts#L78-L124)

### 问题 3：old ipc handlers 泄漏
**表现**：切换 session 后仍收到上个 session 的事件、terminal 刷新了错误的 run、captures 被非 active session 覆盖。

**可能原因**：
- 组件自己调用过 `electronAPI.events.onXxx`，但没有记住返回的清理函数。
- 新 bridge 创建了新的 conversation batcher，但旧 instance 的 dispose 未被调用。
- `useSessionSurfaceBootstrap` 的 `'surface'` / `'usage'` lane 未在 cleanup 中 `forget`。
- workspace attach 组件未调用返回的 cleanup，导致旧 `entry` 残留于 `useWorkspaceStore.current`。

**修复建议**：
- 所有 event 订阅统一归入 `useIpcEventBridge` 或其 submodule。
- 自定义 subscriptions 必须在 return cleanup 中调用 `off/on.remove/removeAllListeners` 或等价方法。
- 切会话优先调用 `sessionLifecycle.switchSessionStores`，让 conversation/workflow/capture/session 的 activeSessionId、surfaceSessionId 和 composer context 保持一致。
- workspace 副作用只在 `attachWorkspace` 返回的清理函数中释放。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:70-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L70-L117)
- [src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts:54-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L54-L108)
- [src/renderer/stores/workspaceStore.ts:110-124](file://src/renderer/stores/workspaceStore.ts#L110-L124)

### 问题 4：reduced motion 下位置计算未跳过
**表现**：无障碍测试或低性能设备下，滚动计算仍触发动画或额外 frame。

**行为说明**：
- `useReadingPosition` 在 `page.animate` 前检查 `prefersReducedMotion()`；为 true 时不会调用 `page.animate`，也不会构造 entrance animation，但依然会正常恢复 scrollTop。
- reading position 不是 trace 数据本身；它不应阻止 trace、conversation history 或 terminal usage 的读取。
- CSS 层面的 transition、transform 动画已由 `design-reduced-motion.css` 控制，不应依赖 JS animation 实现视觉过渡。

**章节来源**
- [src/renderer/app/useReadingPosition.ts:20-45](file://src/renderer/app/useReadingPosition.ts#L20-L45)

### 问题 5：snapshot 替换后组件不更新
**表现**：`ContextSnapshot` 更新，但 captures 或 transcript 不变。

**排查清单**：
- `useSyncCapturesFromSnapshot` 是否被 `captureProjection.projectScopedContext` 调用？
- 是否在 empty captureDescriptors 场景中被误认为是 update 而非 clear。
- active run 是否存在？此时应直接替换，而不是 merge。
- selector 是否指向 `state.captures` 而非旧 snapshot 变量。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L44)
- [src/renderer/app/bootstrap/captureSubscriptions.ts:31-56](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L31-L56)

### 问题 6：store 拆分后的常见症状
| 症状 | 可能根因 | 推荐修复 |
|---|---|---|
| workspace 打开 tab 后没有 save | `attachWorkspace` 的 `blocked = true` | 检查 readWorkspace 失败后是否仍在 fail handler 里 |
| session trace 在切换后被清空 | `forgetSessionStores` 调用了 `forgetSessionTrace` | 下一轮 `useSessionSurfaceBootstrap` 应重新 `loadSessionTrace(sessionId)` |
| terminal 被非预期清空 | terminal active context 未及时随 `currentRun` 更新 | 让 `useSessionSurfaceBootstrap` 的第一个 effect 更新 `setActiveContext` 并 refresh |
| old subscription 继续写入 | 旧 page 未 cleanup 或在多个 component 里重复订阅 | 只使用 bootstrap modules，并把 `onXxx` 返回清理函数传给 useEffect |
| activity 状态不一致 | 直接改 store field 而非 `switchSessionStores`/`activateSessionStores` | 改用 `sessionLifecycle` 提供的动作 |

**章节来源**
- [src/renderer/stores/workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)
- [src/renderer/stores/sessionLifecycle.ts:1-69](file://src/renderer/stores/sessionLifecycle.ts#L1-L69)
- [src/renderer/app/storesReset.ts:1-28](file://src/renderer/app/storesReset.ts#L1-L28)

### 问题 7：会话统计与回放裁决不一致
**表现**：renderer 显示的 turn status、delegation、knowledge/web、investment 或 replay verdict 与 `session-profile`、`replay-verdicts` 的输出不一致。

**排查方向**：
- 核对 `session-profile.mjs` 输出的 `agent/status/disposition/closing-review`，确认 conversation timeline 的最终 turn 投影。
- 检查 `sessionCompactions.mjs` 报告的实际 compaction count，确认 session 历史记录没有在不该 compaction 时被丢弃。
- 核对 `sessionPermissions.mjs` 与实际 granted permission 范围，避免 renderer 只看到部分 capability。
- 用 `workProcessMotion.mjs` 确认 work-process presentation 字段没有在 UI 和校验间差异。
- 用 `replay-verdicts.mjs` 比对回放 verdict，而不是只比较截图。

**章节来源**
- [scripts/session-profile.mjs:1-200](file://scripts/session-profile.mjs#L1-L200)
- [scripts/lib/sessionCompactions.mjs:1-200](file://scripts/lib/sessionCompactions.mjs#L1-L200)
- [scripts/lib/sessionPermissions.mjs:1-200](file://scripts/lib/sessionPermissions.mjs#L1-L200)
- [scripts/lib/workProcessMotion.mjs:1-200](file://scripts/lib/workProcessMotion.mjs#L1-L200)
- [scripts/replay-verdicts.mjs:1-200](file://scripts/replay-verdicts.mjs#L1-L200)

## 使用示例指引

### 示例 1：监听 capture progress
1. `useIpcEventBridge` 创建 `createCaptureProjection(electronAPI, syncCaptures)`。
2. `subscribeCaptureStatusChanged` 经过 `isActiveSessionScope(scoped)` 后拉取 full snapshot，包装为 `SessionScopedPayload<ContextSnapshot|null>`。
3. `projectScopedContext` 写入 `captureStore.setSessionContextSnapshot(sessionId, payload, captureDescriptors)`，并对 active session 触发 `syncCapturesFromSnapshot`。
4. `useSyncCapturesFromSnapshot` 根据是否有 active run 决定 replace 还是 merge。
5. 组件使用 `useCaptureStore((s) => s.captures)` 或按 id 的 selector 触发重渲染。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-44](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L44)
- [src/renderer/app/bootstrap/captureSubscriptions.ts:1-73](file://src/renderer/app/bootstrap/captureSubscriptions.ts#L1-L73)

### 示例 2：settings changed 时刷新 provider catalog
1. main 推送 settings view 或 change 时，settings store 通过 adopt/hydrate/adoptSettingsChange 更新 `hydrated`、`settings` 与 provider catalog。
2. 首次 hydrate 可携带 catalog；catalog 缺失且 view sync 认为 stale 时，再调用 provider catalog query。
3. UI 订阅 `useAppSettingsStore((s) => s.providerCatalog)` 响应变化。
4. 需要强制刷新时使用 `refreshSettings`，而不是手动重建目录。

**章节来源**
- [src/renderer/stores/appSettingsStore.ts:1-88](file://src/renderer/stores/appSettingsStore.ts#L1-L88)

### 示例 3：session turn settled 时更新 transcript pointer
1. 对话事件经 `conversationSubscriptions` 和 `sessionSubscriptions` 进入。
2. terminal 事件应写入 `useConversationStore` 的 timeline、reasoning summaries 或 monotonic stopped ids。
3. 如果使用了 session projection，应通过 projection store 标注 turn terminal 状态。
4. late usage 可通过 `markConversationTurnTerminal(turnId, awaitLateUsage)` 延迟结算。
5. transcript 组件读取 timeline 和 reasoning summaries，实现最终一致性。

```mermaid
flowchart TD
    ConversationEvent["对话事件"] --> Pipeline["conversation pipeline"]
    Pipeline --> ConversationStore["useConversationStore"]
    Pipeline --> Projection["session projection"]
    LateUsage["晚期 usage event"] --> MarkTerminal["markConversationTurnTerminal"]
    MarkTerminal --> Transcript["transcript selector"]
    ConversationStore --> Transcript
    Projection --> Transcript
```

**章节来源**
- [src/renderer/stores/sessionStore.ts:1-54](file://src/renderer/stores/sessionStore.ts#L1-L54)
- [src/renderer/stores/sessionLifecycle.ts:1-41](file://src/renderer/stores/sessionLifecycle.ts#L1-L41)

## 结论
renderer 的状态管理在本组变更后形成了更清晰的四层结构：

- **布局与项目层**：`layoutStore` 负责可视布局投影，`projectStore` 负责项目选择和 session scope。
- **会话运行期层**：`sessionStore`、`workflowStore`、`conversationStore`、`captureStore` 共享 activeSessionId 与 `sessionLifecycle`。
- **会话缓存层**：`workspaceStore`、`sessionLru`、`sessionTraceLoad` 负责 session×tab 工作区、LRU 分片、trace 懒加载与 reduced motion 协作。
- **设置与终端层**：settings store 负责最终 settings 投影和 intent overlay；terminal store 负责过滤后的运行时日志。

IPC 事件通过 `useIpcEventBridge` 集中安装，通过 preload 的通道白名单保证安全，由 `useSessionSurfaceBootstrap` 负责 session surface 的一次性 lane 读取。store 不再是 main object 的引用代理，而是可以 snapshot 替换、按 session key 分片或被 pending intent 覆盖的 UI 投影。要保证可靠性和性能，应以 session/workspace 为作用域边界、拆分高粒度的 action、维护稳定的 event handler，并对 lane、trace cache、subscription cleanup 和 reduced motion 保持一致的约定。

会话统计脚本和回放裁决脚本提供了独立的观测通道：renderer 的 store 投影必须能被 `session-profile`、`requestSnapshots`、`sessionCompactions`、`sessionPermissions`、`workProcessMotion`、`replay-verdicts` 等可复用校验用例对齐，这样才能在 bug 回归时先定位是 IPC 协议、main 投影还是 renderer store projection 的问题。