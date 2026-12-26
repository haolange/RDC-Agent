# Renderer 应用引导与运行时契约参考

<cite>
**本文引用的文件**
- [useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [eventBridgeOptions.ts](file://src/renderer/app/bootstrap/eventBridgeOptions.ts)
- [App.tsx](file://src/renderer/app/App.tsx)
- [useSessionSurfaceBootstrap.ts](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts)
- [workspaceStore.ts](file://src/renderer/stores/workspaceStore.ts)
- [sessionLifecycle.ts](file://src/renderer/stores/sessionLifecycle.ts)
- [sessionLru.ts](file://src/renderer/stores/sessionLru.ts)
- [sessionTraceLoad.ts](file://src/renderer/stores/sessionTraceLoad.ts)
- [VisualReportPrintHost.tsx](file://src/renderer/app/print/VisualReportPrintHost.tsx)
- [printSurface.ts](file://src/renderer/app/print/printSurface.ts)
- [groupReadRows.ts](file://src/renderer/features/transcript/groupReadRows.ts)
- [webSearchSettingsModel.ts](file://src/renderer/features/settings/SettingsModal/sections/webSearchSettingsModel.ts)
- [customPermissionRules.ts](file://src/renderer/features/settings/SettingsModal/sections/customPermissionRules.ts)
- [EffectiveCatalogService.ts](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts)
- [run.mjs](file://scripts/visual-diff/run.mjs)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [核心契约总览](#核心契约总览)
4. [IPC 事件桥契约](#ipc-事件桥契约)
5. [Session Surface Bootstrap 契约](#session-surface-bootstrap-契约)
6. [Workspace Store 契约](#workspace-store-契约)
7. [Session Lifecycle 与 LRU、Trace 加载契约](#session-lifecycle-与-lrutrace-加载契约)
8. [Presentation / Surface Contract](#presentation--surface-contract)
9. [Print-only Copy 契约](#print-only-copy-契约)
10. [Setting 与 Permission 相关契约](#setting-与-permission-相关契约)
11. [Transcript Read Grouping 契约](#transcript-read-grouping-契约)
12. [Main 端 Provider Catalog 契约](#main-端-provider-catalog-契约)
13. [Visual Diff 约定](#visual-diff-约定)
14. [依赖关系分析](#依赖关系分析)
15. [常见问题排查](#常见问题排查)
16. [结论](#结论)

## 引言

本页面是 RDC Agent renderer 侧“应用引导 → 运行时契约”的索引式参考，重点覆盖 main 与 renderer 之间的事件桥入口、session surface 启动销毁流程、工作区状态、session 生命周期与缓存、呈现面序列化契约、打印副本以及 visual-diff 验收规则。

需要特别说明的是：本页面只给出契约条目与调用边界；具体用户界面行为见 W041，测试策略见 W048。实现层细节以对应源文件为准。

## 项目结构定位

契约涉及的文件分布在三个主要区域：

- **应用引导层**：位于 `src/renderer/app/bootstrap`，负责安装 main → renderer 事件订阅、初始化 session surface，并把主题、设置弹窗、窗口最大化等副作用转发给上层 `App`。
- **状态层**：位于 `src/renderer/stores`，暴露 work-process/project/session 级别的 session store、workspace、session LRU 缓存、trace projection 加载与 forget 语义。
- **呈现层**：位于 `src/renderer/app/print` 及 `src/renderer/patterns`，把 session trace projection 序列化为可打印或可快照的 surface tree；`VisualReportPrintHost` 提供 print-only 副本。
- **辅助契约层**：settings sections、transcript grouping、main 端 provider catalog 服务也参与 presentation 与 permission 契约的上下游数据流转。

```mermaid
graph TB
    App["renderer/App.tsx<br/>安装 useIpcEventBridge"] --> Bridge["useIpcEventBridge.ts<br/>IPC 事件订阅中心"]
    App --> Boot["useSessionSurfaceBootstrap.ts<br/>当前 session surface 引导"]
    Bridge --> Conversation["conversation store"]
    Bridge --> Capture["capture store"]
    Bridge --> Session["session store"]
    Boot --> Lifecycle["sessionLifecycle.ts<br/>activate/hydrate/forget"]
    Boot --> Trace["sessionTraceLoad.ts<br/>右栏 trace 加载"]
    Lifecycle --> Trace
    Lifecycle --> Lru["sessionLru.ts<br/>LRU 缓存工具"]
    Boot --> Workspace["workspaceStore.ts<br/>tabs/current"]
    Presentation["presentation/surface 契约"] --> PrintHost["VisualReportPrintHost.tsx"]
    PrintHost --> PrintSurface["printSurface.ts"]
```

**图表来源**
- [App.tsx:123-131](file://src/renderer/app/App.tsx#L123-L131)
- [useIpcEventBridge.ts:44-116](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L44-L116)
- [useSessionSurfaceBootstrap.ts:31-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L31-L108)
- [sessionLifecycle.ts:17-69](file://src/renderer/stores/sessionLifecycle.ts#L17-L69)
- [sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)

## 核心契约总览

| 契约 | 入口 | 对外职责 | 关键例外 |
|---|---|---|---|
| IPC 事件桥 | `useIpcEventBridge(options)` | 注册所有 main → renderer 事件订阅，并提供 capture snapshot 同步、i18n、设置弹窗、窗口控制转发 | 首次挂载不触发 capture hydration；active session 变化时才同步 capture |
| Session surface bootstrap | `useSessionSurfaceBootstrap(shellReady)` | 激活 terminal、workflow、conversation history 与 usage 读取；无 sessionId 时重置 session stores | shell 未 ready 且非 null 时会提前返回 |
| Workspace | `attachWorkspace(sessionId, api, fail)` | 维护 tabs、active tab、views、attachment、读写持久化 | tab 上限 64；views 超过 1500 时按 key 顺序淘汰最旧项 |
| Session lifecycle | `hydrateLoadedSessionSurface` / `activateSessionStores` / `switchSessionStores` / `forgetSessionStores` | 写入 conversation、workflow、capture、session store；删除时清除 trace 与各 store | 历史 loading session id 与 live session 判断由 consumer 保证 |
| Session LRU | `activateSessionSlice` / `updateSessionSlice` / `applyActiveSlicePatch` / `removeSessionSlice` | 在 `MAX_SESSION_CACHE_SIZE = 16` 内保护 active session 与受保护切片 | 溢出时优先淘汰非 active 且非受保护的项 |
| Trace load | `loadSessionTrace` / `acceptPushedSessionTrace` / `forgetSessionTrace` | 通过 revision lane 丢弃过时 read；并发请求复用 Promise；push 替换 in-flight load | 默认跳过已有 in-flight 请求；`force` 选项可绕过该短路 |
| Presentation contract | `PresentationSurfaceContext` / `surfaceTree` | 向 renderer 暴露可序列化 surface tree | `VisualReportPrintHost` 使用独立 print 上下文，不参与正常渲染 |
| Print contract | `settlePrintSurface` + `VisualReportPrintJob` | 等待字体和图片后导出 PDF，失败时抛错而非打印骨架 | 超时默认 15 秒；必须已有桌面 window 和 electron API |

**本节来源**
- [useIpcEventBridge.ts:44-116](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L44-L116)
- [useSessionSurfaceBootstrap.ts:31-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L31-L108)
- [workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)
- [sessionLifecycle.ts:17-69](file://src/renderer/stores/sessionLifecycle.ts#L17-L69)
- [sessionLru.ts:1-143](file://src/renderer/stores/sessionLru.ts#L1-L143)
- [sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [VisualReportPrintHost.tsx:41-103](file://src/renderer/app/print/VisualReportPrintHost.tsx#L41-L103)
- [printSurface.ts:1-25](file://src/renderer/app/print/printSurface.ts#L1-L25)

## IPC 事件桥契约

### 选项对象契约

`useIpcEventBridge` 只接受一个 `EventBridgeOptions` 对象。

| 字段 | 类型 | 用途 | 调用方 |
|---|---|---|---|
| `syncCapturesFromSnapshot` | `(snapshot: ContextSnapshot) => void` | 把 main 推送的 capture snapshot 应用到 capture store | 桥内部通过 `optionsRef.current` 调用 |
| `setSettingsModalOpen` | `(open: boolean) => void` | 打开或关闭主窗口的设置弹窗 | 桥内部转发 `shellSubscriptions` 中的设置动作 |
| `setWindowMaximized` | `(maximized: boolean) => void` | 切换窗口最大化 | 桥内部转发 shell command |
| `t` | `(key, params?) => string` | 在 IPC 回调中执行 i18n 翻译 | 主要用于 project inputs error 提示 |

该 hook 没有返回值；它直接修改 zustand store 并注册事件监听器。上层通常把它作为副作用组件的顶层依赖安装。

### 订阅集合

Hook 内部建立以下 main → renderer 通道订阅：

- 权限状态变更
- session record 变更
- run usage 变更
- trace projection 变更
- context 变更（来自 `captureProjection.projectScopedContext`）
- opened capture 状态变更
- runtime log append
- app theme 变更
- shell commands
- project inputs changed / error
- capture status changed
- device status changed
- conversation
- run status changed

其中 conversation 同时返回 `disposeBatcher()` 与 `unsubscribe()`，供 cleanup 依次调用。

### Hydration 时序

1. Hook 进入 effect 时，先把全部 unsubscribe 引用收集到 effect cleanup 中。
2. 通过 `createCaptureProjection` 创建 capture projection，并把 `hydrate()` 写入 `hydrateCapturesRef.current`。
3. 第二个 effect 监听 `activeSessionId`：只有它变化时才执行一次 `hydrateCapturesRef.current()`。
4. `syncCapturesFromSnapshot` 先检查 `snapshot.captureDescriptors.length`：空数组会把 captures 清空；若有当前 run，则用 snapshot 描述符整体替换 captures；否则把新捕获与已有 capture merge。
5. Cleanup 会清空 capture hydration 引用、释放所有 subscribe、调用 `disposeBatcher` 与 `conversation.unsubscribe()`。

```mermaid
sequenceDiagram
    participant App as "App 组件"
    participant Bridge as "useIpcEventBridge"
    participant Projection as "captureProjection"
    participant Stores as "各 store"
    participant Main as "window.electronAPI"

    App->>Bridge: 安装 options
    Bridge->>Bridge: 收集 subscription 与 forwarders
    Bridge->>Main: 注册 all on* / subscribe*
    Bridge->>Projection: createCaptureProjection + hydrate ref
    Note over Bridge: 首次不立即 hydrate
    Main-->>Bridge: activeSessionId 变化
    Bridge->>Bridge: hydrateCapturesRef.current()
    Bridge->>Projection: hydrate()
    Projection->>Stores: setCaptures / mergeCapturesWithSnapshot
    App->>Bridge: 卸载
    Bridge->>Bridge: 清理所有 unsubscribe 与 ref
```

**图表来源**
- [useIpcEventBridge.ts:44-116](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L44-L116)

### Error logging 与 cleanup 语义

- 捕获失败走 `fail(error)`；hook 本身不捕获 event callback 里的错误。
- 所有 event listener 的统一退出路径集中在第一个 effect 的 cleanup 中。
- 如果组件重复 mount/unmount，`optionsRef.current` 始终指向最新 options，因此不会读到过期回调，但已经注册的 old subscriptions 会随 previous effect 一并取消。

**本节来源**
- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [eventBridgeOptions.ts:1-8](file://src/renderer/app/bootstrap/eventBridgeOptions.ts#L1-L8)
- [App.tsx:123-131](file://src/renderer/app/App.tsx#L123-L131)

## Session Surface Bootstrap 契约

### 启动入口

`useSessionSurfaceBootstrap(shellReady: boolean)` 承担三件事：

1. **Terminal context 更新**：依据当前 projectId、sessionId、currentRunId 刷新终端活动上下文并刷新 entry。
2. **Conversation surface loading**：按 sessionId 加载 workflow、conversation history 与 usage。
3. **Usage 单独读取**：通过独立 revision lane 拉取当前 run 的使用量，使 transcript 不会因为 right rail 投影而阻塞。

### 启动条件

| 条件 | 结果 |
|---|---|
| `sessionId` 为 falsy | 调用 `activateSessionStores(null)`，不加载 history 与 trace |
| `shellReady` 为 falsy 且 sessionId 存在 | 完成 terminal setup，但不读取 workflow state、history、usage |
| conversation 已处于目标 sessionId | 不会再次发起 history 请求 |
| conversation 正在加载同一 sessionId | 不重复发起 |

### Surface loading 的撤销语义

Hook 通过本地 `RevisionLanes` 实例标记 `surface` 与 `usage` 两条 lane：

- `reads.begin('surface')` 取得读版本号。
- 如果后续另一个 load 覆盖了该版本，则写入无效。
- 最终 cleanup 调用 `reads.forget('surface')`。
- cleanup 还会检查 `conversation.historyLoadingSessionId === sessionId`，避免把下一个 session 的 loading marker 误清掉。

此外，当 sessionId 被切换后，若当前 session 不是 `currentSessionId`，`usage` lane 的结果也不会写入 store。

```mermaid
flowchart TD
    Start(["useSessionSurfaceBootstrap"]) --> HasSession{"有 sessionId?"}
    HasSession -->|否| ActivateNull["activateSessionStores(null)"]
    HasSession -->|是| ActivateTerminal["刷新 terminal context"]
    ActivateTerminal --> ShellReady{"shellReady?"}
    ShellReady -->|否| End1(["返回"])
    ShellReady -->|是| BeginSurface["reads.begin('surface')"]
    BeginSurface --> LoadWorkflow["获取 workflow state"]
    LoadWorkflow --> LoadTrace["loadSessionTrace(sessionId)"]
    LoadTrace --> HistoryCheck{"conversation 是否已就绪?"}
    HistoryCheck -->|是| UsageLane["开启 usage lane"]
    HistoryCheck -->|否| RequestHistory["electronAPI.conversation.getHistory"]
    RequestHistory --> Hydrate["hydrateLoadedSessionSurface"]
    Hydrate --> UsageLane
    UsageLane --> Cleanup["reads.forget + 清理 historyLoadingSessionId"]
    Cleanup --> End2(["返回"])
```

**图表来源**
- [useSessionSurfaceBootstrap.ts:31-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L31-L108)

**本节来源**
- [useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)

## Workspace Store 契约

### 外部可见状态

`useWorkspaceStore` 对外只有一个字段：`current: Entry | null`。

`Entry` 包含：

| 字段 | 含义 |
|---|---|
| `sessionId` | 所属 session |
| `value` | `SessionWorkspace` |
| `loaded` | 是否已完成初始 `readWorkspace` |
| `recent` | 上一次值与当前值的差量 tab |
| `attachments` | 初始读取时回填的 composer attachment |
| `actions` | 公开操作 |
| `change` | 内部事务变换函数 |

### SessionWorkspace 字段

| 字段 | 类型 | 约定 |
|---|---|---|
| `tabs` | `WorkspaceTab[]` | 最多 64 项；close tab 时使用 `next ?? next - 1` 选择新 active |
| `active` | `string` | 实际使用 `workspaceKey(tab)` 比较；`'chat'` 是最小回退值 |
| `draft` | `string` | 编辑态草稿 |
| `steering` | `string` | 会话引导内容 |
| `views` | Record | 单 session 视图数据；超过 1500 个 key 时删除最早一项 |

### actions 契约

- `open(tab)`：tab 数达到 64 且不存在时返回失败回调；不存在则 push，存在则 replace。
- `select(key)`：已在 active 时不回写；对非 chat 且不存在的 tab 也不激活。
- `close()`：关闭当前 active tab。
- `update(tab)`：仅影响当前 active tab。
- `view(key, v)`：值未变化或不更新；key 超限后按插入顺序移除最早一项。

### 持久化与 reset

`attachWorkspace` 在 mounted 后立即发出 `publish(empty, false)`，表示初始为空状态；之后调用 `api.readWorkspace(sessionId)` 完成真实回填。

- 读成功：对 pending transforms 应用后再 publish，并把 `loaded` 置为 `true`，然后保存未落盘变更。
- 读失败：设置 `blocked = true`、把 `loaded` 置为 `true`，再把错误交给 `fail`；此后不再自动 save。
- unmount：关闭 `alive`，若当前 entry 是 store.current，则把 `current` 设为 `null`。

需要注意：**本文件并未导出名为 `storeReset` 或 `storesReset` 的函数**。与 workspace 解绑的唯一官方出口是 `attachWorkspace` 的 return 函数。跨 session 场景应通过 `sessionLifecycle` 提供的 `switchSessionStores` 和 `forgetSessionStores` 完成 session 级资源释放；跨应用重启应由持久层负责重新 attach。

**本节来源**
- [workspaceStore.ts:1-124](file://src/renderer/stores/workspaceStore.ts#L1-L124)

## Session Lifecycle 与 LRU、Trace 加载契约

### hydrateLoadedSessionSurface

该函数用于“会话加载 + 分支切换”共同使用的 conversation 写入点：

- 如果有 `planReview`，先 `accept` 到 plan review store。
- 如果 conversation 的 `activeSessionId` 不是目标 sessionId，先 `activateSession`。
- 然后调用 `hydrateSessionSnapshot(sessionId, messages, branchState)`。

文档注释强调：right rail 的 trace projection 由 `loadSessionTrace` 与 `trace:projectionChanged` 单独推送，conversation history hydration 不应等待右侧投影。

### activateSessionStores

把传入 sessionId 同步激活到 conversation、workflow、capture、session 四个 store。

### switchSessionStores

`previousSessionId !== nextSessionId` 时：

1. 若各 store 的 `activeSessionId` 仍为 null，先把上一个 sessionId 暂挂到各个 store。
2. 调用 `activateSessionStores(nextSessionId)`。
3. 把 conversation 的 `surfaceSessionId` 置空。
4. 调用 `composerSessionContextStore.resetForSessionSwitch()`。

这个顺序确保切到新 session 前，旧 session 的历史投影引用已被消费；conversation 的 projection surface id 会被后续 trace load 覆盖。

### forgetSessionStores

接收单个 sessionId，依次从 conversation、workflow、trace、capture、session store 中移除该 session；trace 删除委托给 `forgetSessionTrace`。

### Session LRU 契约

`sessionLru.ts` 提供纯函数式缓存工具，`MAX_SESSION_CACHE_SIZE` 为 16：

- `touchSessionLru(order, sessionId)`：移入末尾。
- `evictInactiveSessions`：保留 active session 与 `isProtected` 返回 true 的切片；按 lruOrder 遍历，再扫描剩余项补齐删除数量。
- `activateSessionSlice`：保存 outgoing slice、touch lru、按需取出 or 新建 active slice、记录 back into `bySessionId`、再触发 evict。
- `updateSessionSlice`：原地更新指定 sessionId 切片并镜像到 active top-level 字段。
- `applyActiveSlicePatch`：当 active 切片收到 patch 时同步写回 `bySessionId[activeSessionId]` 并 re-evict。
- `removeSessionSlice`：删除切片；若是 active session，则把 top-level field 重置为 empty slice 并把 `activeSessionId` 置为 null。

**重要约束**：上述函数要求调用方自己决定何时 evict；它们不持有 store 实例。

### Trace 加载契约

`loadSessionTrace` 的对外行为：

- 非 `force` 且已有 in-flight Promise 时，直接复用并返回原 Promise。
- 每个 sessionId 维护一个 revision lane。
- 先通知 `beginSessionTraceLoad`，再请求 `electronAPI.trace.getProjection`。
- `.then` 只在 `lanes.isLatest(sessionId, revision)` 时调用 `setSessionTracePresentation`。
- `.catch` 只在 isLatest 时调用 `failSessionTraceLoad`。
- finally 中仅当 Map 内仍然是同一 load 才删除键。
- `acceptPushedSessionTrace` 会清除 in-flight load 并 begin 新版本号。
- `forgetSessionTrace` 删除 in-flight load 和 lane。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Loading : "loadSessionTrace(sessionId)"
    Loading --> Loaded : "getProjection 成功且 isLatest"
    Loading --> Failed : "getProjection 失败且 isLatest"
    Loaded --> Pushed : "trace:projectionChanged"
    Pushed --> Loaded : "acceptPushedSessionTrace"
    Failed --> Pushed : "trace:projectionChanged"
    Pushed --> Forget : "forgetSessionTrace"
    Loaded --> Forget
    Failed --> Forget
    Forget --> Idle
```

**图表来源**
- [sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [sessionLifecycle.ts:62-69](file://src/renderer/stores/sessionLifecycle.ts#L62-L69)

**本节来源**
- [sessionLifecycle.ts:1-69](file://src/renderer/stores/sessionLifecycle.ts#L1-L69)
- [sessionLru.ts:1-143](file://src/renderer/stores/sessionLru.ts#L1-L143)
- [sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)

## Presentation / Surface Contract

Renderer 通过 `patterns/presentation/presentationSurface` 暴露 `PresentationSurfaceContext`，并由 `VisualReportPrintHost` 注入 `surface` 引用。

### 可序列化 surface tree

从 `useVisualReportSurface(sessionId, mode)` 开始，renderer 构建一份面向展示的表面树。`VisualReportPrintHost` 传入 mode `'print'`，从而拿到仅服务于打印的生命周期表面。

这份 surface tree 的主要特征：

- 由 `surfaceTree` 抽象出与浏览器预览无关的可序列化结构。
- 通过 `PresentationSurfaceContext.Provider value={surface}` 向下游 document 传递。
- 打印路径额外包裹 `VisualReportPrintContext.Provider`，值为 `desktop && api ? print : null`；Browser QA 不提供此 provider。
- 子组件通过 `useVisualReportSurface` 读取当前 sessionId 与 view，而不是直接访问主进程。

### VisualReportDocument 与 print overlay

`VisualReportDocument` 接收 `view: VisualReportView`；print host 不渲染到普通 UI 布局，而是使用 `ReactDOM.createPortal` 输出到 `document.body`：

- `.print-overlay` 显示 spinner 与文案。
- `.print-surface` 通过 `aria-hidden="true"` 脱离屏幕外阅读流。
- 根元素设置 `dataset.printSurface = ''`。
- 成功后调用 `api.investigation.exportVisualReportPdf`。
- finally 块总是恢复原始 theme、清除 `printSurface` data attribute 并结束 `active` 锁。

```mermaid
sequenceDiagram
    participant Caller as "调用 exportVisualReportPdf"
    participant Host as "VisualReportPrintHost"
    participant Surface as "useVisualReportSurface('print')"
    participant Main as "investigation.exportVisualReportPdf"

    Caller->>Host: print(sessionId, view)
    Host->>Host: 校验 api 与 active 锁
    Host->>Surface: 生成 print surface
    Host->>Host: 设置 dataset.printSurface + light theme
    Host->>Host: settlePrintSurface(surface)
    Host->>Main: 提交 sessionId、artifactId、expectedHash
    Main-->>Host: PDF 导出结果
    Host->>Host: 恢复 theme 并解锁
```

**图表来源**
- [VisualReportPrintHost.tsx:41-103](file://src/renderer/app/print/VisualReportPrintHost.tsx#L41-L103)

**本节来源**
- [VisualReportPrintHost.tsx:1-103](file://src/renderer/app/print/VisualReportPrintHost.tsx#L1-L103)

## Print-only Copy 契约

### settlePrintSurface

`settlePrintSurface(root, timeoutMs = 15_000)` 的职责是保证 DOM 已经呈现最终内容，而不打印占位骨架：

- 先等待 `document.fonts.ready`。
- 循环等待 `afterPaint()`。
- 判定条件是：找不到 `.ui-skeleton` 或 `.markdown-mermaid-loading` 节点，且所有 `<img>` 都 complete。
- 满足条件后对所有图片调用 `decode()`，再 `await afterPaint()` 后 resolve。
- 超过 `SETTLE_TIMEOUT_MS` 抛出 `The visual report did not finish loading for print`。

### print.css 的作用域

打印路径使用 `./print.css`，由 `VisualReportReportPrintHost` 直接引入。根据 `VisualReportPrintHost` 的代码注释，print styles 应只显示 surface，并配合根节点上的 `data-print-surface` 做隔离。

### Print 错误传播

`print` 函数在以下情况抛错：

- `api` 缺失：说明不是桌面 workbench 环境。
- 已有 job 在运行：不允许并发打印。
- settle 超时：说明渲染未完成。
- `exportVisualReportPdf` 由 main 端拒绝或报错。

**本节来源**
- [printSurface.ts:1-25](file://src/renderer/app/print/printSurface.ts#L1-L25)
- [VisualReportPrintHost.tsx:41-103](file://src/renderer/app/print/VisualReportPrintHost.tsx#L41-L103)

## Setting 与 Permission 相关契约

### webSearchSettingsModel

该文件为 web search settings section 提供模型契约：

| 名称 | 契约内容 |
|---|---|
| `WebSearchCheckOutcome` | 来自 `WebSearchCheckResult['outcome']` 的类型别名 |
| `WEB_SEARCH_OUTCOME_KEYS` | 把 outcome 翻译 key 映射到 `TranslationKey` |
| `webSearchOutcomeIsOk` | 仅 `'answered'` 视为成功 |
| `canAddWebSearchService` | 当前计数小于 `WEB_SEARCH_MAX_ENTRIES` 才可新增 |
| `moveWebSearchService` | 在 bounds 内交换位置 |
| `defaultWebSearchLabel` | 相同 kind 出现多次时追加序号 |
| `newWebSearchEntryId` | 生成符合 `WEB_SEARCH_ENTRY_ID.test` 的唯一 id |
| `webSearchSummary` | 输出 `total` 与 `enabled` 两个数字 |

### customPermissionRules

该模块把 main 端确认的 four-string-lists storage 转换为前端编辑行：

- `PermissionRuleKind` 取值 `readableRoots`、`writableRoots`、`allowedCommandPrefixes`、`deniedCommandPrefixes`。
- `PERMISSION_RULE_GROUPS` 把 files 组映射到 roots，commands 组映射到 command prefix list。
- `rowsFromRules`：一行一条字符串，保留存储顺序。
- `rulesFromRows`：trim、跳过空行，保持分组输入顺序。
- `sameRules`：逐项长度、逐个元素严格相等。
- `countsOfGroup`：为 policy page summary 计算每组的条目数。

storage 形态仍是 `CustomPermissionRules`，editing 形态则是带自增 `id` 的 `PermissionRuleRow[]`。

**本节来源**
- [webSearchSettingsModel.ts:1-57](file://src/renderer/features/settings/SettingsModal/sections/webSearchSettingsModel.ts#L1-L57)
- [customPermissionRules.ts:1-55](file://src/renderer/features/settings/SettingsModal/sections/customPermissionRules.ts#L1-L55)

## Transcript Read Grouping 契约

`groupReadRows(rows: WorkProcessRow[], language: AppLanguage)` 是 **presentation only** 转换：

- 可合并行包括 `web_fetch` 且已有 `webPages` 且 approval 通过或未审批的行，以及状态为 `complete`、无 hook diagnostics、无 recovery/outcome、无 image previews/bodyText/pathChip 的 `artifact_read`。
- 相邻不同 toolName，或同是 `artifact_read` 但 `target` 不同时，会 flush 前一組。
- 非 reads 行必然 flush 并原样输出。
- 单个 read 不装箱，直接透传。
- 多个 web_fetch 生成 `webGroup`，其 `pages` 展开所有成员页。
- 多个 artifact_read 生成 `artifactGroup`，`status` 固定为 `complete`。
- 组合 span duration 用首条 `startedAt` 与末条 `completedAt` 的时间区间，而非简单相加。

`workProcessWebFlow` 依赖 `isGroupableWebRead` 与 `webGroup`，`workProcessLlmProjection` 依赖 `groupReadRows` 把 reads 压缩成卡片后再接入 image rows。

```mermaid
flowchart TD
    Rows["WorkProcessRow[]"] --> Iterate["逐行迭代"]
    Iterate --> IsRead{"是可读的 tool row?"}
    IsRead -->|否| FlushAndEmit["flush 并原样输出"]
    IsRead -->|是| Compatible{"toolName/target 与前一条匹配?"}
    Compatible -->|是| Accumulate["加入 reads 组"]
    Compatible -->|否| FlushAndEmit
    Accumulate --> Next["继续处理下一行"]
    FlushAndEmit --> Next
    Next --> Done{"遍历结束?"}
    Done -->|否| Iterate
    Done -->|是| FinalFlush["flush 剩余 reads"]
    FinalFlush --> Output["返回投影行"]
```

**图表来源**
- [groupReadRows.ts:62-96](file://src/renderer/features/transcript/groupReadRows.ts#L62-L96)

**本节来源**
- [groupReadRows.ts:1-96](file://src/renderer/features/transcript/groupReadRows.ts#L1-L96)

## Main 端 Provider Catalog 契约

`EffectiveCatalogService` 是一个主进程侧 provider catalog 管理器，renderer 通过 IPC 与其交互。

公开 API 包括：

| 方法 | 行为 |
|---|---|
| `subscribe(listener)` | 添加 listener，返回注销函数 |
| `setDiscoveryLoaderResolver(resolver)` | 替换 discovery 加载器解析逻辑 |
| `setConfigurationValidator(validate)` | 配置是否仍然有效的判定，缺省始终返回 true |
| `setDiscoveryLayerNormalizer(normalizer)` | 替换 discovery layer normalizer |
| `invalidateDiscovery(input)` | 使某 provider/account 相关的 discovery、entitlement、latestRequest 失效，精确 key 可选 |

构造参数支持：

- `statePath`：默认写到 runtime paths 下的 `provider-catalog/catalog.json`。
- `now`：时间工厂。
- `discoveryTtlMs`：默认 `DISCOVERY_TTL_MS`。

内部还维护 `refreshes`、`listeners`、`lastErrors`、`refreshBackoff`、`projectionClock`、`snapshots`、`transientQuota`、`latestRequests`、`stateNeedsRewrite`、`stateDirectoryReady` 等状态。构造阶段会通过 `sanitizePersistedCatalogState` 清洗磁盘状态并在必要时重放。

该服务的快照缓存使用 WeakMap，key 为 resolved `EffectiveCatalogRequest`，因此“同一 turn 的重复 resolution 会复用同一个 snapshot，不再重新合并 catalog”。这一点直接影响 renderer 每次解析有效 catalog 时的内存占用和 CPU 行为。

**本节来源**
- [EffectiveCatalogService.ts:139-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L139-L200)

## Visual Diff 约定

### 执行方式

`scripts/visual-diff/run.mjs` 支持三种命令：

- `record [id...]`：连接 disposable Browser QA 实例录制场景；准备 Ollama 的场景需要先行运行 `node scripts/qa-ollama-stub.mjs`。
- `capture <dir> [--build <root>]`：重放全部场景，写入 L1/L2/L3 结果。
- `compare <base-dir> <head-dir>`：对未在允许列表中声明的差异直接退出失败。

录制产物放在 `scripts/visual-diff/scenarios`；响应大于 4 KiB 时写入共享文件 `scenarios/shared.json`。脚本通过 `VISUAL_DIFF_ELECTRON` 环境变量或默认路径寻找 Electron binary。

### 主机执行约定

- Linux 无 DISPLAY 时使用 `xvfb-run` 启动，分辨率固定为 `1920x1200x24`。
- host 入口是 `scripts/visual-diff/host/main.mjs`，其后附加参数和可选 `--profile`。
- `renderHost` 使用 `os.tmpdip` 下的临时目录作为 profile，并通过 `spawnSync` 或 detached child 运行；进程退出、崩溃或超时都会释放 profile 目录。
- host 执行超时为 180 秒；超时时终止整个进程组。

### 场景定义

场景定义来自 `scenarios.json`。定义中可以引用 `presets`，步骤的 `{ preset }` 会展开为预置序列。除非场景自行声明 `variants`，否则会渲染每个 theme × width 变体。

### Commit Visual-Diff-Allow 与 diff 层级

- `capture` 产出 L1/L2/L3 级别结果。
- `compare` 只接受 `scenarios.json` 显式允许的 diff。
- 未声明的 diff 会以 `[visual-diff] ...` 前缀打印错误并让脚本 exit non-zero。

关于“允许的 diff 层级”，当前可验证的契约是：**差异必须先在 `scenarios.json` 中以明确标记的方式声明**，否则 `compare` 失败。本页面不复制 `scenarios.json` 的具体允许项，也不推断未被源码声明的 diff 层级范围。

### W047 / W048 分工

- 登记到 W047 的场景属于 visual-diff 执行契约和截图基线维护范围。
- 登记到 W048 的场景由测试策略页面负责，本页面不替代 W048 的断言说明。

**本节来源**
- [run.mjs:1-70](file://scripts/visual-diff/run.mjs#L1-L70)

## 依赖关系分析

```mermaid
graph TB
    EventBridge["useIpcEventBridge"] --> AppSettings["appSettingsStore"]
    EventBridge --> ProjectStore["projectStore"]
    EventBridge --> CaptureStore["captureStore"]
    EventBridge --> SessionStore["sessionStore"]
    SurfaceBoot["useSessionSurfaceBootstrap"] --> SessionLifecycle["sessionLifecycle"]
    SurfaceBoot --> WorkflowStore["workflowStore"]
    SurfaceBoot --> ConversationStore["conversationStore"]
    SurfaceBoot --> TerminalStore["terminalStore"]
    SurfaceBoot --> SessionTraceLoad["sessionTraceLoad"]
    SessionLifecycle --> ConversationStore
    SessionLifecycle --> WorkflowStore
    SessionLifecycle --> CaptureStore
    SessionLifecycle --> SessionStore
    SessionLifecycle --> TraceLoad["sessionTraceLoad"]
    TraceLoad --> WorkflowStore
    Workspace["workspaceStore"] --> ElectronApi["ElectronAPI.session"]
    PrintHost["VisualReportPrintHost"] --> PrintSurface["settlePrintSurface"]
    PrintHost --> InvestigationSurface["useVisualReportSurface"]
    PrintHost --> PresentationCtx["PresentationSurfaceContext"]
```

**图表来源**
- [useIpcEventBridge.ts:1-43](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L43)
- [useSessionSurfaceBootstrap.ts:1-30](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L30)
- [sessionLifecycle.ts:1-16](file://src/renderer/stores/sessionLifecycle.ts#L1-L16)
- [sessionTraceLoad.ts:1-6](file://src/renderer/stores/sessionTraceLoad.ts#L1-L6)
- [workspaceStore.ts:1-4](file://src/renderer/stores/workspaceStore.ts#L1-L4)
- [VisualReportPrintHost.tsx:1-25](file://src/renderer/app/print/VisualReportPrintHost.tsx#L1-L25)

## 常见问题排查

| 现象 | 可能原因 | 核查点 |
|---|---|---|
| 安装 IPC bridge 后 capture 不变 | 第一次 effect 只注册订阅，hydration 绑定在 `activeSessionId` 上 | 查看 `useIpcEventBridge` 的 second effect 与 `hydrateCapturesRef` |
| capture 被清空 | snapshot 的 `captureDescriptors` 为空 | `syncCapturesFromSnapshot` 的第一个分支 |
| 切换 session 后 conversation 出现上一个 session 的 surface | `surfaceSessionId` 应在 `switchSessionStores` 中被重置 | 检查 `sessionLifecycle.ts` 中的 `switchSessionStores` |
| workspace open 报错 | 已达到 64 个 tab 上限 | `openTab` 前的 count check 和 `fail(new Error(...))` |
| views 持续增长 | 超出 1500 个 key 才会删除最旧一项 | `view` 中的 keys length 判定 |
| history 反复请求 | `setHistoryLoadingSessionId` 没有被正确清理 | `useSessionSurfaceBootstrap` 的 cleanup 与 conversation 当前 session 判断 |
| right rail trace 写入失败 | 已被更新 read 或 pushed projection 覆盖 | `lanes.isLatest(sessionId, revision)` |
| 重复调用 `loadSessionTrace` 未生效 | 默认复用同一 Promise | 传入 `{ force: true }` |
| print 报错 “Printing needs the desktop window” | 调用环境没有 electron API | `VisualReportPrintHost.print` |
| print 抛“Another visual report is printing” | `active` 锁未释放 | `finally` 块是否被执行 |
| print 抛“The visual report did not finish loading for print” | settle 超时 | `printSurface.settlePrintSurface` 的 15 秒 deadline |
| catalog 订阅不触发 | listener 未注销或 refresh 被去抖 | `EffectiveCatalogService.subscribe` 与 internal refresh map |
| catalog 快照重复构建 | request object 不同导致 WeakMap miss | 上游 resolver 是否复用同一 EffectiveCatalogRequest |
| visual-diff compare 失败 | 差异未声明在 scenarios 允许列表 | 对照 W047 登记，按 `compare` 要求补充允许标记 |

**本节来源**
- [useIpcEventBridge.ts:19-116](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L19-L116)
- [workspaceStore.ts:30-124](file://src/renderer/stores/workspaceStore.ts#L30-L124)
- [sessionTraceLoad.ts:1-47](file://src/renderer/stores/sessionTraceLoad.ts#L1-L47)
- [printSurface.ts:1-25](file://src/renderer/app/print/printSurface.ts#L1-L25)
- [EffectiveCatalogService.ts:139-200](file://src/main/settings/provider-catalog/EffectiveCatalogService.ts#L139-L200)
- [run.mjs:1-70](file://scripts/visual-diff/run.mjs#L1-L70)

## 结论

本次契约梳理确认了以下关键事实：

- `useIpcEventBridge` 是 renderer 的主进程事件订阅枢纽，通过闭包 `optionsRef` 保证回调始终指向最新 `App` 上下文，并在 cleanup 中释放所有通道。
- `useSessionSurfaceBootstrap` 采用 local `RevisionLanes`，使 history、workflow、usage 三者都能正确处理 session 切换。
- `workspaceStore` 的 persistent schema 是 `SessionWorkspace`，但其 reset 契约主要由 `attachWorkspace` 的返回值表达；源码中不存在名为 `storeReset` 或 `storesReset` 的导出。
- `sessionLifecycle.ts` 只提供 conversation/workflow/capture/session store 的 activate、hydate、switch、forget 入口，真正的 LRU 和 trace 契约分别在 `sessionLru.ts` 和 `sessionTraceLoad.ts` 中实现。
- presentation contract 以 `PresentationSurfaceContext` 为交付形式；`VisualReportPrintHost` 提供独立的 print-only copy 并严格隔离 theme 和 DOM dataset。
- web search 与 permission rule model 都是“主进程确认的存储格式 + 前端编辑形状”的双形态契约。
- visual-diff 的 commit 允许机制基于 `scenarios.json`；W047 聚焦执行与基线，W048 负责测试策略，本页面只列出边界。