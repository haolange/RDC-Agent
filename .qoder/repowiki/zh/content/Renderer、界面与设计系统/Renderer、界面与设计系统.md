# Renderer、界面与设计系统

<cite>
**本文引用的文件**   
- [src/renderer/main.tsx](file://src/renderer/main.tsx)
- [src/renderer/app/App.tsx](file://src/renderer/app/App.tsx)
- [src/renderer/app/WorkbenchShell.tsx](file://src/renderer/app/WorkbenchShell.tsx)
- [src/renderer/shell/TitleBar/index.tsx](file://src/renderer/shell/TitleBar/index.tsx)
- [src/renderer/shell/UserMenu/index.tsx](file://src/renderer/shell/UserMenu/index.tsx)
- [src/renderer/app/RendererFailurePage.tsx](file://src/renderer/app/RendererFailurePage.tsx)
- [src/renderer/app/rendererCrashBoot.ts](file://src/renderer/app/rendererCrashBoot.ts)
- [src/renderer/features/transcript/DebuggerPage.tsx](file://src/renderer/features/transcript/DebuggerPage.tsx)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [src/renderer/stores/layoutStore.ts](file://src/renderer/stores/layoutStore.ts)
- [src/renderer/stores/sessionStore.ts](file://src/renderer/stores/sessionStore.ts)
- [src/renderer/stores/projectStore.ts](file://src/renderer/stores/projectStore.ts)
- [src/renderer/stores/appSettingsStore.ts](file://src/renderer/stores/appSettingsStore.ts)
- [docs/ui/design-system.md](file://docs/ui/design-system.md)
- [designs/rdc-agent-design-system/vite.config.ts](file://designs/rdc-agent-design-system/vite.config.ts)
- [designs/rdc-agent-design-system/main.tsx](file://designs/rdc-agent-design-system/main.tsx)
- [designs/rdc-agent-design-system/preview.tsx](file://designs/rdc-agent-design-system/preview.tsx)
- [designs/rdc-agent-design-system/controlSamples.tsx](file://designs/rdc-agent-design-system/controlSamples.tsx)
- [designs/rdc-agent-design-system/domainSamples.tsx](file://designs/rdc-agent-design-system/domainSamples.tsx)
- [designs/rdc-agent-design-system/extraControls.tsx](file://designs/rdc-agent-design-system/extraControls.tsx)
- [designs/rdc-agent-design-system/contracts.ts](file://designs/rdc-agent-design-system/contracts.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [状态与数据流：Stores、事件桥与快照同步](#状态与数据流stores事件桥与快照同步)
7. [依赖关系分析](#依赖关系分析)
8. [设计系统与主题](#设计系统与主题)
9. [设计系统预览应用](#设计系统预览应用)
10. [常见开发场景](#常见开发场景)
11. [常见问题排查](#常见问题排查)
12. [结论](#结论)

## 引言
本文聚焦 Electron renderer 层及其设计系统，说明 `main.tsx` 入口、App shell、`WorkbenchShell`、`TitleBar`、`UserMenu`、renderer crash boot 的失败页职责；并解释调试器与分析类页面、workbench、composer、transcript、settings modal、knowledge center 的边界。重点强调 renderer **不直接持有 main services**，而是通过 Zustand-like store（layout / project / session / settings / terminal 等）消费数据，并通过 IPC event bridge 和 capture snapshot 同步机制完成渲染更新。文档还涵盖 i18n、主题策略，以及 `designs/rdc-agent-design-system/` 作为独立 Vite 预览站的作用与复用边界。

## 项目结构
renderer 的代码按“应用层”“功能域”“共享基础”组织：

```mermaid
graph TB
    Main["renderer/main.tsx"] --> App["app/App.tsx"]
    App --> Shell["shell/AppShell.tsx"]
    App --> Workbench["app/WorkbenchShell.tsx"]
    App --> Debugger["features/transcript/DebuggerPage.tsx"]
    App --> Overlay["overlays: Settings, Knowledge, User Menu"]
    Workbench --> Sidebar["sidebar/Sidebar"]
    Workbench --> Composer["features/composer/Composer"]
    Workbench --> Transcripts["features/transcript/*"]
    Workbench --> RightRail["features/right-rail/*"]
    Workbench --> Terminal["features/terminal/TerminalDrawer"]
    App --> Bridge["bootstrap/useIpcEventBridge.ts"]
    Bridge --> Stores["stores/*: layout/project/session/settings/terminal"]
    Preview["design-system 预览应用"] -.-> UI["renderer/ui + features"]
```

- `src/renderer/main.tsx` 是 React 根入口，负责主题初始化、错误边界、crash boot 分支、性能探针和增量预取。
- `src/renderer/app/App.tsx` 是应用编排中心，装配 shell、IPC 事件、布局、工作区和 overlay 浮层。
- `src/renderer/app/WorkbenchShell.tsx` 是工作台布局容器，管理左右侧栏、主工作区、右栏和终端抽屉。
- `src/renderer/shell/TitleBar/*` 提供标题栏和窗口控件；`UserMenu/*` 提供用户菜单弹窗。
- `designs/rdc-agent-design-system/` 是独立的 Vite 预览站点，不嵌入运行时。

**图示来源**
- [src/renderer/main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/WorkbenchShell.tsx:1-224](file://src/renderer/app/WorkbenchShell.tsx#L1-L224)
- [designs/rdc-agent-design-system/main.tsx:1-4](file://designs/rdc-agent-design-system/main.tsx#L1-L4)

**章节来源**
- [src/renderer/main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)

## 核心组件
| 组件 | 位置 | 职责 | 不做什么 |
|---|---|---|---|
| `main.tsx` | `src/renderer/main.tsx` | 创建根节点、安装 Renderer API、启动崩溃恢复页或 App、预取 Markdown 和编辑器模块。 | 不负责业务逻辑。 |
| `App.tsx` | `src/renderer/app/App.tsx` | 启动 bootstrap、监听 IPC 事件、协调布局与 composer、承载 `WorkbenchShell` 和所有 overlay。 | 不应直接调用 main service。 |
| `WorkbenchShell` | `src/renderer/app/WorkbenchShell.tsx` | 组合 sidebar、main、right rail、terminal drawer，并提供读取面板上下文和动态样式变量。 | 不拥有会话或项目具体业务逻辑。 |
| `TitleBar` | `src/renderer/shell/TitleBar/index.tsx` | 展示产品 Logo、面板开关、工具栏区域、窗口控件。 | 不包含业务命令处理。 |
| `UserMenu` | `src/renderer/shell/UserMenu/index.tsx` | 定位头像下拉弹窗、计算视口坐标、聚焦设置按钮、返回焦点。 | 不持久化设置，打开 settings modal 只是回调。 |
| `RendererFailurePage` | `src/renderer/app/RendererFailurePage.tsx` | 在 renderer 反复崩溃时渲染最低可用界面；可最小化、最大化和关闭窗口；复制诊断信息。 | 不加载完整应用。 |
| `DebuggerPage` | `src/renderer/features/transcript/DebuggerPage.tsx` | 透传 `AgentMode` 到 `AgentChat`；实际对话与调试逻辑在 transcript 内部实现。 | 不是通用页面路由。 |
| 工作区页面 | `App.tsx` | 把 `DebuggerPage` 作为 `WorkbenchShell.mainPage` 渲染，并随 `composer.currentMode` 切换模式。 | 不承担 transcript 内部的 run 状态。 |
| Settings overlay | `App.tsx` | 延迟加载 `SettingsModal`，支持从命令行 `/config` 或外部导航打开。 | 不参与消息历史渲染。 |
| Knowledge Center | `App.tsx` | 使用 `KnowledgeCenterModal` 作为顶层 overlay。 | 不替代 transcript 阅读区。 |

这些组件共同构成一个单向渲染树：`main.tsx → App → Shell → WorkbenchShell → features`，而数据和副作用集中在 app 层及 stores 中。

**章节来源**
- [src/renderer/main.tsx:18-46](file://src/renderer/main.tsx#L18-L46)
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/WorkbenchShell.tsx:1-224](file://src/renderer/app/WorkbenchShell.tsx#L1-L224)
- [src/renderer/shell/TitleBar/index.tsx:1-108](file://src/renderer/shell/TitleBar/index.tsx#L1-L108)
- [src/renderer/shell/UserMenu/index.tsx:1-169](file://src/renderer/shell/UserMenu/index.tsx#L1-L169)
- [src/renderer/app/RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)
- [src/renderer/features/transcript/DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)

## 架构总览
整体数据流向遵循“服务在 main、状态在 stores、视图只订阅状态”的原则：

```mermaid
flowchart LR
    MainService["main 进程服务"] --> IPC["IPC 事件总线"]
    IPC --> Bridge["useIpcEventBridge"]
    Bridge --> StoreLayout["stores/layoutStore"]
    Bridge --> StoreProject["stores/projectStore"]
    Bridge --> StoreSession["stores/sessionStore"]
    Bridge --> StoreSettings["stores/appSettingsStore"]
    Bridge --> StoreTerminal["stores/terminalStore"]
    Bridge --> StoreCapture["stores/captureStore"]
    StoreLayout --> Components["组件视图"]
    StoreProject --> Components
    StoreSession --> Components
    StoreSettings --> Components
    StoreTerminal --> Components
    StoreCapture --> Components
```

**图示来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [src/renderer/stores/layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)
- [src/renderer/stores/projectStore.ts:20-64](file://src/renderer/stores/projectStore.ts#L20-L64)
- [src/renderer/stores/sessionStore.ts:18-51](file://src/renderer/stores/sessionStore.ts#L18-L51)
- [src/renderer/stores/appSettingsStore.ts:13-46](file://src/renderer/stores/appSettingsStore.ts#L13-L46)

### 关键不变量
1. renderer 层不使用直接 import 的 main service 实例。
2. main 变更通过 IPC 事件广播。
3. `useIpcEventBridge` 订阅事件，写入对应 store。
4. 组件通过 `zustand` 风格的 hook 订阅 store 的子集。
5. capture 数据还通过 `useSyncCapturesFromSnapshot` 与快照合并，以支持非运行期的前后文预览。

## 详细组件分析

### Renderer 入口与崩溃引导
`main.tsx` 执行以下关键步骤：
- 应用启动主题。
- 安装 renderer API 与交互性能探针。
- 检测是否带有 pseudoLocale 查询参数。
- 从 URL 解析 crash boot，若是则渲染 `RendererFailurePage`，否则渲染带 `RootErrorBoundary` 的 `App`。
- 首次绘制完成后预取 Markdown 增强器、Composer 输入器和思考文本解析器。

崩溃页的最小可见性非常重要：它只需语言、崩溃事实和重载地址，因此即使工作区因某个 store 或依赖加载失败，窗口仍可移动、最小化、最大化和关闭。

```mermaid
flowchart TD
    Entry["renderer/main.tsx 入口"] --> BootTheme["应用启动主题"]
    Entry --> CrashCheck["从 URL 读取崩溃引导"]
    CrashCheck -->|有| FailurePage["渲染失败页"]
    CrashCheck -->|无| AppRoot["渲染 App"]
    FailurePage --> Controls["可最小化/最大化的窗口控件"]
    AppRoot --> ErrorBoundary["RootErrorBoundary"]
    AppRoot --> Preload["空闲后预取编辑器模块"]
```

**图示来源**
- [src/renderer/main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [src/renderer/app/rendererCrashBoot.ts:1-32](file://src/renderer/app/rendererCrashBoot.ts#L1-L32)
- [src/renderer/app/RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

### App 与 WorkbenchShell
`App.tsx` 是 renderer 的编排中心：
- 使用 `useAppBootstrap` 加载首屏必要资源并更新连接状态。
- 使用 `useIpcEventBridge` 订阅 main 发来的会话、捕获、权限、主题和 shell 命令事件。
- 使用 `useWorkbenchLayout` 生成左侧栏、右侧栏、终端和拖拽状态。
- 使用 `useComposer` 组装编辑器控制器，并将其传给 `WorkbenchShell`。
- 将 `DebuggerPage` 作为工作区页面，并根据 `currentProject` 控制主提示输入栏的显示。
- 将所有 overlay：`UserMenu`、settings modal、knowledge center、命令面板和通知 toast 放入 `AppShell.overlays`。

`WorkbenchShell` 根据传入属性决定：
- 左栏是否在抽屉模式。
- 右栏是否为固定 dock 模式或抽屉模式。
- 是否需要 resize handle。
- 中间主体内容、主输入栏与终端抽屉是否显示。
- 向下游发布 `WorkbenchReadingLayoutContext`，供 transcript、composer 和 right rail 对齐阅读区几何。

```mermaid
sequenceDiagram
    participant Main as "main 进程"
    participant Bridge as "useIpcEventBridge"
    participant Store as "stores/*"
    participant App as "App.tsx"
    participant Shell as "WorkbenchShell"
    participant Features as "transcript/composer/right-rail"

    Main-->>Bridge: "IPC 事件/快照"
    Bridge->>Store: "写入/合并状态"
    Store-->>App: "Zustand subscribe 触发"
    App->>Shell: "传递布局与工作区节点"
    Shell->>Features: "渲染工作区页面和功能子树"
```

**图示来源**
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/WorkbenchShell.tsx:1-224](file://src/renderer/app/WorkbenchShell.tsx#L1-L224)

### TitleBar、UserMenu 与窗口控件
`TitleBar` 是一个纯展示+回调组件：它接收面板折叠状态、禁用态、标签文本和窗口控制回调，并将动作交给 `App.tsx` 维护的布局 store 和 `useWindowControls`。`UserMenu` 负责弹出定位、视口边界、ResizeObserver 响应、焦点管理与 `document.body` 的 portal 渲染；它不直接修改设置，仅调用 `onOpenSettings` 打开设置模态。

这意味着跨组件的状态变化方向始终向上回调，向下传递 props；UI 自身不会隐式访问主线程服务。

```mermaid
flowchart LR
    UserAction["用户点击标题栏/头像"] --> Callbacks["props 回调"]
    Callbacks --> AppState["App.tsx 状态"]
    AppState --> LayoutStore["layoutStore"]
    AppState --> SettingsState["settings overlay 状态"]
    LayoutStore --> Workbench["WorkbenchShell"]
    SettingsState --> SettingsOverlay["SettingsModal"]
```

**图示来源**
- [src/renderer/shell/TitleBar/index.tsx:1-108](file://src/renderer/shell/TitleBar/index.tsx#L1-L108)
- [src/renderer/shell/UserMenu/index.tsx:1-169](file://src/renderer/shell/UserMenu/index.tsx#L1-L169)
- [src/renderer/app/App.tsx:201-279](file://src/renderer/app/App.tsx#L201-L279)

### debugger/analyzer/optimizer 页面边界
仓库中明确分析的页面是 `DebuggerPage`。它是一个薄包装组件，接收 `mode` 并渲染对应的 `AgentChat`。当前文档范围未找到名为 `AnalyzerPage` 或 `OptimizerPage` 的具体实现文件；它们若存在，也应遵循相同模式：由上层注入模式，由 transcript/composer 内的领域代码承担真实状态机。

需要特别注意，“analyzer”“optimizer”这类词在仓库中也可能出现在任务标识或 trace 字段中，而不是独立的页面名称。扩展此类页面时应避免自行引入新的全局运行时；应通过现有的 mode、project、session 与 transcript 投影表达新行为。

**章节来源**
- [src/renderer/features/transcript/DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)

### workbench、composer、transcript、settings modal、knowledge center
- **workbench**：由 `WorkbenchShell` 与 `DebuggerPage` 共同定义外壳，实际内容由 transcript/composer 提供。
- **composer**：通过 `useComposer` 获取控制器，包含输入框、发送、停止、模型选择等；它是工作区输入的主要入口。
- **transcript**：承载对话、working 过程、计划卡片、任务轨迹等。预览应用中复用了相关领域组件以验证视觉表现，但不复用其运行时状态。
- **settings modal**：由 `SettingsModal` 延迟加载，可通过侧边栏、命令面板 `/config` 或外部指令跳转打开。
- **knowledge center**：以 `KnowledgeCenterModal` 的形式挂载为 overlay，与 settings 并行，不进入主页面滚动流。

```mermaid
graph TB
    A["App.tsx"] --> W["WorkbenchShell"]
    W --> D["DebuggerPage"]
    D --> T["transcript: AgentChat / PlanCard / Working 卡片"]
    W --> C["composer: useComposer / Markdown 输入"]
    A --> S["SettingsModal"]
    A --> K["KnowledgeCenterModal"]
```

**图示来源**
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/WorkbenchShell.tsx:1-224](file://src/renderer/app/WorkbenchShell.tsx#L1-L224)
- [src/renderer/features/transcript/DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)

## 状态与数据流：Stores、事件桥与快照同步

### Zustand-like store 模式
renderer 的 store 统一基于 Zustand 的 `create` 函数，以 `useXxxStore((state) => state.field)` 方式选取需要的 slice。这种模式的优点包括：
- 组件只订阅自己关心的字段，减少重渲染。
- action 集中定义状态变迁规则。
- store 之间可通过 `getState()` 协作，但应尽量减少循环依赖。

典型 store 示例：
- `layoutStore`：管理左右侧栏折叠、宽度、展开宽度、终端高度，并把更改写入主进程设置。
- `sessionStore`：管理当前运行状态、上下文用量和会话重置。
- `projectStore`：管理项目列表、当前项目和当前会话 ID。
- `appSettingsStore`：管理外观、配置意图、系统主题与设置合成视图。
- `terminalStore`：管理终端开关、活动项与提示严重级别。

```mermaid
classDiagram
    class LayoutStore {
        +leftSidebarCollapsed
        +rightPanelCollapsed
        +leftSidebarWidth
        +rightPanelWidth
        +hydrateFromSettings()
        +toggleLeftSidebar()
        +toggleRightPanel()
        +persistLayout()
    }

    class SessionStore {
        +currentRun
        +setCurrentRun()
        +reset()
    }

    class ProjectStore {
        +projects
        +currentProject
        +currentSessionId
        +setProjects()
        +setCurrentProject()
    }

    class AppSettingsStore {
        +settings
        +systemTheme
        +setSystemTheme()
        +patchSettings()
    }

    class UseIpcEventBridge {
        +useSyncCapturesFromSnapshot()
        +useIpcEventBridge(options)
    }

    UseIpcEventBridge --> LayoutStore : "写入/初始化"
    UseIpcEventBridge --> SessionStore : "写入"
    UseIpcEventBridge --> ProjectStore : "写入"
    UseIpcEventBridge --> AppSettingsStore : "写入"
```

**图示来源**
- [src/renderer/stores/layoutStore.ts:1-148](file://src/renderer/stores/layoutStore.ts#L1-L148)
- [src/renderer/stores/sessionStore.ts:18-51](file://src/renderer/stores/sessionStore.ts#L18-L51)
- [src/renderer/stores/projectStore.ts:20-64](file://src/renderer/stores/projectStore.ts#L20-L64)
- [src/renderer/stores/appSettingsStore.ts:13-46](file://src/renderer/stores/appSettingsStore.ts#L13-L46)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

### IPC 事件桥接
`useIpcEventBridge` 是 renderer 与 main 之间的唯一可信集成点：
- 初始化各类 subscription，例如会话记录变更、工具执行完成、证据事件、run 状态、设备状态、项目输入、主题、shell 命令等。
- 构建 capture 投影并按需 hydration。
- 监听已打开 capture 的变化。
- 在 effect cleanup 中逐个取消订阅，防止内存泄漏和重复事件。

需要注意：
- 事件订阅以 `activeSessionId` 等键区分作用域；切换会话时需重建 subscription。
- 所有回调通过 store action 写入状态，避免在 bridge 内直接操作 DOM。
- bridge 的生命周期绑定在 `App`，卸载时会清理全部事件。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [src/renderer/stores/layoutStore.ts:60-148](file://src/renderer/stores/layoutStore.ts#L60-L148)

### Capture snapshot 同步
`useSyncCapturesFromSnapshot` 的行为如下：
1. 如果 snapshot 中没有 capture descriptors，清空 capture store。
2. 如果有当前运行，直接替换 capture 数据，因为运行期快照通常是权威来源。
3. 如果没有当前运行，则将快照中的 captures 与现有 capture store 合并，以保留离线或预读上下文的证据链。

```mermaid
flowchart TD
    Start["收到 ContextSnapshot"] --> Empty{"没有 captureDescriptors ?"}
    Empty -->|是| Clear["清空 captureStore"]
    Empty -->|否| Run{"有 currentRun ?"}
    Run -->|是| Replace["用快照直接替换 captures"]
    Run -->|否| Merge["合并快照与现有 captures"]
    Clear --> End["提交给渲染层"]
    Replace --> End
    Merge --> End
```

**图示来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:12-31](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L12-L31)

### 性能注意事项
- **select 而非整 store**：组件只订阅需要的字段，如 `useLayoutStore((state) => state.isRightRailVisible)`，避免因同 store 其他字段变化导致大面积刷新。
- **bridge 去重与批量**：conversation 等通道使用了批处理器和批量解绑，防止高频 IPC 消息导致大量状态更新。
- **异步保存落盘**：layout 持久化是异步的；在 Browser QA 拒绝设置写入时降级为内存可用，避免 UI 阻塞于磁盘失败。
- **按需预取**：Markdown 高亮、Math、CodeMirror 和思考文本解析在 idle 阶段预取，降低首屏时间。
- **capture 快照路径优先替换**：running 状态下的快照直接替换可减少旧数据拼接开销，提高时序一致性。
- **overlay 懒加载**：settings modal 通过 `lazy()` 加载，减少初始 bundle。

**章节来源**
- [src/renderer/stores/layoutStore.ts:23-63](file://src/renderer/stores/layoutStore.ts#L23-L63)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:48-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L48-L105)
- [src/renderer/main.tsx:37-48](file://src/renderer/main.tsx#L37-L48)
- [src/renderer/app/App.tsx:38-44](file://src/renderer/app/App.tsx#L38-L44)

## 依赖关系分析
```mermaid
graph TD
    Main_tsx["renderer/main.tsx"] --> App_tsx["app/App.tsx"]
    App_tsx --> Bridge["bootstrap/useIpcEventBridge.ts"]
    Bridge --> Subscriptions["conversation/capture/shell/session subscriptions"]
    App_tsx --> Layout["stores/layoutStore.ts"]
    App_tsx --> Project["stores/projectStore.ts"]
    App_tsx --> Session["stores/sessionStore.ts"]
    App_tsx --> Settings["stores/appSettingsStore.ts"]
    App_tsx --> Workbench["app/WorkbenchShell.tsx"]
    Workbench --> Transcript["features/transcript/*"]
    Workbench --> Composer["features/composer/*"]
    Workbench --> RightRail["features/right-rail/*"]
    Workbench --> Terminal["features/terminal/TerminalDrawer"]
    App_tsx --> TitleBar["shell/TitleBar"]
    App_tsx --> UserMenu["shell/UserMenu"]
```

**图示来源**
- [src/renderer/main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

潜在耦合点：
- `App.tsx` 同时掌握 IPC 事件、composer 控制器和 shell 装配，属于高聚合应用层。新增 feature 时应该尽量保持这部分只做分发，不要在 `App.tsx` 中写业务 reducer。
- `useIpcEventBridge` 订阅了多种事件；新增 main 事件应在其所在的文件分组内添加新的 subscription，并在 cleanup 中统一卸载。
- `WorkbenchShell` 对 layout 属性的数量较多；新增区域时优先通过 context 或组合 props 传入，不要绕过它新建全局可见布局变量。

**章节来源**
- [src/renderer/app/App.tsx:1-279](file://src/renderer/app/App.tsx#L1-L279)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [src/renderer/app/WorkbenchShell.tsx:1-224](file://src/renderer/app/WorkbenchShell.tsx#L1-L224)

## 设计系统与主题

### 权威参考
UI 设计的权威链为：工程架构文档 > 设计文档 > 本节所述的设计系统规则 > 主题产品规格与验收清单。主题 token 的唯一定义位于渲染器的 design tokens CSS，CSS 组件只能引用语义 token，不能直接硬编码原始色值。

**章节来源**
- [docs/ui/design-system.md:1-60](file://docs/ui/design-system.md#L1-L60)

### Token、样式与排版约束要点
- 控件尺寸走统一的 `--control-height-*` 档位；圆角、间距、字号、行高、时长和阴影也走设计 token。
- 组件 CSS 应从 primitive 色名迁移到语义 token，不允许直接在组件里写底层 `rgb(var(--color-bg-3))` 这类原语。
- 字号只有四个排版角色：title、reading、body、meta；字体粗细限制为正常和粗体两档。
- 状态语义由 token 表达，accent 只用于焦点、选中、主操作。
- hover/focus 无障碍契约要求任何 hover 必须配对键盘 focus 样式。
- 现代精密工作台的层次由实色表面、柔和 elevation 和 1px 描边建立，而不是加粗边框。

```mermaid
flowchart LR
    Tokens["design-tokens.css"] --> Semantic["语义 token"]
    Semantic --> Theme["theme 编译"]
    Theme --> Components["ui/patterns/features 组件"]
    Components --> Contracts["UI 契约与验收"]
```

**图示来源**
- [docs/ui/design-system.md:60-147](file://docs/ui/design-system.md#L60-L147)

### 主题策略
- 启动阶段应用 boot theme。
- `App.tsx` 根据用户设置和系统主题得出最终 `resolvedTheme`。
- preview 应用会调用 chrome theme 工具以不同 `theme` 和 `fontScale` 渲染预览。
- i18n 与 pseudoLocale 主要用于验证翻译覆盖与布局伸缩能力。

**章节来源**
- [src/renderer/main.tsx:13-23](file://src/renderer/main.tsx#L13-L23)
- [src/renderer/app/App.tsx:55-70](file://src/renderer/app/App.tsx#L55-L70)

## 设计系统预览应用

### 独立 Vite 应用而非运行时依赖
`designs/rdc-agent-design-system/` 是独立 Vite 站点：
- 拥有自己的 `index.html`、`main.tsx`、`vite.config.ts` 和预览入口。
- 别名 `@shared` 指向 `src/shared`，从而复用共享类型与主题基础设置。
- 构建产物输出到 node_modules 缓存目录，不嵌入浏览器环境的主 bundle。
- 它不是一个 runtime dependency，也不参与 Electron 应用启动流程。

```mermaid
graph TB
    DevPreview["设计系统预览应用<br/>designs/rdc-agent-design-system"]
    RealApp["RDC-Agent renderer 运行时"]
    RendererUI["src/renderer/ui + features + shared"]
    PreviewSite["Vite 开发/预览站点"]
    NodeCache["node_modules/.cache/.../design-system"]

    RendererUI --> RealApp
    RendererUI --> PreviewSite
    PreviewSite --> NodeCache
```

**图示来源**
- [designs/rdc-agent-design-system/vite.config.ts:1-11](file://designs/rdc-agent-design-system/vite.config.ts#L1-L11)
- [designs/rdc-agent-design-system/main.tsx:1-4](file://designs/rdc-agent-design-system/main.tsx#L1-L4)

### 四类样本与约定
| 类别 | 文件 | 目的 | 边界 |
|---|---|---|---|
| control samples | `controlSamples.tsx` | 展示 Button、Input、Tabs、Pill、Badge、Dialog 等基础控件。 | 不模拟真实持久化；本地 state 仅供交互演示。 |
| domain samples | `domainSamples.tsx` | 展示 Composer Markdown、PlanCard、TaskSnapshotCard、Working 网页卡片、引用来源、RightRailTaskList 等领域组合。 | 使用静态样本数据；不连接 real capture 或服务请求。 |
| extra controls | `extraControls.tsx` | 展示 SearchMultiSelect、Menu、ListRow、Toast、Details 等组合控件与反馈。 | 示例状态与错误文案都是测试值。 |
| reading sample | `readingSample.tsx` | 用于呈现长文阅读区的预览效果。 | 不代表 transcript 的阅读生命周期。 |

### contracts 的作用
`contracts.ts` 不是运行时契约，而是文档与验收依据：每个组件条目列出应避免的错误用法、状态集合、布局假设、动效行为和消费者位置。这有助于防止设计系统样本滑落成临时 demo 或替代生产组件。

```mermaid
flowchart LR
    Component["生产组件<br/>renderer/ui + features"] --> Sample["design-system 样本"]
    Sample --> Contract["contracts.ts"]
    Contract --> Review["代码审查 / 视觉验收"]
```

**图示来源**
- [designs/rdc-agent-design-system/contracts.ts:1-160](file://designs/rdc-agent-design-system/contracts.ts#L1-L160)
- [designs/rdc-agent-design-system/controlSamples.tsx:1-20](file://designs/rdc-agent-design-system/controlSamples.tsx#L1-L20)
- [designs/rdc-agent-design-system/domainSamples.tsx:1-20](file://designs/rdc-agent-design-system/domainSamples.tsx#L1-L20)

### 复用边界
- 预览应用可以安全地 import `src/renderer/ui` 和部分 `features` 组件。
- 不应让预览站点成为真实 IPC、session、project 状态的替代品；业务逻辑应留在 `features` 与 stores。
- 预览中的 state 是 `useState` 局部状态，不等同于应用的 zustand store。
- 当组件新增真实行为（例如真实发送请求、权限判断、持久化），应先在合约中补充 avoid 与 consumers，再调整样本。

**章节来源**
- [designs/rdc-agent-design-system/main.tsx:1-4](file://designs/rdc-agent-design-system/main.tsx#L1-L4)
- [designs/rdc-agent-design-system/preview.tsx:1-60](file://designs/rdc-agent-design-system/preview.tsx#L1-L60)
- [designs/rdc-agent-design-system/contracts.ts:1-160](file://designs/rdc-agent-design-system/contracts.ts#L1-L160)

## 常见开发场景

### 新建一个 feature page
推荐步骤：
1. 在合适的 feature 目录下新增页面组件，避免在 `App.tsx` 中编写业务逻辑。
2. 如需主工作区内容，通过 `WorkbenchShell.mainPage` 注入；例如 `DebuggerPage` 即被作为 main page 传入。
3. 如需 IPC 数据，新增对应 store 并通过 `useIpcEventBridge` 的 subscription 写入。
4. 如需主题变量，引用 design-token 层语义 token，不要写硬编码颜色。
5. 如果是重要页面，可在设计系统中添加最小样本文本和数据；不要在预览中伪造业务流。

最小复现建议：增加一个简单的只读页面，从某个 store 订阅一行文字，并通过 titlebar 或 command palette 的回调打开该 overlay。

**章节来源**
- [src/renderer/app/App.tsx:193-261](file://src/renderer/app/App.tsx#L193-L261)
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:33-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L33-L105)

### 新增一个 store
推荐步骤：
1. 使用 `create<State>` 新建 store，定义状态、action 和 hydrate/reset 方法。
2. 暴露具体的 selector hook，如 `useFeatureStore((state) => state.value)`。
3. 如果是来自 main 的数据，新增 IPC subscription 写入该 store。
4. 在组件中订阅字段，而不是整个 store 对象。
5. 如果涉及磁盘或主进程设置，异步保存并 catch 异常，保证 UI 不崩溃。

典型参照：`layoutStore`、`sessionStore`、`appSettingsStore`。

**章节来源**
- [src/renderer/stores/layoutStore.ts:14-148](file://src/renderer/stores/layoutStore.ts#L14-L148)
- [src/renderer/stores/sessionStore.ts:18-51](file://src/renderer/stores/sessionStore.ts#L18-L51)
- [src/renderer/stores/appSettingsStore.ts:13-46](file://src/renderer/stores/appSettingsStore.ts#L13-L46)

### 接入一个 IPC event
推荐步骤：
1. 在 `useIpcEventBridge` 中新增 subscription；按功能分组放在 conversation/capture/session/shell 等 subscription 文件中。
2. 将回调转为 store action，确保状态变更集中。
3. 如有会话级作用域，按 `activeSessionId` 过滤。
4. 在 cleanup 中添加 `unsubscribe*`，避免卸载后继续写 store。
5. 在 `useSyncCapturesFromSnapshot` 或合并逻辑中考虑 snapshot vs 实时事件的优先级。

反例：在组件内部直接读写 main API、或在 bridge 中操作 DOM。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:12-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L12-L105)

### 扩展一个 design-system component
推荐步骤：
1. 先确认该样式和状态是否适合进入 `src/renderer/ui`，还是应保留在 pattern/feature 层。
2. 新增 production 实现，并确保 CSS 引用语义 token。
3. 更新 `contracts.ts`，填写 avoid、states、layout、motion、consumers。
4. 在设计系统预览中添加 control sample 或 domain sample。
5. 检查主题预览、focus/hover、键盘可用性、溢出处理和空态。

**章节来源**
- [designs/rdc-agent-design-system/contracts.ts:1-160](file://designs/rdc-agent-design-system/contracts.ts#L1-L160)
- [docs/ui/design-system.md:60-147](file://docs/ui/design-system.md#L60-L147)

## 常见问题排查

### Renderer crash boot
**现象**：进入后无法加载 workbench，但窗口仍可最小化、最大化和关闭。
**最小复现**：多次触发 renderer 崩溃或 root error boundary 捕获致命异常，让 main 用特殊参数重载该 renderer。
**修复步骤**：
1. 打开浏览器开发者工具，查看 root 异常堆栈。
2. 检查 `main.tsx` 是否已进入 `RendererFailurePage`，而不是 `App`。
3. 检查 `rendererCrashBoot` 是否能从 URL 中正确解析语言、退出码、崩溃时间和重载链接。
4. 修复异常来源后重新进入正常 workbench。

**章节来源**
- [src/renderer/main.tsx:24-42](file://src/renderer/main.tsx#L24-L42)
- [src/renderer/app/rendererCrashBoot.ts:1-32](file://src/renderer/app/rendererCrashBoot.ts#L1-L32)
- [src/renderer/app/RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

### Store 状态不同步
**现象**：主日志更新了数据，但 UI 仍显示旧值。
**最小复现**：确认 main 发出事件，且 store action 被调用，但组件未更新。
**修复步骤**：
1. 确认 subscription 已被 `useIpcEventBridge` 注册。
2. 确认回调调用的是 zustand store action，而不是直接赋值局部变量。
3. 检查组件是否只订阅到空子集，例如 `null` 或未初始化的字段。
4. 检查是否有多个同一概念的状态源造成覆盖。
5. 对于 layout 类数据，注意异步 persist 可能失败，应看控制台 warning，但不要把它视为渲染问题。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:33-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L33-L105)
- [src/renderer/stores/layoutStore.ts:23-63](file://src/renderer/stores/layoutStore.ts#L23-L63)

### IPC event 丢失
**现象**：切换到新会话后不再收到后续事件，或关闭窗口后仍有副作用。
**最小复现**：切换会话或刷新页面，观察 console 中 subscription cleanup 是否发生。
**修复步骤**：
1. 为每个 `on*` 订阅保存 unsubscribe 返回值。
2. 确保 effect cleanup 调用所有 `unsubscribe*` 并 dispose batcher。
3. 如事件依赖 `activeSessionId`，确保会话变化能触发 effect 重建。
4. 避免在组件内部再次创建 subscription；统一放在 bridge 层。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:48-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L48-L105)

### Theme 变量不生效
**现象**：预览正常但运行时主题失效，或者浅/深主题颜色不一致。
**最小复现**：切换 settings 中的外观模式，观察是否仍渲染默认变量。
**修复步骤**：
1. 检查是否经过 `applyBootTheme` 或 `applyChromeTheme`。
2. 确认组件 CSS 使用的是语义 token，而不是 primitive 色值。
3. 检查是否存在更靠后的 CSS 覆盖或第三方样式。
4. 使用设计系统预览验证组件在不同 `theme` 和 `fontScale` 下的表现。
5. 检查 `resolvedTheme` 与 `settings.appearance.theme === 'system'` 分支是否正确。

**章节来源**
- [src/renderer/main.tsx:13-23](file://src/renderer/main.tsx#L13-L23)
- [src/renderer/app/App.tsx:55-70](file://src/renderer/app/App.tsx#L55-L70)
- [docs/ui/design-system.md:60-147](file://docs/ui/design-system.md#L60-L147)

### Preview 站点无法运行
**现象**：Vite 启动时报找不到文件、样式缺失或主题未生效。
**最小复现**：删除 `vite.config.ts` 中 alias 配置或误删 preview CSS。
**修复步骤**：
1. 确认站点从 `designs/rdc-agent-design-system/` 根目录启动，而不是从仓库根或 renderer 根启动。
2. 检查 `vite.config.ts` 的 alias `@shared` 仍指向 `src/shared`。
3. 确认 `preview.tsx` 正确导入 `../../src/renderer/styles/design-system.css` 和 ui kit 样式。
4. 如果使用自定义组件，确认是 preview-only 的 JSX；不要把真实运行时 mock 当成 production 组件。
5. 清除构建缓存目录 `node_modules/.cache/rdc-agent/design-system` 后重试。

**章节来源**
- [designs/rdc-agent-design-system/vite.config.ts:1-11](file://designs/rdc-agent-design-system/vite.config.ts#L1-L11)
- [designs/rdc-agent-design-system/preview.tsx:1-20](file://designs/rdc-agent-design-system/preview.tsx#L1-L20)

### 快照与运行时 capture 不一致
**现象**：snapshot 加载后旧的 capture 没有被清除，或 running 模式下出现乱序。
**最小复现**：在非 running 状态下加载 snapshot，随后切换到 running 状态。
**修复步骤**：
1. 确认空的 descriptor 列表会清空 capture store。
2. 确认 running 时直接替换 captures。
3. 确认非 running 时使用 `mergeCapturesWithSnapshot` 合并。
4. 检查 snapshot 传入时的 session/run 状态是否与预期一致。

**章节来源**
- [src/renderer/app/bootstrap/useIpcEventBridge.ts:12-31](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L12-L31)

## 结论
renderer 层的核心思想是：**main 持有服务和状态所有权，renderer 通过 IPC 事件和 stores 消费数据**。`main.tsx` 负责最外层启动与崩溃保护，`App.tsx` 负责任务编排，`WorkbenchShell` 负责布局结构，`TitleBar`/`UserMenu` 负责桌面壳层交互，transcript/composer/settings/knowledge center 各自拥有明确职责边界。

Zustand-like store 模式把 UI 与副作用解耦，`useIpcEventBridge` 保证订阅集中管理和清理，`useSyncCapturesFromSnapshot` 保证快照与运行期 capture 的一致性。设计系统通过 design-token 语义化和设计系统预览站点分离“真实 UI”和“预览用例”，使改动既有验收依据又不至于污染运行时代码。