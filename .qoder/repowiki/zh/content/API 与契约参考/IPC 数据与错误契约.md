# IPC 数据与错误契约

<cite>
**本文引用的文件**   
- [preload/index.ts](file://src/preload/index.ts)
- [desktopTransport.ts](file://src/renderer/platform/desktopTransport.ts)
- [invokeRegistry.ts](file://src/main/ipc/invokeRegistry.ts)
- [IpcPayloadGuard.ts](file://src/main/ipc/validation/IpcPayloadGuard.ts)
- [errorCodes.ts](file://src/shared/errors/errorCodes.ts)
- [appError.ts](file://src/shared/errors/appError.ts)
- [humanizeError.ts](file://src/renderer/i18n/humanizeError.ts)
- [handlers.ts](file://src/main/ipc/handlers.ts)
- [workbenchHandlers.ts](file://src/main/ipc/workbenchHandlers.ts)
- [workbenchContext.ts](file://src/main/ipc/workbenchContext.ts)
- [conversationHandlers.ts](file://src/main/ipc/conversationHandlers.ts)
- [conversationSchemas.ts](file://src/main/ipc/validation/conversationSchemas.ts)
- [rdcRuntimeHandlers.ts](file://src/main/ipc/rdcRuntimeHandlers.ts)
- [captureDeviceHandlers.ts](file://src/main/ipc/captureDeviceHandlers.ts)
- [shellHandlers.ts](file://src/main/ipc/shellHandlers.ts)
- [knowledgeHandlers.ts](file://src/main/ipc/knowledgeHandlers.ts)
- [memoryHandlers.ts](file://src/main/ipc/memoryHandlers.ts)
- [settingsLlmHandlers.ts](file://src/main/ipc/settingsLlmHandlers.ts)
</cite>

## 目录
1. [引言](#引言)
2. [公开桥接面与安全边界](#公开桥接面与安全边界)
3. [IPC 通用数据与错误模型](#ipc-通用数据与错误模型)
4. [架构总览与调用路径](#架构总览与调用路径)
5. [处理器分组 API 规范](#处理器分组-api-规范)
6. [跨进程调试与排障指南](#跨进程调试与排障指南)
7. [未来 HTTP/WebSocket 端点约束](#未来-httpwebsocket-端点约束)
8. [结论](#结论)

## 引言
本文是 RDC-Agent 渲染层（renderer）与主进程（main）之间 IPC/Pipe 通信的公开数据契约文档。重点面向 `conversationHandlers`、`rdcRuntimeHandlers`、`captureDevice`、`shell`、`knowledge`、`memory`、`settingsLlm` 等主要 handler 组，从渲染层视角明确：
- 可调用通道名；
- 输入参数类型及校验规则；
- 返回值结构或事件广播格式；
- 取消、中断和超时行为；
- 错误码、分类与安全编码要求；
- 重试约束和安全边界。

同时规定：preload/index.ts 是唯一允许 renderer 使用的安全桥接面，渲染层不得直接访问主进程对象、Node 原生模块或任意未声明的 IPC 通道。

## 公开桥接面与安全边界

### 桥接面入口
渲染层通过 preload 暴露的全局对象 `rdcIpc` 进行全部 IPC 交互，包括：
- `platform`：只读平台信息。
- `invoke(channel, ...args)`：调用受保护的 main→renderer invoke 通道。
- `subscribe(channel, callback)`：订阅 main→renderer 的事件广播，并返回取消函数。

preload 使用 `contextBridge`，仅依赖 Electron 的 `ipcRenderer` 和已声明的安全通道；所有 invoke 和 event 通道在进入 IPC 前都由白名单校验拒绝未声明通道。

```mermaid
flowchart TD
    Renderer["渲染层业务代码"] --> Transport["桌面传输层<br/>createDesktopTransport"]
    Transport --> Bridge["预加载安全桥 rdcIpc"]
    Bridge --> Whitelist["渲染层通道白名单校验"]
    Whitelist --> Invoke["ipcRenderer.invoke"]
    Bridge --> Subscribe["ipcRenderer.on/on.removeListener"]
    subgraph "主进程"
      Registry["IPC 注册中心"]
      Handler["具体处理器文件"]
      Redactor["敏感信息脱敏"]
      Service["业务服务"]
      Store["会话/知识/设置存储"]
    end
    Invoke --> Registry
    Subscribe --> Registry
    Registry --> Handler
    Handler --> Service
    Handler --> Store
    Registry -- "成功值或错误载荷" --> Renderer
```

**图表来源** 
- [preload/index.ts:1-42](file://src/preload/index.ts#L1-L42)
- [desktopTransport.ts:1-34](file://src/renderer/platform/desktopTransport.ts#L1-L34)
- [invokeRegistry.ts:2-105](file://src/main/ipc/invokeRegistry.ts#L2-L105)

### 渲染层不可越权
- 渲染层不导入 Node builtins。
- 渲染层不直接构造主进程能力对象；所有系统能力必须经过 channel 请求。
- preload 的 `rdcDesktop.getPathForFile` 使用 `webUtils` 转换 `File`，失败时返回 `null`，而不把异常交给渲染层。
- 任何未声明的 invoke 或 event channel 都会返回错误或抛出错误。
- 渲染层的监听器生命周期由 desktopTransport 维护，避免重复订阅和难以释放的闭包问题。

**章节来源**
- [preload/index.ts:9-42](file://src/preload/index.ts#L9-L42)
- [desktopTransport.ts:9-34](file://src/renderer/platform/desktopTransport.ts#L9-L34)

## IPC 通用数据与错误模型

### 参数校验
所有 IPC handler 都必须使用 `parseIpcArgs(schema, args, options)` 解析参数。这是 fail-closed 强制校验入口，不接受裸 `ipcMain.handle(...)` 直连业务逻辑的方式。

校验规则：
| 维度 | 规则 |
|---|---|
| 序列化大小 | 默认最大 256 KiB，可通过 `maxBytes` 收紧；每个 handler 根据实际负载自定义上限 |
| JSON 序列化和字节数测量 | 先尝试 `JSON.stringify`，再计算 UTF-8 字节数；非 JSON 可序列化值直接拒绝 |
| Zod schema | 每个 channel 有独立的 schema；字段缺失、多余或非法枚举立即报错 |
| 参数补齐 | 可选 trailing 参数通过 `padTo` 补齐为 `undefined`，使零参调用可命中 Zod tuple optional |
| 日志限制 | Zod error issues 最多取前 5 条拼接，避免大型验证错误泄漏过多文本 |
| 字符串 ID | 使用 `ipcId`，不允许路径穿越字符，仅允许字母数字和下划线、点、冒号、@、加号、减号 |
| 数组 ID | 使用 `ipcStringArray`，限制元素数量和单个元素长度 |

常见 `maxBytes` 约定（以各 handler 实现为准）：
- 普通查询 1 KiB～8 KiB；
- 消息正文、草稿、配置文件类 2 MiB～256 KiB；
- 快照/导入等重负载最高到 16 MiB，但应尽量避免每次 IPC 传输大二进制；
- 捕获恢复/播放控制通常较小。

### 错误传播链
```mermaid
sequenceDiagram
    participant R as "渲染层"
    participant T as "桌面传输层"
    participant P as "预加载桥"
    participant V as "参数校验"
    participant M as "主进程处理器"
    participant S as "业务服务"
    participant E as "错误载荷"

    R->>T: invoke(channel, args)
    T->>P: ipcRenderer.invoke(...)
    P->>V: parseIpcArgs(schema, paddedArgs)
    V->>M: 正常参数
    M->>S: 执行业务
    S-->>M: 结果或 AppError
    M-->>E: toIpcErrorPayload(redact)
    E-->>R: IpcErrorResult 或纯结果
```

关键语义：
- 成功路径返回原始值。
- 失败路径统一封装为 `{ __rdcIpcError: { code, params, category, technical? } }`。
- `AppError` 是唯一跨越边界的结构化错误；未注册错误码降级为 `INTERNAL_ERROR`。
- 渲染层收到 `IpcErrorResult` 后转换为 `RendererIpcError`，携带 `code`、`params`、`category`、`technical`、`channel`。
- `toIpcErrorPayload` 会对技术消息执行敏感信息脱敏。

**图表来源**
- [IpcPayloadGuard.ts:9-81](file://src/main/ipc/validation/IpcPayloadGuard.ts#L9-L81)
- [invokeRegistry.ts:2-105](file://src/main/ipc/invokeRegistry.ts#L2-L105)
- [appError.ts:9-100](file://src/shared/errors/appError.ts#L9-L100)

### AppError、分类与错误码
`AppError(code, detail?, options)` 提供：
- `code`：注册的错误码；
- `params`：用于前端文案插值的参数对象，开发/测试环境会按注册的 zod schema 校验；
- `category`：`security`、`integrity` 或 `availability`；
- 消息采用 `CODE: detail` 形式，便于人类日志阅读。

跨进程传播规则：
1. 主进程处理器抛出 `AppError` 或带注册 `code` 的标准错误。
2. `errorCodeOf(error)` 提取注册 code；未识别则回退到 `INTERNAL_ERROR`。
3. `toIpcErrorPayload(error, redact)` 构造 `IpcErrorPayload`，其中：
   - `technical` 是脱敏后的 message；
   - `params` 来自 `AppError.params`，其他错误为空；
   - `category` 来自错误码分类；
4. invokeRegistry 将 payload 包装为 `IpcErrorResult`，防止业务逻辑误把错误对象当返回值。
5. 渲染层用 `RendererIpcError` 重建结构化错误，前端显示使用文案，而不是直接显示 technical。

### humanizeError 与敏感信息保护
渲染层 i18n 中的 `humanizeError` 接收错误对象后：
- 优先读取 `RendererIpcError` 或 `AppError` 上的 `params`；
- 对调试区域输出包含 `channel`；
- 对用户界面展示时使用可读文案。

跨进程敏感信息策略：
- 技术细节放在 `technical`，不应作为用户可见消息的主显示文案。
- 敏感字段不应出现在日志、工具结果、诊断或浏览器面板中。
- 所有错误载荷创建处都应通过统一的脱敏函数，而不是在每个 handler 内手写脱敏。

**章节来源**
- [appError.ts:9-100](file://src/shared/errors/appError.ts#L9-L100)
- [errorCodes.ts:1-40](file://src/shared/errors/errorCodes.ts#L1-L40)
- [humanizeError.ts:1-34](file://src/renderer/i18n/humanizeError.ts#L1-L34)
- [IpcPayloadGuard.ts:17-57](file://src/main/ipc/validation/IpcPayloadGuard.ts#L17-L57)

## 架构总览与调用路径

```mermaid
graph TB
    Renderer["渲染层 API 消费者"] --> Preload["预加载桥 rdcIpc"]
    subgraph "主进程入口"
      Workbench["Workbench handlers<br/>initializeIpcState / registerIPCHandlers"]
    end
    subgraph "Handler 分组"
      Conv["conversationHandlers.ts"]
      Runtime["rdcRuntimeHandlers.ts"]
      Capture["captureDeviceHandlers.ts"]
      Shell["shellHandlers.ts"]
      Knowledge["knowledgeHandlers.ts"]
      Memory["memoryHandlers.ts"]
      Settings["settingsLlmHandlers.ts"]
    end
    subgraph "共享基础"
      Guard["IpcPayloadGuard.ts"]
      Error["appError.ts / errorCodes.ts"]
      Registry["invokeRegistry.ts"]
    end

    Renderer --> Preload
    Preload --> Registry
    Workbench --> Registry
    Registry --> Conv
    Registry --> Runtime
    Registry --> Capture
    Registry --> Shell
    Registry --> Knowledge
    Registry --> Memory
    Registry --> Settings
    Conv --> Guard
    Runtime --> Guard
    Capture --> Guard
    Shell --> Guard
    Knowledge --> Guard
    Memory --> Guard
    Settings --> Guard
    Registry --> Error
```

**图表来源**
- [handlers.ts:1-1](file://src/main/ipc/handlers.ts#L1-L1)
- [workbenchHandlers.ts:82-86](file://src/main/ipc/workbenchHandlers.ts#L82-L86)
- [workbenchContext.ts:24-24](file://src/main/ipc/workbenchContext.ts#L24-L24)
- [conversationHandlers.ts:58-58](file://src/main/ipc/conversationHandlers.ts#L58-L58)
- [rdcRuntimeHandlers.ts:70-70](file://src/main/ipc/rdcRuntimeHandlers.ts#L70-L70)
- [captureDeviceHandlers.ts:94-94](file://src/main/ipc/captureDeviceHandlers.ts#L94-L94)
- [shellHandlers.ts:75-75](file://src/main/ipc/shellHandlers.ts#L75-L75)
- [knowledgeHandlers.ts:219-219](file://src/main/ipc/knowledgeHandlers.ts#L219-L219)
- [memoryHandlers.ts:47-47](file://src/main/ipc/memoryHandlers.ts#L47-L47)
- [settingsLlmHandlers.ts:109-109](file://src/main/ipc/settingsLlmHandlers.ts#L109-L109)

## 处理器分组 API 规范

以下描述基于当前实现归纳出的 RPC 契约。由于大部分 schema 定义位于 `src/main/ipc/validation/*Schemas.ts`，本节给出调用者应遵守的结构说明，而非粘贴具体 TypeScript 源码。

### conversationHandlers：对话与会话流转

#### 通用特性
- 所有写操作都通过 `parseIpcArgs` 校验请求体。
- 消息发送类接口有明确的 `maxBytes` 限制，通常是 2 MiB。
- 会话归属检查由 `requireActiveSessionOwner` 完成。
- 失败路径通过 `toRejectedSendResult` 转为标准 rejection send result。

#### 主要方法

##### conversation:sendMessage
- **调用通道**：`conversation:sendMessage`
- **输入**：`ConversationSendRequest`，由 `ConversationSendMessageArgsSchema` 校验，可能包含会话上下文标识、工具回调引用、消息正文等。
- **返回值**：`ConversationSendResult`，至少包含：
  - `status: 'accepted'`
  - `requestId`
  - `turn`
  - `preparedContext`
- **取消信号**：通过独立通道 `conversation:cancelActiveTurn`。
- **超时行为**：本 handler 未实现显式超时；调用方需自行管理 UI 超时和重试。
- **错误码**：常见包括会话权限类、捕获资源受限、流程阶段无效等；最终由 `toRejectedSendResult` 映射。
- **重试约束**：不要重复提交相同 `requestId`；成功返回后再考虑后续轮次。
- **安全边界**：写入当前项目、会话、run 状态仅在成功响应后更新。

##### conversation:rewriteFromMessage
- **调用通道**：`conversation:rewriteFromMessage`
- **输入**：`ConversationRewriteFromMessageRequest`。
- **返回值**：重写后的 turn / session / run 更新结果。
- **取消**：沿用 active turn 取消语义。
- **错误码**：与消息发送一致，结合源消息位置返回结构化错误。
- **安全边界**：不能绕过消息历史审核直接插入任意 run。

##### conversation:cancelActiveTurn
- **调用通道**：`conversation:cancelActiveTurn`
- **输入**：可选 `sessionId`；省略时使用当前活跃会话。
- **返回值**：取消确认结果。
- **取消语义**：主动终止仍在运行的 agent turn；不应触发新的 LLM 请求。
- **安全边界**：需要会话所有者权限。

##### conversation:getHistory
- **调用通道**：`conversation:getHistory`
- **输入**：`sessionId`。
- **返回值**：消息列表、分支状态、计划评审上下文；无 sessionId 返回空结果。
- **安全边界**：返回历史投影，不包含敏感内部请求体。

##### conversation:getMessageSnapshot
- **调用通道**：`conversation:getMessageSnapshot`
- **输入**：`sessionId`, `messageId`。
- **返回值**：匹配的工作流消息快照或 `null`；用于渲染丢帧恢复。

##### conversation:switchBranch / clearHistory / undoLastTurn
- **调用通道**：对应 `conversation:*` 通道。
- **共同输入**：会话作用域标识。
- **权限**：全部需要 `requireActiveSessionOwner`。
- **返回值**：分支切换后历史、清空历史、撤销上次 turn。

##### 事件广播
- 工作流和 conversation 相关的实时状态由 workbench context 广播到渲染层，例如会话快照、追踪投影、消息状态等。
- 渲染层通过 subscribe 获取 `trace:projectionChanged` 等工作流相关事件。

**章节来源**
- [conversationHandlers.ts:24-122](file://src/main/ipc/conversationHandlers.ts#L24-L122)
- [conversationHandlers.ts:122-200](file://src/main/ipc/conversationHandlers.ts#L122-L200)
- [conversationSchemas.ts](file://src/main/ipc/validation/conversationSchemas.ts)

### rdcRuntimeHandlers：运行时资源信任与清单

#### 通用特性
- 所有项目级资源操作都要先将 renderer 提供的路径解析并比对到“已打开项目”列表中。
- 非项目目录直接抛 `PROJECT_ROOT_UNKNOWN`。
- Hook/MCP 信任变更需要 main 侧确认。

#### 主要方法

##### rdc-runtime:overview
- **调用通道**：`rdc-runtime:overview`
- **输入**：可选 `projectRoot`。
- **返回值**：scoped runtime resources overview。
- **错误码**：非项目根路径报 `PROJECT_ROOT_UNKNOWN`。

##### rdc-runtime:validate
- **调用通道**：`rdc-runtime:validate`
- **输入**：`ScopedResourceWriteRequest`。
- **返回值**：`{ valid, diagnostics }`。
- **安全边界**：只在 project root 下校验，不直接写入磁盘。

##### rdc-runtime:upsert / delete
- **调用通道**：`rdc-runtime:upsert`、`rdc-runtime:delete`
- **输入**：包含 `kind`、`scope`、`id`、`projectRoot` 等资源标识。
- **返回值**：新 overview 或删除确认结果。

##### rdc-runtime:import
- **调用通道**：`rdc-runtime:import`
- **输入**：`ScopedResourceImportRequest`。
- **返回值**：`null`（用户取消）或 `{ overview, id }`。
- **安全边界**：主进程弹出文件选择器，renderer 只能选择类型；不能指向任意绝对路径。

##### rdc-runtime:trustHook / revokeHook
- **调用通道**：`rdc-runtime:trustHook`、`rdc-runtime:revokeHook`
- **输入**：`projectRoot`、`hookId`。
- **返回值**：更新后的 overview。
- **安全边界**：Hook trust 必须在主进程确认，禁止 renderer 直接修改信任状态。

##### rdc-runtime:trustMcp / revokeMcp
- **调用通道**：`rdc-runtime:trustMcp`、`rdc-runtime:revokeMcp`
- **输入**：`projectRoot`、MCP descriptor id。
- **返回值**：updated overview 或 void。
- **错误码**：未知 MCP 描述符报 `MCP_DESCRIPTOR_UNKNOWN`。
- **安全边界**：只有 scope 为 `project` 且存在的 MCP server 才能被 trusted。

##### rdc-runtime:testHook / reveal
- **调用通道**：`rdc-runtime:testHook`、`rdc-runtime:reveal`
- **用途**：测试 hook 执行和在主文件中暴露指定路径。

**章节来源**
- [rdcRuntimeHandlers.ts:21-69](file://src/main/ipc/rdcRuntimeHandlers.ts#L21-L69)
- [rdcRuntimeHandlers.ts:70-129](file://src/main/ipc/rdcRuntimeHandlers.ts#L70-L129)
- [rdcRuntimeHandlers.ts:129-186](file://src/main/ipc/rdcRuntimeHandlers.ts#L129-L186)

### captureDevice：回放设备与会话作用域授权

#### 通用特性
- 所有 replay 和 capture 请求都通过 `authorizeReplayScope(scope)` 检查 `sessionRecordStore.readSession(sessionId).projectId === scope.projectId`。
- 会话状态变化会通过 main→renderer 事件广播，如 `capture:replayChanged`、`context:changed`、`capture:openedStateChanged`、`capture:statusChanged`。
- 所有 event payload 使用 `{ projectId, sessionId, payload }` 信封。

#### 主要方法

##### capture:getReplayState
- **调用通道**：`capture:getReplayState`
- **输入**：`SessionScope`。
- **返回值**：回放 state snapshot。
- **错误码**：作用域不一致报 `REPLAY_SCOPE_DENIED`。

##### capture:refreshFrame
- **调用通道**：`capture:refreshFrame`
- **输入**：会话 + binding 信息。
- **返回值**：刷新结果。
- **幂等性**：适合在视图进入时调用；不应高频无限轮询。

##### capture:applyReplayEvent
- **调用通道**：`capture:applyReplayEvent`
- **输入**：事件申请对象。
- **返回值**：应用结果。

##### capture:getRecovery / recover
- **调用通道**：`capture:getRecovery`、`capture:recover`
- **语义**：仅回放恢复，不启动 agent。
- **广播**：恢复成功失败后均广播 opened capture 和 context。
- **错误传播**：失败时保留上下文广播并抛出原始错误。

##### capture:list / capture:select
- **调用通道**：`capture:list`、`capture:select`
- **返回值**：列出 capture descriptors；选中后广播状态并广播 context。
- **错误码**：不属于当前会话的 capture 报 `CAPTURE_SELECTION_INVALID`。

##### context:get
- **调用通道**：`context:get`
- **返回值**：RDC session context snapshot。

**章节来源**
- [captureDeviceHandlers.ts:21-93](file://src/main/ipc/captureDeviceHandlers.ts#L21-L93)
- [captureDeviceHandlers.ts:94-194](file://src/main/ipc/captureDeviceHandlers.ts#L94-L194)
- [captureDeviceHandlers.ts:194-260](file://src/main/ipc/captureDeviceHandlers.ts#L194-L260)

### shell：对话框、窗口、应用元信息与剪贴板

#### 通用特性
- 这些通道属于平台/宿主能力，主要用于打开系统对话框、控制主窗口 chrome 以及暴露少量元数据。
- 所有输入仍经 `parseIpcArgs`，多数使用 `EmptyArgsSchema` 表示无参数。
- 文件路径必须由主进程对话框选择；renderer 只提供文件名或相对路径，不直接打开任意路径。

#### 主要方法

##### 对话框
- `dialog:selectRdcFiles`：选择 `.rdc` 文件。
- `dialog:selectKnowledgeImport`：选择 knowledge zip 或 case yaml/yml。
- `dialog:selectFiles`：通用多文件选择。
- `dialog:selectDirectory`：目录选择。

##### 窗口
- `window:minimize`
- `window:toggleMaximize`：返回是否最大化状态。
- `window:close`
- `window:isMaximized`

##### 应用元信息与 avatar
- `app:getMeta`：返回 `version`、`productName`、`systemTheme`、`previousInstance`。
- `app:selectAvatar`：选择图片并复制到 profile avatar 目录。
- `app:getAvatarDataUrl`：读取 avatar data URL。
- `app:openPath`：由 schema 验证目标路径后打开系统文件管理器。

**章节来源**
- [shellHandlers.ts:21-74](file://src/main/ipc/shellHandlers.ts#L21-L74)
- [shellHandlers.ts:75-128](file://src/main/ipc/shellHandlers.ts#L75-L128)
- [shellHandlers.ts:128-200](file://src/main/ipc/shellHandlers.ts#L128-L200)

### knowledge：知识库索引、卡片与导入导出

#### 通用特性
- index 是 cards 的权威投影；查询读取稳定快照。
- 需要人类确认的 write/promote 操作通过主进程确认框。
- 敏感写操作支持 approval token 机制，token 绑定 space、relativePath、scope 和内容摘要。
- Index 构建失败时返回 null，UI 应提示重建。

#### 主要方法

##### overview / query / index 操作
- `knowledge:overview`：索引概览。
- `knowledge:query`：按 spaceId、text、cardId、path、type、lifecycle、relationTargetCardId、scope、asOf、lanes、offset、limit、expectedRevision 等查询。
- `knowledge:indexRebuild`：重建索引。

##### card 与 topic
- `knowledge:write`、`knowledge:promote`：卡片写操作，需审批 token。
- `knowledge:topicSuggest` / `topicPreview` / `topicApply`：主题建议、预览与应用。
- `knowledge:candidateCreate` / `candidates` / `issueApprovalToken`：候选卡片与审批令牌。

##### 导入导出
- `knowledge:importPreview`：预览导入内容。
- `knowledge:import`：执行导入。
- `knowledge:export`：导出已知 space。
- `knowledge:image`：卡片图片预览。

#### 安全约束
- 未知 space 报 `KNOWLEDGE_SPACE_UNKNOWN`。
- 缺少显式人类确认报 `KNOWLEDGE_HUMAN_CONFIRMATION_REQUIRED`。
- 无效 approval token 报 `KNOWLEDGE_APPROVAL_TOKEN_INVALID`。
- 错误重新抛出时保留已有 code，不被包装成普通错误。

**章节来源**
- [knowledgeHandlers.ts:37-116](file://src/main/ipc/knowledgeHandlers.ts#L37-L116)
- [knowledgeHandlers.ts:116-218](file://src/main/ipc/knowledgeHandlers.ts#L116-L218)
- [knowledgeHandlers.ts:219-497](file://src/main/ipc/knowledgeHandlers.ts#L219-L497)

### memory：用户与项目内存项

#### 通用特性
- memory 按 user/project 两个 scope 分开存储。
- 写和删必须使用 single-use approval token。
- Token 需要先调用 `memory:issueApprovalToken`，并经人类确认；随后用 token + request 一起发起 mutation。

#### 主要方法

##### memory:issueApprovalToken
- **输入**：`action`、`scope`、可选 `name`。
- **返回值**：`cancelled` 为 true 或 token 对象。

##### memory:list / get
- **list**：返回列表；每项附带 scope。
- **get**：返回单个 memory 或 null。

##### memory:write / delete
- **输入**：包含 `approvalToken` 与对应 scope/name/path。
- **返回值**：名称、删除布尔。
- **错误码**：无效 token 报 `MEMORY_APPROVAL_TOKEN_INVALID`。

**章节来源**
- [memoryHandlers.ts:14-46](file://src/main/ipc/memoryHandlers.ts#L14-L46)
- [memoryHandlers.ts:47-122](file://src/main/ipc/memoryHandlers.ts#L47-L122)

### settingsLlm：LLM Provider、Catalog 与 Agent 配置

#### 通用特性
- 设置变更后通过 `settings:changed` 广播。
- Effective catalog 变化通过 `llm:effectiveCatalogChanged` 广播。
- provider 连接、断连、登出、登录完成都会刷新 current LLM config 并广播 catalog。
- observer 通知失败不会导致保存的文件配置失效，而是记录 runtime log。

#### 主要方法

##### Provider 连接与探测
- `llm:testProviderDraft`：测试 provider draft。
- `llm:testModelCapability`：模型能力探测。
- `llm:connectProvider`：建立连接，成功后应用配置并广播 catalog。
- `llm:disconnectProvider`：断开连接。
- `llm:refreshProviderModels`：刷新模型发现。

##### 账号登录
- `llm:startProviderAccountLogin`
- `llm:getProviderAccountStatus`
- `llm:finishProviderAccountLogin`

##### Catalog 与 Agent 定义
- `settings:getEffectiveCatalog`
- `settings:hasProviderSecret`
- `settings:resolvedShell`
- Agent manifest / override 保存与读取。

**章节来源**
- [settingsLlmHandlers.ts:14-108](file://src/main/ipc/settingsLlmHandlers.ts#L14-L108)
- [settingsLlmHandlers.ts:109-173](file://src/main/ipc/settingsLlmHandlers.ts#L109-L173)
- [settingsLlmHandlers.ts:173-459](file://src/main/ipc/settingsLlmHandlers.ts#L173-L459)

## 跨进程调试与排障指南

### 如何定位 request/response 问题

| 场景 | 首选定位方式 | 原因 |
|---|---|---|
| 参数校验失败 | 查看 `IpcPayloadGuard` 的 label、`maxBytes`、Zod error details | 可明确是哪个 channel 和哪个字段超出 schema |
| 权限或会话作用域问题 | 查看 `requireActiveSessionOwner`、`authorizeReplayScope`、`ownedProjectRoot` 返回的 `AppError.code` | 错误分类为 security，caller 应 fail-closed |
| Conversation 消息状态异常 | 结合 trace protocol 的 `trace:projectionChanged`、`conversation:*` 事件 | 渲染层消费的是投影，不是 raw trace |
| RDC 回放或 capture 状态不同步 | 对比 `capture:replayChanged`、`context:changed`、`capture:openedStateChanged` | main 在 RDC session 变化时主动广播 |
| LLM catalog 未刷新 | 检查 `llm:effectiveCatalogChanged`、`settings:changed` | effective catalog 由 shared service 发布 |
| 不确定返回值 | 对照各 handler 的 `satisfies` 或返回字面量结构 | 类型保证可帮助还原结构约定 |

### 推荐排查步骤
1. **确认通道是否声明**  
   如果 preload 报 `Undeclared IPC channel`，说明 renderer 试图调用未在 `@shared/renderer-api/channels` 白名单中注册的通道。
2. **确认参数结构**  
   若主进程报 `IPC_VALIDATION_ERROR`，比较 Zod schema 与实际传入对象。
3. **确认作用域权限**  
   会话相关错误优先看是否传递了正确的 `projectId` / `sessionId`。
4. **检查错误 code**  
   渲染层应 catch `RendererIpcError` 并读取 `code`，不要用 message 做控制流。
5. **检查广播事件顺序**  
   有些操作（如 capture recover、knowledge import）既有返回值又广播多个事件，UI 应根据事件刷新而非只相信返回值。
6. **使用现有测试 fixture**  
   handler 文件的 `*.test.ts` 通常模拟 `ipcMain.handle` 并以字符串频道名进行断言，可用于复制 fixture 构造最小复现。
7. **使用 acceptance ledger / trace protocol**  
   - Trace 事件通过 `trace:getProjection` 和 `trace:projectionChanged` 表达运行态投影；renderer 消费 `AgentRunPresentation`、`RightPanelViewModel` 等共享类型，不应重建完整 trace。
   - 对于工作流控制，使用 `workflow:getState` / `workflow:resume` / `workflow:stop` / `workflow:getRunUsage`，不走 trace API。

### 重试约束
- 不要对 security/integrity 类错误盲目重试，尤其是 token invalid、scope denied、path escape。
- 对 availability 类错误可按业务层策略重试，但必须限制重试次数、退避间隔、幂等键（例如 conversation requestId）。
- 网络型 LLM 连接失败应结合 provider connection status 和 catalog probe 结果判断，而不是单纯重复发送业务消息。

**章节来源**
- [agentic-trace-protocol.md:1-78](file://docs/architecture/agentic-trace-protocol.md#L1-L78)
- [IpcPayloadGuard.ts:17-57](file://src/main/ipc/validation/IpcPayloadGuard.ts#L17-L57)
- [appError.ts:70-100](file://src/shared/errors/appError.ts#L70-L100)

## 未来 HTTP/WebSocket 端点约束

如果出现面向浏览器或其他 host 的 HTTP/WebSocket endpoint，它们也应遵守以下契约风格，以保持与现有 IPC/JSON 契约一致：

| 维度 | 现有 IPC/JSON 风格 | 未来 endpoint 应遵循 |
|---|---|---|
| 命名 | `group:action` 的小写通道名 | Endpoint path 可使用 REST-style 或 RPC-style，但保持 group/action 清晰分离 |
| 错误表示 | `{ code, params, category, technical? }` | 错误响应也应包含结构化 code、params 和分类，不应把内部堆栈直接返回客户端 |
| 敏感信息 | 技术细节通过 `technical` 和统一 redact 处理 | 服务端不打印原始 secret、token、完整路径到日志或公开错误详情 |
| 输入校验 | Zod schema + `maxBytes` | OpenAPI/schema validator 与 body size limit 必须存在 |
| 权限检查 | sessionOwner、replayScope、projectRoot ownership | endpoint 同样必须有 explicit authorization 和资源 scope |
| 事件推送 | SSE/WebSocket 广播类似 `context:changed` | 事件应带 `{ sessionId, payload }` 信封并可订阅特定 scope |
| 取消与超时 | IPC 异步任务依靠 cancelActiveTurn、外部状态 | endpoint 应暴露幂等的 cancel/status 接口，避免 long-poll 悬挂 |
| 调试 | 日志 + trace projection + handler tests | endpoint 应有 request-id、structured log 和可关联 trace |

**章节来源**
- [appError.ts:9-55](file://src/shared/errors/appError.ts#L9-L55)
- [errorCodes.ts:1-40](file://src/shared/errors/errorCodes.ts#L1-L40)

## 结论

当前 RDC-Agent 的 IPC 契约是一个以 preload 为唯一暴露面的分层体系：
- 渲染层通过 `rdcIpc` 调用的每一个 channel 都有白名单、schema 校验、错误分类和有限的数据边界。
- 主进程 handler 不直接信任 renderer 输入的原始路径、身份或命令；所有敏感操作都需要会话/项目/人类确认等 gate。
- AppError 和 `toIpcErrorPayload` 确保跨进程错误以 code + params + category 传播，避免渲染层通过 message 猜测主进程内部状态。
- 人类可见文案由渲染层根据 error code 生成，technical 用于详细调试且需脱敏。
- 扩展新 IPC method 时应新增 channel、schema、handler、错误码和必要的 test fixture，并保持与现有 JSON/IPC 契约一致的命名和错误编码风格。