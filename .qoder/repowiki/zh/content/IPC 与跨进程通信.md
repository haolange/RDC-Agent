# IPC 与跨进程通信

<cite>
**本文引用的文件**
- [src/preload/index.ts](file://src/preload/index.ts)
- [src/main/ipc/invokeRegistry.ts](file://src/main/ipc/invokeRegistry.ts)
- [src/main/ipc/workbenchHandlers.ts](file://src/main/ipc/workbenchHandlers.ts)
- [src/main/index.ts](file://src/main/index.ts)
- [src/shared/renderer-api/channels.ts](file://src/shared/renderer-api/channels.ts)
- [src/shared/renderer-api/transport.ts](file://src/shared/renderer-api/transport.ts)
- [src/shared/renderer-api/createRendererApi.ts](file://src/shared/renderer-api/createRendererApi.ts)
- [src/shared/renderer-api/eventPayloads.ts](file://src/shared/renderer-api/eventPayloads.ts)
- [src/shared/renderer-api/events.ts](file://src/shared/renderer-api/events.ts)
- [src/shared/errors/appError.ts](file://src/shared/errors/appError.ts)
- [src/main/ipc/conversationHandlers.ts](file://src/main/ipc/conversationHandlers.ts)
- [src/main/ipc/settingsLlmHandlers.ts](file://src/main/ipc/settingsLlmHandlers.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与边界](#项目结构与边界)
3. [核心组件职责](#核心组件职责)
4. [整体架构视图](#整体架构视图)
5. [主要 IPC 分组与契约](#主要-ipcs-%E5%88%86%E7%BB%84%E4%B8%8E%E5%A5%91%E7%BA%A6)
6. [请求调用流程示例](#请求调用流程示例)
7. [IPC 不只是 RPC：流式事件、广播与错误传播](#ipc-%E4%B8%8D%E5%8f%AA%E6%98%AF-rpc%E6B58%E6%B5%81%E5%BC%8F%E4%BA%8B%E4%BB%B6%E5%B9%BF%E6%92%AD%E4%B8%8E%E9%94%99%E8%AF%AF%E4%BC%A0%E6%92%AD)
8. [安全边界](#安全边界)
9. [失败传播与调试方法](#失败传播%E4%B8%8E%E8%B0%83%E8%AF%95%E6%96%B9%E6%B3%95)
10. [常见问题与分层排查表](#常见问题%E4%B8%8E%E5%88%86%E5%B1%82%E6%8E%92%E6%9F%A5%E8%A1%A8)
11. [结论](#结论)

## 引言
本文面向 RDC Agent 的 IPC 与跨进程通信机制，目标是在不深入具体类型定义的前提下，帮助读者理解 renderer、preload 与 main 之间如何协作，哪些职责由 preload 桥接、哪些由主进程的 `registerIPCHandlers` 和 `invokeRegistry` 负责，以及 conversation、rdcRuntime、captureDevice、shell、knowledge、memory、settingsLlm 等 handler 的职责划分。

需要特别明确的是：这个系统的 IPC 不仅是简单 RPC。它同时承载 request/response、stream patch（conversation delta 与 message_patch）、abort/settled（run.completed / run.failed / run.cancelled 及 turn cancel）、snapshot update（session record change）、event broadcast（主题、配置、设备状态）与错误传播（AppError、class code、renderer 侧 `RendererIpcError`）。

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
  Workbench --> Settings["设置与 LLM 处理器<br/>settingsLlmHandlers"]
  Workbench --> Runtime["RDC runtime 处理器<br/>rdcRuntimeHandlers"]
  Workbench --> Device["捕获设备处理器<br/>captureDeviceHandlers"]
  Workbench --> Knowledge["知识库处理器<br/>knowledgeHandlers"]
  Workbench --> Memory["记忆处理器<br/>memoryHandlers"]
  Workbench --> Shell["Shell 处理器<br/>shellHandlers"]
  Main --> Events["事件广播<br/>workbenchHandlers"]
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

这意味着：如果 renderer 传入未声明的 channel，preload 会拒绝；如果主进程抛出结构化 `AppError`，则通过统一错误包装在 renderer 侧变成 `RendererIpcError`。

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

下表按 handler group 列出调用方向、典型输入与输出/错误形态。返回值的具体类型定义分散在各 schema 与共享类型中，此处重点说明语义和错误方式。

| 分组 | 调用方向 | 主要用途 | 输入参数要点 | 返回结果或广播 | 备注 |
| --- | --- | --- | --- | --- | --- |
| conversation | renderer → main（invoke） | 发送消息、重写消息、取消回合、读取历史、分支切换、附件 staging 与预览 | 包含 requestId、message/content、sessionId/runId/fallback 上下文 | 接受后的 turn、preparedContext 或 rejected send result | stream 通过独立 event channel 推送 message_delta / message_patched / message_completed / agent_event |
| rdcRuntime | renderer → main（invoke） | 查看 RDC runtime 概述、validate、upsert/import/delete、reveal、trustHook/trustMcp/revokeHook/revokeMcp/testHook、listSnapshots/getSnapshot | providerId、snapshotId、hook/Mcp 资源标识等 | 概要信息、验证结果、操作确认或错误类 | upsert/import/test/trust/revoke 标记为 high-impact |
| captureDevice | renderer → main（invoke） | device prepare、cancelPreparation、list、refresh、watch:start/renew/stop | deviceId 或准备请求 | 设备状态列表、watch token 或错误 | watch 有生命周期：start → renew → stop |
| shell | renderer → main（invoke） | shell 相关能力，通常与 settings.getResolvedShell、agent-runtime shell permission 配合 | 多为平台或 shell 解析相关参数 | shell path、命令执行辅助结果或权限/能力结果 | 常属于 platform/tool boundary |
| knowledge | renderer → main（invoke） | overview/topics.suggest/topics.preview/apply/query/card/compile/index.rebuild/candidates/candidateCreate/previewImport/import/image/promote/export/cancel | sessionId、operationId、topic、query、候选知识条目、import file 信息 | 概览、候选、进度、编译结果、写入/导出结果 | import、write、promote、candidateCreate、previewImport 通常为 high-impact |
| memory | renderer → main（invoke） | issueApprovalToken、list、get、write、delete | token 范围、key、value、过滤条件 | token、内存键值集合或写入/删除结果 | approval token 是 high-impact |
| settingsLlm | renderer → main（invoke） | get/getProviderCatalog/getEffectiveModel/getEffectiveCatalog/hasProviderSecret/importAgentManifest/saveAgentDefinition/getAgentDefinitionCommit/previewAgentOverrideFile/deleteAgentOverrideFile/previewProjectAgentTrust/trustProjectAgent/getAgentBuiltinComparison/saveProviderDefinition/getProviderDefinitionCommit/getModelsOverride/setModelsOverride/getResolvedShell/patch | settings 段、provider catalog、model override、LLM 配置 patch | 静态设置、有效模型/编目、catalog 变更或操作结果 | 变更可能触发 llm:effectiveCatalogChanged / settings:changed 广播 |
| project / session / capture / workflow / trace / investigation / command / tool / evidence / runtime / context | renderer → main（invoke） | 项目管理、会话管理、抓包回放、工作流、trace 投影、调查、命令、工具检测、证据链、运行时日志 | 与 domain 强相关 | 对应领域读取或变更结果 | 这些也在 RENDERER_INVOKE_CHANNEL_TABLE 中定义 |
| 事件通道 | main → renderer（broadcast） | 主题变化、会话事件、计划审查、工作流 runStatus/runUsage、trace 投影、LLM catalog、知识进度、设备状态、capture 状态、设置变化等 | 由 main 构造的结构化 payload | renderer 通过 events.onXxx 接收 | 只读路由字段校验，大 body 使用 envelope 优化 |

**章节来源**
- [src/shared/renderer-api/channels.ts:15-199](file://src/shared/renderer-api/channels.ts#L15-L199)
- [src/shared/renderer-api/channels.ts:201-266](file://src/shared/renderer-api/channels.ts#L201-L266)
- [src/main/ipc/conversationHandlers.ts:48-130](file://src/main/ipc/conversationHandlers.ts#L48-L130)
- [src/main/ipc/settingsLlmHandlers.ts:83-221](file://src/main/ipc/settingsLlmHandlers.ts#L83-L221)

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

**章节来源**
- [src/main/ipc/conversationHandlers.ts:48-120](file://src/main/ipc/conversationHandlers.ts#L48-L120)
- [src/main/ipc/invokeRegistry.ts:27-83](file://src/main/ipc/invokeRegistry.ts#L27-L83)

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
- [src/shared/renderer-api/eventPayloads.ts:53-110](file://src/shared/renderer-api/eventPayloads.ts#L53-L110)
- [src/shared/renderer-api/events.ts:1-33](file://src/shared/renderer-api/events.ts#L1-L33)
- [src/main/ipc/workbenchHandlers.ts:59-100](file://src/main/ipc/workbenchHandlers.ts#L59-L100)

### 事件通道清单
RENDERER_EVENT_CHANNELS 列出了主进程向 renderer 推的事件，例如：

- 应用与窗口：`file:open`、`case:new`、`settings:open`、`app:themeChanged`、`window:maximized-changed`
- conversation 与工作流：`conversation:event`、`plan:reviewChanged`、`conversation:delegationChanged`、`workflow:runStatusChanged`、`workflow:runUsageChanged`
- LLM/knowledge：`llm:effectiveCatalogChanged`、`llm:probeBatchChanged`、`knowledge:progress`
- 工具与证据：`tool:executionComplete`、`evidence:eventAdded`
- 设备与 capture：`device:statusChanged`、`capture:statusChanged`、`capture:openedStateChanged`、`capture:replayChanged`
- 运行时与设置：`runtime:logAppended`、`runtime:permissionStateChanged`、`settings:changed`
- 上下文与项目：`context:changed`、`project:inputsChanged`、`project:inputsError`

**章节来源**
- [src/shared/renderer-api/channels.ts:201-232](file://src/shared/renderer-api/channels.ts#L201-L232)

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

### 调试清单

| 调试场景 | 关注点 |
| --- | --- |
| 主进程日志 | 查看 `[ipc] channel failed`、audit stderr、shutdown ledger、process supervisor join timeout |
| IPC request/response | 通过 renderer devtools 观察 invoke Promise 是否拒绝、拒绝值是 `RendererIpcError` 还是网络级异常 |
| conversation 投影 | 检查 `session:recordChanged`、`workflow:runStatusChanged`、`conversation:event` 是否到达 |
| 错误 class | 查看 `RendererIpcError.code`、`category`、`params`，不要比较 message 文本 |
| AbortController 状态 | 对 `conversation:cancelActiveTurn`、`workflow:stop`、长轮询任务，确认 abort/stop 信号是否已发出，主进程 cleanup 是否完成 |

**章节来源**
- [src/shared/errors/appError.ts:45-100](file://src/shared/errors/appError.ts#L45-L100)
- [src/main/ipc/invokeRegistry.ts:27-49](file://src/main/ipc/invokeRegistry.ts#L27-L49)
- [src/shared/renderer-api/eventPayloads.ts:53-110](file://src/shared/renderer-api/eventPayloads.ts#L53-L110)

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

**章节来源**
- [src/shared/renderer-api/channels.ts:240-266](file://src/shared/renderer-api/channels.ts#L240-L266)
- [src/main/ipc/invokeRegistry.ts:30-83](file://src/main/ipc/invokeRegistry.ts#L30-L83)
- [src/main/index.ts:127-202](file://src/main/index.ts#L127-L202)

## 结论
RDC Agent 的 IPC 不是一个简单的 request/response 管道：

- **preload** 是唯一受控入口，只做 channel 白名单和轻量桥接；
- **invokeRegistry** 负责单点分发、来源信任、审计与统一错误包装；
- **workbenchHandlers** 是所有业务 handler 的组合根；
- **各 domain handler** 负责参数校验和服务调用；
- **conversation、settingsLlm、captureDevice、rdcRuntime、shell、knowledge、memory 等** 各自暴露一组 channel，既有短请求也有广播；
- **错误传播** 以 AppError 为核心，最终在 renderer 侧呈现为 `RendererIpcError`；
- **稳定性问题** 多数发生在流式事件、async cleanup、abort 状态与过期 draft 装配上，应按上述分层逐层隔离原因。

开发新 IPC 能力时，建议遵循以下约束：

1. 先在 `RENDERER_INVOKE_CHANNEL_TABLE` / `RENDERER_EVENT_CHANNELS` 声明 channel；
2. 在 preload 允许的范围内只使用 `invoke` 和 `subscribe`；
3. 在 main 侧用 `parseIpcArgs` 或等效方案校验输入；
4. 将可变副作用放入业务 service，并用 `broadcastToRenderer` 推送事件；
5. 对所有 user-facing 失败使用 `AppError`，避免让 renderer 看到裸技术栈；
6. 对长期运行的调用加上 abort、timeout、cleanup 路径，并在 shutdown coordinator 中注册回收。