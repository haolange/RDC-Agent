# IPC 与跨进程通信

<cite>
**本文引用的文件**
- [src/preload/index.ts](file://src/preload/index.ts)
- [src/main/ipc/invokeRegistry.ts](file://src/main/ipc/invokeRegistry.ts)
- [src/main/ipc/workbenchHandlers.ts](file://src/main/ipc/workbenchHandlers.ts)
- [src/main/ipc/handlers.ts](file://src/main/ipc/handlers.ts)
- [src/main/index.ts](file://src/main/index.ts)
- [src/shared/renderer-api/channels.ts](file://src/shared/renderer-api/channels.ts)
- [src/shared/renderer-api/transport.ts](file://src/shared/renderer-api/transport.ts)
- [src/shared/renderer-api/createRendererApi.ts](file://src/shared/renderer-api/createRendererApi.ts)
- [src/shared/renderer-api/eventPayloads.ts](file://src/shared/renderer-api/eventPayloads.ts)
- [src/shared/renderer-api/events.ts](file://src/shared/renderer-api/events.ts)
- [src/shared/errors/appError.ts](file://src/shared/errors/appError.ts)
- [src/main/ipc/conversationHandlers.ts](file://src/main/ipc/conversationHandlers.ts)
- [src/main/ipc/conversationMediaHandlers.ts](file://src/main/ipc/conversationMediaHandlers.ts)
- [src/main/ipc/settingsLlmHandlers.ts](file://src/main/ipc/settingsLlmHandlers.ts)
- [src/main/ipc/webSearchSettingsHandlers.ts](file://src/main/ipc/webSearchSettingsHandlers.ts)
- [src/main/ipc/projectSessionHandlers.ts](file://src/main/ipc/projectSessionHandlers.ts)
- [src/main/ipc/workflowHandlers.ts](file://src/main/ipc/workflowHandlers.ts)
- [src/main/ipc/investigationHandlers.ts](file://src/main/ipc/investigationHandlers.ts)
- [src/main/ipc/shellHandlers.ts](file://src/main/ipc/shellHandlers.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与边界](#项目结构与边界)
3. [核心组件职责](#核心组件职责)
4. [整体架构视图](#整体架构视图)
5. [主要 IPC 分组与契约](#主要-ipcs-%E5%88%86%E7%BB%84%E4%B8%8E%E5%A5%91%E7%BA%A6)
6. [请求调用流程示例](#请求调用流程示例)
7. [IPC 不只是 RPC：流式事件、广播与错误传播](#ipc-%E4%B8%8D%E5%8F%AA%E6%98%AF-rpc%E6%B5%81%E5%BC%8F%E4%BA%8B%E4%BB%B6%E5%B9%BF%E6%92%AD%E4%B8%8E%E9%94%99%E8%AF%AF%E4%BC%A0%E6%92%AD)
8. [安全边界](#安全边界)
9. [失败传播与调试方法](#失败传播%E4%B8%8E%E8%B0%83%E8%AF%95%E6%96%B9%E6%B3%95)
10. [常见问题与分层排查表](#常见问题%E4%B8%8E%E5%88%86%E5%B1%82%E6%8E%92%E6%9F%A5%E8%A1%A8)
11. [结论](#结论)

## 引言
本文面向 RDC Agent 的 IPC 与跨进程通信机制，目标是在不深入具体类型定义的前提下，帮助读者理解 renderer、preload 与 main 之间如何协作，哪些职责由 preload 桥接、哪些由主进程的 `registerIPCHandlers` 和 `invokeRegistry` 负责，以及 conversation、rdcRuntime、captureDevice、shell、knowledge、memory、settingsLlm 等 handler 的职责划分。

需要特别明确的是：这个系统的 IPC 不仅是简单 RPC。它同时承载 request/response、stream patch（conversation delta 与 message_patch）、abort/settled（run.completed / run.failed / run.cancelled 及 turn cancel）、snapshot update（session record change）、event broadcast（主题、配置、设备状态）与错误传播（AppError、class code、renderer 侧 `RendererIpcError`）。

此外，channel 白名单本身是这份约定的权威来源：所有 invoke channel 与 event channel 都集中在 `src/shared/renderer-api/channels.ts` 中定义，preload 只做校验，main 用 `assertRendererIpcParity` 保证两边没有漂移。新增或移除 channel 会同步影响能力分类、Browser QA bridge 策略、审计范围、测试覆盖率检查与运行时 parity assertion。

## 项目结构与边界
RDC Agent 使用 Electron 的渲染进程、预加载脚本与主进程三个执行上下文，并通过声明式 channel 表控制权限：

- **renderer**：运行 UI 与用户交互逻辑，通过 `window.rdcIpc.invoke / subscribe` 或上层 `createRendererApi` 暴露的 API 发起调用。
- **preload（index.ts）**：是安全桥接层。它从 Electron 引入 `contextBridge`、`ipcRenderer`、`webUtils`，只做 channel 白名单校验后转发 invoke 和 subscribe；不直接暴露 Node、fs、child_process 或全局敏感对象。
- **main**：注册所有业务 IPC handler，做来源信任校验、参数校验、审计日志、服务调用与结果回传。

```mermaid
graph TB
  Renderer["渲染进程<br/>UI 与 store"] -->|“window.rdcIpc”| Preload["预加载脚本<br/>src/preload/index.ts"]
  Preload -->|“仅允许声明的 invoke / subscribe channel”| Main["主进程入口<br/>src/main/index.ts"]
  Main --> Registry["IPC 调用注册器<br/>invokeRegistry"]
  Registry --> Workbench["工作区组合根<br/>workbenchHandlers"]
  Workbench --> Conversation["会话处理器<br/>conversationHandlers"]
  Workbench --> ConversationMedia["会话媒体<br/>conversationMediaHandlers"]
  Workbench --> Settings["设置与 LLM 处理器<br/>settingsLlmHandlers"]
  Workbench --> WebSearch["Web 搜索设置<br/>webSearchSettingsHandlers"]
  Workbench --> Runtime["RDC runtime 处理器<br/>rdcRuntimeHandlers"]
  Workbench --> Device["捕获设备处理器<br/>captureDeviceHandlers"]
  Workbench --> Knowledge["知识库处理器<br/>knowledgeHandlers"]
  Workbench --> Memory["记忆处理器<br/>memoryHandlers"]
  Workbench --> Shell["Shell 与桌面能力<br/>shellHandlers"]
  Workbench --> Workflow["工作流<br/>workflowHandlers"]
  Workbench --> Investigation["调查<br/>investigationHandlers"]
  Workbench --> Session["项目与会话<br/>projectSessionHandlers"]
  Main --> Events["事件广播<br/>broadcastToRenderer"]
  Events --> Renderer
```

**图表来源**
- [src/preload/index.ts:15-38](file://src/preload/index.ts#L15-L38)
- [src/main/index.ts:79-86](file://src/main/index.ts#L79-L86)
- [src/main/ipc/invokeRegistry.ts:27-83](file://src/main/ipc/invokeRegistry.ts#L27-L83)
- [src/main/ipc/workbenchHandlers.ts:1-102](file://src/main/ipc/workbenchHandlers.ts#L1-L102)

**章节来源**
- [src/preload/index.ts:12-38](file://src/preload/index.ts#L12-L38)
- [src/main/index.ts:79-86](file://src/main/index.ts#L79-L86)
- [src/shared/renderer-api/transport.ts:6-24](file://src/shared/renderer-api/transport.ts#L6-L24)

## 核心组件职责

### 预加载脚本：受控桥接
`src/preload/index.ts` 是 renderer 能看到的唯一桌面能力窗口。它实现以下行为：

| 维度 | 行为 |
| --- | --- |
| 暴露对象 | `window.rdcIpc` 与 `window.rcDesktop.getPathForFile` |
| invoke | 使用 `isRendererInvokeChannel` 校验 channel，再委托给 `ipcRenderer.invoke` |
| subscribe | 使用 `isRendererEventChannel` 校验事件 channel，注册监听并返回取消函数 |
| 安全限制 | 注释明确要求不要导入 Node 内置模块；Node/electron 对象不在 `contextBridge` 中暴露 |
| 特殊功能 | 将浏览器 File 转换为路径时使用 `webUtils.getPathForFile` 并提供兜底 null |

这意味着：如果 renderer 传入未声明的 channel，preload 会拒绝，抛出包含 channel 名称的 `Undeclared IPC channel` 异常；如果主进程抛出结构化 `AppError`，则通过统一错误包装在 renderer 侧变成 `RendererIpcError`。

**章节来源**
- [src/preload/index.ts:12-38](file://src/preload/index.ts#L12-L38)

### 渲染端 API 构建
`createRendererApi` 不直接依赖 preload 的实现细节，而是基于 `RendererApiTransport`。其关键职责包括：

- 把 transport 的失败结果包装成 `RendererIpcError` 并抛出；
- 组合 appMeta、appShell、dialog、conversation、workflow、memory、knowledge、settings、rdcRuntime、device、project、session、capture、runtimeLog 等 API；
- 提供事件订阅 API，把主进程 push 的 event channel 映射为 typed onXxx 回调。

```mermaid
sequenceDiagram
  participant UI as "渲染进程 UI"
  participant Api as "createRendererApi"
  participant Transport as "RendererApiTransport"
  participant Bridge as "preload.rdcIpc"
  participant Registry as "invokeRegistry.dispatch"
  participant Handler as "业务 handler"

  UI->>Api: "conversation.sendMessage(request)"
  Api->>Transport: "invoke('conversation:sendMessage', ...)"
  Transport->>Bridge: "invoke(channel, ...args)"
  Bridge-->>Transport: "Promise<Result>"
  Transport-->>Api: "Result 或 IpcErrorResult"
  Api->>Api: "isIpcErrorResult?"
  Api-->>UI: "成功值或抛出 RendererIpcError"
  Bridge->>Registry: "native Handle + trust check"
  Registry->>Handler: "dispatch(...)"
  Handler-->>Registry: "result 或 error"
```

**图表来源**
- [src/shared/renderer-api/createRendererApi.ts:20-95](file://src/shared/renderer-api/createRendererApi.ts#L20-L95)
- [src/preload/index.ts:19-36](file://src/preload/index.ts#L19-L36)
- [src/main/ipc/invokeRegistry.ts:50-83](file://src/main/ipc/invokeRegistry.ts#L50-L83)

**章节来源**
- [src/shared/renderer-api/createRendererApi.ts:20-95](file://src/shared/renderer-api/createRendererApi.ts#L20-L95)
- [src/shared/renderer-api/transport.ts:6-24](file://src/shared/renderer-api/transport.ts#L6-L24)

### 主进程调度入口
`src/main/index.ts` 是应用入口，它：

1. 从 `./ipc/handlers` 导入 `registerIPCHandlers`、`setMainWindow`、`initializeIpcState`、`stopAllActiveRuns`；
2. 建立跨域 host 绑定，比如 RDC shell baseline、conversation RDC host、trace projection、session side channels；
3. 注册 shutdown coordinator，确保在退出时中止 turn、run、mcp、shell、bridge、replay、关闭 rdc session 等；
4. 安装 CSP 与权限拒绝策略；
5. 在合适时机启动 Browser QA bridge。

`./ipc/handlers.ts` 只是薄导出：
- `initializeIpcState`
- `registerIPCHandlers`
- `setMainWindow`
- `stopAllActiveRuns`

因此，“初始化 IPC 状态”和“注册处理器”这两个动作都集中在 workbench 组合根。

**章节来源**
- [src/main/index.ts:31-53](file://src/main/index.ts#L31-L53)
- [src/main/ipc/handlers.ts:1-1](file://src/main/ipc/handlers.ts#L1-L1)

## 整体架构视图

```mermaid
flowchart TD
  Start["renderer 调用 createRendererApi 的某个方法"] --> Invoke["调用 Transport.invoke(channel, args)"]
  Invoke --> ChannelCheck["preload 检查是否为声明 channel"]
  ChannelCheck --> Allowed{"是否允许？"}
  Allowed -->|"否"| RejectPreload["preload 抛错"]
  Allowed -->|"是"| ElectronBridge["electron ipcRenderer.invoke"]
  ElectronBridge --> TrustCheck["invokeRegistry 检查 sender frame url"]
  TrustCheck --> Audit{"是否 high-impact channel？"}
  Audit --> HighImpact["记录 ipc.requested audit"]
  Audit --> Normal["直接调用 handler"]
  HighImpact --> Handler["实际 handler"]
  Normal --> Handler
  Handler --> Success{"handler 成功？"}
  Success -->|"是"| ReturnNormal["正常返回数据"]
  Success -->|"否"| WrapError["toIpcErrorPayload 包装 AppError"]
  WrapError --> ResultError["返回 IpcErrorResult"]
  ResultError --> RaiseError["createRendererApi 抛出 RendererIpcError"]
```

**图表来源**
- [src/shared/renderer-api/createRendererApi.ts:20-43](file://src/shared/renderer-api/createRendererApi.ts#L20-L43)
- [src/preload/index.ts:19-36](file://src/preload/index.ts#L19-L36)
- [src/main/ipc/invokeRegistry.ts:27-83](file://src/main/ipc/invokeRegistry.ts#L27-L83)

## 主要 IPC 分组与契约

下表按 handler group 列出调用方向、典型输入与输出/错误形态。返回值的具体类型定义分散在各 schema 与共享类型中，此处重点说明语义、类别与错误方式。类别来自 `RENDERER_INVOKE_CHANNEL_TABLE` 的 `BridgeChannelCapability`：

- **read**：只读，Browser QA bridge 放行；
- **mutation**：有副作用，Browser QA bridge 放行但需确认；
- **high-impact**：必须显式授权并在每次传输上审计；
- **desktop-only**：Browser QA bridge 永远拒绝，仅限桌面环境。

| 分组 | 调用方向 | 主要用途 | 输入参数要点 | 返回结果或广播 | 类别 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| app | renderer → main | 元信息、头像、剪贴板、崩溃文件、性能诊断、快照清理与截图 | sessionId/rect/裁剪矩形、路径等 | 开关、列表、字节数、诊断对象或 {success} | read/mutation/desktop-only | `copyRegionImage` 通过 `sender.capturePage` 在主进程抓取当前帧矩形像素，不经 renderer 中转 |
| app (快照相关) | renderer → main | 读取请求快照占用空间并清理 | 无 | `{ bytes }` 或剩余字节数 | read/mutation | `clearRequestSnapshots` 在存在运行中的 agent work 时返回 `REQUEST_SNAPSHOTS_BUSY`，并同步 forget context composition |
| conversation | renderer → main | 发送消息、重写消息、取消回合、读取历史、分支切换、附件 staging 与预览、steerTurn、读取文档 | requestId、message/content、sessionId/runId/fallback 上下文 | accepted/rejected result、turn、preparedContext | mutation/read | steerTurn 用于对正在运行的 turn 追加提示；readDocument 支持从 attachment link 读取内容 |
| workflow | renderer → main | getState、resume、用量查询、上下文组成与节点文本 | sessionId、artifactId、nodeId 等 | runStatus/runUsage、usageReport、ContextComposition、ContextNodeTextPage | read/mutation | getUsageReport/getContextComposition/getContextNodeText 均为 read，属于上下文读取能力 |
| investigation | renderer → main | 读取记录、读取表面（surface）、导出开发报告与视觉 PDF | sessionId、artifactId/link、expectedHash | ChatSurfaceReadResult、{path} | read/high-impact/desktop-only | readSurface 会校验当前 session 所有权；exportVisualReportPdf 标记 desktop-only |
| project/session | renderer → main | 项目增删改、会话生命周期、workspace 读写、model/agent 配置 | projectId、sessionId、workspace schema | 领域写入确认或 workspace 读写结果 | read/mutation | readWorkspace 要求 active session owner；saveWorkspace 最大 4 MiB |
| knowledge | renderer → main | overview/topics.suggest/topics.preview/apply/query/card/compile/index.rebuild/candidates/candidateCreate/previewImport/import/image/promote/export/cancel | sessionId、operationId、topic、query、候选知识条目、import file 信息 | 概览、候选、进度、编译结果、写入/导出结果 | read/mutation/high-impact | import、write、promote、candidateCreate、previewImport 通常为 high-impact |
| memory | renderer → main | issueApprovalToken、list、get、write、delete | token 范围、key、value、过滤条件 | token、内存键值集合或写入/删除结果 | read/mutation/high-impact | approval token 是 high-impact |
| settingsLlm | renderer → main | get/getProviderCatalog/getEffectiveModel/getEffectiveCatalog/hasProviderSecret/importAgentManifest/saveAgentDefinition/getAgentDefinitionCommit/trustProjectAgent/getAgentBuiltinComparison/saveProviderDefinition/getProviderDefinitionCommit/getModelsOverride/setModelsOverride/getResolvedShell/patch | settings 段、provider catalog、model override、LLM 配置 patch | 静态设置、有效模型/编目、catalog 变更或操作结果 | read/high-impact | 变更可能触发 llm:effectiveCatalogChanged / settings:changed 广播 |
| settings (web-search) | renderer → main | 查看/设置 web search service key，并尝试校验 key 可用性 | entryId、可选 string key | 可用 row id 列表、{hasKey} 或 WebSearchCheckResult | read/high-impact/mutation | setWebSearchKey 为 high-impact；checkWebSearchService 若缺少 key 则返回 key_missing，否则执行一次轻量搜索链 |
| project/input | renderer → main | inputs list/refresh/import/paths/reference/prepareRemove/remove | projectId、filePath/ref 等 | 领域结果 | read/mutation/high-impact | reference、prepareRemove、remove 标记 high-impact |
| device | renderer → main | device prepare、cancelPreparation、list、refresh、watch:start/renew/stop | deviceId 或准备请求 | 设备状态列表、watch token 或错误 | read/mutation/high-impact | watch 有生命周期：start → renew → stop |
| plan | renderer → main | reopenReview、cancelReview、read、issueApprovalToken、saveToProject、export | planId 与工作区上下文 | 计划变更记录 | read/mutation/high-impact | approve / export 为 high-impact |
| command/tool/MCP | renderer → main | list、execute、检测安装、验证安装、MCP status | commandId、path、version 等 | 安装结果、命令执行结果或 summary | read/high-impact | verifyInstallation 为 high-impact |
| LLM probe | renderer → main | testProviderDraft/testModelCapability、probe batch 管理 | provider draft / model cap 参数 | capability 探测结果 | read/mutation/high-impact | start/connect/finish login/logout/disconnect 为 high-impact |
| capture | renderer → main | 抓包选择、打开/关闭、重放播放、frame 刷新、恢复 | playbackId、selection、url 等 | replay state、frame info、recovery | read/mutation/high-impact | recover 为 high-impact |
| trace/context | renderer → main | getProjection、get | sessionId/url | 投影数据 | read | 只读路由字段校验，大 body 使用 envelope 优化 |
| 事件通道 | main → renderer | 主题变化、会话事件、计划审查、工作流 runStatus/runUsage、trace 投影、LLM catalog、知识进度、设备状态、capture 状态、设置变化等 | 由 main 构造的结构化 payload | renderer 通过 events.onXxx 接收 | — | 不再推送 tool:executionComplete 与 evidence:eventAdded |

**章节来源**
- [src/shared/renderer-api/channels.ts:15-200](file://src/shared/renderer-api/channels.ts#L15-L200)
- [src/shared/renderer-api/channels.ts:201-266](file://src/shared/renderer-api/channels.ts#L201-L266)
- [src/main/ipc/shellHandlers.ts:255-300](file://src/main/ipc/shellHandlers.ts#L255-L300)
- [src/main/ipc/workflowHandlers.ts:79-99](file://src/main/ipc/workflowHandlers.ts#L79-L99)
- [src/main/ipc/investigationHandlers.ts:125-172](file://src/main/ipc/investigationHandlers.ts#L125-L172)
- [src/main/ipc/projectSessionHandlers.ts:206-224](file://src/main/ipc/projectSessionHandlers.ts#L206-L224)
- [src/main/ipc/webSearchSettingsHandlers.ts:37-91](file://src/main/ipc/webSearchSettingsHandlers.ts#L37-L91)
- [src/main/ipc/conversationHandlers.ts:65-71](file://src/main/ipc/conversationHandlers.ts#L65-L71)
- [src/main/ipc/conversationMediaHandlers.ts:88-93](file://src/main/ipc/conversationMediaHandlers.ts#L88-L93)
- [src/main/ipc/conversationHandlers.ts:48-130](file://src/main/ipc/conversationHandlers.ts#L48-L130)
- [src/main/ipc/settingsLlmHandlers.ts:83-221](file://src/main/ipc/settingsLlmHandlers.ts#L83-L221)

### 本次新增 channel 速查

| Channel | 分组 | 类别 | 输入 | 输出 | 关键约束 |
| --- | --- | --- | --- | --- | --- |
| `app:copyRegionImage` | shell 桌面能力 | desktop-only | 裁剪矩形 | `{ success: boolean }` | 通过 `sender.capturePage(rect)` 抓取主进程可见页面，空帧返回 false |
| `app:getRequestSnapshotUsage` | app | read | 无 | `{ bytes: number }` | 返回 request snapshot store 占用空间 |
| `app:clearRequestSnapshots` | app | mutation | 无 | `{ bytes: number }` | 若 agentOrchestrator.hasRunningWork() 抛出 REQUEST_SNAPSHOTS_BUSY |
| `app:getPerformanceDiagnostics` | app | read | 无 | 诊断收集结果 | 采集性能诊断 |
| `conversation:steerTurn` | conversation | mutation | steerTurn 请求 | 追加后的 turn 更新 | 限流 maxBytes 96 KiB |
| `conversation:readDocument` | conversation-media | read | 读取 document 请求 | 文档内容 | 作为附件浏览能力 |
| `workflow:getUsageReport` | workflow | read | usage report 请求 | UsageReport \| null | 当前工作流用量摘要 |
| `workflow:getContextComposition` | workflow | read | composition 请求 | ContextComposition \| null | 读出上下文组成 |
| `workflow:getContextNodeText` | workflow | read | nodeId 分页请求 | ContextNodeTextPage \| null | 分页获取上下文节点文本 |
| `investigation:readSurface` | investigation | read | ChatSurfaceArgs | ChatSurfaceReadResult | 校验当前 session 可访问权限 |
| `investigation:exportDeveloperReport` | investigation | high-impact | 记录 id/hash | { path } | 弹出原生保存对话框，生成 zip |
| `investigation:exportVisualReportPdf` | investigation | desktop-only | 记录 id/hash | { path } | 仅桌面环境允许 |
| `session:readWorkspace` | project-session | read | sessionId | { workspace, attachments } | 需要 active session owner |
| `session:saveWorkspace` | project-session | mutation | sessionId + workspace schema | 写入结果 | 上限约 4 MiB |
| `settings:webSearchKeys` | settings | read | 无 | available row id 字符串数组 | 只显示已保存 key 的 entry id |
| `settings:setWebSearchKey` | settings | high-impact | entryId + optional key | { hasKey } | key 存 secret storage，永不外泄 |
| `settings:checkWebSearchService` | settings | mutation | entryId | WebSearchCheckResult | key_missing 时仍返回结果而非抛错 |

**章节来源**
- [src/shared/renderer-api/channels.ts:15-200](file://src/shared/renderer-api/channels.ts#L15-L200)
- [src/main/ipc/shellHandlers.ts:255-300](file://src/main/ipc/shellHandlers.ts#L255-L300)
- [src/main/ipc/workflowHandlers.ts:79-99](file://src/main/ipc/workflowHandlers.ts#L79-L99)
- [src/main/ipc/investigationHandlers.ts:125-172](file://src/main/ipc/investigationHandlers.ts#L125-L172)
- [src/main/ipc/projectSessionHandlers.ts:206-224](file://src/main/ipc/projectSessionHandlers.ts#L206-L224)
- [src/main/ipc/webSearchSettingsHandlers.ts:37-91](file://src/main/ipc/webSearchSettingsHandlers.ts#L37-L91)

## 请求调用流程示例

以一个典型的 conversation sendMessage 为例，renderer 并不直接知道 Electron、对话服务或存储实现，它的调用链条如下：

```mermaid
sequenceDiagram
  participant Renderer as "渲染进程<br/>createRendererApi"
  participant Preload as "预加载<br/>src/preload/index.ts"
  participant Registry as "invokeRegistry<br/>src/main/ipc/invokeRegistry.ts"
  participant Workbench as "workbenchHandlers<br/>src/main/ipc/workbenchHandlers.ts"
  participant Handler as "conversationHandlers<br/>src/main/ipc/conversationHandlers.ts"
  participant Service as "conversationService"
  participant Store as "项目/会话存储"

  Renderer->>Preload: "invoke('conversation:sendMessage', payload)"
  Preload->>Registry: "转发到 Electron ipcMain.handle"
  Registry->>Registry: "检查来源 URL 与 high-impact 审计"
  Registry->>Workbench: "查找注册的 handler"
  Workbench->>Handler: "调用 'conversation:sendMessage'"
  Handler->>Handler: "parseIpcArgs 校验参数"
  Handler->>Service: "sendMessage({requestId, message, fallback...})"
  Service-->>Handler: "turn / preparedContext / session / runUpdate"
  Handler->>Store: "更新当前 project/session/run"
  Handler-->>Registry: "{status:'accepted', requestId, turn, preparedContext}"
  Registry-->>Renderer: "正常结果"
```

**图表来源**
- [src/preload/index.ts:19-36](file://src/preload/index.ts#L19-L36)
- [src/main/ipc/invokeRegistry.ts:50-83](file://src/main/ipc/invokeRegistry.ts#L50-L83)
- [src/main/ipc/workbenchHandlers.ts:257-289](file://src/main/ipc/workbenchHandlers.ts#L257-L289)
- [src/main/ipc/conversationHandlers.ts:48-120](file://src/main/ipc/conversationHandlers.ts#L48-L120)

在这个例子中：

- **输入**：一个经 `ConversationSendMessageArgsSchema` 校验的请求，包含 requestId、消息体、会话和运行上下文 fallback。
- **主进程校验**：先 parseIpcArgs，再交给 `conversationService.sendMessage`。
- **副作用**：若成功返回带 session，则把当前 projectId、sessionId、runId 同步到 workbench state 与 project workspace store。
- **返回**：accepted 结果含 requestId、turn、preparedContext；异常时转为 rejection 结果，再通过 `invokeRegistry.dispatch` 转换为 `IpcErrorResult`。

另一个更贴近本次更新的变化是 `app:clearRequestSnapshots`：它同样走 `parseIpcArgs(EmptyArgsSchema, …)` → 服务调用 → `{ bytes }` 返回链路，但在进入快照清理前会通过 `agentOrchestrator.hasRunningWork()` 判断是否有进行中的 agent work；若存在则抛出 `REQUEST_SNAPSHOTS_BUSY`，随后才真正清空 snapshot store 并 `forgetContextCompositions()`，最后重新读取占用字节数返回给 renderer。这体现了“主进程始终做最终校验”的原则——即使 renderer 主动请求清空，也必须在安全状态下执行。

**章节来源**
- [src/main/ipc/conversationHandlers.ts:48-120](file://src/main/ipp/conversationHandlers.ts#L48-L120)
- [src/main/ipc/invokeRegistry.ts:27-83](file://src/main/ipc/invokeRegistry.ts#L27-L83)
- [src/main/ipc/shellHandlers.ts:283-294](file://src/main/ipc/shellHandlers.ts#L283-L294)

## IPC 不只是 RPC：流式事件、广播与错误传播

### Stream patch、abort/settled、snapshot update

conversation 的状态不是只靠单个 RPC 往返：

- **request/response**：renderer 调用 `conversation:sendMessage`，收到 accepted 的结果。
- **stream patch**：主进程通过事件通道推送 conversation event，如 message_patched、message_delta、message_completed、message_errored、run_linked、agent_event。这些事件带有 sessionId、turnId、messageId 与序列号，渲染端用装配器合并增量。
- **abort/settled**：当 run 被取消、完成或失败时，主进程广播 workflow:runStatusChanged 等事件。
- **snapshot update**：工作区状态变化通过 session:recordChanged 广播，renderer 据此重建投影。

```mermaid
flowchart TD
  Request["renderer 发起 sendMessage"] --> Accepted["main 返回 accepted"]
  Accepted --> Streams["main 推送 conversation:event 流"]
  Streams --> Patch["message_patched / message_delta"]
  Streams --> Complete["message_completed"]
  Streams --> ErrorPath["message_errored / agent_event"]
  Streams --> RunLink["run_linked"]
  Request --> AbortRun["workbench 广播 run.status 变化"]
  AbortRun --> Settled["run.completed / run.failed / run.cancelled"]
  Streams --> Snapshot["session:recordChanged / trace:projectionChanged"]
```

**图表来源**
- [src/shared/renderer-api/eventPayloads.ts:53-110](file://src/shared/renderer-api/eventPayloads.ts#L53-110)
- [src/shared/renderer-api/events.ts:1-33](file://src/shared/renderer-api/events.ts#L1-33)
- [src/main/ipc/workbenchHandlers.ts:59-100](file://src/main/ipc/workbenchHandlers.ts#L59-100)

### 事件通道清单
RENDERER_EVENT_CHANNELS 列出了主进程向 renderer 推的事件，例如：

- 应用与窗口：`file:open`、`case:new`、`settings:open`、`app:themeChanged`、`window:maximized-changed`
- conversation 与工作流：`conversation:event`、`plan:reviewChanged`、`conversation:delegationChanged`、`workflow:runStatusChanged`、`workflow:runUsageChanged`
- LLM/knowledge：`llm:effectiveCatalogChanged`、`llm:probeBatchChanged`、`knowledge:progress`
- 设备与 capture：`device:statusChanged`、`capture:statusChanged`、`capture:openedStateChanged`、`capture:replayChanged`
- 运行时与设置：`runtime:logAppended`、`runtime:permissionStateChanged`、`settings:changed`
- 上下文与项目：`context:changed`、`project:inputsChanged`、`project:inputsError`

本次更新从该表中移除了 `tool:executionComplete` 与 `evidence:eventAdded`。这两个事件对应的工具执行与证据追加场景不再通过 renderer event 广播传递，而是在相应业务处理链路内解决，或改用其他约定通道。因此，任何仍依赖这两者渲染层监听的地方都需要改为新的消费方式。

**章节来源**
- [src/shared/renderer-api/channels.ts:201-242](file://src/shared/renderer-api/channels.ts#L201-L242)

## 安全边界

### 预加载不直接暴露 Node 或 electron
preload 明确注释：应兼容 sandbox，只使用 `contextBridge` + `ipcRenderer` + `process.platform`，不得在这里导入 fs/path/child_process 等 Node builtins。真正能接触 Node/Electron 内核的是主进程。

### channel 白名单
- renderer 调用前先经过 preload 的 `isRendererInvokeChannel` / `isRendererEventChannel`；
- 所有 invoke channel 来自 `RENDERER_INVOKE_CHANNEL_TABLE`，同一份表驱动类型、bridge capability、主进程 parity check；
- renderer 不能通过任意字符串绕过 preload 检查。

### main 的信任校验
`installIpcInvokeRegistry` 替换了 `ipcMain.handle`，并在每次调用前调用 `isTrustedRendererUrl(event.senderFrame?.url)`。如果不信任，直接抛错。这意味着即使有人通过 Browser QA 或其他非标准方式找到 channel，最终也受 trusted renderer url 校验保护。

### secret 与 appStateRoot 访问点
根据本仓库的文件组织，涉及 secret redaction、audit origin、renderer trust 的代码都在 `src/main` 下的 runtime、ipc 或相关模块中；preload 与 renderer 不应该直接读写 `appStateRoot` 或 secret。`invokeRegistry.dispatch` 使用 `redactCredentialLikeText` 处理技术错误消息，避免 credentials 泄漏到 renderer 的技术消息中。

对于本次新增的 web search key 能力，这一原则体现在 `webSearchSettingsHandlers` 中：key 以 `webSearchSecretRef(id)` 的形式进入 `secretStorageService`，从不被读回到 renderer；`settings:webSearchKeys` 只返回仍有 secret record 的 entry id 字符串数组，`settings:setWebSearchKey` 也只返回 `{ hasKey }`。`settings:checkWebSearchService` 更是把“key 缺失”降级为 `{ outcome: 'key_missing' }`，而不是让 secret 读取失败一路冒泡成公开异常。

```mermaid
flowchart TD
  Renderer["renderer 代码"] --> Bridge["preload.rdcIpc"]
  Bridge --> Table["channel 白名单"]
  Table --> ElectronIPC["ipcRenderer.invoke"]
  ElectronIPC --> Trusted["trusted renderer url"]
  Trusted --> Handler["业务 handler"]
  Handler --> Secret["主进程可访问 secret / appStateRoot"]
  Renderer -.->|不允许| DirectNode["Node/fs/child_process 或私有路径"]
```

**图表来源**
- [src/preload/index.ts:12-20](file://src/preload/index.ts#L12-L20)
- [src/main/ipc/invokeRegistry.ts:64-83](file://src/main/ipc/invokeRegistry.ts#L64-L83)

**章节来源**
- [src/preload/index.ts:12-38](file://src/preload/index.ts#L12-L38)
- [src/shared/renderer-api/channels.ts:15-24](file://src/shared/renderer-api/channels.ts#L15-L24)
- [src/main/ipc/invokeRegistry.ts:64-83](file://src/main/ipc/invokeRegistry.ts#L64-L83)
- [src/main/ipc/webSearchSettingsHandlers.ts:1-91](file://src/main/ipc/webSearchSettingsHandlers.ts#L1-L91)

## 失败传播与调试方法

### AppError、class code、humanizeError
系统围绕 `AppError` 设计错误语义：

- `AppError(code, detail, options)` 携带结构化 `params`，并提供 `category`；
- `errorCodeOf` 可从 `AppError`、`RendererIpcError` 或形如 `CODE: detail` 的消息中提取 class code；
- `toIpcErrorPayload` 把任何 thrown value 映射为 `{code, params, category, technical}`，无注册 code 时会降级为 `INTERNAL_ERROR`；
- renderer 侧看到 `IpcErrorResult`，然后抛出 `RendererIpcError`；
- 高 impact channel 失败还会输出 `[ipc] channel failed: technical` 到标准错误，便于在主进程侧定位内部错误。

```mermaid
flowchart TD
  Throw["业务代码 throw AppError 或其他错误"] --> Mapper["toIpcErrorPayload"]
  Mapper --> Payload["{code, params, category, technical}"]
  Payload --> HighImpact{"high-impact ?"}
  HighImpact -->|"是"| Stderr["stderr 写入 [ipc] channel failed"]
  HighImpact -->|"否"| Continue["继续"]
  Stderr --> ReturnErr["return IpcErrorResult"]
  Continue --> ReturnErr
  ReturnErr --> RendererThrow["renderer 抛出 RendererIpcError"]
```

**图表来源**
- [src/shared/errors/appError.ts:45-100](file://src/shared/errors/appError.ts#L45-L100)
- [src/main/ipc/invokeRegistry.ts:27-49](file://src/main/ipc/invokeRegistry.ts#L27-L49)

### renderer 丢弃过期 draft/streaming patch
conversation 事件的 schema 强调序列号和装配关系：delta 携带 messageId、seq、baseSeq、fields、removed、trace，stream scope 还要求 sessionId、turnId。这说明渲染端必须按顺序装配，并对丢失或错位进行恢复（例如申请 snapshot），而不是简单覆盖。对于长时间流没有终止、或者旧 draft 仍然被显示的情况，应优先检查 message 序列与 assemble/snapshot 逻辑。

### 新通道的典型失败形态

| Channel | 典型错误码 | 发生条件 | 客户端观察方式 |
| --- | --- | --- | --- |
| `app:clearRequestSnapshots` | `REQUEST_SNAPSHOTS_BUSY` | agentOrchestrator.hasRunningWork() 为 true | 主进程 stderr 无 [ipc] channel failed（已是 AppError），渲染端收到 RendererIpcError.code |
| `conversation:steerTurn` | 参数类错误 | steerTurn 请求不符合 ConversationSteerTurnArgsSchema | parseIpcArgs 报出 label 带 channel name 的解析失败 |
| `conversation:readDocument` | 文档不可读 | attachment link 无法解析 | 对应 Media 层的解析错误 |
| `workflow:getUsageReport` | 领域错误 | usage 查询不可用 | 返回 null 或抛出业务 AppError |
| `workflow:getContextComposition` | 领域错误 | 上下文不存在 | 返回 null 或抛出业务 AppError |
| `workflow:getContextNodeText` | 领域错误 | node 分页越界或不可访问 | 返回 null 或抛出业务 AppError |
| `investigation:readSurface` | INVESTIGATION_SESSION_DENIED / ARTIFACT_NOT_FOUND | 非当前 session 或 artifact 不存在 | RendererIpcError 中的 errorCode 可直接区分 |
| `investigation:exportDeveloperReport` | 导出失败 | 目标不可写、zip 生成失败 | 主进程 stderr 或 RendererIpcError |
| `investigation:exportVisualReportPdf` | desktop-only | 非桌面环境调用 | Browser QA bridge 阶段即拒绝 |
| `session:readWorkspace` | 权限错误 | 非 active session owner | 需要先选对工作会话 |
| `session:saveWorkspace` | 校验错误 | schema 超过 4 MiB 或结构不符 | 4 MiB 软上限，超出时序列化/校验失败 |
| `settings:webSearchKeys` | 无 key 时为空数组 | 没有任何 web search key 已保存 | 返回 `[]`，不抛错 |
| `settings:setWebSearchKey` | 无效 entryId | id 不匹配 effectiveWebSearchServices | 抛出 IPC_VALIDATION_ERROR |
| `settings:checkWebSearchService` | key_missing | secretStorageService.getSecret 抛出 | 作为结构化结果返回，detail 包含原始错误 |

### 调试清单

| 调试场景 | 关注点 |
| --- | --- |
| 主进程日志 | 查看 `[ipc] channel failed`、audit stderr、shutdown ledger、process supervisor join timeout |
| IPC request/response | 通过 renderer devtools 观察 invoke Promise 是否拒绝、拒绝值是 `RendererIpcError` 还是网络级异常 |
| conversation 投影 | 检查 `session:recordChanged`、`workflow:runStatusChanged`、`conversation:event` 是否到达 |
| 错误 class | 查看 `RendererIpcError.code`、`category`、`params`，不要比较 message 文本 |
| AbortController 状态 | 对 `conversation:cancelActiveTurn`、`workflow:stop`、长轮询任务，确认 abort/stop 信号是否已发出，主进程 cleanup 是否完成 |
| 桌面能力 | 对 copyRegionImage / exportVisualReportPdf 等 desktop-only channel，先在 Browser QA 外跑一次确认 |
| 快照清理 | 清快照前先查 `getRequestSnapshotUsage`；失败时看是否有 running agent work；成功后再用 `getRequestSnapshotUsage` 再次确认 bytes 归零 |
| web search key | webSearchKeys 返回空不代表出错；checkWebSearchService 的 key_missing 不是 fatal，要读取 outcome/detail/resultCount 三个字段 |

**章节来源**
- [src/shared/errors/appError.ts:45-100](file://src/shared/errors/appError.ts#L45-L100)
- [src/main/ipc/invokeRegistry.ts:27-49](file://src/main/ipc/invokeRegistry.ts#L27-L49)
- [src/shared/renderer-api/eventPayloads.ts:53-110](file://src/shared/renderer-api/eventPayloads.ts#L53-110)
- [src/main/ipc/webSearchSettingsHandlers.ts:60-91](file://src/main/ipc/webSearchSettingsHandlers.ts#L60-L91)

## 常见问题与分层排查表

| 现象 | 可能原因 | 第一层排查 | 第二层排查 | 修复方向 |
| --- | --- | --- | --- | --- |
| “Uncaught (in promise) Error: Undeclared IPC channel” | preload 发现频道不在 `RENDERER_INVOKE_CHANNEL_TABLE` | 检查 renderer 使用的 channel 字符串是否与 shared/renderer-api 一致 | 确认 preload 版本与 shared channels.ts 同步 | 补充 channel 或在 client 端改为正确 channel |
| “No IPC handler registered for …” | renderer/bqa 调用了 register 阶段未注册的 handler | 检查 `assertRendererIpcParity` 是否报错 | 检查 `registerIPCHandlers` 是否被调用 | 补全 handler 注册 |
| 参数校验失败 | 请求体不符合 zod schema | 检查 console.warn 中的 IPC parse label | 检查 maxBytes、padTo、字段命名 | 修正 renderer 请求结构或后端 schema |
| 长时间 stream 没有终止 | turn 未被取消、run 未完成、abort 信号丢失 | 看 workflow 事件是否出现 run.finished/stopped/failed | 检查 AbortController / cancellation 调用链 | 完善 cancel 与超时清理 |
| renderer 收到过期 message | event 乱序、旧 draft 未失效 | 检查 message id、seq/baseSeq、sessionId/turnId | 检查 assembler 是否需要重新快照 | 加版本号或用快照重放恢复 |
| broadcast 未到达 | renderer 页面销毁、事件 listener 已移除、webContents 被销毁 | 检查 window/webContents 是否存在 | 检查 `RENDERER_EVENT_CHANNELS` 是否包含预期 channel | 在合适的生命周期 add/remove listener |
| async cleanup 未完成 | 异步 dispose、processSupervisor.joinAll、shell.terminateAll、mcp.disconnectAll 超时 | 查看 shutdown ledger、timeout 日志 | 核对 ShutdownCoordinator 注册顺序 | 缩短耗时步骤或提高宽限时间 |
| 高 impact 操作无审计记录 | `isHighImpactChannel` 判定或 auditLog.record 失败 | 检查 channel 能力分类 | 检查 audit stderr | 修正 channel 表或修复审计写入 |
| secret 出现在错误日志 | 未走 redact 链路 | 查看 render 侧 `RendererIpcError.technical` | 检查主进程错误包装链 | 确保全部外部错误路径使用 `toIpcErrorPayload` |
| handler 抛出 INTERNAL_ERROR | 业务代码抛出了非 `AppError` 且 message 不是注册 code | 查看 stderr 技术消息 | 将原始错误包装为 `AppError` | 增加结构化错误码 |
| 新增 channel 在 renderer 报 Undeclared IPC channel | channel 只在某一侧声明 | 先对照 `RENDERER_INVOKE_CHANNEL_TABLE` | 再检查对应 handler 是否在 workbenchHandlers 中注册 | 两端同时补全 |
| Desktop-only channel 在 BQA 上报被拒 | 能力分类是 desktop-only | 检查 channels.ts 中该行capability | 检查 Browser QA bridge 是否开启桌面模式 | 改为 mutation/read 或仅在桌面环境调用 |
| `app:clearRequestSnapshots` 立即失败 | agent work 仍在运行 | 检查是否有活跃 workflow/turn | 检查 orchestrator.running work 与 snapshot store 内容 | 等待运行结束后再清理，或分批清理 |
| `settings:webSearchKeys` 返回空数组 | 尚未设置 key | 这是正常初始态 | 检查 secretStorageService 是否有对应 record | 先调用 setWebSearchKey |
| `tool:executionComplete` / `evidence:eventAdded` 收不到 | 已从 `RENDERER_EVENT_CHANNELS` 移除 | 确认 channel 不再位于事件表 | 检查原调用方是否仍订阅 | 改用新的读取/订阅约定 |

**章节来源**
- [src/shared/renderer-api/channels.ts:240-274](file://src/shared/renderer-api/channels.ts#L240-L274)
- [src/main/ipc/invokeRegistry.ts:30-83](file://src/main/ipc/invokeRegistry.ts#L30-L83)
- [src/main/index.ts:127-202](file://src/main/index.ts#L127-L202)
- [src/main/ipc/shellHandlers.ts:283-294](file://src/main/ipc/shellHandlers.ts#L283-L294)
- [src/main/ipc/webSearchSettingsHandlers.ts:44-91](file://src/main/ipc/webSearchSettingsHandlers.ts#L44-L91)

## 结论
RDC Agent 的 IPC 不是一个简单的 request/response 管道：

- **preload** 是唯一受控入口，只做 channel 白名单和轻量桥接；
- **invokeRegistry** 负责单点分发、来源信任、审计与统一错误包装；
- **workbenchHandlers** 是所有业务 handler 的组合根；
- **各 domain handler** 负责参数校验和服务调用；
- **conversation、settingsLlm、captureDevice、rdcRuntime、shell、knowledge、memory 等** 各自暴露一组 channel，既有短请求也有广播；
- **错误传播** 以 AppError 为核心，最终在 renderer 侧呈现为 `RendererIpcError`；
- **稳定性问题** 多数发生在流式事件、async cleanup、abort 状态与过期 draft 装配上，应按上述分层逐层隔离原因；
- **渠道治理** 依赖 `RENDERER_INVOKE_CHANNEL_TABLE` 与 `RENDERER_EVENT_CHANNELS` 两个单一事实源：任何新增或移除都必须在这两处保持同步，否则会触发 preload 拒绝、parity violation 或事件静默丢失。

开发新 IPC 能力时，建议遵循以下约束：

1. 先在 `RENDERER_INVOKE_CHANNEL_TABLE` / `RENDERER_EVENT_CHANNELS` 声明 channel；
2. 在 preload 允许的范围内只使用 `invoke` 和 `subscribe`；
3. 在 main 侧用 `parseIpcArgs` 或等效方案校验输入；
4. 将可变副作用放入业务 service，并用 `broadcastToRenderer` 推送事件；
5. 对所有 user-facing 失败使用 `AppError`，避免让 renderer 看到裸技术栈；
6. 对长期运行的调用加上 abort、timeout、cleanup 路径，并在 shutdown coordinator 中注册回收；
7. 对涉及 secret 的能力（key、凭证、token）绝不将其回传到 renderer；
8. 对 desktop-only 能力保持桌面专属分类，使 Browser QA bridge 与真实运行时行为一致。