# Renderer 应用结构与页面

<cite>
**本文引用的文件**
- [main.tsx](file://src/renderer/main.tsx)
- [App.tsx](file://src/renderer/app/App.tsx)
- [WorkbenchShell.tsx](file://src/renderer/app/WorkbenchShell.tsx)
- [WorkspaceTabs.tsx](file://src/renderer/app/WorkspaceTabs.tsx)
- [useReadingPosition.ts](file://src/renderer/app/useReadingPosition.ts)
- [VisualReportPrintHost.tsx](file://src/renderer/app/print/VisualReportPrintHost.tsx)
- [storesReset.ts](file://src/renderer/app/storesReset.ts)
- [useIpcEventBridge.ts](file://src/renderer/app/bootstrap/useIpcEventBridge.ts)
- [useSessionSurfaceBootstrap.ts](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts)
- [conversationSubscriptions.ts](file://src/renderer/app/bootstrap/conversationSubscriptions.ts)
- [sessionLifecycle.ts](file://src/renderer/services/sessionLifecycle.ts)
- [sessionLru.ts](file://src/renderer/stores/sessionLru.ts)
- [sessionTraceLoad.ts](file://src/renderer/stores/sessionTraceLoad.ts)
- [workspaceStore.ts](file://src/renderer/stores/workspaceStore.ts)
- [composerSendFlow.ts](file://src/renderer/features/composer/composerSendFlow.ts)
- [composeSessionStore.ts](file://src/renderer/stores/composerSessionContextStore.ts)
- [transcriptStore.ts](file://src/renderer/stores/conversationStore.ts)
- [usePlanReviewSubmit.ts](file://src/renderer/features/composer/usePlanReviewSubmit.ts)
- [PlanReviewRequestPanel.tsx](file://src/renderer/features/composer/PlanReviewRequestPanel.tsx)
- [TurnSteeringPanel.tsx](file://src/renderer/features/right-rail/TurnSteeringPanel.tsx)
- [RightRailEmptyVisuals.tsx](file://src/renderer/features/right-rail/RightRailEmptyVisuals.tsx)
- [SupersededAnswerCard.tsx](file://src/renderer/features/transcript/SupersededAnswerCard.tsx)
- [groupReadRows.ts](file://src/renderer/features/transcript/groupReadRows.ts)
- [DelegationDiagnostics.tsx](file://src/renderer/features/transcript/DelegationDiagnostics.tsx)
- [workToolTarget.ts](file://src/renderer/features/transcript/workToolTarget.ts)
- [DiagnosticsSettings.tsx](file://src/renderer/features/settings/SettingsModal/sections/DiagnosticsSettings.tsx)
- [WebSearchSettingsFields.tsx](file://src/renderer/features/settings/SettingsModal/sections/WebSearchSettingsFields.tsx)
- [CrashFilesField.tsx](file://src/renderer/features/settings/SettingsModal/sections/CrashFilesField.tsx)
- [PerformanceDiagnosticsField.tsx](file://src/renderer/features/settings/SettingsModal/sections/PerformanceDiagnosticsField.tsx)
- [customPermissionRules.ts](file://src/renderer/features/settings/SettingsModal/sections/customPermissionRules.ts)
- [useCustomPermissionDraft.ts](file://src/renderer/features/settings/SettingsModal/sections/useCustomPermissionDraft.ts)
- [performanceDiagnosticsFacts.ts](file://src/renderer/features/settings/SettingsModal/sections/performanceDiagnosticsFacts.ts)
- [webSearchSettingsModel.ts](file://src/renderer/features/settings/SettingsModal/sections/webSearchSettingsModel.ts)
- [CommandPalette/index.tsx](file://src/renderer/patterns/CommandPalette/index.tsx)
- [composerRequestContext.ts](file://src/renderer/patterns/composerRequestContext.ts)
- [ContextCompositionPage.tsx](file://src/renderer/patterns/context-panel/ContextCompositionPage.tsx)
- [ContextExplorer.tsx](file://src/renderer/patterns/context-panel/ContextExplorer.tsx)
- [ContextLegend.tsx](file://src/renderer/patterns/context-panel/ContextLegend.tsx)
- [ContextOverviewPage.tsx](file://src/renderer/patterns/context-panel/ContextOverviewPage.tsx)
- [ContextPanel.tsx](file://src/renderer/patterns/context-panel/ContextPanel.tsx)
- [DocumentReaderHost.tsx](file://src/renderer/patterns/DocumentReader/DocumentReaderHost.tsx)
- [documentReaderContext.ts](file://src/renderer/patterns/DocumentReader/documentReaderContext.ts)
- [InvestigationBlock.tsx](file://src/renderer/patterns/investigation/blocks/InvestigationBlock.tsx)
- [EvidenceBlocks.tsx](file://src/renderer/patterns/investigation/blocks/EvidenceBlocks.tsx)
- [PassGraphBlock.tsx](file://src/renderer/patterns/investigation/blocks/PassGraphBlock.tsx)
- [ResourceLifetimeBlock.tsx](file://src/renderer/patterns/investigation/blocks/ResourceLifetimeBlock.tsx)
- [ChatSurface.tsx](file://src/renderer/patterns/investigation/ChatSurface.tsx)
- [useChatSurface.ts](file://src/renderer/patterns/investigation/useChatSurface.ts)
- [InvestigationReaderHost.tsx](file://src/renderer/patterns/investigation/InvestigationReaderHost.tsx)
- [VisualReportPage.tsx](file://src/renderer/patterns/investigation/VisualReportPage.tsx)
- [KnowledgeProposalPage.tsx](file://src/renderer/patterns/investigation/KnowledgeProposalPage.tsx)
- [ReportReviewPage.tsx](file://src/renderer/patterns/investigation/ReportReviewPage.tsx)
- [InvestigationResultCard.tsx](file://src/renderer/patterns/investigation/InvestigationResultCard.tsx)
- [SurfaceRenderer.tsx](file://src/renderer/patterns/presentation/SurfaceRenderer.tsx)
- [localReference.ts](file://src/renderer/patterns/Markdown/localReference.ts)
- [markdownBlocks.ts](file://src/renderer/patterns/Markdown/markdownBlocks.ts)
- [markdownRecordLink.ts](file://src/renderer/patterns/Markdown/markdownRecordLink.ts)
- [Compiler.ts](file://src/shared/theme/compiler.ts)
- [presets.ts](file://src/shared/theme/presets.ts)
- [sanitize.ts](file://src/shared/theme/sanitize.ts)
- [layout.ts](file://src/shared/constants/layout.ts)
- [searchServiceCatalog.ts](file://src/shared/web-search/searchServiceCatalog.ts)
- [searchServices.json](file://src/shared/web-search/searchServices.json)
- [performanceDiagnostics.ts](file://src/shared/types/performanceDiagnostics.ts)
- [usageReport.ts](file://src/shared/types/usageReport.ts)
- [presentationBlocks.ts](file://src/shared/types/presentationBlocks.ts)
- [surface.ts](file://src/shared/types/surface.ts)
- [surfaceSpec.ts](file://src/shared/types/surfaceSpec.ts)
- [investigationFigures.ts](file://src/shared/types/investigationFigures.ts)
- [investigationVisualReport.ts](file://src/shared/types/investigationVisualReport.ts)
- [knowledgeScopeSchema.ts](file://src/shared/types/knowledgeScopeSchema.ts)
- [deliverablePolicy.ts](file://src/shared/utils/deliverablePolicy.ts)
- [sampleStats.ts](file://src/shared/utils/sampleStats.ts)
- [measurementHeadline.ts](file://src/shared/utils/measurementHeadline.ts)
- [surfaceText.ts](file://src/shared/utils/surfaceText.ts)
- [simulation.ts](file://src/shared/utils/simulation.ts)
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
- 工作区行为（标签页、打印、阅读位置记忆）由 App 层和工作区模式提供，feature page 不自行实现。

## 项目结构

Renderer 的主要文件可以分为以下几类：

| 类别 | 典型路径 | 职责 |
|---|---:|---|
| 入口 | `src/renderer/main.tsx` | 安装主题、国际化、Electron API、错误边界；决定是否进入崩溃页面 |
| 应用装配 | `src/renderer/app/App.tsx` | 组合外壳、标题栏、用户菜单、设置弹窗、知识中心与工作区外壳 |
| 工作区外壳 | `src/renderer/app/WorkbenchShell.tsx` | 侧边栏、主区域、右侧轨道、底部 Composer、标签条 |
| 工作区行为 | `src/renderer/app/WorkspaceTabs.tsx`、`src/renderer/app/useReadingPosition.ts`、`src/renderer/app/print` | 标签持久化、打印表面、阅读位置 |
| Feature 页面 | `src/renderer/features/*` | 会话、工作区、设置、知识等独立功能 |
| Pattern 库 | `src/renderer/patterns/*` | 命令面板、上下文面板、文档阅读器、调查图表、展示图等共享模式 |
| State 层 | `src/renderer/stores/*`、`src/renderer/services/*` | Zustand store、生命周期与 LRU、trace 加载等工作区底层能力 |

```mermaid
graph TB
    Entry["入口<br/>main.tsx"] --> AppRoot["根组件<br/>App.tsx"]
    Entry --> CrashRecovery["崩溃页面<br/>RendererFailurePage.tsx"]
    AppRoot --> Shell["外壳<br/>AppShell.tsx"]
    AppRoot --> Workbench["工作区壳<br/>WorkbenchShell.tsx"]
    Workbench --> Tabs["标签条<br/>WorkspaceTabs.tsx"]
    Workbench --> Sidebar["左侧导航<br/>Sidebar"]
    Workbench --> MainArea["主页面"]
    MainArea --> Debugger["调试工作台<br/>DebuggerPage.tsx"]
    Workbench --> RightRail["右侧轨道<br/>RightRail"]
    Workbench --> Composer["输入框<br/>Composer"]
    AppRoot --> Settings["设置弹窗<br/>SettingsModal"]
    AppRoot --> Knowledge["知识库<br/>KnowledgeCenterModal"]
    Workbench --> PrintSurface["打印宿主<br/>VisualReportPrintHost.tsx"]
    AppRoot --> Boot["引导层"]
    Boot --> Bridge["IPC 事件桥<br/>useIpcEventBridge.ts"]
    Boot --> Surface["Session Surface Bootstrap<br/>useSessionSurfaceBootstrap.ts"]
    Bridge --> ElectronApi["window.electronAPI"]
```

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-297](file://src/renderer/app/App.tsx#L120-L297)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)
- [WorkspaceTabs.tsx:1-80](file://src/renderer/app/WorkspaceTabs.tsx#L1-L80)
- [VisualReportPrintHost.tsx:1-200](file://src/renderer/app/print/VisualReportPrintHost.tsx#L1-L200)
- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)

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

关键设计：

- 崩溃页面尽量轻量。它不加载完整工作区，因此可以在工作区本身导致失败时仍然可用。
- 崩溃事实来自 URL 查询参数，包括退出原因、退出码、崩溃时间等。
- 点击“重试”会通过 `window.location.replace` 跳转到不带崩溃参数的原始入口 URL，从而重新启动正常渲染流程。
- 所有真实 UI 都包裹在 `RootErrorBoundary` 中；如果普通渲染发生未被捕获的错误，也会回退到崩溃页面。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)

## 应用组装与外壳布局

`App.tsx` 是 renderer 内最高层的应用容器。它不负责复杂业务逻辑，但负责把以下组件组合在一起：

| 组件 | 位置 | 作用 |
|---|---:|---|
| `AppShell` | shell 层 | 最外层容器：标题栏、主体区域、覆盖层 |
| `TitleBar` | shell 层 | 标题栏 + 窗口控制按钮 + WorkbenchUtilities |
| `UserMenu` | overlay | 用户菜单，用于打开设置、切换用户相关操作 |
| `SettingsModal` | overlay | 设置弹窗，支持懒加载和已访问记忆 |
| `KnowledgeCenterModal` | overlay | 知识检索弹窗 |
| `WorkbenchShell` | body 层 | 左侧导航、主页面、右侧面板、终端抽屉、底部输入条 |
| `DebuggerPage` | body 内容 | 当前默认的主页面 |

当前代码通过 `mainPage={<DebuggerPage mode={composer.currentMode} />}` 把调试工作台挂在工作区主区域上。这意味着：

- 普通工作区直接使用 Debugger 工作台。
- 会话模式通过 `composer.currentMode` 驱动调试工作台内部显示逻辑，而不是挂载不同页面。
- 未来新增 Analyzer、Optimizer 等入口时，应在 `App.tsx` 集中决策页面，而不是在子页面内部再做入口判断。

`AppProviders` 在最外层提供全局 React 上下文，`ComposerTurnControlsProvider` 在应用层注入选中 agent 和当前会话，供 turn steering 使用。

```mermaid
classDiagram
    class App {
        +状态 currentSession, selectedAgentId
        +组合 ComposerTurnControlsProvider
        +组合 WorkbenchApp
    }

    class WorkbenchApp {
        +状态 isLoading, settings, layout, composer
        +handleToggleLeftSidebar()
        +handleToggleRightRail()
        +组合 TitleBar
        +组合 WorkbenchShell
        +组合 UserMenu
        +组合 SettingsModal
        +组合 KnowledgeCenterModal
        +组合 CommandPaletteController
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

    App --> WorkbenchApp : "渲染"
    WorkbenchApp --> AppShell : "渲染"
    AppShell --> TitleBar : "传入工具区"
    AppShell --> WorkbenchShell : "传入 body"
    AppShell --> UserMenu : "覆盖层"
    AppShell --> SettingsModal : "覆盖层"
    AppShell --> KnowledgeCenterModal : "覆盖层"
    WorkbenchShell --> DebuggerPage : "通过 mainPage 传入"
```

### 工作区标签页持久化与切换

`WorkspaceTabs.tsx` 管理每个 session tab 的选中态、位置和尺寸。该模块把 tab 数据保存在 workspace store 中，并在标签条离开或关闭时使用动画平滑过渡。

主要行为：

| 行为 | 说明 |
|---|---|
| 选中态 | 由 `useWorkspaceStore((s) => s.current?.value.active)` 暴露 `active` |
| 位置与尺寸 | `useTabs()` 拉取 `current?.value.tabs`，由 `workspaceKey` 去重后计算 slot |
| 展开上下文 | reader、context report、chat surface、document reader、investigation reader 都由当前 active 决定渲染 |
| 离开动画 | `useTabSlots()` 在非 reduced-motion 下给 departing tab 插入占位 slot，避免 strip 抖动 |
| 焦点迁移 | 标签数变化时把焦点移到下一个选中标签、编辑框或文本域 |
| 重建时机 | Reveal 使用 `key={actions.sessionId}`，会话级重建保证标签串重新初始化 |
| 最小动画约束 | `prefersReducedMotion()` 返回 true 时跳过 slot 过渡动画 |

标签槽采用“仅 strip 保留 departing cell，reader 与 saved workspace 立即切换”的策略，从而既保持视觉稳定，又避免 reader 残留旧视图。

章节来源

- [WorkspaceTabs.tsx:1-80](file://src/renderer/app/WorkspaceTabs.tsx#L1-L80)

### 打印表面

`print/VisualReportPrintHost.tsx` 配合 `print/printSurface.ts` 与 `print/print.css` 提供一次性 `window.print()` 打印宿主。它从 visual report surface 拉取 figures 与 resolved report，生成一个干净副本作为 print 预览。这个表面不受工作区滚动、主题变化或右侧面板影响，也不受工作区外部布局干扰。

它的使用路径通常是：

1. 用户触发打印动作。
2. 打开一个隐藏的小型宿主窗口或复用现有 DOM 片段。
3. 用 `print/css` 重置布局、阴影与交互元素。
4. 调用 `window.print()`。
5. 销毁临时宿主。

章节来源

- [VisualReportPrintHost.tsx:1-200](file://src/renderer/app/print/VisualReportPrintHost.tsx#L1-L200)

### 阅读位置记忆

`useReadingPosition.ts` 结合 workspace 的作用域，按 session×tab 维度保存 last scroll anchor。它的工作方式是：

1. 记录最后一个具有滚动能力的可视锚点。
2. 切换到同一条消息时，恢复上一个阅读位置。
3. 通过 `prefersReduced-motion` 判断是否跳过昂贵的位置计算。
4. 只在渲染完成后读取布局，避免在首次 paint 前读布局造成无意义回刷。

这种设计避免了在长 transcript 中频繁滚动时持续测量，也保证了用户回到同一 conversation 行时可恢复阅读进度。

章节来源

- [useReadingPosition.ts:1-200](file://src/renderer/app/useReadingPosition.ts#L1-L200)

章节来源

- [App.tsx:120-297](file://src/renderer/app/App.tsx#L120-L297)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)

## 路由策略：不同入口的选择

文档期望在四个入口之间区分功能页面：

| 入口 | 预期目标 | 说明 |
|---|---:|---|
| General | 通用对话与工作区 | 普通 Agent 对话和会话列表 |
| Debugger | 调试工作台 | 现有 `DebuggerPage` |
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

- [App.tsx:186-260](file://src/renderer/app/App.tsx#L186-L260)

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
- 传递 workspace 宽度、列宽动画和 appBodyRef。

注意：WorkbenchShell 不持有 Agent、ConversationService 或 AgentOrchestrator。它只接收 `composer` 控制器引用和已解析好的布局参数。

章节来源

- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)

### command palette

命令面板属于全局快捷输入 pattern，由 `patterns/CommandPalette/index.tsx` 暴露，并由 `app/CommandPaletteController` 挂载到 App 覆盖层。

它的行为包括：

- 维护 `commandPaletteStore`。
- 拦截按键序列以打开面板。
- 渲染选项列表并执行选中的 command。
- 对 `/config` 这类内置命令转发到 `setSettingsModalOpen`。
- 暴露 `test.ts` 以检查打开条件和执行语义。

Component 的职责是“输入 → action 执行”，不直接调用后端服务。

章节来源

- [CommandPalette/index.tsx:1-200](file://src/renderer/patterns/CommandPalette/index.tsx#L1-L200)
- [CommandPalette.test.ts:1-200](file://src/renderer/patterns/CommandPalette/CommandPalette.test.ts#L1-L200)

### context panel pattern

`patterns/context-panel` 提供了上下文组合与呈现的统一 pattern：

| 文件 | 职责 |
|---|---|
| `ContextPanel.tsx` | 上下文面板容器、tab 与骨架承载 |
| `ContextOverviewPage.tsx` | 上下文概览页面 |
| `ContextCompositionPage.tsx` | 允许编辑/选择的上下文 composition 页面 |
| `ContextExplorer.tsx` | 树形 explore 展示 |
| `ContextLegend.tsx` | 图例说明 |
| `contextPanelHost.ts` | panel host 接入点 |
| `contextCategories.ts` | 分类枚举 |
| `contextNodeLabel.ts` | node label 呈现 |
| `useContextComposition.ts` | 组合状态与操作 |

这个 pattern 适合需要在一个面板内同时表达 multiple context sources、categories 和 user selection 的区域。它不应该直接持有 main services；会话上下文通过 conversation store 与 ipc event bridge 取得。

章节来源

- [ContextPanel.tsx:1-200](file://src/renderer/patterns/context-panel/ContextPanel.tsx#L1-L200)
- [ContextCompositionPage.tsx:1-200](file://src/renderer/patterns/context-panel/ContextCompositionPage.tsx#L1-L200)
- [ContextExplorer.tsx:1-200](file://src/renderer/patterns/context-panel/ContextExplorer.tsx#L1-L200)
- [ContextLegend.tsx:1-200](file://src/renderer/patterns/context-panel/ContextLegend.tsx#L1-L200)
- [ContextOverviewPage.tsx:1-200](file://src/renderer/patterns/context-panel/ContextOverviewPage.tsx#L1-L200)
- [useContextComposition.ts:1-200](file://src/renderer/patterns/context-panel/useContextComposition.ts#L1-L200)
- [contextPanelHost.ts:1-200](file://src/renderer/patterns/context-panel/contextPanelHost.ts#L1-L200)
- [contextCategories.ts:1-200](file://src/renderer/patterns/context-panel/contextCategories.ts#L1-L200)
- [contextNodeLabel.ts:1-200](file://src/renderer/patterns/context-panel/contextNodeLabel.ts#L1-L200)

### document reader pattern

`patterns/DocumentReader` 提供独立的文档阅读 sheet：

- `DocumentReaderHost.tsx` 作为弹出或 sheet 宿主，处理 open/close、zoom、navigation、exit animation。
- `documentReaderContext.ts` 把 reader 引用与 actions 暴露给 tab bar、workspace、转交面板等。
- 它与 WorkspaceTabs 中基于 `workspaceKey` 的 reader state 结合，在同一 workspace 内按 document type 渲染 chat surface、investigation reader 或 document reader。

这个 pattern 的优势是 reader 与聊天面解耦：转录行可以请求打开同一个 document reader，而不必复制 viewer 状态。

章节来源

- [DocumentReaderHost.tsx:1-200](file://src/renderer/patterns/DocumentReader/DocumentReaderHost.tsx#L1-L200)
- [documentReaderContext.ts:1-200](file://src/renderer/patterns/DocumentReader/documentReaderContext.ts#L1-L200)

### composer

composer 是一个复杂的用户输入和工作流控制面。它负责：

- 渲染 Markdown 编辑器。
- 维护发送前草稿。
- 管理待处理请求、模型选择、技能选择。
- 协调停止、暂停、权限检查等临时控制。
- 通过 `useComposer` hook 暴露给 WorkbenchShell 和页面。

此外，`usePlanReviewSubmit.ts` 负责 plan review 提交流程：在发送前调用 `flushSessionModelSaves` 保存模型，再调用 `answerPlanReview`。approve 走 `acceptSessionSnapshot` 并通过 `continuation.started(execution)` 继续；reject 可能触发 `result.replan`；follow 模式使用 retry 读取 authority 而不重放审批。`PlanReviewRequestPanel.tsx` 在 follow 模式下隐藏 question 区域，并在 verification target 与 debugger/optimizer mission 组合时显示 scope note。

它不应该直接调用 main services。实际发送给主进程的指令通常由 composer 相关的 store 或 hooks 发出；React 组件只触发 action。

章节来源

- [usePlanReviewSubmit.ts:1-200](file://src/renderer/features/composer/usePlanReviewSubmit.ts#L1-L200)
- [PlanReviewRequestPanel.tsx:1-200](file://src/renderer/features/composer/PlanReviewRequestPanel.tsx#L1-L200)

### transcript

transcript 层（如 `DebuggerPage`、`AgentChat`、`ConversationThread`）的职责是展示会话历史、工具结果和推理过程。

当前主要更新：

- `SupersededAnswerCard.tsx` 展示已被发布的正式回复所覆盖的中间 reply。
- `groupReadRows.ts` 合并同一 step 内的相邻 read artifact 或 web_fetch 结果。
- `DelegationDiagnostics.tsx` 分页读取委托步骤收据并追加到 diagnostics。
- `workToolTarget.ts` 定义 transcript/workspace 的工具目标类型。
- `plan-document-actions.css` 替代旧的 `plan-review-panel.css`。
- 不再自管 delegated receipt 与 subagent presentation；这些已拆入专用 components 或 pattern。

关键点：

- 会话数据主要来自 store 订阅。
- 渲染时需要知道当前模式，当前代码通过 `DebuggerPage.mode` 传递。
- 不应自行构造 `RdcSessionService` 或 `AgentOrchestrator`。
- 如果需要从主进程获取新的会话事件，应依赖 conversation 事件订阅。

章节来源

- [SupersededAnswerCard.tsx:1-200](file://src/renderer/features/transcript/SupersededAnswerCard.tsx#L1-L200)
- [groupReadRows.ts:1-96](file://src/renderer/features/transcript/groupReadRows.ts#L1-L96)
- [DelegationDiagnostics.tsx:1-200](file://src/renderer/features/transcript/DelegationDiagnostics.tsx#L1-L200)
- [workToolTarget.ts:1-200](file://src/renderer/features/transcript/workToolTarget.ts#L1-L200)

### right rail

right rail 当前由 `RightRail.tsx`、`SessionRightRail.tsx`、`RightRailEmptyVisuals.tsx` 及若干 task/capture/output panels 组成。本次变更引入了 turn-level 的 steer 工作区和统一空状态骨架。

#### Turn Steer 工作区

`TurnSteeringPanel.tsx` 是 right rail 的一个 turn-level 工作区：

1. 从 `useConversationStore` 取出当前 sessionId 的最新 assistant message。
2. 若最新状态为 `streaming` 或 `draft`，显示 `ActiveTurnInput`。
3. 否则列出已通过 `workTrace.blocks.user_steering` 回执的非 pending 项。
4. 若无活跃条目和完成回执，则显示空状态占位。

内容上限为 16000 字符。`focus`/`check` 快捷草稿前缀会写入 workspace store 的 `current.value.steering`。它还支持展示 `taskSnapshot` 与 `delegation` 子代理活动，并借助 `useContextOverview.ts` 为上下文预览提供辅助逻辑。

章节来源

- [TurnSteeringPanel.tsx:1-70](file://src/renderer/features/right-rail/TurnSteeringPanel.tsx#L1-L70)

#### 右侧栏空状态骨架

`RightRailEmptyVisuals.tsx` 导出 `RightRailEmptyVisual`，用 ghost row、TaskStatusMarker 和图标 tile 画出 artifacts、outputs、context、capture、tasks 的占位骨架。对应的测试是 `RightRailEmptyVisuals.test.ts`。这个组件用于 right rail 还没有真实内容时的占位展示，不订阅具体工作流细节。

章节来源

- [RightRailEmptyVisuals.tsx:1-200](file://src/renderer/features/right-rail/RightRailEmptyVisuals.tsx#L1-L200)
- [RightRailEmptyVisuals.test.ts:1-200](file://src/renderer/features/right-rail/RightRailEmptyVisuals.test.ts#L1-L200)

### settings modal

SettingsModal 的打开来源有两个主要方向：

1. 用户通过 UserMenu 打开。
2. 主进程通过 IPC 命令发起设置导航。

当前 App 层会监听 `settingsNavigationStore` 中的 `agentRequest` 和 `settingsSectionRequest`，并自动打开设置弹窗。这个设计表明：**页面不应直接写主进程路径，而应由 store 或 bootstrap 层响应主进程消息**。

本次变更新增的设置区域包括：

| 设置区域 | 来源文件 | 行为 |
|---|---|---|
| Web Search | `WebSearchSettingsFields.tsx`、`WebSearchEntryDialog.tsx`、`WebSearchServiceRow.tsx`、`webSearchSettingsModel.ts`、`useWebSearchSettings.ts` | 有序 service 列表，add/rename/key/del 对话框；check 返回 `key_missing/rate_limited/quota_exhausted/unavailable` 等 outcome |
| Diagnostics & Storage | `DiagnosticsSettings.tsx`、`CrashFilesField.tsx`、`RequestSnapshotsField.tsx`、`PerformanceDiagnosticsField.tsx` | General → Diagnostics & Storage；performance facts 产出 `DiagnosticFact[]` |
| Custom Permission Rules | `customPermissionRules.ts`、`.test.ts`、`useCustomPermissionDraft.ts`、`permission-rules.css` | draft 状态机 saved/rows/dirtyGroups/dirty/status；`rulesFromRows`/`rowsFromRules`/`sameRules`；`setCustomPermissionRules` 持久化 |
| Agent Default Model | `AgentDefaultModelSection.test.ts` | closing-review 第三路由行；model-only 显示 reasoning default，否则 followExecution |
| Provider Mark | patterns 层迁移至 renderer/patterns | 不再留在旧位置 |

章节来源

- [DiagnosticsSettings.tsx:1-200](file://src/renderer/features/settings/SettingsModal/sections/DiagnosticsSettings.tsx#L1-L200)
- [WebSearchSettingsFields.tsx:1-200](file://src/renderer/features/settings/SettingsModal/sections/WebSearchSettingsFields.tsx#L1-L200)
- [CrashFilesField.tsx:1-200](file://src/renderer/features/settings/SettingsModal/sections/CrashFilesField.tsx#L1-L200)
- [PerformanceDiagnosticsField.tsx:1-200](file://src/renderer/features/settings/SettingsModal/sections/PerformanceDiagnosticsField.tsx#L1-L200)
- [customPermissionRules.ts:1-200](file://src/renderer/features/settings/SettingsModal/sections/customPermissionRules.ts#L1-L200)
- [useCustomPermissionDraft.ts:1-200](file://src/renderer/features/settings/SettingsModal/sections/useCustomPermissionDraft.ts#L1-L200)
- [performanceDiagnosticsFacts.ts:1-200](file://src/renderer/features/settings/SettingsModal/sections/performanceDiagnosticsFacts.ts#L1-L200)
- [webSearchSettingsModel.ts:1-200](file://src/renderer/features/settings/SettingsModal/sections/webSearchSettingsModel.ts#L1-L200)

### knowledge center

KnowledgeCenterModal 是知识检索弹窗，由顶部工作区工具或侧边栏触发。当前代码中，`onOpenKnowledgeCenter` 会切换一个本地状态 `knowledgeCenterOpen`，并在覆盖层中渲染该 Modal。

它应该只负责展示检索界面和操作反馈；具体检索逻辑应由对应 feature 或 store 处理。

章节来源

- [App.tsx:220-297](file://src/renderer/app/App.tsx#L220-L297)

## 状态模型与 IPC 数据流

Renderer 的状态分为三层：

| 层级 | 存储内容 | 典型 store |
|---|---|---|
| 应用层 | 窗口最大化、连接状态、主题、shell 就绪 | 由 App 组件和 bootstrap hook 管理 |
| 领域层 | 会话、项目、会话投影、设备、运行状态、追踪投影 | `sessionStore`、`conversationStore`、`captureStore` 等 |
| 界面层 | 布局、终端、面板折叠、命令面板 | `layoutStore`、`terminalStore`、`commandPaletteStore` |

### 分层订阅清单

本轮重构把 bootstrap 相关逻辑进一步分层，形成以下职责边界：

| 模块 | 职责 |
|---|---|
| `useIpcEventBridge.ts` | channel→typed handler 映射、统一订阅/取消、错误日志 |
| `conversationSubscriptions.ts` | 会话消息、分支、reasoning summary 消费 |
| `sessionSubscriptions.ts` | session record、run usage、run status、trace projection、project inputs |
| `permissionSubscriptions.ts` | 权限状态变更 |
| `captureSubscriptions.ts` | capture status、device status、projection hydration |
| `shellSubscriptions.ts` | app theme、runtime log、shell commands |
| `useSessionSurfaceBootstrap.ts` | session-level surface lifecycle；history、workflow、usage |
| `storesReset.ts` | 路由切换时恢复 workspace、usage、conversation snapshot |

### useIpcEventBridge

`useIpcEventBridge` 是所有 IPC 事件的单一装配点。它在 mount 时订阅 permission、session record、run usage、trace projection、context changed、conversation、capture status、run status、device status、project inputs、opened capture、runtime log、app theme 与 shell commands，并在 unmount 时逐一取消。它把 forward function、settings modal toggle、window maximize、theme 同步都包装成稳定 ref，因此上层 handler 不需要随 re-render 重建。

章节来源

- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)

### useSessionSurfaceBootstrap

`useSessionSurfaceBootstrap` 接管 session 级 surface 的生命周期：

1. 设置 terminal active context。
2. 当 sessionId 存在时调用 `activateSessionStores(sessionId)`。
3. 激活 workflow store 中的 session。
4. 在 shell ready 前不 load trace。
5. 使用 `RevisionLanes` 保证只有最新 session 会写入 conversation、workflow、session usage。
6. 拉取 workflow state、reasoning summaries 和 history。
7. 把 messages、branchState、planReview 交给 `hydrateLoadedSessionSurface`。
8. 异步拉取 run usage。
9. 在 switch 期间清理 loading 标记和 lane handle。

这样，会话投影、trace loading 和 usage 不再被塞进同一个 store 模块。

章节来源

- [useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)

### storesReset

`storesReset.ts` 导出 `resetWorkbenchStores`，用于 case:new 和 E2E harness。它把 project 的 projects、sessions、currentProject、currentSessionId、rightRailTarget、projectInputs 清空，然后重置 capture、conversation、workflow、composer session context、composer model draft、session record、session。这是路由切换和自动化场景中保持一致性的中心位置。

章节来源

- [storesReset.ts:1-28](file://src/renderer/app/storesReset.ts#L1-L28)

### 会话状态分层演进

当前的新分层由 `sessionLifecycle.ts`、`sessionLru.ts`、`sessionTraceLoad.ts` 与 `workspaceStore.ts` 共同支撑：

| 层次 | 责任 |
|---|---|
| Lifecycle | `activateSessionStores(null | string)`、session 激活/释放 |
| Projection hydration | 从历史结果写入 conversation surface |
| Trace loading | `loadSessionTrace(sessionId)`，按需加载 |
| LRU cache | `sessionLru.ts` 限制同时驻留会话数量 |
| Workspace store | `workspaceStore.ts` 持有 session tab、active、saved workspace、steering 草稿 |

之前把会话投影、trace 加载和 turn controls 合并到一个 store 的做法已被拆分。删除 `ConversationTimeline` 后，bootstrap 层与 `storesReset` 直接协调事件消费。

章节来源

- [sessionLifecycle.ts:1-200](file://src/renderer/services/sessionLifecycle.ts#L1-L200)
- [sessionLru.ts:1-200](file://src/renderer/stores/sessionLru.ts#L1-L200)
- [sessionTraceLoad.ts:1-200](file://src/renderer/stores/sessionTraceLoad.ts#L1-L200)
- [workspaceStore.ts:1-200](file://src/renderer/stores/workspaceStore.ts#L1-L200)

### 状态流向总览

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

这里需要区分两类交互：

1. **主动操作**：用户在组件或 store 中发起动作，store 调用 IPC 接口发送给 main。
2. **被动更新**：主进程推送事件，IPC 事件桥收到后更新 store，React 组件重新读取订阅值。

不要把两者混淆。后端服务对象（如 `RdcSessionService`、`AgentOrchestrator`、`ConversationService`）属于 main 层的 domain 服务；renderer 只通过 store 和 IPC 与其通信。

章节来源

- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [conversationSubscriptions.ts:1-200](file://src/renderer/app/bootstrap/conversationSubscriptions.ts#L1-L200)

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

### workbench tab 生命周期补充

完整的端到端流程还应该包括 workspace tab 的生命周期：

| 阶段 | 负责者 | 效果 |
|---|---|---|
| open | workspace store | 新增 tab，把 new tab 放入 `current.value.tabs` |
| select | workspace store + workspace tab slot | 激活 active、准备 reader/canvas/surface |
| read | reading position | 恢复上一次 scroll anchor |
| close | workspace store + tab slot retire | 触发 departure animation，保留已 saved workspace |
| switch back | workspace store + `useReadingPosition` | 恢复阅读位置与展开状态 |

章节来源

- [WorkspaceTabs.tsx:1-80](file://src/renderer/app/WorkspaceTabs.tsx#L1-L80)
- [useReadingPosition.ts:1-200](file://src/renderer/app/useReadingPosition.ts#L1-L200)
- [workspaceStore.ts:1-200](file://src/renderer/stores/workspaceStore.ts#L1-L200)

### print surface 一次性打印路径

除了消息发送链路，另一个常见的端到端场景是从 visual report surface 生成 printable 副本：

1. 用户触发打印。
2. `VisualReportPrintHost.tsx` 从 visual report surface 取 figures 和 resolved report。
3. 生成一份干净的 DOM 副本。
4. 用 `print.css` 移除阴影、侧栏和交互控件。
5. `window.print()` 输出 PDF 或纸张。
6. 销毁宿主元素，不留缓存。

它不重复 transcript 或工作区滚动位置，只复用已经 resolve 的报告数据。

章节来源

- [VisualReportPrintHost.tsx:1-200](file://src/renderer/app/print/VisualReportPrintHost.tsx#L1-L200)

章节来源

- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [conversationSubscriptions.ts:1-200](file://src/renderer/app/bootstrap/conversationSubscriptions.ts#L1-L200)
- [composerSendFlow.ts:1-200](file://src/renderer/features/composer/composerSendFlow.ts#L1-L200)
- [composeSessionStore.ts:1-200](file://src/renderer/stores/composerSessionContextStore.ts#L1-L200)
- [transcriptStore.ts:1-200](file://src/renderer/stores/conversationStore.ts#L1-L200)

## 依赖关系分析

```mermaid
graph LR
    main_tsx["main.tsx"] --> app_tsx["app/App.tsx"]
    main_tsx --> failure_page["app/RendererFailurePage.tsx"]
    main_tsx --> crash_boot["app/rendererCrashBoot.ts"]
    app_tsx --> app_shell["shell/AppShell.tsx"]
    app_tsx --> workbench_shell["app/WorkbenchShell.tsx"]
    app_tsx --> debugger_page["features/transcript/DebuggerPage.tsx"]
    app_tsx --> ipcb["bootstrap/useIpcEventBridge.ts"]
    app_tsx --> boot["bootstrap/useSessionSurfaceBootstrap.ts"]
    workbench_shell --> workbench_tabs["app/WorkspaceTabs.tsx"]
    workbench_shell --> use_workbench["app/useWorkbenchLayout.ts"]
    ipcb --> conv_sub["bootstrap/conversationSubscriptions.ts"]
    boot --> lifecycle["services/sessionLifecycle.ts"]
    boot --> lru["stores/sessionLru.ts"]
    boot --> trace["stores/sessionTraceLoad.ts"]
    boot --> reset["app/storesReset.ts"]
```

耦合关系总结：

- `main.tsx` 紧耦合于错误边界和崩溃恢复，因为它是 renderer 的第一责任点。
- `App.tsx` 高耦合于各个覆盖层组件；它适合做装配，但应避免承载过多业务计算。
- `WorkbenchShell` 只与布局状态和传入的页面组件耦合，便于替换主页面。
- `useIpcEventBridge` 集中了所有事件订阅，降低上层组件的 IPC 分散依赖。
- `useSessionSurfaceBootstrap` 是唯一承担 session lifecycle、history loading、usage 与 trace loading 的引导函数。
- `storesReset` 承担了路由切换时的公共 reset 语义，减少各 place 各自 reset 的不一致风险。
- `WorkspaceTabs`、`useReadingPosition`、`storesReset` 共同支撑工作区级状态，而不是由各 feature page 重复维护。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)
- [App.tsx:120-297](file://src/renderer/app/App.tsx#L120-L297)
- [useIpcEventBridge.ts:1-117](file://src/renderer/app/bootstrap/useIpcEventBridge.ts#L1-L117)
- [useSessionSurfaceBootstrap.ts:1-108](file://src/renderer/app/bootstrap/useSessionSurfaceBootstrap.ts#L1-L108)
- [storesReset.ts:1-28](file://src/renderer/app/storesReset.ts#L1-L28)
- [WorkspaceTabs.tsx:1-80](file://src/renderer/app/WorkspaceTabs.tsx#L1-L80)

## 常见开发任务

### 新建一个 feature page

推荐步骤：

1. 在 `src/renderer/features/<your-feature>` 中新建组件。
2. 组件只接收必要 props，并订阅所需的 store。
3. 如果需要发起操作，调用 store action，而不是直接连接 IPC。
4. 如果需要读取主进程数据，通过已有 store 或 IPC subscription；不要新建直连逻辑。
5. 如果是页面级功能，确保它有一个明确的数据入口：比如路由、命令、侧边栏菜单或外部入口参数。
6. 如果页面需要在 tab 中打开，把它放进 workspace tab slots 能识别的类型，例如 document reader、chat surface、investigation reader 或 context report。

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

- [App.tsx:186-297](file://src/renderer/app/App.tsx#L186-L297)
- [AppShell.tsx:1-20](file://src/renderer/shell/AppShell.tsx#L1-L20)
- [WorkbenchShell.tsx:1-200](file://src/renderer/app/WorkbenchShell.tsx#L1-L200)

## 调试建议

### 使用 React DevTools

重点观察：

- 组件树是否与预期页面匹配。
- 是否意外嵌套在工作区主页面下。
- 覆盖层是否正确出现在 `overlays` 区域。
- 组件是否因为不必要的 re-render 频繁重建。
- WorkspaceTabs 是否在会话切换后仍保留正确的 key。
- TurnSteeringPanel 是否按 latest assistant message 切换 active input。

### 使用 Zustand devtools

重点观察：

- store 中保存的状态是否符合预期。
- 某个 action 是否改变了错误的切片。
- 是否有多个组件订阅了过大的 state slice。
- 是否在多次重渲染中重复 dispatch 相同操作。
- workspace store 的 `current.value.active` 是否正确跟随 Tab。
- `storesReset` 是否在 E2E 场景后清空了 conversation、workflow 和 session。

### 使用 renderer console

重点关注：

- 初始化阶段的错误。
- IPC 事件回调抛出的异常。
- 大型状态更新后的性能警告。
- 崩溃重启前的最后异常堆栈。
- surface bootstrap 在 shell ready 之前的跳过日志。

### 定位 renderer 启动问题

- 若应用一闪而过，打开 developer tools 后查看初始异常。
- 若出现 `RendererFailurePage`，点击“复制详情”，将诊断信息提供给调试者。
- 如果希望重新进入正常页面，点击“重试”；它会去除崩溃参数后重新加载。

章节来源

- [main.tsx:1-48](file://src/renderer/main.tsx#L1-L48)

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

- [RendererFailurePage.tsx:1-66](file://src/renderer/app/RendererFailurePage.tsx#L1-L66)

### 页面未渲染

可能原因：

1. 应用仍处于 `isLoading` 状态，只显示加载屏。
2. 根错误边界拦截了渲染错误。
3. 动态导入的设置弹窗或其他模块加载失败。
4. Store 订阅了缺失字段，导致空值渲染。
5. `useSessionSurfaceBootstrap` 因 shell not ready 跳过了 surface load。
6. workspace tab 数量为 0 时，WorkspaceTabs 的 Reveal 不会渲染标签条。

排查要点：

- 检查 App 的 loading 分支是否提前返回。
- 检查根错误边界是否捕获了异常。
- 检查 lazy 导入模块是否抛出异常。
- 在组件中打印 store 取值，确认字段是否存在。
- 检查 shellReady 状态是否已变为 true。
- 确认 `current.value.tabs` 有内容后再查看标签条。

### 路由切换异常

当前仓库的主页面是直接赋值给 `WorkbenchShell.mainPage`。如果你在开发中发现：

- 切换模式后页面不变。
- Analyzer/Optimizer 不生效。
- 不同入口共享了调试工作台的视图。
- 标签切换后 transcript 没有恢复阅读位置。
- workspace store 状态残留到下一次 open。

解决方案：

1. 检查 App 层页面选择逻辑。
2. 确认传入的是新页面组件，而不是旧组件名。
3. 确认页面没有缓存到 WorkbenchShell 的 key 中。
4. 如果使用路由库，检查 location 更新是否触发了路由切换。
5. 避免在 feature page 内部再次根据 mode 渲染完全不同的内容——这部分应该在路由层处理。
6. 确认 `storesReset.resetWorkbenchStores` 在需要时重置 project、conversation、workflow、session。

章节来源

- [App.tsx:186-297](file://src/renderer/app/App.tsx#L186-L297)
- [storesReset.ts:1-28](file://src/renderer/app/storesReset.ts#L1-L28)

### component 订阅过多导致重渲染

症状：

- 组件频繁重新渲染。
- 即使只关心单个字段，仍响应了整个 store 的变化。
- 输入缓慢或长会话滚动卡顿。
- turn steering input 在 non-active turn 下仍然重建。

原因：

- 使用了整块 state 而不是 selector。
- 多次订阅同一个 store。
- 每次渲染创建新的回调数组，导致下游组件重新渲染。
- transcript rows 没有分组，read 工具行被逐个渲染。

解决方法：

- 使用 select 方式只订阅需要字段。
- 把稳定回调 memo 化。
- 把大表单拆成小组件。
- 使用 React DevTools 的 highlight updates 观察重渲染范围。
- 让 `groupReadRows` 聚合读操作。
- 在 TurnSteeringPanel 中只订阅最新的 assistant message。

### 视觉差异回归

本组涉及的视觉差异场景包括 `chat-surface`、`context-overview`、`context-turns`、`transcript-ask`、`transcript-tasks`、`transcript-markdown`、`transcript-subagent`、`investigation-read-late`、`investigation-reader-expanded`、`investigation-result-card`、`knowledge-candidate-inbox`、`knowledge-proposal-ask`、`knowledge-proposal-reader`、`settings-tools-web-search`、`right-rail-loading`、`visual-report`、`session-workspace`、`document-reader`、`plan-approve-failure` 等。

如果新增 UI 后发现 diff，应首先判断变化是：

1. intentional change：确认 commit message 标注允许的 visual-diff category。
2. unintended regression：修复布局或尺寸问题。
3. expected shift：例如 gradient overlay、compact tool disclosure、inert exit animation。
4. content-only difference：固定 mock data 后重新比对。

章节来源

- [composer-send.json:1-200](file://scripts/visual-diff/scenarios/composer-send.json#L1-L200)
- [chat-surface.json:1-200](file://scripts/visual-diff/scenarios/chat-surface.json#L1-L200)
- [transcript-tasks.json:1-200](file://scripts/visual-diff/scenarios/transcript-tasks.json#L1-L200)

## 结论

Renderer 的核心约定是清晰的分层：

- `main.tsx` 负责启动、主题、错误边界和崩溃恢复。
- `App.tsx` 负责组合工作区外壳、标题栏、用户菜单、设置弹窗、知识中心和命令面板控制器。
- `WorkbenchShell` 负责左侧导航、主区域、右侧面板、终端抽屉和底部输入框。
- `WorkspaceTabs`、`useReadingPosition`、`storesReset` 共同维护工作区级状态，而不是由各 feature page 分散维护。
- `useIpcEventBridge` 统一管理 IPC 订阅，`useSessionSurfaceBootstrap` 统一管理 session 生命周期、trace 加载和 usage。
- 各个 feature page 只负责呈现和交互，通过 store 消费状态并通过 IPC 通知主进程。
- main 进程通过统一 IPC 事件桥把会话、设备、运行状态等更新写回 store。

本轮变更强化了三个方面的边界：

1. **引导层更薄**：IPC bridge、session surface bootstrap、storesReset 各自承担一类跨组件的启动与终止逻辑。
2. **工作区行为集中**：tab persistency、reading position、print surface 放在 app 和 patterns 层，feature page 不需要重复实现。
3. **transcript 与 right rail 行为更专注**：read aggregation、superseded answer、delegation diagnostics 和 turn steering 都有清晰的 owner。

对于多入口开发，最重要的建议是：**入口选择在 App 层解决，页面组件保持纯粹**。这样 General、Debugger、Analyzer、Optimizer 才能共享一套布局外壳，同时各自拥有清晰的职责边界。