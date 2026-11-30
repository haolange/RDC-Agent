# 设备、Replay 与 ADB 支持

<cite>
**本文引用的文件**   
- [ReplayDeviceService.ts](file://src/main/rdc/captures/ReplayDeviceService.ts)
- [replayDeviceParse.ts](file://src/main/rdc/captures/replayDeviceParse.ts)
- [device.ts](file://src/shared/types/device.ts)
- [captureReplay.ts](file://src/shared/types/captureReplay.ts)
- [captureDeviceHandlers.ts](file://src/main/ipc/captureDeviceHandlers.ts)
- [RdcDevicePreparation.ts](file://src/main/rdc/RdcDevicePreparation.ts)
- [RdcSessionRuntime.ts](file://src/main/rdc/RdcSessionRuntime.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构映射](#项目结构映射)
3. [核心概念：设备、回放上下文与捕获目标](#核心概念设备回放上下文与捕获目标)
4. [ADB 在 RDC 回放中的角色边界](#adb-在-rdc-回放中的角色边界)
5. [Android 回放真实依赖链](#android-回放真实依赖链)
6. [设备状态迁移模型](#设备状态迁移模型)
7. [设备发现与探测机制](#设备发现与探测机制)
8. [设备准备与能力检测](#设备准备与能力检测)
9. [IPC 与事件广播](#ipc-与事件广播)
10. [实战排查：连接 Android 设备后无法显示 capture](#实战排查连接-android-设备后无法显示-capture)
11. [调查证据区分：ADB 可用 vs RDC replay 可用](#调查证据区分adb-可用-vs-rdc-replay-可用)
12. [性能与健壮性特征](#性能与健壮性特征)
13. [结论](#结论)

## 引言

RDC-Agent 的设备支持不是“列出所有 USB 设备”，而是按 rdc-tool 的 Android 能力逐层验证：先发现 adb 可枚举设备，再确认设备是否通过 RDC replay 的 Device Preparation 流程准备完成，最后才能打开 capture 并尝试绑定 display backend。

这个分层非常重要：一个设备可以在 adb 中出现，也可以在 ReplayDeviceService 中成为 `online`，但仍然不能回放某个 capture。真正决定能否回放的是：r dc-tool contract、Android driver、RenderDoc server、设备 display 以及 capture target OS。

本专节聚焦以下职责分工：

- `ReplayDeviceService`：设备发现、watch、refresh、diff、广播。
- `replayDeviceParse`：把 adb `list` 行解析为 `ReplayDeviceEntry`。
- `RdcDevicePreparation`：设备准备的会话生命周期、安装恢复、权限确认、错误包装。
- `RdcSessionRuntime`：保存当前 session 绑定的 device，并在打开 capture 时要求 remote replay 已 prepared。
- IPC handler：将 device list / refresh / watch / prepare 暴露给渲染进程。
- 共享类型：`ReplayDeviceEntry`、`ReplayDeviceSnapshot`、`CaptureReplayState`、`SessionDevicePreparation`。

**章节来源**
- [ReplayDeviceService.ts:1-60](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L60)
- [captureDeviceHandlers.ts:318-369](file://src/main/ipc/captureDeviceHandlers.ts#L318-L369)
- [RdcSessionRuntime.ts:127-145](file://src/main/rdc/RdcSessionRuntime.ts#L127-L145)
- [device.ts:1-71](file://src/shared/types/device.ts#L1-L71)
- [captureReplay.ts:1-103](file://src/shared/types/captureReplay.ts#L1-L103)

## 项目结构映射

设备相关逻辑分布在四个层次：

| 层次 | 主要职责 | 关键文件 |
|---|---|---|
| 类型层 | 设备条目、快照、回放状态、设备准备状态 | [device.ts](file://src/shared/types/device.ts), [captureReplay.ts](file://src/shared/types/captureReplay.ts) |
| 发现层 | adb 可执行缓存、adb 设备列表、parse 行、增量 diff | [ReplayDeviceService.ts](file://src/main/rdc/captures/ReplayDeviceService.ts), [replayDeviceParse.ts](file://src/main/rdc/captures/replayDeviceParse.ts) |
| 回放绑定层 | 设备准备、会话绑定、远程连接、is-prepared 判定 | [RdcDevicePreparation.ts](file://src/main/rdc/RdcDevicePreparation.ts), [RdcSessionRuntime.ts](file://src/main/rdc/RdcSessionRuntime.ts) |
| IPC 入口层 | device:list / refresh / watch / prepare | [captureDeviceHandlers.ts](file://src/main/ipc/captureDeviceHandlers.ts) |

```mermaid
graph TB
    Renderer["渲染进程<br/>选择设备、触发 prepare"]
    IpcHandler["捕获与设备 IPC 处理器<br/>captureDeviceHandlers"]
    DeviceList["设备发现服务<br/>ReplayDeviceService"]
    Prep["设备准备与绑定<br/>RdcDevicePreparation"]
    Runtime["会话运行时<br/>RdcSessionRuntime"]
    Adb["adb 命令层<br/>queryAdbDevicesLines"]
    Parse["adb 行解析器<br/>parseAdbDeviceLine"]

    Renderer --> IpcHandler
    IpcHandler --> DeviceList
    IpcHandler --> Prep
    Prep --> Runtime
    DeviceList --> Adb
    DeviceList --> Parse
    Runtime -. "remoteConnection != null" .-> Prep
```

**图表来源**
- [captureDeviceHandlers.ts:318-369](file://src/main/ipc/captureDeviceHandlers.ts#L318-L369)
- [ReplayDeviceService.ts:1-60](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L60)
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)
- [replayDeviceParse.ts:75-105](file://src/main/rdc/captures/replayDeviceParse.ts#L75-L105)
- [RdcSessionRuntime.ts:127-145](file://src/main/rdc/RdcSessionRuntime.ts#L127-L145)
- [RdcDevicePreparation.ts:1-60](file://src/main/rdc/RdcDevicePreparation.ts#L1-L60)

**章节来源**
- [device.ts:23-71](file://src/shared/types/device.ts#L23-L71)
- [captureReplay.ts:6-38](file://src/shared/types/captureReplay.ts#L6-L38)

## 核心概念：设备、回放上下文与捕获目标

### ReplayDeviceEntry：可被发现的设备

`ReplayDeviceEntry` 表示“可能被用于回放的设备条目”，而不是“已经准备好回放该 capture”的设备。它包含：

| 字段 | 含义 |
|---|---|
| `id` | 设备标识；local 固定使用 `local`，Android 使用 `android-` + 规范化后的 serial |
| `label` | 展示名称，优先 model，其次 device，其次 serial |
| `type` | `local` 或 `android` |
| `status` | 当前由发现层计算出的 `offline` / `online` |
| `transport` | `local` 或 `adb_android` |
| `serial` | Android 设备序列号 |
| `adbState` | adb 返回的状态：`device`、`unauthorized`、`offline`、`missing`、`unknown` |
| `lastSeen` | 最近一次看到该设备的毫秒时间戳 |

需要注意：`status: 'online'` 仅表示“本次扫描发现该设备”。它并不证明：

- RenderDoc Android driver 已启动；
- 设备 display 可用；
- 所选 capture 兼容当前 target OS；
- renderdoc-server 已经成功建立到该设备；
- `isPreparedFor` 已经为当前 session 成立。

### SessionDevicePreparation：设备准备进度

`SessionDevicePreparation` 描述某个 session 对指定 target device 的准备过程。它不等同于设备存在：

| 字段 | 含义 |
|---|---|
| `targetDeviceId` | 正在准备的目标设备 |
| `phase` | `idle` / `checking` / `installing` / `starting` / `verifying` / `ready` / `failed` / `cancelled` |
| `issue` | 非空时表示准备失败，可能包含诊断、recovery、版本信息等 |
| `installation` | Android APK 安装结果 |

### CaptureReplayTarget：capture 内部的输出槽位

`CaptureReplayTarget` 是 capture 本身描述的纹理和输出槽，和设备不同。它由 capture 内容生成，不会因 adb 设备连接而自动变化。

```mermaid
classDiagram
    class ReplayDeviceEntry {
        +string id
        +string label
        +string type
        +string status
        +string transport
        +string serial
        +string adbState
        +number lastSeen
    }

    class SessionDevicePreparation {
        +string targetDeviceId
        +string phase
        +ReplayDeviceIssue issue
        +RemoteInstallationReceipt installation
    }

    class CaptureReplayTarget {
        +string textureId
        +number outputSlot
    }

    class CaptureReplayState {
        +string phase
        +string replayDeviceId
        +string contextId
        +boolean isFinalOutput
        +CaptureReplayTarget target
        +string[] targets
        +CapturingDisplayStatus devicePresentation
    }

    ReplayDeviceEntry --> SessionDevicePreparation : "目标设备"
    CaptureReplayState --> CaptureReplayTarget : "输出目标"
    CaptureReplayState --> ReplayDeviceEntry : "可选绑定"
```

**图表来源**
- [device.ts:23-71](file://src/shared/types/device.ts#L23-L71)
- [captureReplay.ts:10-38](file://src/shared/types/captureReplay.ts#L10-L38)

**章节来源**
- [device.ts:23-71](file://src/shared/types/device.ts#L23-L71)
- [captureReplay.ts:10-38](file://src/shared/types/captureReplay.ts#L10-L38)

## ADB 在 RDC 回放中的角色边界

在 Android 场景下，ADB 主要承担底层发现和工具链能力：

1. **设备发现**：通过 `queryAdbDevicesLinesWithServerBootstrap` 获取 adb 设备列表；必要时尝试 `adb start-server`。
2. **设备可见性状态**：将 `adb` 返回的 device/unauthorized/offline 映射为 `ReplayDeviceEntry.status` 和 `adbState`。
3. **工具环境**：从用户配置读取 `rdcCli`，加载 catalog，并让 rdc-tool 知道如何连接到本地 host。
4. **后续链路辅助**：在其他 RDC 功能中可能参与 logcat、屏幕截屏、driver 检查等，但这些能力不直接等价于 replay 成功。

代码实现明确表明：设备发现只解析 adb 行，不做 “renderdoc-server 就绪 + 设备 display 就绪 + capture 兼容” 的完整端到端断言。

**章节来源**
- [ReplayDeviceService.ts:228-267](file://src/main/rdc/captures/ReplayDeviceService.ts#L228-L267)
- [replayDeviceParse.ts:75-105](file://src/main/rdc/captures/replayDeviceParse.ts#L75-L105)

## Android 回放真实依赖链

Android 回放必须满足多层条件。这些条件不能互相推导：

| 层级 | 依赖 | 是否足够回放 |
|---|---|---|
| 1 | adb 可执行且能执行 `list` | ❌ 不足以回放 |
| 2 | 设备出现在 adb 列表中且状态不为明显离线 | ❌ 不足以回放 |
| 3 | RDC device preparation 成功，Android APK 安装并验证 | ❌ 仍不足以说明 display 一定 ready |
| 4 | `RdcSessionRuntime.isPreparedFor` 返回 true | ✅ 打开 capture 的必要条件 |
| 5 | capture format 与 target OS / platform 兼容 | 仍需要 native/display 后端进一步验证 |
| 6 | renderdoc-server 可连接到 Android driver | 不一定由 adb presence 自动保证 |
| 7 | 设备 display backend 可用 | 决定是否呈现 final output |

```mermaid
flowchart TD
    Start["开始：找到 Android 设备"] --> Adb["adb 可执行并可列举设备"]
    Adb --> Seen["设备出现在 adb 列表"]
    Seen --> Prepare{"RDC 设备准备完成？"}
    Prepare -- "否" --> FailPrepare["阶段：checking/installing/starting/verifying -> failed/cancelled"]
    Prepare -- "是" --> Bound{"session 是否已绑定设备？"}
    Bound -- "否" --> BindRequired["需要先 prepare 并进入 ready"]
    Bound -- "是" --> CanOpen["可以打开该 capture"]
    CanOpen --> CapCompat["capture format 是否兼容 target OS / platform？"]
    CapCompat -- "否" --> CapError["capture 回放不可用"]
    CapCompat -- "是" --> Display["display backend 是否可用？"]
    Display -- "否" --> NoOutput["presented/unavailable，但设备已 prepared"]
    Display -- "是" --> Ready["回放可以呈现图像"]
```

**图表来源**
- [ReplayDeviceService.ts:228-267](file://src/main/rdc/captures/ReplayDeviceService.ts#L228-L267)
- [RdcSessionRuntime.ts:127-145](file://src/main/rdc/RdcSessionRuntime.ts#L127-L145)
- [RdcDevicePreparation.ts:188-241](file://src/main/rdc/RdcDevicePreparation.ts#L188-L241)
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)

**章节来源**
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)
- [RdcSessionRuntime.ts:127-145](file://src/main/rdc/RdcSessionRuntime.ts#L127-L145)
- [RdcDevicePreparation.ts:188-241](file://src/main/rdc/RdcDevicePreparation.ts#L188-L241)
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)

## 设备状态迁移模型

这里需要严格区分两个实体：

- **ReplayDeviceEntry**：discovery state（发现态），字段包括 `status`、`adbState`、`lastSeen`。
- **CaptureReplayState.preparation**：session 绑定态，字段包括 `phase`、`issue`、`installation`。

```mermaid
stateDiagram-v2
    [*] --> Found : "adb list 看到设备"
    Found --> Online : "adb state=device"
    Found --> Offline : "adb state=unauthorized/offline/unknown"
    Found --> Missing : "设备不再出现"
    Offline --> DetectedFailed : "discovery 失败"
    DetectedFailed --> Idle : "下次刷新"
    Online --> Scanning : "开始准备"
    Scanning --> Installing : "installing"
    Scanning --> Starting : "starting"
    Scanning --> Verifying : "verifying"
    Checking --> Installed : "checking"
    Installing --> Verifying : "继续验证"
    Starting --> Verifying : "继续验证"
    Verifying --> Ready : "验证通过"
    Verifying --> Failed : "native error / unconfirmed install"
    Checking --> Failed : "缺少工具、contract 不匹配等"
    Installing --> Failed : "apk 安装失败"
    Starting --> Failed : "驱动未启动"
    Verifying --> Failed : "display 不兼容、目标不匹配"
    Ready --> Closed : "取消准备"
    Failed --> Closed : "清理后结束"
    Ready --> Presented : "capture 打开并且 display 可用"
    Ready --> Unavailable : "capture 打开但 display/backend 暂不可见"
    Presentable --> Presented : "成功绑定"
    Presentable --> Unavailable : "后端未就绪"
    Unavailable --> Presented : "设备再次就绪"
```

更严格的代码级事实如下：

| 发现层状态 | 代码含义 | 是否等于 RDC replay 可用 |
|---|---|---|
| `status: offline` | 之前看到的 Android 设备未在本轮检测到，或被设为缺失 | 否 |
| `status: online` | 本轮 adb scan 能看到该设备 | 否 |
| `adbState: missing` | 上一次存在的设备消失 | 否 |
| `phase: idle/checking/installing/starting/verifying` | 设备正在准备或尚未准备 | 否 |
| `phase: ready` | 当前 session 已通过 prepare | 是“打开 capture”的前提之一 |
| `phase: failed/cancelled` | 准备被拒绝、失败或取消 | 否 |

**章节来源**
- [device.ts:9-28](file://src/shared/types/device.ts#L9-L28)
- [device.ts:49-71](file://src/shared/types/device.ts#L49-L71)
- [ReplayDeviceService.ts:240-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L240-L357)
- [RdcDevicePreparation.ts:188-326](file://src/main/rdc/RdcDevicePreparation.ts#L188-L326)

## 设备发现与探测机制

`ReplayDeviceService` 的核心职责不是校验 RDC JSON API，而是：

1. 缓存 adb 可执行路径。
2. 根据用户配置的 rdcCli 加载 catalog。
3. 调用 adb `list`，必要时启动 adb server。
4. 将每行解析为 `ReplayDeviceEntry`。
5. 与现有 Map 做语义比较，避免无差异 broadcast。
6. 广播新 snapshot 和 renderer event。
7. 维护轮询间隔、lease、generation、abort。

### 设备探测流程

```mermaid
sequenceDiagram
    participant Watch as "watch poll / refresh"
    participant Service as "ReplayDeviceService"
    participant Catalog as "rdc-cli catalog"
    participant Adb as "adb executable"
    participant Server as "adb server bootstrap"
    participant Parse as "parseAdbDeviceLine"

    Watch->>Service: runRefresh()
    Service->>Service: setDiscovery({status:'scanning'})
    Service->>Catalog: loadCatalog(rdcCli)
    Service->>Adb: resolveAdbExecutableAsync(cli)
    Adb-->>Service: adb 路径
    Service->>Service: queryAdbDevicesLinesWithServerBootstrap()
    Service->>Server: start-server(必要时)
    Server-->>Service: adb 服务器可达
    Service->>Adb: list devices
    Adb-->>Service: 原始行
    loop 每一行
        Service->>Parse: parseAdbDeviceLine(line)
        Parse-->>Service: ReplayDeviceEntry 或 null
    end
    Service->>Service: replaceDevices(nextDevices)
    Service-->>Watch: discovery.ready 或 failure
```

**图表来源**
- [ReplayDeviceService.ts:200-267](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L267)
- [replayDeviceParse.ts:75-105](file://src/main/rdc/captures/replayDeviceParse.ts#L75-L105)

### 关键实现要点

- `detectAdbDevices` 中，如果 adb 不可用，会把之前 Android 设备状态标记为 `offline` 与 `adbState=unknown`，但保留 local。
- `runAdbCommand` 对 spawn 失败、非零退出码、孤儿进程进行错误包装。
- `replaceDevices` 会对比新旧设备集合；语义无变化时不广播。
- `broadcast` 同时更新内部 revision、notify listener 集合、renderer event hub 和 main window webContents。
- `startWatch` 首次启动时会重置 `adbStartServerState.startServerAttempted`，避免长期阻止重试。
- `refreshDevices` 手动刷新会清空 adb 可执行缓存、有效化 discovery CLI 缓存，允许下一次尝试启动 server。

**章节来源**
- [ReplayDeviceService.ts:70-199](file://src/main/rdc/captures/ReplayDeviceService.ts#L70-L199)
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)
- [replayDeviceParse.ts:25-74](file://src/main/rdc/captures/replayDeviceParse.ts#L25-L74)

## 设备准备与能力检测

`RdcDevicePreparation` 是“选择设备”和“能回放 capture”之间的护栏。它不负责列出所有 adb 设备，而是针对请求中的 `deviceId` 执行会话级准备。

### 会话级准备主流程

```mermaid
flowchart TD
    Enter["收到 prepareDevice"] --> Validate["校验 scope、generation、confirmation token"]
    Validate --> DeviceLookup{"replayDeviceService.getDeviceById(deviceId) 是否存在？"}
    DeviceLookup -- "不存在" --> ErrorNotFound["抛出 RDC_DEVICE_NOT_FOUND"]
    DeviceLookup -- "存在" --> OwnerCheck{"Android 设备是否被其他会话拥有？"}
    OwnerCheck -- "是" --> ErrorInUse["抛出 RDC_DEVICE_IN_USE"]
    OwnerCheck -- "否" --> SameTarget{"同一 target 且已是 ready？"}
    SameTarget -- "是" --> ReturnReady["返回成功并附带 current state"]
    SameTarget -- "否" --> CloseNeeded{"当前已打开 capture 且目标不同或尚未 ready？"}
    CloseNeeded -- "是" --> Confirm["返回需要关闭 confirmationToken"]
    CloseNeeded -- "否" --> Reserve["对 Android 设备设置 session 所有者"]
    Reserve --> RuntimePrepare["binding.runtime.prepareReplayDevice(...)"]
    RuntimePrepare --> StageNotify["通过 onPreparationStage 推送 phase"]
    StageNotify --> InstallNotify{"有安装证据？"}
    InstallNotify -- "是" --> RecordInstall["记录 installation / deviceAction"]
    InstallNotify -- "否" --> Next["继续"]
    RecordInstall --> Next["继续"]
    Next --> Success{"prepare 成功？"}
    Success -- "是" --> SetReady["设置 phase='ready' 并发布 state"]
    Success -- "否" --> WrapError["replayDeviceIssue(error)"]
    WrapError --> Cleanup["closeBinding"]
    Cleanup --> PublishFailed["发布 failed/closed 状态"]
```

**图表来源**
- [RdcDevicePreparation.ts:61-241](file://src/main/rdc/RdcDevicePreparation.ts#L61-L241)
- [RdcSessionRuntime.ts:440-444](file://src/main/rdc/RdcSessionRuntime.ts#L440-L444)

### 重要行为约束

| 行为 | 规则 |
|---|---|
| 设备不存在 | 抛出 `RDC_DEVICE_NOT_FOUND` |
| Android 设备被另一会话占用 | 抛出 `RDC_DEVICE_IN_USE` |
| 当前 capture 已在不同设备上准备 | 先请求 `close_capture` 确认 |
| 确认 token 无效或过期 | 抛出 `RDC_DEVICE_CONFIRMATION_STALE` |
| Native 设备准备失败 | 转换为 `ReplayDeviceIssue` |
| 设备侧 APK 安装未确认 | `deviceAction` 为 `package_install`，recovery 为 `retry` |
| prepare 成功后 | `phase` 转为 `ready`，并包含 `contextId` |
| cancel 时如 capture 打开 | 必须先关闭或抛出 `RDC_CAPTURE_CLOSE_REQUIRED` |

### `RdcSessionRuntime.isPreparedFor`

这个方法决定了一个 session 是否可以以 android 设备打开 capture。核心判断是：

- 当前 session 确实 owned；
- `replayDevice?.id === deviceId`；
- 如果是 android，则要求 `remoteConnection !== null`。

也就是说：**设备被发现 ≠ 设备 prepared；prepared 不等于 display backend 必定就绪。**

**章节来源**
- [RdcDevicePreparation.ts:61-241](file://src/main/rdc/RdcDevicePreparation.ts#L61-L241)
- [RdcDevicePreparation.ts:242-326](file://src/main/rdc/RdcDevicePreparation.ts#L242-L326)
- [RdcSessionRuntime.ts:440-444](file://src/main/rdc/RdcSessionRuntime.ts#L440-L444)

## IPC 与事件广播

IPC 设备通道提供五类操作：

| 通道 | 作用 | 返回值 / 副作用 |
|---|---|---|
| `device:list` | 获取设备快照 | `{revision, devices, discovery}` |
| `device:refresh` | 立即刷新并 reset backoff | await 刷新后返回列表 |
| `device:prepare` | 启动会话设备准备 | `{success, state, error?}` |
| `device:cancelPreparation` | 取消准备 | `{success, state, error?}` |
| `device:watch:start/renew/stop` | 启动/续租/停止 watch | 无直接返回值，但会广播状态变化 |

```mermaid
sequenceDiagram
    participant UI as "UI 控制面"
    participant IPC as "captureDeviceHandlers"
    participant List as "ReplayDeviceService"
    participant Prep as "RdcDevicePreparation"
    participant Runtime as "RdcSessionRuntime"

    UI->>IPC: device:list
    IPC-->>UI: ReplayDeviceSnapshot

    UI->>IPC: device:refresh
    IPC->>List: refreshDevices()
    List-->>IPC: []
    IPC-->>UI: getSnapshot()

    UI->>IPC: device:prepare
    IPC->>Prep: prepareDevice(request)
    Prep->>Runtime: prepareReplayDevice(scope, device, callbacks)
    Runtime-->>Prep: stage progress
    Prep-->>IPC: DevicePreparationResult
    IPC-->>UI: success/state/error

    List-->>IPC: device:statusChanged(event)
    IPC->>UI: capture:replayChanged / context:changed
```

**图表来源**
- [captureDeviceHandlers.ts:318-369](file://src/main/ipc/captureDeviceHandlers.ts#L318-L369)
- [ReplayDeviceService.ts:320-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L320-L357)
- [RdcDevicePreparation.ts:188-241](file://src/main/rdc/RdcDevicePreparation.ts#L188-L241)

**章节来源**
- [captureDeviceHandlers.ts:318-369](file://src/main/ipc/captureDeviceHandlers.ts#L318-L369)
- [ReplayDeviceService.ts:320-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L320-L357)

## 实战排查：连接 Android 设备后无法显示 capture

### 问题场景

用户连接 Android 设备后，在设备列表里能看到设备，但选中后无法显示 capture。常见原因不是单一错误，而是依赖链中的某一环失败。

### 逐步排查

#### 第一步：检查设备是否真的被 adb 发现

- 调用 `device:list`，确认设备出现在 `devices` 中。
- 查看 `type === 'android'`。
- 查看 `adbState`：
  - `device`：通常可用；
  - `unauthorized`：需要在设备上授权 adb 调试；
  - `offline`：adb 认为设备离线；
  - `missing`：上次出现但现在不在 adb 列表；
  - `unknown`：设备发现本身失败，或 adb 状态不可用。

如果 `adState=missing` 或 `offline`，优先处理 adb 连接问题，而不是直接进入 capture 错误分析。

**章节来源**
- [replayDeviceParse.ts:75-105](file://src/main/rdc/captures/replayDeviceParse.ts#L75-L105)
- [ReplayDeviceService.ts:200-267](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L267)

#### 第二步：排除 adb 服务器问题

如果设备始终出现在 `offline` 或每次 refresh 后消失：

- 检查 adb server 是否能启动：`queryAdbDevicesLinesWithServerBootstrap` 会在查询前先尝试 `adb start-server`。
- 查看 `ReplayDeviceService` 抛出的 discovery error。
- 触发 `device:refresh` 以重置 `adbStartServerState.startServerAttempted`，允许下一次重试。

注意：即使 adb server 启动成功，也不代表 RDC replay 可用。

**章节来源**
- [ReplayDeviceService.ts:228-267](file://src/main/rdc/captures/ReplayDeviceService.ts#L228-L267)

#### 第三步：确认设备已 prepare

设备出现在 list 中只是第 1 步。要打开 Android capture，还必须通过 `device:prepare`。

检查 `CaptureReplayState.preparation`：

- `phase !== 'ready'`：还不能可靠地以该设备打开 capture。
- `issue.code`：帮助判断属于 `checking`、`installing`、`starting`、`verifying` 还是 `failed`。
- `issue.diagnostic`：可能包含 adb stderr、命令返回码、stdout/stderr 细节。
- `issue.recovery === 'configure_tools'`：通常需要修复 r dc-tool 或 device-side agent；
- `issue.recovery === 'retry'`：可能只需重试或由代理恢复。
- `deviceAction.kind === 'package_install'`：设备侧 APK 安装未确认，需用户在设备上确认。

**章节来源**
- [device.ts:9-28](file://src/shared/types/device.ts#L9-L28)
- [ReplayDeviceIssue.ts:1-78](file://src/main/rdc/captures/ReplayDeviceIssue.ts#L1-L78)
- [RdcDevicePreparation.ts:200-326](file://src/main/rdc/RdcDevicePreparation.ts#L200-L326)

#### 第四步：确认 session 绑定与 prepared 状态

如果 prepare 返回了 `phase==='ready'`，但仍无法打开 capture，需要确认：

- 当前 session 的 `replayDeviceId` 是否等于选择的 device；
- `RdcSessionRuntime.isPreparedFor(scope, deviceId)` 是否为真；
- android 情况下 `remoteConnection` 是否非 null。

若 `RDC_DEVICE_NOT_PREPARED` 被触发，说明 UI 或上层试图在未 prepared 的 Android 设备上打开 capture。

**章节来源**
- [RdcSessionRuntime.ts:127-145](file://src/main/rdc/RdcSessionRuntime.ts#L127-L145)
- [RdcSessionRuntime.ts:440-444](file://src/main/rdc/RdcSessionRuntime.ts#L440-L444)

#### 第五步：区分 capture 兼容性、driver 与 display backend

Android 设备 may 已进入 `ready`，但最终图像仍然不可见。此时应检查：

- capture 的 target OS 是否与设备匹配；
- capture format 是否被 RDC replay 支持；
- RenderDoc Android driver 是否运行；
- renderdoc-server 是否能够建立连接；
- display backend 是否正常输出。

`CaptureReplayState.devicePresentation` 表达的是“设备展示状态”，常见语义包括：

| 值 | 含义 |
|---|---|
| `not_applicable` | 当前不适用设备展示 |
| `unsupported` | 设备 capability 不支持所需 display / target |
| `unavailable` | 设备存在但 display/backend 不可用 |
| `presented` | 成功绑定并呈现 |

**章节来源**
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)

#### 第六步：修正顺序建议

| 现象 | 推荐动作 |
|---|---|
| `adbState=unauthorized` | 在设备上授予 adb 调试许可 |
| adb `list` 为空 | 检查 USB、adb install、usb driver、端口冲突 |
| `discover error` 存在 | 查看 `replayDeviceService` 日志中 discovery error |
| `phase=failed` 且 diagnostic 含 stderr | 复制 diagnostic，定位 adb / apk / driver 报错 |
| `deviceAction.package_install` | 在 Android 设备上确认包安装 |
| `RDC_DEVICE_IN_USE` | 切换到正确 session 或等待另一个 session 释放设备 |
| `RDC_DEVICE_NOT_PREPARED` | 重新 prepare 目标 Android 设备 |
| presentation=`unsupported`/`unavailable` | 检查 target OS、platform、RenderDoc Android driver、display backend |

**章节来源**
- [replayDeviceParse.ts:75-105](file://src/main/rdc/captures/replayDeviceParse.ts#L75-L105)
- [RdcDevicePreparation.ts:200-326](file://src/main/rdc/RdcDevicePreparation.ts#L200-L326)
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)

## 调查证据区分：ADB 可用 vs RDC replay 可用

在 investigation evidence 中，不要把“adb 设备在线”直接表述为“RDC replay 可用”。二者可分别记录：

### ADB 可用的证据

- `device:list` 返回中有 `type:'android'` 的设备；
- `status: 'online'`；
- `adbState: 'device'`；
- discovery 状态为 `ready` 或至少非 `failed`；
- 若刷新后稳定出现，说明 adb server 与设备连接相对稳定。

### RDC replay 可用的证据

- `CaptureReplayState.preparation.phase === 'ready'`；
- `preparation.issue` 为 null；
- Android 场景中 session 已绑定且 `remoteConnection !== null`；
- `isPreparedFor(scope, deviceId) === true`；
- `devicePresentation` 为 `presented`，或至少为 `unavailable` 而非 `unsupported`。

### 典型误判及纠正

| 表面信息 | 常见误判 | 正确解释 |
|---|---|---|
| adb 列出了设备 | “RDC 已可用” | 只证明 adb 可枚举 |
| device:list 返回 `online` | “capture 可回放” | 仅证明发现成功 |
| prepare 返回 `failed` | “设备硬件故障” | 也可能是 APK、driver、agent contract、permission、target OS 不匹配 |
| `devicePresentation: unavailable` | “设备没连接” | 可能是 display backend 不可用，不代表 adb 断开 |
| `devicePresentation: unsupported` | “adb 没权限” | 通常是 capability / backend / format 不支持 |
| `deviceAction.package_install` | “重连 adb” | 应先确认设备侧安装包安装 |
| refresh 后设备变 offline | “USB 拔线” | 也可能只是 adb state 变成 unauthorized/offline |

```mermaid
flowchart TD
    Evidence["调查证据"] --> HasAdb["adb 可执行并能列举设备"]
    HasAdb --> HasFound["ReplayDeviceService 返回 online"]
    HasFound --> HasPrepared{"session preparation 为 ready？"}
    HasPrepared -- "否" --> OnlyAdbAvailable["只能写：ADB 可用于设备发现"]
    HasPrepared -- "是" --> HasBackend{"display/backend 可用？"}
    HasBackend -- "是" --> FullReplayAvailable["可写：ADB 与 RDC replay 均可用"]
    HasBackend -- "否" --> PartiallyAvailable["只能写：设备发现与设备准备可用，但 display/backend 不可用"]
```

**图表来源**
- [device.ts:49-71](file://src/shared/types/device.ts#L49-L71)
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)

**章节来源**
- [device.ts:49-71](file://src/shared/types/device.ts#L49-L71)
- [captureReplay.ts:16-38](file://src/shared/types/captureReplay.ts#L16-L38)
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)

## 性能与健壮性特征

ReplayDeviceService 在 Android 设备发现上的设计考虑如下：

| 特征 | 设计目的 |
|---|---|
| `WATCH_POLL_MS=2500` | watch 最小轮询周期，避免频繁 adb 调用 |
| `WATCH_LEASE_TTL_MS=10_000` | watch lease 到期后停止，减少长时间后台守护 |
| `pollIntervalMs` 与 backoff | 成功/失败后用 `nextPollIntervalMs` 动态调整 |
| `generation` 计数器 | 防止过时 refresh 覆盖最新结果 |
| `AbortController` | 支持 refresh 被新调用中断 |
| `validDiscoveryCli` 缓存 | 避免同一个 cli 配置重复加载 catalog |
| `adbExecutable.invalidate()` | 手动 refresh 时重建 adb 可执行缓存 |
| `devicesSemanticallyEqual` | 设备集合语义不变时不广播 |
| 多出口 `signal.throwIfAborted()` | 确保设备扫描、adb spawn、process join 都响应 abort |
| supervised adb 进程 | 限制 stdout/stderr、超时、孤儿进程状态 |

值得关注的优化点：

1. 当前 `detectAdbDevices` 只做 adb layer 发现；真正的 renderdoc-server / display backend / capture compatibility 检查发生在之后的 RDC native 层或上层逻辑中。
2. 如果希望对外暴露“r dc-tool replay 可用”的信号，应结合 `CaptureReplayState.preparation` 与 `devicePresentation.status`，而不是只看 `ReplayDeviceEntry.status`。
3. 设备列表 diff 已经做了语义去抖，但 `broadcast` 仍遍历 listener，因此大量订阅者时应关注监听成本。

**章节来源**
- [ReplayDeviceService.ts:1-10](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L10)
- [ReplayDeviceService.ts:70-199](file://src/main/rdc/captures/ReplayDeviceService.ts#L70-L199)
- [ReplayDeviceService.ts:200-357](file://src/main/rdc/captures/ReplayDeviceService.ts#L200-L357)

## 结论

在 RDC-Agent 中，“设备”有三个容易混淆的层面：

1. **adb 设备**：USB 或网络 adb 看到的 Android 设备，对应 `ReplayDeviceEntry`。
2. **prepared 设备**：通过 `RdcDevicePreparation` 成功准备，对应 `SessionDevicePreparation.phase==='ready'`。
3. **replay usable 设备**：prepared、session 绑定、capture 格式兼容、display backend 可用，最终体现为 `CaptureReplayState.devicePresentation.presented`。

因此，调试 Android capture 回放问题时，应当遵循这个顺序：

- 先看 adb 是否列出设备；
- 再看 ReplayDeviceService 是否返回 `online` 且 discovery 非 `failed`；
- 再看 prepare 是否达到 `ready`；
- 再看 session runtime 是否 prepared；
- 最后才分析 capture target OS、platform、RenderDoc Android driver、renderdoc-server 和 display backend。

这样区分能够显著减少“adb 没问题为什么不能回放 capture”“设备 visible 为什么 unavailable”之类的误判，并让 investigation evidence 精确表达当前依赖链中到底哪一层失效。