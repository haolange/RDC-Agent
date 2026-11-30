# RDC RenderDoc 运行时

<cite>

**本文引用的文件**   
- [docs/architecture/rdc-runtime.md](file://docs/architecture/rdc-runtime.md)
- [RdcSessionService.ts](file://src/main/rdc/RdcSessionService.ts)
- [RdcCliInvokerService.ts](file://src/main/rdc/RdcCliInvokerService.ts)
- [rdcLayout.ts](file://src/main/platform/rdcLayout.ts)
- [ReplayDeviceService.ts](file://src/main/rdc/captures/ReplayDeviceService.ts)
- [RdcOperationCoordinator.ts](file://src/main/rdc/RdcOperationCoordinator.ts)
- [withRdcHostRuntimeEnv.ts](file://src/main/rdc/withRdcHostRuntimeEnv.ts)
- [RdcOperationCatalog.ts](file://src/main/rdc/RdcOperationCatalog.ts)
- [session-projection.md](file://docs/contracts/session-projection.md)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [关键边界与角色划分](#关键边界与角色划分)
4. [架构总览](#架构总览)
5. [核心组件详细分析](#核心组件详细分析)
6. [依赖关系分析](#依赖关系分析)
7. [典型端到端流程](#典型端到端流程)
8. [性能与并发特征](#性能与并发特征)
9. [故障排查指南](#故障排查指南)
10. [结论](#结论)

## 引言

本专项文档围绕 RDC-Agent 中的 RenderDoc / RDC-Tool 运行时，说明以下事实：RDC-Agent **不渲染 3D 图像**，而是管理 capture 和 replay 上下文；它通过外部 RDC-Tool CLI 打开 project、capture、设备环境、事件索引与资源查询接口，并把诊断信息写入 session artifact。因此，“本地 PNG 成功不等于 Android 设备已呈现”，“connect 不等于 replay 成功”。

文档基于实现契约整理：

- `RdcSessionService` 管理 per-session 的 open project、open capture、pause/resume、native close/disposal 及 crash recovery 生命周期。
- `RdcCliInvokerService` 负责以 catalog + fingerprint 保护的 RDC-Tool CLI 调用。
- `ReplayDeviceService` 检测本地和 ADB Android 设备状态，驱动连接前的安装准备。
- `RdcOperationCoordinator` 对同一 native context 的 UI 与 Agent 操作进行队列化并发控制。
- Host platform layout（Windows/Linux）决定 RDC-Tool 的安装根、bundled Python、RenderDoc 原生库与 CLI entry 路径。

## 项目结构

本节聚焦与 RDC 运行时直接相关的代码组织，尤其是主进程中与 RDC 有关的 service、platform layout 和 Android replay 探测模块。

```mermaid
graph TB
    Client["上层使用者<br/>会话代理/用户界面"] --> Session["RdcSessionService<br/>Capture 生命周期与服务端观察"]
    Client --> Coordinator["RdcOperationCoordinator<br/>按 native context 串行执行"]
    Client --> Device["ReplayDeviceService<br/>Local / ADB 设备发现"]
    Client --> Invoker["RdcCliInvokerService<br/>受保护的 RDC-Tool CLI 调用"]
    Session --> RuntimeEnv["withRdcHostRuntimeEnv<br/>宿主运行时环境变量"]
    Invoker --> Catalog["RdcOperationCatalog<br/>工具枚举、指纹与能力契约"]
    Invoker --> Layout["rdcLayout<br/>Windows/Linux 布局与默认安装根"]
    Invoker --> External["外部进程 RDC-Tool"]
    Session --> ContextRegistry["ReplayContext 租约/身份注册"]
    Session --> ReplayObs["ReplayObservation<br/>事件流/预览/目标"]
```

**图示来源**   
- [RdcSessionService.ts:1-200](file://src/main/rdc/RdcSessionService.ts#L1-L200)
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

**章节来源**   
- [docs/architecture/rdc-runtime.md:1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [RdcSessionService.ts:1-570](file://src/main/rdc/RdcSessionService.ts#L1-L570)
- [RdcCliInvokerService.ts:1-505](file://src/main/rdc/RdcCliInvokerService.ts#L1-L505)
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)

## 关键边界与角色划分

### 重要语义边界

| 概念 | 正确含义 | 常见误解 |
|---|---|---|
| connect | 表示 Android ADB 存在并处于可连接或验证阶段 | 不代表 Capture 已打开或 GPU 已呈现 |
| image/png 成功 | RDC JSON API 可能生成了一帧截图 | 不代表真实 Android 设备已经显示该帧 |
| openProjectInput | 打开 project/capture，建立 replay session 与事件观察 | 不等于永久占用设备，也不代表后续 shader/texture 查询全部成功 |
| replay ready | 当前回放位置有效且已发布观察结果 | 不代表未来一次 observe 不会失败 |
| daemon start | RDC-Tool 守护进程可用 | 不代表特定 capture 能解析、Android 设备可展示或磁盘容量足够 |
| catalog/fingerprint 匹配 | 当前 CLI 提供的 tools 定义与构建绑定的 canonical 定义一致 | 不是普通 `version --json` 成功 |
| lifecycle closed | 正常关闭了 session、context、daemon owner 等资源 | crash/minidump/worker_stuck 不能自动视为正常关闭 |

这些边界在 RDC-Tool 文档中已有明确声明，包括安装验证、catalog fingerprint、版本契约、无进展超时、JSON 非有限值表达、process identity 连续性与 quarantine 语义。

**章节来源**   
- [docs/architecture/rdc-runtime.md:1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [RdcSessionService.ts:120-260](file://src/main/rdc/RdcSessionService.ts#L120-L260)

### 组件职责矩阵

| 组件 | 主要职责 | 不负责 |
|---|---|---|
| `RdcSessionService` | open project、open capture、pause/resume、close、agent position restore、observe/replay observation | 不自行启动 adb server；不扫描文件系统寻找 RDC-Tool |
| `RdcCliInvokerService` | 参数校验、版本+catalog 加载、canonical JSON 校验、受保护 executeCLI、host runtime env | 不调用 GPU driver 或直接调用 RenderDoc SDK |
| `ReplayDeviceService` | 列出本地/local 设备与 ADB 设备、watch poll、adb start-server（限次）、离线/未授权处理 | 不一定证明应用已绘制 GPU 帧 |
| `RdcOperationCoordinator` | 同一 context 下 RDC 操作入队与 interaction lock | 不序列化跨 context 或不同 session 的生命周期清理 |
| `rdcLayout` | Windows/Linux 平台 RDC-Tool 安装布局、bundled Python、native library、默认根路径 | 不包含 RDC-Tool 源码逻辑 |

**章节来源**   
- [RdcSessionService.ts:1-260](file://src/main/rdc/RdcSessionService.ts#L1-L260)
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)
- [ReplayDeviceService.ts:1-200](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L200)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)

## 架构总览

下图展示从设置配置到 inspector event/resource/shader/pipeline 的证据形成过程。注意所有真正读取 replay 数据的路径都经过 `RdcCliInvokerService.executeCLI` 的 RDC-Tool 进程通道。

```mermaid
flowchart TD
    Settings["Settings: rdcCli.command/argsPrefix/env<br/>noProgressTimeoutMs"] --> InstallCheck["安装可用性检查<br/>Python + CLI 绑定同包"]
    InstallCheck --> ValidateCatalog["validate catalog<br/>version + tools list + fingerprint"]
    ValidateCatalog --> AddProject["添加 Project<br/>External Reference / .rdc 文件"]
    AddProject --> OpenCapture["RdcSessionService.openProjectInput<br/>打开 capture 与 replay"]
    OpenCapture --> Events["事件/资源/着色器/管线查询<br/>RDC JSON API"]
    Events --> Evidence["Session Artifact<br/>operation summary / failure / preview"]
    OpenCapture --> ImageFlow["本地 png 生成"]
    ImageFlow --> Observation["Replay Observation<br/>appliedEventId + modificationState"]
    Observation --> Evidence
```

**图示来源**   
- [RdcCliInvokerService.ts:100-240](file://src/main/rdc/RdcCliInvokerService.ts#L100-L240)
- [RdcSessionService.ts:90-260](file://src/main/rdc/RdcSessionService.ts#L90-L260)

**章节来源**   
- [docs/architecture/rdc-runtime.md:250-462](file://docs/architecture/rdc-runtime.md#L250-L462)

## 核心组件详细分析

### RdcSessionService：Capture 生命周期服务

`RdcSessionService` 是 per-session 的主入口，承担以下责任：

1. **open project → open capture**  
   - 校验 sessionId 与 scope。  
   - 检查输入是否被移除、device 复用、prepared device 一致性。  
   - 使用 hash 或 external reference 验证 `.rdc` 内容摘要。  
   - 调用底层 runtime `openProjectInput`，并通过 RDC JSON API 读取 replay events，再启动 observe 获取 live preview 和 target 状态。

2. **clearOpenedCaptureForSession**  
   - 暂停 preparation、撤销 preparation confirmation、串行关闭。  
   - 如果仍存在未确认的设备动作，返回 `RDC_DEVICE_ACTION_UNCONFIRMED`。

3. **observe/restore/apply**  
   - `applyEventForSession`、`refreshFrameForSession`、`restoreAgentPosition` 统一通过内部 `observe` 路由。  
   - agent restore 强制核验 owning turn、lease ownership、context ID、replay session ID 以及保存的 target 是否一致。  
   - agent operation 完成后把 summary、image、failure 等写入 replay history 作为 evidence。

4. **Android 设备生命周期联动**  
   - 监听 `ReplayDeviceService` snapshot：当所选 ADB 设备变为 unauthorized/offline 时，中止 preparation，并在保留 reservation 的前提下尝试安全关闭。  
   - discovery 失败不能作为现有连接消失的证据，必须按已确认错误分支处理。

下面给出生命周期与 prepare/close 的主序列图。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Service as "RdcSessionService"
    participant Device as "ReplayDeviceService"
    participant Runtime as "底层 replay runtime"
    participant JsonApi as "RDC JSON API"
    participant History as "Session Artifact"

    Caller->>Service: openProjectInput(project, capture, device)
    Service->>Service: 校验 scope / input hash / device prepared
    Service->>Runtime: openProjectInput()
    Runtime-->>Service: contextId + runtimeContext
    Service->>JsonApi: rd.session.get_replay_events()
    JsonApi-->>Service: event list
    Service->>JsonApi: rd.session.observe(final_output)
    JsonApi-->>Service: preview image / targets / observation
    Service-->>Caller: ready + appliedEventId

    Caller->>Service: applyEventForSession(eventId, target)
    Service->>Service: observe(...) + publish applied state
    Service->>History: 写入证据/预览/失败信息

    Note over Device,Service: 设备离线或未授权时会触发取消 preparation<br/>并在需要时关闭 binding
```

**图示来源**   
- [RdcSessionService.ts:95-260](file://src/main/rdc/RdcSessionService.ts#L95-L260)
- [RdcSessionService.ts:340-570](file://src/main/rdc/RdcSessionService.ts#L340-L570)

#### 复杂判断流程图：捕获字节校验与重新打开

```mermaid
flowchart TD
    Start(["openProjectInput"]) --> ReadInput["读取或验证 external reference<br/>计算 sha256"]
    ReadInput --> HashSet{"期望哈希是否传入?"}
    HashSet -->|是| CompareHash{"sha256 是否与计划一致?"}
    HashSet -->|否| MarkPhase["phase=connecting/opening/loading_image"]
    CompareHash -->|否| RejectHash["抛出审批捕获已被替换"]
    CompareHash -->|是| MarkPhase
    MarkPhase --> OpenCapture["调用底层 runtime 打开 capture"]
    OpenCapture --> Rehash["再次读取文件/external reference"]
    Rehash --> Changed{"源文件是否变化?"}
    Changed -->|是| CloseFailed["清理绑定并报告 CAPTURE_CHANGED_DURING_OPEN"]
    Changed -->|否| StartObserve["读取 replay events<br/>启动 observe"]
    StartObserve --> Ready["phase=ready + appliedEventId"]
```

**图示来源**   
- [RdcSessionService.ts:95-200](file://src/main/rdc/RdcSessionService.ts#L95-L200)

**章节来源**   
- [RdcSessionService.ts:1-260](file://src/main/rdc/RdcSessionService.ts#L1-L260)
- [RdcSessionService.ts:200-570](file://src/main/rdc/RdcSessionService.ts#L200-L570)

### RdcCliInvokerService：受保护的 RDC-Tool 调用入口

该服务是所有 RDC 操作的 CLI 边界，核心点如下：

| 阶段 | 行为 |
|---|---|
| 可用性检查 | enabled/command/workingDirectory/argsPrefix 合法，CLI 与 Python 必须位于同一安装目录 |
| 版本校验 | 要求 `version --json` schema 为 `3.0.0` |
| catalog 加载 | 读取 `tools list --full --json`，校验 envelope schema、fingerprint、tool_count 与 application operations |
| catalog identity | 对比 `resources/agent-runtime/rdc-tool-catalog-identity.json`，不一致则升级为 `RDC_UPGRADE_REQUIRED` 或 `RDC_CATALOG_MISMATCH` |
| 执行入口 | `executeCLI('call')` 是唯一调用路径，追加 `--no-progress-ms`、request-id、progress-stream，并由 RDC-Tool 看门狗按预算终止卡住 worker |

```mermaid
classDiagram
    class RdcCliInvokerService {
        -Map~string,Promise~ToolCatalog~~ catalogs
        -Map~string,ToolCatalog~~ validatedCatalogs
        -Map~string,string~~ versions
        -setShellInvokationservice shell
        -expectedCatalog packagedRdcCatalogIdentity
        +isAvailable() bool
        +getRuntimeMetadata() ToolRuntimeMetadata
        +loadCatalog(settings, refresh) Promise~ToolCatalog~
        +executeCLI(command, args, options) Promise~unknown~
    }
```

**图示来源**   
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)

**章节来源**   
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)
- [RdcCliInvokerService.ts:200-505](file://src/main/rdc/RdcCliInvokerService.ts#L200-L505)
- [RdcOperationCatalog.ts](file://src/main/rdc/RdcOperationCatalog.ts)

### ReplayDeviceService：Android 设备检测与能力边界

`ReplayDeviceService` 维护一个包含 `local` 的 device map，周期性刷新 ADB 设备，支持 watch lease、延迟 poll、手动 refresh。其能力边界非常明确：

- `listDevices()` 和 `refreshDevices()` 返回的是**可见性/可达性**状态。
- 它可自动尝试一次 `adb start-server`，但刷新后会重置该标记。
- device present/unauthorized/offline 影响的是 `RdcSessionService` 的 preparation 与 binding error 分支，并不等于“设备已能够渲染 capture 的某一帧”。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Scanning : "startWatch/refreshDevices"
    Scanning --> Updated : "成功列出设备/本地设备"
    Scanning --> ErrorDiscovery : "adb/start-server失败"
    Updated --> Updated : "poll 刷新间隔"
    ErrorDiscovery --> Updated : "下次重试"
    Updated --> Stopped : "stopWatch/lease过期"
    ErrorDiscovery --> Stopped
```

**图示来源**   
- [ReplayDeviceService.ts:1-200](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L200)

**章节来源**   
- [ReplayDeviceService.ts:1-200](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L200)

### RdcOperationCoordinator：并发控制

协调器维护三种关键数据结构：

| 类型 | 用途 |
|---|---|
| `queues` | 同一个 native context 的所有 RDC 操作顺序执行，避免多个 observe/apply 同时竞争 replay 状态 |
| `locks` | sessionId 级别的 interaction lock，用于标记 agent turn 是否正在持有会话控制权 |
| `lifecycles` | 计数式 lifecycle counter，用于在准备阶段禁止并行设备初始化 |

`runRdcOperation(contextId, fn)` 是最关键的并发原语：它将操作排入对应 context 的异步队列，前一个 promise settle 后才执行下一个。这保证了 UI slider、inspect resource、patch shader、restore position 等行为在同一 capture context 上按序生效。

```mermaid
flowchart TD
    Request["收到 RDC 请求"] --> CheckQueue["查找 contextId 对应的队列"]
    CheckQueue --> WaitPrev{"之前操作是否仍在运行?"}
    WaitPrev -->|是| Enqueue["排队等待"]
    WaitPrev -->|否| Run["立即执行回调"]
    Enqueue --> Run
    Run --> Success{"是否完成?"}
    Success -->|是| Cleanup["删除队列项"]
    Success -->|否| Cleanup
```

**图示来源**   
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

**章节来源**   
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

### Platform Layout：Windows/Linux RDC-Tool 基线与 Python

`rdcLayout.ts` 描述了 RDC-Tool 安装包布局，重点有三层：

1. **`RDC_HOST_LAYOUTS`** 描述 windows-x64 和 linux-x64 的 runtimeDir、bundled Python、native library、binding module 与路径行为。
2. **`rdcInstallationFiles(root)`** 输出 runtimeDir、python、nativeLibrary、bindingModule、entry（`cli/run_cli.py`）。
3. **`rdcDefaultInstallationRoots(host)`** 仅 Windows 返回 `%LOCALAPPDATA%/Programs/rdc-tool`，Linux 返回空数组。

此外，`withRdcHostRuntimeEnv` 会向 RDC-Tool 子进程注入与 host runtime 相关的环境变量，而不是随意暴露完整 cwd/argv。

```mermaid
flowchart TD
    DetectedHost["当前 host target"] --> GetLayout["选择 RDC_HOST_LAYOUTS"]
    GetLayout --> Validate["windows-x64 或 linux-x64"]
    Validate --> Paths["推导 runtimeDir/python/native/binding/entry"]
    Paths --> DetectRoot["rdcRootFromPython: 由 bundled Python 倒推安装根"]
    DetectRoot --> WindowsOnly["Windows 默认根<br/>%LOCALAPPDATA%/Programs/rdc-tool"]
    LinuxOnly["Linux 默认检测空数组"] --> UserSelect["必须由 Settings 指定命令行/工作目录"]
```

**图示来源**   
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)

**章节来源**   
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [withRdcHostRuntimeEnv.ts](file://src/main/rdc/withRdcHostRuntimeEnv.ts)

## 依赖关系分析

整体依赖自用户配置下沉到外部进程：

```mermaid
graph LR
    Settings["user.tooling.rdcCli"] --> Invoker["RdcCliInvokerService.loadCatalog"]
    Settings --> Session["RdcSessionService.openProjectInput"]
    Invoker --> Shell["shellInvocationService"]
    Invoker --> Layout["rdcLayout.rdcInstallationFiles"]
    Invoker --> Native["外部进程 RDC-Tool"]
    Session --> Invoker
    Session --> Device["ReplayDeviceService"]
    Session --> Coordinator["RdcOperationCoordinator.runRdcOperation"]
    Session --> Registry["runtimeContext / lease / observation"]
```

**图示来源**   
- [RdcSessionService.ts:1-200](file://src/main/rdc/RdcSessionService.ts#L1-L200)
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)

耦合要点：

- `RdcSessionService` 依赖 `ReplayDeviceService`，但设备不可达不等于 capture 生命周期已经失败。
- 所有 replay JSON API 调用最终进入 `RdcCliInvokerService.executeCLI('call')`，不绕过 catalog 校验。
- Coordination 只约束同 context 的操作；不同 context 仍需各自 open/close。
- Platform layout 是路径层抽象，不影响业务状态机，但直接影响 CLI 能否被检测到。

**章节来源**   
- [RdcSessionService.ts:1-260](file://src/main/rdc/RdcSessionService.ts#L1-L260)
- [RdcCliInvokerService.ts:1-200](file://src/main/rdc/RdcCliInvokerService.ts#L1-L200)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

## 典型端到端流程

以下流程覆盖 Settings 配置、validate catalog、add project、open capture、inspector event/resource/shader/pipeline 调用 RDC JSON API，以及形成 evidence。

```mermaid
sequenceDiagram
    participant Settings as "Settings"
    participant Project as "ProjectStore"
    participant Device as "ReplayDeviceService"
    participant Session as "RdcSessionService"
    participant Invoker as "RdcCliInvokerService"
    participant Tool as "RDC-Tool"
    participant Artifacts as "Session Artifact"

    Settings->>Invoker: validate catalog (version + tools list)
    Invoker->>Tool: version/tools list --json
    Tool-->>Invoker: canonical JSON + fingerprint
    Invoker-->>Settings: 已验证 catalog 就绪

    Project->>Project: add project / external_reference .rdc
    Session->>Device: refreshDevices()
    Device-->>Session: local/android devices

    Session->>Session: openProjectInput(...)
    Session->>Tool: rd.session.open_project/capture/events
    Tool-->>Session: contextId + event list + preview image
    Session->>Artifacts: append observation / summary

    Note over Tool: 本地 PNG 成功只表示 JSON API 生成了截图
    Note over Device,Tool: 不代表 Android 真实屏幕已经呈现该帧

    Session->>Tool: rd.session.observe / inspect resource/shader/pipeline
    Tool-->>Session: appliedEventId / target / modificationState
    Session->>Artifacts: 记录 evidence
```

**图示来源**   
- [RdcCliInvokerService.ts:100-240](file://src/main/rdc/RdcCliInvokerService.ts#L100-L240)
- [RdcSessionService.ts:95-260](file://src/main/rdc/RdcSessionService.ts#L95-L260)
- [RdcSessionService.ts:340-570](file://src/main/rdc/RdcSessionService.ts#L340-L570)

这个流程强调两个容易混淆的事实：

1. **PNG 来自 JSON API 的回传或预览存储，不代表 RDC 已成功 attach 到目标进程的 GPU。**
2. **ADB device online 只代表 ADB transport 可用；真正的 display/capture fidelity 取决于 RDC-Tool、RenderDoc native library 和设备驱动链。**

**章节来源**   
- [docs/architecture/rdc-runtime.md:1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [RdcSessionService.ts:120-570](file://src/main/rdc/RdcSessionService.ts#L120-L570)

## 性能与并发特征

### 无进展超时

RDC-Tool 没有固定时长上限，而是按“无进展耐心”运行：

| 场景 | 时间规则 |
|---|---|
| RDC 操作 | 由 `settings.tooling.rdcCli.noProgressTimeoutMs` 冻结为每操作预算；长时间静默判定 worker_stuck |
| control 命令 | 使用固定 `RDC_CONTROL_TIMEOUT_MS`，例如 daemon 启动锁/就绪/停止确认 |
| 带进展的报告 | 持续 report progress 不会被单纯 wall clock 杀死 |
| 非 RDC 快速查看 | 读-only 快捷查看仍受 frozen noProgressTimeoutMs 约束 |

### 并发与隔离

- 同一 context 的操作串行执行，防止 observe/apply 互相覆盖 replay 位置。
- lifecycle 与 preparation 有 separate lock 层次：lifecycle 期间不允许新的准备任务抢占。
- replay observation 使用 observation lease，结合 fatal error 登记决定是否进入 quarantine。

### 内存与快照

Prompt/request snapshot 保存脱敏元数据，不包含 provider protected payload 或 capture binary。snapshot store 提供专用 debug view 访问，但不挂载到默认右侧面板。

**章节来源**   
- [docs/architecture/rdc-runtime.md:250-462](file://docs/architecture/rdc-runtime.md#L250-L462)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)

## 故障排查指南

### RDC-Tool 未找到

**现象**  
- 可用性或 catalog load 报命令不存在、entry not found、绑定不在同一安装目录。

**排查步骤**  
1. 确认 Settings `enabled` 为 true。  
2. 确认 `command` 指向 RDC-Tool bundeld Python 或能被系统解析的命令。  
3. 在 Windows 检查 `%LOCALAPPDATA%/Programs/rdc-tool`。  
4. 在 Linux 必须由 Settings 显式配置 command/workingDirectory。  
5. 确认 `command` 与 `argsPrefix[0]` 的实际入口属于同一个安装树。

**关联代码**  
- 可用性失败消息与 Python/CLI 同源校验在 `RdcCliInvokerService.getAvailabilityFailure`。  
- 默认 Windows 根目录来自 `rdcDefaultInstallationRoots`。

**章节来源**   
- [RdcCliInvokerService.ts:60-140](file://src/main/rdc/RdcCliInvokerService.ts#L60-L140)
- [rdcLayout.ts:90-110](file://src/main/platform/rdcLayout.ts#L90-L110)

### Catalog Fingerprint 不一致

**现象**  
- 报错 `RDC_UPGRADE_REQUIRED` 或 `RDC_CATALOG_MISMATCH`，指明双方 fingerprint/tool_count 不一致。

**原因**  
- CLI 报告的 `version.data.catalog.fingerprint` / `tools list.envelope.fingerprint` 与本构建随包的 `resources/agent-runtime/rdc-tool-catalog-identity.json` 不匹配。  
- 可能混用了开发版 RDC-Tool、旧版安装或未更新 catalog。

**修复建议**  
- 恢复受信任的 RDC-Tool 安装；不要向安装目录混拷开发文件或重写发行清单。  
- 根据产品策略重新生成或升级 catalog identity 后再发布。

**章节来源**   
- [RdcCliInvokerService.ts:140-240](file://src/main/rdc/RdcCliInvokerService.ts#L140-L240)
- [docs/architecture/rdc-runtime.md:300-380](file://docs/architecture/rdc-runtime.md#L300-L380)

### Capture Format 不兼容或字节变化

**现象**  
- `openProjectInput` 抛捕获字节差异或 `CAPTURE_CHANGED_DURING_OPEN`。  
- Inspector 无法读取 pipeline/resource/shader。

**解释**  
- `openProjectInput` 在打开前后分别计算/验证 capture 的 sha256。  
- 若计划中期望的 approved capture bytes 与实际不一致，或打开过程中源文件被替换，将拒绝继续。  
- RDC-Tool 原生 controller 的非有限浮点和空对象也可能使某些 inspector 查询为空，不代表渲染引擎失效。

**修复建议**  
- 先重新 open capture。  
- 检查 external reference 的目标路径是否稳定。  
- 区分“capture 打开成功”和“具体字段可解析”。

**章节来源**   
- [RdcSessionService.ts:120-200](file://src/main/rdc/RdcSessionService.ts#L120-L200)
- [docs/architecture/rdc-runtime.md:20-80](file://docs/architecture/rdc-runtime.md#L20-L80)

### Android 设备 present 但不能显示

**现象**  
- `refreshDevices()` 能找到设备，但图片只在主机侧显示；设备屏幕或 GPU 层无帧。

**真实边界**  
- ADB presence ≠ GPU 可呈现。  
- Connect/preparation = ADB/安装准备进度；open capture ≠ render successful。  
- `image` 来自 replay observation 的预览，不代表设备已显示 frame buffer。

**排查步骤**  
1. 确认设备状态不是 missing/offline/unauthorized。  
2. 确认 RDC-Tool、RenderDoc 原生库与 RDC-Tool 安装目录绑定正确。  
3. 检查是否有 crash/minidump，以及 device-side 安装是否正确。  
4. 不要仅凭 PNG 输出断言设备已呈现；应参考 inspection 目标和 `modificationState`。

**章节来源**   
- [ReplayDeviceService.ts:1-200](file://src/main/rdc/captures/ReplayDeviceService.ts#L1-L200)
- [RdcSessionService.ts:1-120](file://src/main/rdc/RdcSessionService.ts#L1-L120)

### Crash 与 minidump 位置

RDC-Tool 原生 layer/controller fatal 错误可能导致 worker、daemon 或 parent process 异常。文档强调：

- 健康控制器正常零值不等同于实验有效。  
- `replay_fatal_error` 与 `replay_health_unavailable` 不是有效的测量或恢复证明。  
- crash/minidump 通常位于 RDC-Tool 管理的 `intermediate` 根目录，而非 RDC-Tool 安装目录本身；主进程只收割当前会话拥有者下的受控范围。

**推荐检查**  
- 查看 settings 中 `RDC_TOOL_INTERMEDIATE_ROOT` 实际映射到的中间根。  
- 搜索 `rdc-<uuid>` 命名的目录。  
- 不要把安装目录中的其他 default context 或 unrelated intermediate 当成本次会话产物。

**章节来源**   
- [docs/architecture/rdc-runtime.md:5-40](file://docs/architecture/rdc-runtime.md#L5-L40)

### Lifecycle Ledger 与 unconfirmed_orphan

虽然本仓库并未在当前片段中暴露名为 `lifecycleLedger` 的直接符号，但 `RdcSessionService` 通过以下机制承担相同职责：

- **per-binding state**：phase、operationId、contextId、preparation、error、events、targets、appliedEventId。  
- **per-session lifecycle counters**：由 `beginRdcLifecycle` 跟踪。  
- **unconfirmed_orphan**：指未被正常 close 的 native context/daemon owner，通常由 crash、minidump、worker_stuck 或进程意外退出导致。  
- 清理时必须确保先 clear replay context，再 stop daemon owner；`clear` 不替代 `stop`。

若观察到 unconfirmed_orphan：

1. 检查 daemon status 和 owned RDC daemons。  
2. 确认该 context 是否仍能响应 `rd.session.get_context`。  
3. 不要假定 PID 重复就是同一个 worker；必须比较 `pid + start_generation`。  
4. 在未获得清理确认前，租赁、reservation 与 owning context 可暂时保留，以便保留首次 issue、错误码和恢复提示。

**章节来源**   
- [RdcSessionService.ts:1-260](file://src/main/rdc/RdcSessionService.ts#L1-L260)
- [RdcOperationCoordinator.ts:1-49](file://src/main/rdc/RdcOperationCoordinator.ts#L1-L49)
- [docs/architecture/rdc-runtime.md:5-80](file://docs/architecture/rdc-runtime.md#L5-L80)

## 结论

RDC Renderer 运行时本质上是 **RDC-Tool 的外部编排层**，而非 3D 渲染器。它的核心价值是：

- 把 `.rdc` capture 和 project 输入转化为可审计、可恢复的 session 状态；  
- 通过 catalog + fingerprint 校验外部工具的能力；  
- 将本地 PNG、ADB 状态、RDC JSON API 事件、observation 修改态和失败信息组合成 session artifact evidence；  
- 在 crash、设备断开、进程丢失等不稳定情况下保持谨慎隔离与最小权限。

理解该系统的正确姿势是：**把 RDC-Tool 视为黑盒工具，把 RDC-Agent 视为严格的状态机和审计边界。** 任何声称“已打开 capture”的结果都必须附带 context、capture hash、appliedEventId、observation 和失败路径证据，而不能仅依据 PNG 或 ADB device listed。