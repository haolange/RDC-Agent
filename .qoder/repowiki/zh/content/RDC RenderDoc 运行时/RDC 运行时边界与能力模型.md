# RDC 运行时边界与能力模型

<cite>
**本文引用的文件**   
- [RdcSessionService.ts](file://src/main/rdc/RdcSessionService.ts)
- [rdc-runtime.md](file://docs/architecture/rdc-runtime.md)
- [rdcLayout.ts](file://src/main/platform/rdcLayout.ts)
- [index.ts](file://src/main/index.ts)
- [rdc-tool-catalog-identity.json](file://resources/agent-runtime/rdc-tool-catalog-identity.json)
</cite>

## 目录
1. [范围与定位](#范围与定位)
2. [运行时对象与状态空间](#运行时对象与状态空间)
3. [关键能力边界](#关键能力边界)
4. [连接与回放的状态机](#连接与回放的状态机)
5. [错误分类策略](#错误分类策略)
6. [依赖与外部集成点](#依赖与外部集成点)
7. [故障诊断路径](#故障诊断路径)
8. [能力自检清单](#能力自检清单)
9. [结论](#结论)

## 范围与定位

RDC-Agent 不是 RenderDoc GUI，也不是负责渲染 3D 图像的图形前端。它是 Windows/Linux GPU 图形问题调查工作台的后端运行时：

- 负责管理 `~/.rdc-agent` 与 `<project-root>/.rdc-agent` 下的 `.rdc` capture、会话上下文和回放观察结果；
- 打开 project 或 input 对应的 capture context/replay context；
- 调用外部的 RDC-Tool CLI；
- 把事件位置、纹理目标、图片数据和操作日志作为 session artifact 写入 investigation 证据链；
- 不直接实现 UI inspector、帧图合成、管线编辑器、shader 编辑逻辑本身。

该定位来自产品文档对“资源解析、Prompt 构建与运行期可观测性边界”的约束，以及 RdcSessionService 以 openProjectInput、clearOpenedCaptureForSession、observeAgentOperation 等方法对外暴露的能力契约。UI inspector 属于界面层呈现职责；后端只输出可核查的 replay state、images、event IDs 和 observation artifacts。

核心参考：  
- [文档: RDC Runtime 边界说明](file://docs/architecture/rdc-runtime.md#L1-L141)  
- [RdcSessionService: 公开生命周期与观察接口](file://src/main/rdc/RdcSessionService.ts#L1-L563)

**本节来源**
- [rdc-runtime.md: 1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [RdcSessionService.ts: 1-563](file://src/main/rdc/RdcSessionService.ts#L1-L563)

## 运行时对象与状态空间

### RdcSessionService 的职责边界

```mermaid
classDiagram
    class RdcSessionService {
        +openProjectInput(request, options) Promise
        +clearOpenedCaptureForSession(scope, options) Promise
        +switchActiveCapture(scope, captureId) Promise
        +applyEventForSession(request) Promise
        +refreshFrameForSession(scope) Promise
        +restoreAgentPosition(request, options) Promise
        +closeMatchingCaptures(projectId, inputId) Promise
        +closeAll() Promise
        +observeAgentOperation(scope, operationId, toolCallId, frozenCli, alreadySerialized) Promise
        +currentAgentObservation(scope, frozenCli) Promise
    }
    class RdcDevicePreparation {
        <<base>>
        +prepareRemoteDevice()
    }
    class ReplayDeviceService {
        +subscribe(handler) void
    }
    class SessionArtifactResolver {
        +writeImage(imageBytes) Promise
        +append(historicalEntry, imageBytes?) Promise
    }

    RdcSessionService --|> RdcDevicePreparation : "继承"
    RdcSessionService --> ReplayDeviceService : "订阅设备变更"
    RdcSessionService --> SessionArtifactResolver : "写出调查产物"
```

**图表来源**
- [RdcSessionService.ts: 1-563](file://src/main/rdc/RdcSessionService.ts#L1-L563)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)

### Session-level runtime state

RdcSessionService 使用绑定（binding）表示一个 session 下的已打开 capture 回放视图。它不维护完整的枚举状态类，而是通过发布到订阅方的 phase、contextId、preparation、error、image、observation 等字段刻画状态。结合代码行为，session-level runtime state 应描述为：

| 状态类别 | 含义 | 对应字段与行为 |
|---|---|---|
| **未打开** | 没有绑定或未持有 RDC context。 | 不存在 binding 或无法 snapshot 出 opened capture；observe 抛出 RDC_NOT_OPEN。 |
| **校验中** | 正在验证捕获输入路径、哈希、approved plan SHA256 和设备复用条件。 | `phase: "validating"`。 |
| **正在打开** | 尚未成功取得原生 context；可能复用已有 prepared context。 | `phase: "opening"`。 |
| **连接中** | Android device 选择后的远程连接阶段，device 尚未确认为本地 ready。 | `phase: "connecting"`。 |
| **加载图像** | 原生 context 打开成功，正在读取初始 replay events 并订阅 observe。 | `phase: "loading_image"`。 |
| **就绪** | context 可用、events/targets 已就绪，可以执行 refresh / apply / restore。 | `phase: "ready"`。 |
| **应用事件中** | 正在进行一次 replay position 查询或替换观察。 | `phase: "applying"`，含 operationId/requestedEventId。 |
| **关闭中** | 清理 context、daemon owner 或与 capture 关联的资源。 | `phase: "closing"`。 |
| **已关闭** | lifecycle snapshot 返回 closed replay state。 | `phase: "closed"`。 |
| **错误** | 打开失败、observe 致命错误、设备离线或 device action 未完成。 | `phase: "error"`，包含 code/message/retry/issue。 |
| **操作中** | 并非独立显式状态，但任何 publish 前都应考虑 session 是否存在 in-flight observe 请求、device preparation 是否确认。 | 由 generation、operationId、requestedEventId 与 lease 控制。 |

特别注意：**RdcSessionService 没有在源码中声明名为 `replayReady`、`operationInProgress`、`crash` 或 `minidump` 的运行时状态字段。** “crash/minidump”是进程级或窗口级崩溃记录；RDC 后端的 session 状态聚焦于 capture context、replay 位置和回放健康性。Renderer crash、exitCode、crashedAt 用于主进程窗口恢复流程，不等同于 RDC session 的 replay error。

**本节来源**
- [RdcSessionService.ts: 111-223](file://src/main/rdc/RdcSessionService.ts#L111-L223)
- [RdcSessionService.ts: 224-300](file://src/main/rdc/RdcSessionService.ts#L224-L300)
- [RdcSessionService.ts: 505-565](file://src/main/rdc/RdcSessionService.ts#L505-L565)
- [index.ts: 57-60](file://src/main/index.ts#L57-L60)
- [index.ts: 290-310](file://src/main/index.ts#L290-L310)
- [index.ts: 442-451](file://src/main/index.ts#L442-L451)

## 关键能力边界

### 边界一：connect 不等于 replay 成功

连接 RDC-Tool、成功访问本地或远端 `.rdc` 文件、成功读取 context，只能证明 RDC-Agent 能调用受控的 RDC-Tool CLI 并取得上下文句柄；它不证明：

- GPU driver 已经正确工作；
- 被分析的应用已正常渲染；
- 设备屏幕已经呈现了期望帧；
- replay 之后的 observe 会稳定产出一致图片；
- daemon/worker 后续不会因设备断开、driver 异常或内容漂移而失败。

RdcSessionService 在 loading_image 阶段继续读取 replay events 并进入 observe；若 fatal 错误发生，才会进入 `phase: "error"`。瞬时失败可能被归类为非致命 observe 错误，此时状态仍回到 `phase: "ready"` 并携带 RDC_OBSERVE_FAILED，而不是假装一切正常。

**本节来源**
- [rdc-runtime.md: 1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [RdcSessionService.ts: 201-223](file://src/main/rdc/RdcSessionService.ts#L201-L223)
- [RdcSessionService.ts: 533-559](file://src/main/rdc/RdcSessionService.ts#L533-L559)

### 边界二：“本地 PNG 抓取成功”不等于 “Android device already presented”

RDC-Agent 会把 observe 得到的图片数据写入 replay history 或会话产物；但这只是“回放系统输出了图像字节”，并不等价于 Android device 已经呈现了目标应用画面。Android replay 还需要：

- ADB server 存在且可达；
- 指定 serial 的设备在线、unauthorized 或 missing；
- 目标 RenderDoc helper APK 安装版本兼容；
- 设备 driver 支持当前 capture 的格式；
- RDC remote connect 握手完成并获得有效 remote ID；
- capture format 与 target platform 匹配。

当设备被发现消失时，ReplayDeviceService 回调会把 preparation 标记为 failed，并在具备 input 的情况下尝试把 playback 回退到 error；但发现查询失败本身不被视为真实断连。

**本节来源**
- [RdcSessionService.ts: 23-110](file://src/main/rdc/RdcSessionService.ts#L23-L110)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)

### 边界三：catalog fingerprint 变化必须拒绝，不能静默降级

RDC-Tool catalog fingerprint 是本仓库随包安装的固定能力基线，路径为：

```
resources/agent-runtime/rdc-tool-catalog-identity.json
```

其字段包括 `fingerprint` 与 `toolCount`。正式安装验证要求 RDC-Tool 报告的 catalog fingerprint 与本构建资源完全匹配；不一致会被报告为 `RDC_CATALOG_MISMATCH`，并要求升级 RDC-Tool，而不是切换到旧命令集或假装当前 tools list 可用。

这个规则防止安装来源篡改、二进制混用或不完整打包导致的语义漂移。因此，catalog mismatch 不应被建模为“可降级能力”，而应被视为安全门失效。

**本节来源**
- [rdc-tool-catalog-identity.json: 1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [rdc-runtime.md: 100-141](file://docs/architecture/rdc-runtime.md#L100-L141)

### 边界四：capture format、event pipeline、resource 查询都受 RDC-Tool 能力和平台限制

RDC-Tool catalog 决定：

- 支持的 native 操作集合；
- 每个操作的参数契约；
- section、pipeline、resource、shader replacement、snapshot 等能力的可用性；
- 不同 host layout 下的 Python、RenderDoc 库、PyBind 模块和 ADB 路径。

Host platform layout 只在 windows-x64 和 linux-x64 上有效；未支持的主机目标会返回 RDC_HOST_UNSUPPORTED。此外，ADB、Windows DLL、SPIR-V 工具等由 RDC-Tool 安装所有，RDC-Agent 不搜索系统 PATH 或其他 SDK。

| 检查项 | 决策 |
|---|---|
| catalog fingerprint 不匹配 | 拒绝继续，报错 RDC_CATALOG_MISMATCH。 |
| 未安装或未报告 catalog | 升级为 RDC_UPGRADE_REQUIRED。 |
| host target 无布局 | 拒绝执行，报错 RDC_HOST_UNSUPPORTED。 |
| 设备不在 RDC-Tool 默认或受管安装内 | 不隐式使用全局 RDC 或 PATH。 |
| capture format 不被 target 接受 | 不伪装成功，输出具体诊断错误。 |

**本节来源**
- [rdcLayout.ts: 1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)
- [rdc-tool-catalog-identity.json: 1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

## 连接与回放的状态机

下面用 RdcSessionService 的实际发布顺序描述一次典型 open-project-input → loading-image → ready 的生命周期：

```mermaid
flowchart TD
    Start["开始 openProjectInput"] --> Validate["验证项目输入<br/>捕获文件哈希与 approved capture"]
    Validate --> ReusePrep{"是否复用已准备设备？"}
    ReusePrep -->|"否"| CloseOld["按 session 串行关闭旧绑定"]
    ReusePrep -->|"是"| OpenContext["获取现有 contextId"]
    CloseOld --> PublishOpening["发布 opening/connecting"]
    OpenContext --> PublishOpening
    PublishOpening --> OpenNative["调用 RDC-Tool 打开 project/input"]
    OpenNative --> VerifyCapture["重新验证捕获文件哈希"]
    VerifyCapture --> Loading["发布 loading_image"]
    Loading --> ReadEvents["读取初始 replay events"]
    ReadEvents --> Observe["订阅 observe final_output"]
    Observe --> Ready["发布 ready"]
    Observe --> FatalObserve{"observe 致命失败？"}
    FatalObserve -->|"是"| ErrorPublish["发布 error"]
    FatalObserve -->|"否"| Ready
```

**图表来源**
- [RdcSessionService.ts: 111-223](file://src/main/rdc/RdcSessionService.ts#L111-L223)

### 关闭与错误分支

```mermaid
flowchart TD
    CloseStart["clearOpenedCaptureForSession / closeAll"] --> Closing["发布 closing"]
    Closing --> NativeClose["释放 owning context 与 owned daemons"]
    NativeClose --> DeviceAction{"是否有未确认 device action？"}
    DeviceAction -->|"有"| ActionError["发布 error RDC_DEVICE_ACTION_UNCONFIRMED"]
    DeviceAction -->|"无"| Closed["发布 closed 或 closed replay state"]
    CloseStart --> OpenFailure["open 失败"]
    OpenFailure --> PrepareFailed{"Android preparation 是否失败？"}
    PrepareFailed -->|"是"| PrepError["准备阶段失败"]
    PrepareFailed -->|"否"| OpenError["发布 RDC_OPEN_FAILED"]
```

**图表来源**
- [RdcSessionService.ts: 224-300](file://src/main/rdc/RdcSessionService.ts#L224-L300)
- [RdcSessionService.ts: 144-223](file://src/main/rdc/RdcSessionService.ts#L144-L223)

### 观察与位置恢复

```mermaid
sequenceDiagram
    participant Agent as "调查 Agent"
    participant Service as "RdcSessionService"
    participant Runtime as "RDC Runtime Context"
    participant Tool as "RDC-Tool CLI"
    participant Artifacts as "会话产物"

    Agent->>Service: refreshFrameForSession / applyEventForSession
    Service->>Service: assertReplayAvailable & validate event
    Service->>Runtime: observe(sessionId, args)
    Runtime->>Tool: rd.session.observe / rd.session.get_replay_events
    Tool-->>Runtime: observed image/event/target
    Runtime-->>Service: CaptureReplayState
    Service->>Artifacts: append / write image
    Service-->>Agent: ready state with appliedEventId
```

**图表来源**
- [RdcSessionService.ts: 365-565](file://src/main/rdc/RdcSessionService.ts#L365-L565)
- [rdc-runtime.md: 100-141](file://docs/architecture/rdc-runtime.md#L100-L141)

## 错误分类策略

按照本项目的 fail-closed / degrade-safe / recoverable 设计原则，RDC 运行时中的错误不应简单归为一类：

| 错误类型 | 策略 | 理由 |
|---|---:|---|
| **Catalog fingerprint 不匹配** | fail-closed | 这是安全门；禁止静默回退到不确定工具子集。 |
| **Approved capture 字节变化** | fail-closed | 破坏计划冻结身份，应拒绝执行或直接回到 open。 |
| **驱动缺失 / 平台不匹配 / 宿主不支持** | degrade-safe | 明确提示 RDC-Tool、host target 或 driver 问题，不让上层误判为正常能力。 |
| **设备不可达 / ADB 离线** | degrade-safe | 标记 preparation failed，允许用户 retry，但不伪造已成功连接。 |
| **单次 observe 失败但未损坏回放** | degrade-safe | 返回 RDC_OBSERVE_FAILED，保持 ready，可重试 image。 |
| **daemon 丢失 / worker 卡住 / 身份漂移** | fail-closed + quarantine | 隔离 owning context，避免基于不确定位置做实验或结论。 |
| **capture 不兼容或 format 不匹配** | recoverable diagnosis | 给出具体诊断，要求换用目标平台生成的 capture，而不是假装工作。 |
| **捕获文件在打开期间被替换** | recoverable | 停止当前打开并发布需要 reopen 的错误。 |
| **artifact 写入失败** | recoverable | 记录 REPLAY_SAVE_FAILED，不影响 session 回放状态；下次再试或提示容量问题。 |

这些策略体现在多处行为中：

- 身份、lease、context 漂移或无法验证健康时隔离 owning context；
- daemon_owner_unavailable、daemon 失联、worker stuck 被视作基础设施失败；
- observe 失败区分 fatal 与可恢复错误；
- device disconnected 不等同 discovery 查询失败；
- install verification 和 doctor 错误保留结构化 reason，不做模糊降级。

**本节来源**
- [rdc-runtime.md: 1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)
- [RdcSessionService.ts: 154-223](file://src/main/rdc/RdcSessionService.ts#L154-L223)
- [RdcSessionService.ts: 224-300](file://src/main/rdc/RdcSessionService.ts#L224-L300)
- [RdcSessionService.ts: 533-559](file://src/main/rdc/RdcSessionService.ts#L533-L559)

## 依赖与外部集成点

RDC-Agent 的后端能力依赖以下外部系统：

| 依赖 | 作用 | 检测/约束方式 |
|---|---|---|
| RDC-Tool CLI (`cli/run_cli.py`) | 打开 context、query events、observe replay、remote connect、daemon 控制。 | executable 来自 Settings；安装目录由布局推断；version/tools-list/catalog-fingerprint 全部校验。 |
| RenderDoc 原生库与 Python binding | 实际渲染回放能力。 | windows-x64 使用 renderdoc.dll、linux-x64 使用 librenderdoc.so。 |
| ADB 与 Android helper APK | 调试 Android 设备的 replay 回放。 | 从 RDC-Tool 安装 manifest 获取；仅用于 remote connection，不代替 capture 有效性。 |
| SPIR-V / 汇编器 / Windows DLL | RDC-Tool 主机工具链。 | 由 RDC-Tool doctor 管理；RDC-Agent 不自行扫描 PATH。 |
| `.rdc` capture 文件 | 分析对象。 | 通过 `hashCaptureFile` 与 approved capture SHA256 核验。 |
| session artifact resolver | 把诊断结果写入 investigation。 | 写出 image、modification state、native revision、display parameters、failure summary 等。 |

```mermaid
graph TB
    Agent["RDC-Agent 主进程"] --> CLI["RDC-Tool CLI"]
    CLI --> RenderDoc["RenderDoc 原生库"]
    CLI --> Python["RDC-Tool Python"]
    CLI --> ADB["ADB / Android Helper"]
    Agent --> Captures[".rdc 捕获文件"]
    Agent --> Artifacts["会话产物与历史"]
    Agent --> HostPaths["平台路径与宿主布局"]
```

**图表来源**
- [rdcLayout.ts: 1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)
- [RdcSessionService.ts: 1-200](file://src/main/rdc/RdcSessionService.ts#L1-L200)

**本节来源**
- [rdcLayout.ts: 1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)

## 故障诊断路径

建议按以下顺序排查 RDC 后端相关故障：

1. **确认 RDC-Tool 存在且版本可用**
   - executable 路径是否来自 Settings；
   - version --json 是否可解析；
   - 是否报告 catalog 与 tool_count。

2. **检查 catalog fingerprint**
   - 期望指纹来自 resources/agent-runtime/rdc-tool-catalog-identity.json；
   - 如果差异，不应忽略或 fallback，应修复安装包或升级 RDC-Tool。

3. **检查 host target 是否匹配**
   - windows-x64 还是 linux-x64；
   - 原生库路径是否符合 RDC_HOST_LAYOUTS。

4. **检查 capture 兼容性**
   - 是否为目标平台生成；
   - file path 是否等于 approved capture；
   - 字节哈希是否在 open 前后保持一致。

5. **检查设备链路**
   - ADB server 是否启动；
   - 设备 serial 是否仍存在；
   - ADB 状态是否为 device/unauthorized/offline/missing；
   - Android helper 安装是否处于 pending、unknown、busy 或身份不匹配。

6. **观察 session phase 与 error code**
   - opening/connecting/loading_image：RDC-Tool 连接、context 初始化或初始 events；
   - applying：一次 observe 操作进行中；
   - ready：可继续刷新或定位事件；
   - error：根据 RDC_OPEN_FAILED / RDC_OBSERVE_FAILED / RDC_DEVICE_* / RDC_RESTORE_* 判断。

7. **查看 session artifact**
   - 最终 output 中 should 包含 appliedEventId、target texture、modificationState、nativeRevision、displayParameters 与 failure 信息；
   - 失败时应保留具体 code 和 message，而不只显示“RDC 连接失败”。

注意：crash 和 minidump 属于进程级崩溃记录，不是 RdcSessionService 的 session state。主进程会在实例退出前收集本地 minidumps，但 renderer crash 参数进入的是窗口恢复流程；RDC 后端自身通过 replay_health、daemon identity 和 error phase 表达回放健康性，而非把 minidump 当作 replay ready。

**本节来源**
- [RdcSessionService.ts: 111-223](file://src/main/rdc/RdcSessionService.ts#L111-L223)
- [RdcSessionService.ts: 315-400](file://src/main/rdc/RdcSessionService.ts#L315-L400)
- [RdcSessionService.ts: 505-565](file://src/main/rdc/RdcSessionService.ts#L505-L565)
- [index.ts: 57-60](file://src/main/index.ts#L57-L60)
- [index.ts: 290-310](file://src/main/index.ts#L290-L310)
- [index.ts: 442-451](file://src/main/index.ts#L442-L451)

## 能力自检清单

在判定某个 RDC 能力可用之前，应按以下清单逐项确认：

| 检查项 | 预期结果 | 失败处理 |
|---|---|---|
| **是否存在 RDC-Tool** | Settings 中 executable 指向可执行安装；install layout 可解析。 | 报 RDC_UPGRADE_REQUIRED 或对应安装错误，不允许随机猜测 PATH。 |
| **catalog fingerprint 是否匹配** | RDC-Tool 报告指纹等于 rdc-tool-catalog-identity.json。 | 报 RDC_CATALOG_MISMATCH，禁止静默切换旧能力集。 |
| **capture 版本是否支持** | RDC-Tool catalog 支持与当前 RDC-Tool 及 target 匹配的读写与 observe 能力。 | 给出不兼容诊断，不提供“模拟成功”能力。 |
| **target OS 是否匹配** | capture 与 host layout 的 windows-x64/linux-x64 目标一致。 | 输出 capture vs host mismatch 的具体错误。 |
| **device 是否可用于 RenderDoc replay** | ADB server 可达；设备 serial 在线；helper 安装兼容；remote ping 能确认远程 ID。 | separation between missing/offline/unauthorized 与真实 offline。 |
| **RDC 连接是否足以保证呈现** | 不假设。仅凭 context 打开不足以保证 driver/app/rendered frame 正常。 | 如需证明呈现，应由 observe、图像一致性或 target device 健康联合判断。 |
| **PNG 抓取是否证明应用已 present** | 不假设。PNG 仅证明 replay pipeline 能输出图像。 | Android 场景需额外确认 device presentation 与 app launcher。 |
| **session 当前是否处于观察中** | 若无 requestedEventId 且 phase 为 ready 或 closed 以外的中间态，则可能存在 in-flight 操作。 | 排队下一个 observe 请求，避免并发覆盖。 |

该清单用于上层调度、Agent 推理和诊断报告生成；它不代表 UI 应该直接展示内部 enum，而应转换成用户可读的诊断、重试建议和 recovery_hint。

**本节来源**
- [rdc-tool-catalog-identity.json: 1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)
- [rdcLayout.ts: 1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [rdc-runtime.md: 100-141](file://docs/architecture/rdc-runtime.md#L100-L141)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)
- [RdcSessionService.ts: 111-223](file://src/main/rdc/RdcSessionService.ts#L111-L223)
- [RdcSessionService.ts: 533-559](file://src/main/rdc/RdcSessionService.ts#L533-L559)

## 结论

RDC-Agent 的 RDC 运行时是“受控的外部工具代理 + 回放观测总线”，不是渲染管线，也不是完整 GUI。它的核心能力是把 .rdc、RDC-Tool、host layout、ADB 与 device preparation 整合成 session-level 的可验证回放状态，并把事件与图片写入调查证据链。

在写调查结论时，应坚持：

- connect ≠ 设备已呈现；
- local PNG successful ≠ android device already presented；
- catalog fingerprint mismatch = security gate failure，不得静默降级；
- RDC-Tool 能力与 target platform 共同约束 event/pipeline/resource/shader JSON API；
- session 状态用 `opening/connecting/loading_image/ready/applying/closed/error` 等真实阶段表达，而不是虚构 `replayReady` 或 `minidump` 状态；
- 错误分为 fail-closed（catalog、identity、protocol 不变）、degrade-safe（driver/device 缺少时降级提示）、recoverable（单次 observe 或 artifact 写入失败）。

只有通过这些边界与能力模型之后，RDC-Agent 的输出才能成为可信的调查工件，而不是对用户隐藏底层渲染与平台失败的“黑盒成功”。

**本节来源**
- [rdc-runtime.md: 1-141](file://docs/architecture/rdc-runtime.md#L1-L141)
- [rdc-runtime.md: 400-462](file://docs/architecture/rdc-runtime.md#L400-L462)
- [RdcSessionService.ts: 1-563](file://src/main/rdc/RdcSessionService.ts#L1-L563)