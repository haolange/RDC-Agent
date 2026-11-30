# Capture 与 Replay 生命周期

<cite>
**本文引用的文件**   
- [RdcSessionService.ts](file://src/main/rdc/RdcSessionService.ts)
- [RdcSessionRuntime.ts](file://src/main/rdc/RdcSessionRuntime.ts)
- [RdcOperationCoordinator.ts](file://src/main/rdc/RdcOperationCoordinator.ts)
- [RdcCaptureRecovery.ts](file://src/main/rdc/RdcCaptureRecovery.ts)
- [captureDeviceHandlers.ts](file://src/main/ipc/captureDeviceHandlers.ts)
- [session-projection.md](file://docs/contracts/session-projection.md)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [捕获与回放生命周期详解](#捕获与回放生命周期详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与并发约束](#性能与并发约束)
8. [故障诊断指南](#故障诊断指南)
9. [端到端示例：RDC 工具调查流程](#端到端示例rdc-工具调查流程)
10. [结论](#结论)

## 简介
本文围绕 `RdcSessionService` 描述一个 `.rdc` 捕获文件从“添加项目 → 打开捕获 → 进入调查 → 结束会话”的完整生命周期，并覆盖以下关键问题：
- 打开 capture 时如何绑定捕获路径、项目、目标平台、设备能力与 RenderDoc server。
- pause / resume 在现有实现中由回放观察协议驱动；本文说明其与 renderer/debugger 和会话对话的隔离边界。
- native close 与 cleanup 的职责划分：何时释放 capture handle、何时停止 replay server、何时记录 minidump location。
- crash recovery：未确认孤儿状态、previous-instance 诊断与实例锁的作用。
- operation coordinator 的串行约束：为何同一 capture context 上的多个操作必须排队；为何 turn / tool 执行被冻结后不能随意重启 replay。
- 与 IPC handler、session projection、investigation artifacts 的交互点及常见问题处置。

## 项目结构
本生命周期横跨主进程中的三个层次：

| 层次 | 主要文件 | 职责 |
| --- | --- | --- |
| IPC 接入层 | `captureDeviceHandlers.ts` | 校验请求来源、日志广播、路由到 `RdcSessionService`。 |
| 会话服务层 | `RdcSessionService.ts` | 面向 `openProjectInput`、关闭清理、事件回推、replay 位置查询、agent 恢复等跨阶段编排。 |
| 运行时层 | `RdcSessionRuntime.ts` | 管理本地/远程 capture context、native open/close、capture descriptors 与运行态上下文。 |
| 并发控制层 | `RdcOperationCoordinator.ts` | 按 native contextId 串行化操作、维护 agent 交互锁。 |
| 崩溃恢复层 | `RdcCaptureRecovery.ts` | 处理基线恢复、故障重建、隔离上下文 admission、进程身份校验。 |

```mermaid
graph TB
    UI["渲染进程<br/>用户或 Agent 界面"] --> IPC["IPC 处理器<br/>captureDeviceHandlers.ts"]
    IPC --> Service["会话服务<br/>RdcSessionService.ts"]
    Service --> Runtime["运行时<br/>RdcSessionRuntime.ts"]
    Service --> Coordinator["并发协调器<br/>RdcOperationCoordinator.ts"]
    Service --> Recovery["崩溃恢复<br/>RdcCaptureRecovery.ts"]
    Runtime --> Native["RenderDoc 原生层<br/>rd.capture.* / rd.session.*"]
    Service --> Projection["会话投影<br/>session-projection.md"]
```

**图表来源**   
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)
- [RdcSessionService.ts:1-336](file://src/main/rdc/RdcSessionService.ts#L1-L336)
- [RdcSessionRuntime.ts:120-260](file://src/main/rdc/RdcSessionRuntime.ts#L120-L260)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)

**章节来源**   
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)
- [RdcSessionService.ts:1-200](file://src/main/rdc/RdcSessionService.ts#L1-L200)
- [RdcSessionRuntime.ts:120-180](file://src/main/rdc/RdcSessionRuntime.ts#L120-L180)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)

## 核心组件
### RdcSessionService：生命周期编排者
该类负责一个 session 内 `.rdc` 输入的生命周期，包括：
- 打开输入：`openProjectInput`。
- 关闭输入：`clearOpenedCaptureForSession`。
- 切换活跃捕获：`switchActiveCapture`。
- 回放位置应用：`applyEventForSession`。
- agent 恢复与当前观测：`restoreAgentPosition`、`currentAgentObservation`、`observeAgentOperation`。
- 设备准备与阻塞删除保护：`blockInputOperations`、`closeMatchingCaptures`、内部准备与设备监听回调。

关键特征：
- 每个 binding 持有当前 session、project、input、device、state generation、error 和 preparation phase。
- 通过 `binding.runtime` 委托真正的 open/close/native 调用。
- 所有外部操作都先校验 `sessionId`、`bindingGeneration` 和互动锁。
- 设备离线或授权丢失时会主动失败准备、触发重新检测，必要时关闭 binding。

**章节来源**   
- [RdcSessionService.ts:1-336](file://src/main/rdc/RdcSessionService.ts#L1-L336)

### RdcSessionRuntime：native 资源容器
负责：
- 选择本地还是远端 Android 回放路径。
- 分配 contextId、确保 owned daemon、打开 capture file、打开 replay、解析 runtimeContext。
- 将 capture descriptor、activeCaptureId、replayDevice、openedCapture、remoteConnection、runtimeContext 放入本地状态。
- 替换打开态时执行 `teardownRuntime`。

该类不直接暴露传统意义上的 start/replay/pause/resume/stop API；当前 `openProjectInput` 返回的是已打开重放的文件信息，而回放位置变化由上层通过 observe 协议拉取和应用。

**章节来源**   
- [RdcSessionRuntime.ts:120-260](file://src/main/rdc/RdcSessionRuntime.ts#L120-L260)

### RdcOperationCoordinator：单 context 串行化
提供两个关键概念：
- **context 队列**：`runRdcOperation(contextId, op)` 对同一 native context 的 Promise 严格排队。
- **会话互动锁**：`setRdcInteractionLock(sessionId, owner, locked)` 用于标识某个 sessionId 是否正在被某个 turn 占用。

这解释了为什么不能在同一 capture context 上并行进行可能修改渲染状态的 native 操作。

**章节来源**   
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

### RdcCaptureRecovery：崩溃基线与隔离上下文修复
负责：
- 判断是否需要恢复（无 signed baseline 或会话已 faulted）。
- 恢复 pending baseline 或基于相同 input + device 重建。
- 校验旧进程已退出、设备在线且未被其他 session 占用。
- 对 quarantined context 做 recovery classification，决定是否继续。
- 写入 lifecycle ledger 的 `recovery_step`。
- 支持 user 与 turn 两种恢复 authority。

这里出现的关键术语包括：
- **unconfirmed_orphan**：表示仍有不可信孤儿上下文存在，需要解释其进程历史才能清理。
- **previous-instance diagnosis**：上一轮进程身份诊断，用于确认本次恢复不是误接上一个主进程残留上下文。
- **instance.lock**：实例级生命周期锁，防止多个主进程/实例同时持有冲突的 session 与上下文。

上述概念体现在恢复准入、old owner/unconfirmed process/quarantine reasoning 的控制分支中。

**章节来源**   
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [RdcCaptureRecovery.ts:251-408](file://src/main/rdc/RdcCaptureRecovery.ts#L251-L408)

## 架构总览
下图把一次典型 `.rdc capture` 从 UI 发起到底层 native 调用串起来：

```mermaid
sequenceDiagram
    participant UI as "界面"
    participant IPC as "IPC 处理器"
    participant Service as "RdcSessionService"
    participant Runtime as "RdcSessionRuntime"
    participant Native as "RenderDoc 原生 API"

    UI->>IPC: 请求打开某项目的 .rdc 输入
    IPC->>IPC: 权限校验、schema 解析、日志记录
    IPC->>Service: openProjectInput(projectId, sessionId, inputId, filePath, replayDevice)
    Service->>Service: 检查会话作用域、设备占用、捕获哈希、interaction lock
    Service->>Runtime: openProjectInput(request, options)
    Runtime->>Runtime: 决定本地/远端路径、prepare binding、ensure daemon
    Runtime->>Native: rd.capture.open_file
    Native-->>Runtime: capture_file_id
    Runtime->>Native: rd.capture.open_replay
    Native-->>Runtime: runtimeContext
    Runtime-->>Service: openedCapture
    Service->>Service: 启动回放事件观察、publish ready
    Service-->>IPC: 打开结果
    IPC-->>UI: 广播 opened capture 与 context 快照
```

**图表来源**   
- [captureDeviceHandlers.ts:193-280](file://src/main/ipc/captureDeviceHandlers.ts#L193-L280)
- [RdcSessionService.ts:120-280](file://src/main/rdc/RdcSessionService.ts#L120-L280)
- [RdcSessionRuntime.ts:135-220](file://src/main/rdc/RdcSessionRuntime.ts#L135-L220)

## 捕获与回放生命周期详解

### 阶段一：发现 project
**含义**  
此时尚未进入 capture 生命周期本身，但它是后续 `openProjectInput` 的前提。系统需要：
- 可列出项目 inputs。
- 至少有一个 `external_reference` 或本地路径输入的 `.rdc` 文件。
- 若涉及 Agent/tool，则需要先通过 `validate catalog`，保证 RDC-Tool 列表可用。

**章节来源**   
- [captureDeviceHandlers.ts:193-240](file://src/main/ipc/captureDeviceHandlers.ts#L193-L240)
- [session-projection.md:1-80](file://docs/contracts/session-projection.md#L1-L80)

### 阶段二：add project（含 .rdc 列表）
**输入条件**
- 项目根路径、项目 registry 已就绪。
- 至少一个 `.rdc` 作为 input；若为 external reference，则需提供可验证的路径。
- 可选：已通过 tool catalog 加载 RDC-Tool 的能力清单。

**允许状态转换**
- 项目状态从“未包含捕获输入”变为“包含待打开捕获”。
- 注意：`add project` 本身并不打开 session 或 native context；它只改变工作区与计划中可供打开的 input。

**典型调用者**
- 工作区导入逻辑。
- Agent 根据 settings 构建调查计划时的 add project step。

**失败分支**
- 无法读写项目目录。
- external reference 无法解析或 sha256 不一致。
- tool catalog 未通过 validate。

**章节来源**   
- [RdcSessionService.ts:180-240](file://src/main/rdc/RdcSessionService.ts#L180-L240)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)

### 阶段三：open project
**含义**  
这里的 `open project` 通常指打开 workspace 与 project 的工作空间，使 inputs 可访问。它并不等价于 `open capture`。

**输入条件**
- project root 可见。
- project registry 中存在该 project。
- 若已经存在已打开的 capture，需要先评估是否可以 replace；不能保留旧 native context 的同时换到新 input。

**关键约束**
- `RdcSessionRuntime.closeOrReplaceOpenedCapture` 会先 teardown 已有 runtime，再重置 captured/opened state，因此新的 `.rdc` 打开前旧 context 会被销毁。

**典型调用者**
- 项目选择器。
- agent planning / investigation setup。

**失败分支**
- project 不存在。
- 新 capture 替换旧 capture 时 native teardown 异常。

**章节来源**   
- [RdcSessionRuntime.ts:240-270](file://src/main/rdc/RdcSessionRuntime.ts#L240-L270)

### 阶段四：open capture
这是最核心的状态跃迁：从“project 已加入”跳转到“session 拥有 active capture and replay context”。

#### 4.1 配置绑定
打开 capture 需要绑定以下几项：

| 配置项 | 绑定位置与作用 |
| --- | --- |
| 捕获路径 | `request.filePath`；最终传给 `rd.capture.open_file(file_path, read_only)`。 |
| 项目路径 | 通过 `projectId` 在工作区 store 中定位 project inputs；也用于回放历史保存。 |
| 目标平台 | 本地 `local` 或远端 `android`；决定走 `rd.capture.open_replay({})` 还是 `rd.capture.open_replay({ remote_id })`。 |
| 设备能力 | `replayDevice`：ID、类型、label、serial；Android 需要预先建立 `remoteConnection`。 |
| RenderDoc server 路径 | 通过 `RdcCliInvokerSettings`、tool catalog、CLI settings 间接传入；不在 UI payload 中直接声明 path，而是在 CLI binding/catalog 初始化时被加载。 |
| session/tturn identity | 用于 observation lease、replay observation、agent position restore。 |

#### 4.2 允许的状态转换
```mermaid
flowchart TD
    Start["等待 openProjectInput"] --> Validate["校验 sessionId、deviceId、inputPath、hash"]
    Validate --> Preparing["准备设备 / reuse prepared"]
    Preparing --> Opening["opening"]
    Opening --> OpenFile{"rd.capture.open_file 成功？"}
    OpenFile -->|否| ErrorState["error + RDC_OPEN_FAILED"]
    OpenFile -->|是| Replay{"rd.capture.open_replay 成功？"}
    Replay -->|否| ErrorState
    Replay --> LoadingImage["loading_image"]
    LoadingImage --> Ready["ready"]
    ErrorState --> Cleanup["释放临时 context / 发布错误"]
    Cleanup --> End["生命周期结束或重建"]
    Ready --> End
```

**图表来源**   
- [RdcSessionService.ts:120-280](file://src/main/rdc/RdcSessionService.ts#L120-L280)
- [RdcSessionRuntime.ts:135-235](file://src/main/rdc/RdcSessionRuntime.ts#L135-L235)

#### 4.3 典型调用者
- 渲染界面：点击 sidebar 中的某个 capture 行。
- Agent：收到 approved plan 后调 `capture:openProjectInput`。
- Crash recovery：对 faulted session 重建并 reopen input。

#### 4.4 失败分支
常见失败与处理如下：
- `PROJECT_INPUT_NOT_FOUND`：ipc 层找不到 input。
- `RDC_DEVICE_NOT_FOUND`：选择设备不存在。
- `RDC_DEVICE_NOT_PREPARED`：Android 设备未准备好，或已关联到不同 session。
- `CAPTURE_REFERENCE_INVALID_PATH`：external reference 与实际 path 不一致。
- `RDC_APPROVED_CAPTURE_CHANGED`：approved plan 与实际 capture bytes 不一致。
- `CAPTURE_CHANGED_DURING_OPEN`：打开期间捕获内容变更。
- `RDC_OPEN_FAILED`：底层 open_file/open_replay 失败。

这些错误都会发布 error phase，并将 contextId 留在状态中以帮助上层判断是否需要 rebuild。

**章节来源**   
- [captureDeviceHandlers.ts:193-280](file://src/main/ipc/captureDeviceHandlers.ts#L193-L280)
- [RdcSessionService.ts:120-280](file://src/main/rdc/RdcSessionService.ts#L120-L280)
- [RdcSessionRuntime.ts:135-235](file://src/main/rdc/RdcSessionRuntime.ts#L135-L235)

### 阶段五：start / stop / pause / resume
在当前实现中，**“start replay”并不是显式独立方法**，而是：
- `RdcSessionRuntime.openProjectInput(...).rd.capture.open_replay` 完成后即得到 replay session info。
- 开始使用是通过 `readReplayEvents`、`observeReplay` 获取 frame image 和 observation。
- “pause/resume”不是通过单独的 start/pause/resume API 控制 renderdoc；而是通过 observe 协议中 `final_output`、event id、target texture 来推进或刷新渲染视图。

因此，生命周期更准确的说法是：**open capture 即启动 replay 会话，随后通过 observe 系列操作推进到具体帧位置**。

| 动作 | 实际语义 |
| --- | --- |
| start | `rd.capture.open_replay` 成功、返回 `runtimeContext.replaySessionId`。 |
| pause | 当前没有独立的 pause API；如果用户不再发起新 observe，replay 可以保持 paused/native 挂起。 |
| resume | 再次调用 observe 或使用 `restoreAgentPosition` 恢复到特定 event。 |
| stop | 关闭 session / 清除此 binding。 |

由于 observe 会通过 `runRdcOperation(owner.contextId, ...)` 串行化，即使 UI 快速滑动帧位，也不会造成同一个 native context 的乱序并发。

**章节来源**   
- [RdcSessionService.ts:300-569](file://src/main/rdc/RdcSessionService.ts#L300-L569)
- [RdcOperationCoordinator.ts:19-28](file://src/main/rdc/RdcOperationCoordinator.ts#L19-L28)
- [RdcSessionRuntime.ts:135-220](file://src/main/rdc/RdcSessionRuntime.ts#L135-L220)

### 阶段六：native close / disposal
`clearOpenedCaptureForSession` 的职责是：
1. 中止 device preparation。
2. 撤销 preparation confirmation。
3. 序列化为单次关闭。
4. 调用内部 `closeBinding(scope, binding, options)`。
5. 如果是设备操作未完成，拒绝关闭并提示先完成设备安装。
6. 成功后广播 closed replay state。

对于 native 资源：
- local capture：由 runtime 托管 contextId，关闭时释放 capture handle。
- remote android capture：通过 `closeOwnedRemoteCapture` 调用 native 接口关闭 replay。
- daemon/process：由 owned daemon registry 统一管理，`harvestOwnedRdcDaemons` 负责回收失败或未显式关闭的 daemon。
- minidump location：crash recovery 阶段依据 `lifecycleLedger`、process identity 与 quarantine reason 推断是否仍可信；minidump 丢失时不应轻易认定原位置仍可安全还原。

```mermaid
flowchart TD
    A["收到 clearOpenedCaptureForSession"] --> B["中止设备准备"]
    B --> C["序列化关闭"]
    C --> D{"是否还在设备操作中？"}
    D -->|是| E["拒绝关闭：RDC_DEVICE_ACTION_UNCONFIRMED"]
    D -->|否| F["closeBinding -> 释放 native capture / 远端 replay"]
    F --> G["收集 owned daemons"]
    G --> H{"是否还有未释放资源？"}
    H -->|是| I["RDC_CLOSE_FAILED"]
    H -->|否| J["广播 closed replay state"]
```

**图表来源**   
- [RdcSessionService.ts:240-360](file://src/main/rdc/RdcSessionService.ts#L240-L360)

**章节来源**   
- [RdcSessionService.ts:240-360](file://src/main/rdc/RdcSessionService.ts#L240-L360)
- [RdcSessionRuntime.ts:240-320](file://src/main/rdc/RdcSessionRuntime.ts#L240-L320)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

### 阶段七：crash recovery
Crash recovery 的目标是把 session 回放恢复到可审计的位置，而不是简单忽略 crash。

关键流程：
1. 读取 pending baseline 与当前 replay 快照。
2. 若无 pending baseline，但会话处于 faulted 状态，则用同一 input + device 重建。
3. 若有 pending baseline，优先尝试恢复到 signed original position。
4. 对 quarantined context 调用 `admitQuarantinedContext`，根据进程身份、replaySessionId、status、budget 分类决策。
5. 关闭旧的 faulty 回放，reopen input，再次观察 native switch snapshot，比较事件号、contentSha256、deviceId。
6. 写入 `resolved` receipt。

关于特殊字段：
- **unconfirmed_orphan**：如果一个或多个之前的 daemon/worker 进程未确认退出，恢复逻辑拒绝假设它们是安全的。
- **previous-instance diagnosis**：用于区分这次恢复是本轮主进程的合法恢复，还是混入了旧实例的上下文。
- **instance.lock**：会话生命周期和 instance 锁共同阻止“多个主进程同时拥有同一个 session 或 capture context”，避免重复清理或重复 open。

```mermaid
flowchart TD
    S["recoverSessionCapture(scope, authority)"] --> CheckPending{"是否存在 pending baseline？"}
    CheckPending -->|是| RestoreBaseline["恢复 signed original 位置"]
    CheckPending -->|否| FaultCheck{"是否 faulted？"}
    FaultCheck -->|否| NoAction["不需要恢复"]
    FaultCheck -->|是| Rebuild["用相同 input + device 重建"]
    RestoreBaseline --> Classify["admitQuarantinedContext / recovery classification"]
    Rebuild --> Classify
    Classify --> Closed{"旧上下文已正确关闭？"}
    Closed -->|否| Fail["RDC_RECOVERY_CLOSE_UNCONFIRMED 或 PROCESS_UNEXPLAINED"]
    Closed -->|是| Reopen["reopenInput"]
    Reopen --> Verify["observe + native switch snapshot 对比"]
    Verify --> WriteReceipt["写入 lifecycle receipt"]
```

**图表来源**   
- [RdcCaptureRecovery.ts:75-250](file://src/main/rdc/RdcCaptureRecovery.ts#L75-L250)
- [RdcCaptureRecovery.ts:335-408](file://src/main/rdc/RdcCaptureRecovery.ts#L335-L408)

**章节来源**   
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [RdcCaptureRecovery.ts:251-408](file://src/main/rdc/RdcCaptureRecovery.ts#L251-L408)

## 依赖关系分析

```mermaid
classDiagram
    class RdcSessionService {
        +openProjectInput()
        +clearOpenedCaptureForSession()
        +switchActiveCapture()
        +applyEventForSession()
        +restoreAgentPosition()
        +currentAgentObservation()
        +observeAgentOperation()
    }

    class RdcSessionRuntime {
        +openProjectInput()
        +closeOrReplaceOpenedCapture()
        +prepareReplayDevice()
        +switchActiveCapture()
    }

    class RdcOperationCoordinator {
        +runRdcOperation()
        +acquireRdcPreparationLock()
        +ownsRdcInteractionLock()
    }

    class RdcCaptureRecovery {
        +recoverSessionCapture()
        +captureRecoveryStatus()
    }

    class CaptureDeviceHandlers {
        +"capture:openProjectInput"()
        :"capture:getOpenedState"()
        :"capture:clearOpenedState"()
    }

    RdcSessionService --> RdcSessionRuntime : "委托 native 操作"
    RdcSessionService --> RdcOperationCoordinator : "串行化与互动锁"
    RdcSessionService --> RdcCaptureRecovery : "与恢复协作"
    CaptureDeviceHandlers --> RdcSessionService : "IPC 入口"
```

**图表来源**   
- [RdcSessionService.ts:1-336](file://src/main/rdc/RdcSessionService.ts#L1-L336)
- [RdcSessionRuntime.ts:120-260](file://src/main/rdc/RdcSessionRuntime.ts#L120-L260)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)

**章节来源**   
- [RdcSessionService.ts:1-336](file://src/main/rdc/RdcSessionService.ts#L1-L336)
- [RdcSessionRuntime.ts:120-260](file://src/main/rdc/RdcSessionRuntime.ts#L120-L260)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [RdcCaptureRecovery.ts:1-110](file://src/main/rdc/RdcCaptureRecovery.ts#L1-L110)
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)

## 性能与并发约束

### 并发模型总结
1. **会话 serial 化**：`RdcSessionService.openProjectInput`、`clearOpenedCaptureForSession` 等方法都使用 `serial(scope, ...)` 保证同 scope 内的操作串行。
2. **context 级串行化**：`runRdcOperation(contextId)` 保证同一个 native context 上的 observe、apply、restore 不会并行执行。
3. **设备独占**：replayDevice service 会为 Android 设备记录 owner session；其他 session 不能复用该设备 ID。
4. **交互锁**：agent turn 可以通过 interaction lock 阻止 UI 在不安全的时机抢占会话。

### 为什么不能同时多个 capture 操作
- `.rdc capture` 对应一个 native context，打开文件、打开 replay、读取事件、定位帧、绘制图像都可能共享原生句柄。
- 若并行执行，可能导致 frame image 乱序、observation 覆盖错误、replay 位置不一致。
- 所以 `RdcOperationCoordinator.runRdcOperation` 按 contextId 排成队列，并把失败 Promise 吞掉后再执行下一个，避免队列永久卡住。

### 为什么 turn/tool execution 被冻结后不能随意重启 replay
- Agent run 的 turn 在执行过程中可能持有会话的 observation lease、plan review 或 tool call result。
- `restoreAgentPosition` 要求 `ownsRdcInteractionLock(sessionId, turnId)`，并且 lease 必须由同 session、同 runtime context 持有。
- 若 freeze 后被随意重启 replay，就会破坏 agent 调用的幂等性和调查结果的可复现性。

### 性能影响
- 正常 observe 是热路径，但受队列限制，高频率 UI 拖动仍需合并/跳过过期请求。
- 设备检查/安装会在设备 watch 变化时取消旧 preparation，减少无用安装。
- crash recovery 属于冷路径，可能涉及 multiple native probes、catalog load、reopen、observe。

**章节来源**   
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [RdcSessionService.ts:120-280](file://src/main/rdc/RdcSessionService.ts#L120-L280)
- [RdcSessionService.ts:300-569](file://src/main/rdc/RdcSessionService.ts#L300-L569)

## 故障诊断指南

| 症状 | 可能原因 | 建议处理 |
| --- | --- | --- |
| capture 已崩溃，但 UI 仍显示旧 context | native 进程突然退出，lease/quarantine 仍未收敛 | 使用 crash recovery；不要直接重复 open capture。 |
| replay 进程挂起 | 上次 close 未确认、daemon 仍存活 | 检查 ownedRdcDaemonRegistry、lifecycle receipts、进程探测；避免强行重启。 |
| lifecycle shutdown timeout | 多段异步清理 + native close 时间较长 | 优先确认错误码是否为 `RDC_RECOVERY_CLOSE_UNCONFIRMED` 或 `RDC_RECOVERY_OLD_PROCESS_UNCONFIRMED`。 |
| unconfirmed_orphan | 有未知或不受信任的 daemon/worker 仍存在 | 禁止绕过 quarantine check；应恢复或等待进程真实退出。 |
| previous-instance diagnosis 不一致 | 主进程重启后旧上下文被另一个 instance 持有 | 先释放旧 context，再执行 new instance 的 recover。 |
| instance.lock 阻塞 | 多 main 进程/测试实例竞争 | 确保每个实例只维护一份 lifecycle ledger 和 instance lock。 |
| minidump 丢失 | 崩溃后缓存路径失效或被系统清理 | 不要用缺失 dump 反推原位置可信；应视为可疑，强制重建。 |
| capture 已被批准字节改变 | external reference 被替换或磁盘内容变更 | 重新签署 approved plan，或在 UI 报错后重新打开。 |
| Android 设备 offline/unauthorized | adb 设备断开、授权消失 | 重试设备 prepare；如仍在安装阶段，应先 cancel preparation。 |

**章节来源**   
- [RdcCaptureRecovery.ts:75-250](file://src/main/rdc/RdcCaptureRecovery.ts#L75-L250)
- [RdcCaptureRecovery.ts:335-408](file://src/main/rdc/RdcCaptureRecovery.ts#L335-L408)
- [RdcSessionService.ts:120-360](file://src/main/rdc/RdcSessionService.ts#L120-L360)

## 端到端示例：RDC 工具调查流程

### 示例步骤
1. **settings 配置 RDC-Tool**  
   - 设置 `user.tooling.rdcCli`。
   - 加载 tool catalog，确保 RDC 相关 tool 存在。

2. **validate catalog**  
   - 通过 `rdcCliInvokerService.loadCatalog` 校验 RDC tool 签名、定义指纹。
   - 失败时不允许继续调查计划。

3. **add project（含 .rdc 列表）**  
   - 添加目标 project。
   - 注册一个或多个 `.rdc` 作为 input。
   - external reference 需验证内容哈希。

4. **open capture**  
   - IPC `capture:openProjectInput` 被调用。
   - IPC handler 校验 schema、authorise、log。
   - `RdcSessionService.openProjectInput` 校验 sessionId、deviceId、inputHash。
   - `RdcSessionRuntime.openProjectInput` 选择 local/remote，open_file、open_replay。
   - 回放事件流启动，publish ready。

5. **进入 debugger/analyzer/optimizer**  
   - Agent turn 获取会话投影、trace projection 与 right rail capture panel。
   - 使用 `applyEventForSession`、`restoreAgentPosition`、`refreshFrameForSession` 定位帧。
   - `observeAgentOperation` 将 replay 结果保存到 investigation artifacts。

6. **结束 session**  
   - 调用 `clearOpenedCaptureForSession`。
   - 清理 capture handle、远端 replay、owned daemon。
   - 如果设备 prepare 未完成，先提示完成 device action 再关闭。

7. **清理资源**  
   - 广播 null context 与 null opened capture。
   - 更新 playback history；如果回放失败，保存 failure 摘要。
   - 如遇崩溃，crash recovery 接管下一步。

```mermaid
sequenceDiagram
    participant Settings as "Settings"
    participant Catalog as "Tool Catalog"
    participant Project as "Project Store"
    participant UI as "UI / Agent"
    participant IPC as "IPC Handler"
    participant Service as "RdcSessionService"
    participant Runtime as "RdcSessionRuntime"

    Settings->>Catalog: 加载 rdcCli / tools
    Catalog-->>UI: validate catalog 成功
    UI->>Project: add project with .rdc list
    UI->>IPC: capture:openProjectInput
    IPC->>Service: openProjectInput
    Service->>Runtime: open file + open replay
    Runtime-->>Service: opened capture
    Service-->>IPC: broadcast ready
    UI->>Service: apply/restore/observe frames
    Service->>Project: append investigation artifacts
    UI->>Service: clearOpenedCaptureForSession
    Service->>Runtime: teardown + release
```

**图表来源**   
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)
- [RdcSessionService.ts:120-360](file://src/main/rdc/RdcSessionService.ts#L120-L360)
- [RdcSessionRuntime.ts:135-270](file://src/main/rdc/RdcSessionRuntime.ts#L135-L270)

### 与 IPC handler、session projection、investigation artifacts 的交互点

| 组件 | 交互点 | 行为 |
| --- | --- | --- |
| IPC handler | `capture:openProjectInput` / `capture:getOpenedState` / `capture:clearOpenedState` | 接收渲染进程请求，校验权限后调用服务层。 |
| session projection | Active Session、session record revision、conversation stream | 保持 agent turn 和 capture 归属隔离，不同 session 的 trace 和历史不会互相覆盖。 |
| investigation artifacts | replay history / live preview store | 每次 agent observe 或 apply event，会把 eventId、operationId、toolCallId、modificationState、image 等落盘。 |
| right rail / capture panel | `capture:statusChanged` / `capture:replayChanged` | 反映 capture 是否 selected、applying、ready 或 error。 |

**章节来源**   
- [captureDeviceHandlers.ts:193-369](file://src/main/ipc/captureDeviceHandlers.ts#L193-L369)
- [session-projection.md:1-129](file://docs/contracts/session-projection.md#L1-L129)
- [RdcSessionService.ts:420-569](file://src/main/rdc/RdcSessionService.ts#L420-L569)

## 结论
- `RdcSessionService` 是本生命周期的主编排者，但其真正 native 资源控制权在 `RdcSessionRuntime` 中。
- `.rdc` 的“start replay”发生在 `openProjectInput` 的 native `open_replay` 阶段；pause/resume 更多表现为 observe 协议的帧跳转与 final output 状态切换。
- 并发安全性由会话 serial 化和 context queue 共同保障；任何修改渲染状态的 native 调用都必须经过 `runRdcOperation`。
- 崩溃恢复不是简单重试，而是基于 pending baseline、quarantine classification、进程身份与 lifecycle receipt 的可审计恢复。
- 当 capture 崩溃、replay 挂起、shutdown timeout 或 minidump 丢失时，首选恢复路径是调用 crash recovery；只有在确定旧资源已释放后才允许重建。