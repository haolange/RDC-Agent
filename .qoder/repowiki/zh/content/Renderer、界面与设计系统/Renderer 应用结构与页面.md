# Renderer 应用结构与页面

<cite>
**本文引用的文件**
- [main.tsx](file://src/renderer/main.tsx)
- [App.tsx](file://src/renderer/app/App.tsx)
- [WorkbenchShell.tsx](file://src/renderer/app/WorkbenchShell.tsx)
- [useWorkbenchLayout.ts](file://src/renderer/app/useWorkbenchLayout.ts)
- [AppShell.tsx](file://src/renderer/shell/AppShell.tsx)
- [RendererFailurePage.tsx](file://src/renderer/app/RendererFailurePage.tsx)
- [rendererCrashBoot.ts](file://src/renderer/app/rendererCrashBoot.ts)
- [DebuggerPage.tsx](file://src/renderer/features/transcript/DebuggerPage.tsx)
- [conversationSubscriptions.ts](file://src/renderer/app/bootstrap/conversationSubscriptions.ts)
- [useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [useAppBootstrap.ts](file://src/renderer/app/bootstrap/useAppBootstrap.ts)
- [composerSendFlow.ts](file://src/renderer/features/composer/composerSendFlow.ts)
- [composeSessionStore.ts](file://src/renderer/stores/composerSessionContextStore.ts)
- [transcriptStore.ts](file://src/renderer/stores/conversationStore.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [入口启动与崩溃恢复](#入口启动与崩溃恢复)
4. [应用组装与外壳布局](#应用组装与外壳布局)
5. [路由策略：不同入口的选择](#路由策略不同入口的选择)
6. [组件职责边界](#组件职责边界)
7. [状态模型与 IPC 数据流](#状态模型与-ipcs-数据流)
8. [端到端示例：用户输入 → 渲染器状态更新](#端到端示例用户输入--渲染器状态更新)
9. [依赖关系分析](#依赖关系分析)
10. [常见开发任务](#常见开发任务)
11. [调试建议](#调试建议)
12. [常见问题排查](#常见问题排查)
13. [结论](#结论)

## 引言

本文面向 RDC Agent renderer 页面的开发者，说明 renderer 的启动流程、应用组装方式、工作区布局以及从页面到主进程的状态交互。目标不是解释 main 进程如何运行 Agent 或会话服务，而是帮助你在 renderer 中正确组织 React 组件、Zustand store、IPC 订阅和页面选择逻辑。

核心原则是：

- React 组件只负责展示、表单交互和副作用触发。
- Store 持有可被组件订阅的状态和行为。
- IPC 通道集中在引导层；渲染器和业务组件不应直接持有后端服务实例。
- 不同入口在入口层决定“渲染哪个 feature page”，而不是让每个组件各自做路径判断。

## 项目结构

Renderer 的主要文件可以分为五类：

| 类别 | 典型路径 | 职责 |
|---|---:|---|
| 入口 | `src/renderer/main.tsx` | 安装主题、国际化、Electron API、错误边界；决定是否进入崩溃页面 |
| 应用装配 | `src/renderer/app/App.tsx` | 组合外壳、标题栏、用户菜单、设置弹窗、知识中心 |
| 工作区外壳 | `src/renderer/app/WorkbenchShell.tsx` | 侧边栏、主区域、右侧轨道、底部 Composer |
| Feature 页面 | `src/renderer/features/*` | 会话、工作区、设置、知识等独立功能 |
| State 层 | `src/renderer/stores/*` | Zustand store，暴露状态和部分业务方法 |

```mermaid
graph TB
    Entry["入口<br/>main.tsx"] --> AppRoot["根组件<br/>App.tsx"]
    Entry --> CrashRecovery["崩溃页面<br/>RendererFailurePage.tsx"]
    AppRoot --> Shell["外壳<br/>AppShell.tsx"]
    AppRoot --> Workbench["工作区壳<br/>WorkbenchShell.tsx"]
    Workbench --> Sidebar["左侧导航<br/>Sidebar"]
    Workbench --> MainArea["主页面"]
    MainArea --> Debugger["调试工作台<br/>DebuggerPage.tsx"]
    Workbench --> RightRail["右侧轨道<br/>RightRail"]
    Workbench --> Composer["输入框<br/>Composer"]
    AppRoot --> Settings["设置弹窗<br/>SettingsModal"]
    AppRoot --> Knowledge["知识库<br/>KnowledgeCenterModal"]
    AppRoot --> StoreLayer["Zustand stores"]
    StoreLayer --> IPCBridge["IPC 事件桥<br/>useIpcEventBridge.ts"]
    IPCBridge --> ElectronApi["window.electronAPI"]
```

图表来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)
- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)

## 入口启动与崩溃恢复

`src/renderer/main.tsx` 是整个 renderer 的第一个执行点。它的启动顺序可以概括为五个阶段：

1. **应用启动主题**：先加载启动主题，使早期界面不至于闪烁未样式化内容。
2. **安装渲染器 API**：创建 `window.electronAPI`，或在浏览器模式下启用 QA 桥接。
3. **安装性能探测**：记录交互性能以便观察长时间运行时的卡顿。
4. **可选伪本地化**：当存在 electron API 且 URL 包含查询参数时，开启伪本地化以验证翻译完整性。
5. **渲染根节点**：根据是否处于“崩溃启动”模式，选择渲染崩溃页面或正常应用。

```mermaid
flowchart TD
    Start["启动 renderer"] --> ApplyTheme["应用启动主题"]
    ApplyTheme --> InstallApi["安装渲染器 API"]
    InstallApi --> ProbePerformance["安装性能探测"]
    ProbePerformance --> CheckPseudoLocale{"是否需要伪本地化?"}
    CheckPseudoLocale -->|是| EnablePseudo["启用伪本地化"]
    CheckPseudoLocale -->|否| SkipPseudo["跳过伪本地化"]
    EnablePseudo --> ReadCrash
    SkipPseudo --> ReadCrash
    ReadCrash["读取崩溃启动信息"] --> IsCrash{"URL 包含崩溃参数?"}
    IsCrash -->|是| RenderFailure["渲染崩溃页面"]
    IsCrash -->|否| NormalRoot["渲染应用根组件"]
    NormalRoot --> ErrorBoundary["根错误边界"]
    RenderFailure --> Idle["等待用户重载"]
```

图表来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [rendererCrashBoot.ts:1-32](file://src/renderer/app/rendererCrashBoot.ts#L1-L32)
- [RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

关键设计：

- 崩溃页面尽量轻量。它不加载完整工作区，因此可以在工作区本身导致失败时仍然可用。
- 崩溃事实来自 URL 查询参数，包括退出原因、退出码、崩溃时间等。
- 点击“重试”会通过 `window.location.replace` 跳转到不带崩溃参数的原始入口 URL，从而重新启动正常渲染流程。
- 所有真实 UI 都包裹在 `RootErrorBoundary` 中；如果普通渲染发生未被捕获的错误，也会回退到崩溃页面。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [rendererCrashBoot.ts:1-32](file://src/renderer/app/rendererCrashBoot.ts#L1-L32)
- [RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

## 应用组装与外壳布局

`App.tsx` 是 renderer 内最高层的应用容器。它不负责复杂业务逻辑，但负责把以下组件组合在一起：

| 组件 | 位置 | 作用 |
|---|---|---|
| `AppShell` | shell 层 | 最外层容器：标题栏、主体区域、覆盖层 |
| `TitleBar` | shell 层 | 标题栏 + 窗口控制按钮 + WorkbenchUtilities |
| `UserMenu` | overlay | 用户菜单，用于打开设置、切换用户相关操作 |
| `SettingsModal` | overlay | 设置弹窗，支持懒加载和已访问记忆 |
| `KnowledgeCenterModal` | overlay | 知识检索弹窗 |
| `WorkbenchShell` | body 层 | 左侧导航、主页面、右侧面板、终端抽屉、底部输入条 |
| `DebuggerPage` | body 内容 | 当前默认的主页面 |

当前代码将主页面固定为：

```tsx
<mainPage={<DebuggerPage mode={composer.currentMode} />} />
```

这表示普通工作区直接使用 Debugger 工作台，并以 Composer 的当前 `agentMode` 作为会话显示模式。后续新增 Analyzer、Optimizer 等入口时，应该在 App 层基于入口类型选择页面，而不是在每个子页面内部再做入口判断。

```mermaid
classDiagram
    class App {
        +状态 isLoading, settings, layout, composer
        +处理设置打开/关闭
        +组合 TitleBar
        +组合 WorkbenchShell
        +组合 UserMenu
        +组合 SettingsModal
        +组合 KnowledgeCenterModal
    }

    class AppShell {
        +属性 titleBar
        +属性 body
        +属性 overlays
    }

    class TitleBar {
        +工具区 WorkbenchUtilities
        +窗口控制
        +面板折叠开关
    }

    class WorkbenchShell {
        +左侧侧边栏
        +主页面
        +右侧面板
        +终端抽屉
        +Composer 输入条
    }

    class DebuggerPage {
        +mode
    }

    App --> AppShell : "渲染"
    App --> TitleBar : "传入工具区"
    App --> WorkbenchShell : "传入 mainPage"
    App --> UserMenu : "覆盖层"
    App --> SettingsModal : "覆盖层"
    App --> KnowledgeCenterModal : "覆盖层"
    WorkbenchShell --> DebuggerPage : "当前固定使用"
```

图表来源

- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)

章节来源

- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)
- [DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)

## 路由策略：不同入口的选择

文档期望在四个入口之间区分功能页面：

| 入口 | 预期目标 | 说明 |
|---|---|---|
| General | 通用对话与工作区 | 普通 Agent 对话和会话列表 |
| Debugger | 调试工作台 | 现有 `AgentChat` / `DebuggerPage` |
| Analyzer | 分析页面 | 未来可能聚焦分析结果、比较视图或诊断输出 |
| Optimizer | 优化页面 | 未来可能聚焦优化任务、指标对比或改进建议 |

当前仓库的主页面实现并未按这四个入口分别挂载页面；它直接把 `DebuggerPage` 作为 `WorkbenchShell.mainPage`。因此，正确的最小修改方式是：**不要在工作区页面内部做入口分发**，而是在 `App.tsx` 中集中决策，例如根据某个全局配置、入口参数或 `composer.currentMode` 来决定渲染哪个 feature page。

推荐策略如下：

1. **入口信息应来自应用初始化层面**，而不是从组件 props 层层传递。
2. **页面选择函数应放在 App 或其近邻 hook 中**，返回一个明确的页面组件。
3. **各 feature page 应该保持纯 React 展示层行为**，通过 store 消费状态，而不是判断自身是哪种入口。
4. **Analyzer 和 Optimizer 页面尚未在当前代码中出现**。它们应在 `features/` 下新建独立模块后，由 App 层注册到页面选择逻辑中。

当前最小约束是：

```text
入口 → App 层 → 页面选择 → WorkbenchShell.mainPage → DebuggerPage
```

对于未来扩展：

```text
入口 → App 层 → 页面选择 → GeneralPage / DebuggerPage / AnalyzerPage / OptimizerPage
```

章节来源

- [App.tsx:186-220](file://src/renderer/app/App.tsx#L186-L220)
- [DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)

## 组件职责边界

### workbench（WorkbenchShell）

WorkbenchShell 的职责是布局，不是业务逻辑。它负责：

- 管理左右侧边栏是否收起、是否是抽屉模式。
- 渲染左侧 Sidebar。
- 渲染中间主页面。
- 渲染底部输入条，即 Composer。
- 渲染右侧 RightRail。
- 渲染 TerminalDrawer。
- 接收父级传入的 `mainPage` 和 `composer.controller`。

```mermaid
flowchart TD
    LayoutState["layoutStore 状态"] --> UseLayout["useWorkbenchLayout"]
    ProjectState["projectStore 项目/会话"] --> UseLayout
    UseLayout --> WorkbenchShell["WorkbenchShell"]
    WorkbenchShell --> LeftSidebar["左侧 Sidebar"]
    WorkbenchShell --> MainPage["mainPage 页面组件"]
    WorkbenchShell --> BottomInput["Bottom Composer 输入条"]
    WorkbenchShell --> RightPanel["RightRail 右侧面板"]
    WorkbenchShell --> Terminal["TerminalDrawer"]
```

图表来源

- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [useWorkbenchLayout.ts:1-200](file://src/renderer/app/useWorkbenchLayout.ts#L1-L200)

注意：WorkbenchShell 不持有 Agent、ConversationService 或 AgentOrchestrator。它只接收 `composer` 控制器引用和已解析好的布局参数。

章节来源

- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [useWorkbenchLayout.ts:1-200](file://src/renderer/app/useWorkbenchLayout.ts#L1-L200)

### composer

composer 是一个复杂的用户输入和工作流控制面。它负责：

- 渲染 Markdown 编辑器。
- 维护发送前草稿。
- 管理待处理请求、模型选择、技能选择。
- 协调停止、暂停、权限检查等临时控制。
- 通过 `useComposer` hook 暴露给 WorkbenchShell 和页面。

它不应该直接调用 main services。实际发送给主进程的指令通常由 composer 相关的 store 或 hooks 发出；React 组件只触发 action。

章节来源

- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

### transcript

transcript 层（如 `DebuggerPage`、`AgentChat`、`ConversationThread`）的职责是展示会话历史、工具结果和推理过程。

关键点：

- 会话数据主要来自 store 订阅。
- 渲染时需要知道当前模式，当前代码通过 `DebuggerPage.mode` 传递。
- 不应自行构造 `RdcSessionService` 或 `AgentOrchestrator`。
- 如果需要从主进程获取新的会话事件，应依赖 conversation 事件订阅。

章节来源

- [DebuggerPage.tsx:1-11](file://src/renderer/features/transcript/DebuggerPage.tsx#L1-L11)

### settings modal

SettingsModal 的打开来源有两个主要方向：

1. 用户通过 UserMenu 打开。
2. 主进程通过 IPC 命令发起设置导航。

当前 App 层会监听 `settingsNavigationStore` 中的 `agentRequest` 和 `settingsSectionRequest`，并自动打开设置弹窗。这个设计表明：**页面不应直接写主进程路径，而应由 store 或 bootstrap 层响应主进程消息**。

章节来源

- [App.tsx:42-70](file://src/renderer/app/App.tsx#L42-L70)

### knowledge center

KnowledgeCenterModal 是知识检索弹窗，由顶部工作区工具或侧边栏触发。当前代码中，`onOpenKnowledgeCenter` 会切换一个本地状态 `knowledgeCenterOpen`，并在覆盖层中渲染该 Modal。

它应该只负责展示检索界面和操作反馈；具体检索逻辑应由对应 feature 或 store 处理。

章节来源

- [App.tsx:186-279](file://src/renderer/app/App.tsx#L186-L279)

## 状态模型与 IPC 数据流

Renderer 的状态分为三层：

| 层级 | 存储内容 | 典型 store |
|---|---|---|
| 应用层 | 窗口最大化、连接状态、主题、shell 就绪 | 由 App 组件和 bootstrap hook 管理 |
| 领域层 | 会话、项目、会话投影、设备、运行状态、追踪投影 | `sessionStore`、`conversationStore`、`captureStore` 等 |
| 界面层 | 布局、终端、面板折叠、命令面板 | `layoutStore`、`terminalStore`、`commandPaletteStore` |

IPC 入口统一来自 `window.electronAPI`。`useIpcEventBridge` 在应用生命周期内订阅大量主进程事件，包括：

- 会话变更
- 工具执行完成
- 设备状态变化
- 运行状态和用量变化
- 项目输入变更
- 证据事件
- 跟踪投影
- 权限状态
- 运行时日志
- 应用主题变更
- shell 命令

```mermaid
sequenceDiagram
    participant Component as "组件"
    participant Store as "Zustand store"
    participant Hook as "IPC 事件桥"
    participant Api as "window.electronAPI"
    participant Main as "主进程"

    Component->>Store: 调用 store action
    Store->>Api: 通过 Electron API 发事件
    Api-->>Hook: 推送主进程事件
    Hook->>Store: 写入 store state
    Store-->>Component: 重新渲染组件
```

图表来源

- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [useAppBootstrap.ts:1-19](file://src/renderer/app/bootstrap/useAppBootstrap.ts#L1-L19)

这里需要区分两类交互：

1. **主动操作**：用户在组件或 store 中发起动作，store 调用 IPC 接口发送给 main。
2. **被动更新**：主进程推送事件，IPC 事件桥收到后更新 store，React 组件重新读取订阅值。

不要把两者混淆。后端服务对象（如 `RdcSessionService`、`AgentOrchestrator`、`ConversationService`）属于 main 层的 domain 服务；renderer 只通过 store 和 IPC 与其通信。

章节来源

- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [useAppBootstrap.ts:1-19](file://src/renderer/app/bootstrap/useAppBootstrap.ts#L1-L19)

## 端到端示例：用户输入 → 渲染器状态更新

下面的例子演示如何在当前架构中添加一个“发送一条测试消息”的最小链路。它不要求你了解主进程实现，只要求遵守 “React 不持后端对象”的规则。

```mermaid
sequenceDiagram
    participant UI as "组件"
    participant Composer as "useComposer"
    participant Conversation as "conversationStore"
    participant Bridge as "useIpcEventBridge / conversationSubscriptions"
    participant Api as "window.electronAPI"
    participant Main as "主进程会话层"

    UI->>Composer: 提交输入
    Composer->>Conversation: 调用发送 action
    Conversation->>Api: 发送新消息事件
    Api->>Main: IPC 转发消息
    Note over Main: 创建或追加会话记录、调度工作流
    Main->>Bridge: 推送会话/运行事件
    Bridge->>Conversation: 通过批量处理器更新 store
    Conversation-->>UI: 状态更新，重渲染新消息
```

图表来源

- [conversationSubscriptions.ts](file://src/renderer/app/bootstrap/conversationSubscriptions.ts)
- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [composerSendFlow.ts](file://src/renderer/features/composer/composerSendFlow.ts)
- [composeSessionStore.ts](file://src/renderer/stores/composerSessionContextStore.ts)
- [transcriptStore.ts](file://src/renderer/stores/conversationStore.ts)

步骤分解：

1. 用户在 Composer 中输入并提交。
2. Composer 调用其 action 或 store 方法，而不是直接调用 main。
3. Store 调用 `window.electronAPI` 上的事件接口。
4. 主进程更新会话状态。
5. 主进程通过事件通道把会话变更推送到 renderer。
6. `conversationSubscriptions` 接收事件并写入 store。
7. React 组件重新订阅并渲染新消息。

编写这个链路的规则：

- 如果新增一个 action，优先放在合适的 store 中。
- Store 的 action 调用 IPC；component 只调用 store action。
- Store 的 setter 必须只更新 renderer 状态。
- 对主进程推送的事件，统一由 subscription handler 归一化后写入 store。
- 避免在多个组件中重复订阅同一份底层事件。

章节来源

- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [conversationSubscriptions.ts](file://src/renderer/app/bootstrap/conversationSubscriptions.ts)

## 依赖关系分析

```mermaid
graph LR
    main_tsx["main.tsx"] --> app_tsx["app/App.tsx"]
    main_tsx --> failure_page["app/RendererFailurePage.tsx"]
    main_tsx --> crash_boot["app/rendererCrashBoot.ts"]
    app_tsx --> app_shell["shell/AppShell.tsx"]
    app_tsx --> workbench_shell["app/WorkbenchShell.tsx"]
    app_tsx --> debugger_page["features/transcript/DebuggerPage.tsx"]
    workbench_shell --> use_workbench["app/useWorkbenchLayout.ts"]
    app_tsx --> ipc_bridge["app/bootstrap/useIpcEventBridge.ts"]
    ipc_bridge --> app_bootstrap["app/bootstrap/useAppBootstrap.ts"]
```

图表来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [useWorkbenchLayout.ts:1-200](file://src/renderer/app/useWorkbenchLayout.ts#L1-L200)
- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)
- [useAppBootstrap.ts:1-19](file://src/renderer/app/bootstrap/useAppBootstrap.ts#L1-L19)

耦合关系总结：

- `main.tsx` 紧耦合于错误边界和崩溃恢复，因为它是 renderer 的第一责任点。
- `App.tsx` 高耦合于各个覆盖层组件；它适合做装配，但应避免承载过多业务计算。
- `WorkbenchShell` 只与布局状态和传入的页面组件耦合，便于替换主页面。
- `useIpcEventBridge` 集中了所有事件订阅，降低上层组件的 IPC 分散依赖。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-279](file://src/renderer/app/App.tsx#L120-L279)
- [useIpcEventBridge.ts:1-105](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L105)

## 常见开发任务

### 新建一个 feature page

推荐步骤：

1. 在 `src/renderer/features/<your-feature>` 中新建组件。
2. 组件只接收必要 props，并订阅所需的 store。
3. 如果需要发起操作，调用 store action，而不是直接连接 IPC。
4. 如果需要读取主进程数据，通过已有 store 或 IPC subscription；不要新建直连逻辑。
5. 如果是页面级功能，确保它有一个明确的数据入口：比如路由、命令、侧边栏菜单或外部入口参数。

### 注册 new entry

新增入口意味着“应用要按不同场景加载不同页面”。建议做法：

1. 定义入口标识或配置项。
2. 在 `App.tsx` 或独立的页面选择函数中，根据入口选择页面。
3. 不要让每个 feature page 自判入口。
4. 如果新入口只需要复用 WorkbenchShell，就只替换 `mainPage`。
5. 如果需要全新外壳布局，再扩展 `AppShell`；否则保持在当前工作区外壳之下。

### 挂载 shell layout

Shell layout 已经由 `AppShell` 提供：

- `titleBar` 用于标题栏和控制区。
- `body` 用于主工作区。
- `overlays` 用于弹窗和覆盖层。

如果你需要一个新功能页作为整个应用的 body，请将其放入 WorkbenchShell 的 `mainPage` 或由 App 层选择。不要直接在 App 中手写新的网格布局；优先复用 WorkbenchShell 的侧边栏、右侧轨道和宽度动画。

### 接入已有 store

接入 store 的正确顺序：

1. 找到已有的 store 文件。
2. 在组件中使用 selector 订阅所需字段，例如 `useXxxStore(state => state.x)`。
3. 调用 store 的方法时，通过返回值而非内部状态。
4. 不要在组件内创建 store 实例；Zustand store 是单例。
5. 如果 store 需要触达主进程，确保 IPC 调用位于 store 层或专用 hook 中。

章节来源

- [App.tsx:186-220](file://src/renderer/app/App.tsx#L186-L220)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)

## 调试建议

### 使用 React DevTools

重点观察：

- 组件树是否与预期页面匹配。
- 是否意外嵌套在工作区主页面下。
- 覆盖层是否正确出现在 `overlays` 区域。
- 组件是否因为不必要的 re-render 频繁重建。

### 使用 Zustand devtools

重点观察：

- store 中保存的状态是否符合预期。
- 某个 action 是否改变了错误的切片。
- 是否有多个组件订阅了过大的 state slice。
- 是否在多次重渲染中重复 dispatch 相同操作。

### 使用 renderer console

重点关注：

- 初始化阶段的错误。
- IPC 事件回调抛出的异常。
- 大型状态更新后的性能警告。
- 崩溃重启前的最后异常堆栈。

### 定位 renderer 启动问题

- 若应用一闪而过，打开 developer tools 后查看初始异常。
- 若出现 `RendererFailurePage`，点击“复制详情”，将诊断信息提供给调试者。
- 如果希望重新进入正常页面，点击“重试”；它会去除崩溃参数后重新加载。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

## 常见问题排查

### renderer crash boot 后如何查看 RendererFailurePage 信息

现象：

- 应用在启动阶段崩溃。
- 再次启动后直接进入失败页面。
- 页面只有标题栏、提示信息和两个按钮。

处理方法：

1. 查看失败页面的故障描述。
2. 点击“复制详情”复制诊断条目。
3. 查看复制内容中的 Failure、Reason、Exit code、Crashed at 字段。
4. 必要时点击重试，观察是否能恢复到正常工作区。

章节来源

- [rendererCrashBoot.ts:1-32](file://src/renderer/app/rendererCrashBoot.ts#L1-L32)
- [RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

### 页面未渲染

可能原因：

1. 应用仍处于 `isLoading` 状态，只显示加载屏。
2. 根错误边界拦截了渲染错误。
3. 动态导入的设置弹窗或其他模块加载失败。
4. Store 订阅了缺失字段，导致空值渲染。

排查要点：

- 检查 App 的 loading 分支是否提前返回。
- 检查根错误边界是否捕获了异常。
- 检查 lazy 导入模块是否抛出异常。
- 在组件中打印 store 取值，确认字段是否存在。

章节来源

- [App.tsx:120-185](file://src/renderer/app/App.tsx#L120-L185)

### 路由切换异常

当前仓库的主页面是直接赋值给 `WorkbenchShell.mainPage`。如果你在开发中发现：

- 切换模式后页面不变。
- Analyzer/Optimizer 不生效。
- 不同入口共享了调试工作台的视图。

解决方案：

1. 检查 App 层页面选择逻辑。
2. 确认传入的是新页面组件，而不是旧组件名。
3. 确认页面没有缓存到 WorkbenchShell 的 key 中。
4. 如果使用路由库，检查 location 更新是否触发了路由切换。
5. 避免在 feature page 内部再次根据 mode 渲染完全不同的内容——这部分应该在路由层处理。

章节来源

- [App.tsx:186-220](file://src/renderer/app/App.tsx#L186-L220)

### component 订阅过多导致重渲染

症状：

- 组件频繁重新渲染。
- 即使只关心单个字段，仍响应了整个 store 的变化。
- 输入缓慢或长会话滚动卡顿。

原因：

- 使用了整块 state 而不是 selector。
- 多次订阅同一个 store。
- 每次渲染创建新的回调数组，导致下游组件重新渲染。

解决方法：

- 使用 select 方式只订阅需要字段。
- 把稳定回调 memo 化。
- 把大表单拆成小组件。
- 使用 React DevTools 的 highlight updates 观察重渲染范围。

章节来源

- [App.tsx:42-120](file://src/renderer/app/App.tsx#L42-L120)

## 结论

Renderer 的核心约定是清晰的分层：

- `main.tsx` 负责启动、主题、错误边界和崩溃恢复。
- `App.tsx` 负责组合工作区外壳、标题栏、用户菜单、设置弹窗和知识中心。
- `WorkbenchShell` 负责左侧导航、主区域、右侧面板和底部输入框。
- 各个 feature page 只负责呈现和交互，通过 store 消费状态并通过 IPC 通知主进程。
- 主进程通过统一 IPC 事件桥把会话、设备、运行状态等更新写回 store。

对于多入口开发，最重要的建议是：**入口选择在 App 层解决，页面组件保持纯粹**。这样 General、Debugger、Analyzer、Optimizer 才能共享一套布局外壳，同时各自拥有清晰的职责边界。