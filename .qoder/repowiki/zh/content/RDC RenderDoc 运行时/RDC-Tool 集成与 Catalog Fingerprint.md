# RDC-Tool 集成与 Catalog Fingerprint

<cite>
**本文引用的文件**
- [RdcCliInvokerService.ts](file://src/main/rdc/RdcCliInvokerService.ts)
- [rdcCatalogIdentity.ts](file://src/main/rdc/rdcCatalogIdentity.ts)
- [rdcLayout.ts](file://src/main/platform/rdcLayout.ts)
- [host-platform.md](file://docs/architecture/host-platform.md)
- [scoped-runtime-resources.md](file://docs/product/scoped-runtime-resources.md)
- [builtin-profile-contracts.mjs](file://scripts/builtin-profile-contracts.mjs)
- [generate-rdc-tool-guides.mjs](file://scripts/generate-rdc-tool-guides.mjs)
- [rdc-tool-catalog-identity.json](file://resources/agent-runtime/rdc-tool-catalog-identity.json)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构与集成边界](#项目结构与集成边界)
3. [核心组件：RdcCliInvokerService](#核心组件rdccliclinvokerservice)
4. [架构总览](#架构总览)
5. [关键流程详解](#关键流程详解)
6. [依赖与契约关系分析](#依赖与契约关系分析)
7. [性能与可观测性](#性能与可观测性)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介
本仓库中的 RDC-Tool 集成并不是直接实现 RDC JSON API。`RdcCliInvokerService` 是主进程调用 RDC-Tool CLI 的唯一入口；它通过 shell 启动外部 `rdc-tool`，再对 stdout 的 RDC-Tool 原生协议结果做结构化解析、目录校验和错误映射。

其安全模型由两部分构成：
- **catalog（工具目录）**：声明当前 RDC-Tool 安装能够提供哪些工具以及每个工具的输入 schema、作用域和影响面，供 RDC-Agent 构建可用能力并验证运行结果结构。
- **fingerprint（指纹）**：对 catalog 内容计算出的校验值。RDC-Agent 启动时要求“RDC-Tool 报告版本时的 catalog”“实际 `tools list` 返回的 tools”以及“本构建附带的期望 catalog”三者一致。一旦不一致，执行失败而非静默降级。

这保证了被信任的 RDC-Tool 不仅是某个同名程序，而且是包含正确 `binaries`、Python 包、RenderDoc binding 与 schema 的安装体。

## 项目结构与集成边界
RDC-Tool 相关代码主要分布在三个位置：
- 运行时 CLI 调用与目录加载：`src/main/rdc/RdcCliInvokerService.ts`。
- 构建期绑定到固定 catalog 的 identity：`resources/agent-runtime/rdc-tool-catalog-identity.json`。
- 宿主平台安装布局：`src/main/platform/rdcLayout.ts` 及文档 `docs/architecture/host-platform.md`。

```mermaid
graph TB
    Agent["智能体层<br/>Agent / Tool Orchestrator"] --> Invoker["RdcCliInvokerService"]
    Invoker --> Shell["ShellInvocationService"]
    Shell --> RdcTool["RDC-Tool CLI"]
    RdcTool --> Runtime["RDC-Tool 进程"]
    Invoker --> Identity["rdcCatalogIdentity<br/>期望 fingerprint"]
    Invoker --> Layout["rdcLayout<br/>安装路径布局"]
```

**图示来源**
- [RdcCliInvokerService.ts:1-60](file://src/main/rdc/RdcCliInvokerService.ts#L1-L60)
- [rdcLayout.ts:1-40](file://src/main/platform/rdcLayout.ts#L1-L40)
- [rdcCatalogIdentity.ts:1-30](file://src/main/rdc/rdcCatalogIdentity.ts#L1-L30)

### 模块职责
| 模块 | 职责 | 是否实现 RDC JSON API |
|---|---|---|
| `RdcCliInvokerService` | 组装 CLI 参数、加载 catalog、校验 catalog fingerprint、执行 RDC 工具、解析 RDC 原生结果、映射错误。 | 否，仅封装并校验 RDC-Tool CLI |
| `rdcCatalogIdentity` | 读取本构建附带的 `rdc-tool-catalog-identity.json`，并在运行时比较 RDC-Tool 报告的 catalog 与实际 serve 的 tools。 | 否，仅一致性断言 |
| `rdcLayout` | 根据 Windows / Linux x64 目标描述 RDC-Tool 的二进制、Python、binding 与 `cli/run_cli.py` 的相对布局。 | 否，仅提供路径推导 |
| `generate-rdc-tool-guides.mjs` | 基于 fidelity 快照生成各专业工具手册，并把当前 catalog 的 fingerprint 写进产物。 | 否，文档生成脚本 |
| `builtin-profile-contracts.mjs` | 检查内置 Agent profile contract（agents、skills、tools、handoffs），用于判断 bundled agent 行为是否符合契约。 | 否，不描述 RDC-Tool |

**分节来源**
- [RdcCliInvokerService.ts:1-60](file://src/main/rdc/RdcCliInvokerService.ts#L1-L60)
- [rdcLayout.ts:1-40](file://src/main/platform/rdcLayout.ts#L1-L40)
- [rdcCatalogIdentity.ts:1-30](file://src/main/rdc/rdcCatalogIdentity.ts#L1-L30)
- [generate-rdc-tool-guides.mjs:1-45](file://scripts/generate-rdc-tool-guides.mjs#L1-L45)
- [builtin-profile-contracts.mjs:1-40](file://scripts/builtin-profile-contracts.mjs#L1-L40)

## 核心组件：RdcCliInvokerService
### 公开能力
`RdcCliInvokerService` 暴露三类典型能力：
1. 可用性探测与元数据：`isAvailable`、`getRuntimeMetadata`、`getRuntimeSummary`。
2. Catalog 发现与校验：`loadCatalog(settings, refresh)`。
3. CLI 命令执行与工具调用：`executeCLI(command, args, options)`、`call(request)`。

### 可调用的 RDC-Tool 命令
当前受控命令包括：
- `version`：获取 RDC-Tool 版本及内置 catalog 引用。
- `tools list --full --json`：获取完整 tool 列表、tool count 与 fingerprint。
- `daemon`、`context`、`doctor`：控制类命令，使用固定的较短超时。
- `call`：执行具体 RDC 工具操作，支持进度帧流、请求 ID、取消与上下文隔离。

### `loadCatalog` 的关键步骤
```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Service as "RdcCliInvokerService"
    participant Settings as "SettingsService"
    participant Shell as "ShellInvocationService"
    participant RDC as "RDC-Tool 进程"

    Caller->>Service: loadCatalog(settings)
    Service->>Settings: 读取 rdcCli 配置
    Service->>Service: getAvailabilityFailure()
    alt 不可用
        Service-->>Caller: 抛出不可用原因
    else 已缓存且未刷新
        Service-->>Caller: 返回冻结目录
    else 需要加载
        Service->>Shell: executeCLI("version", ["--json"])
        Shell->>RDC: 启动 RDC-Tool
        RDC-->>Shell: {schema_version, data.schema_version, data.tool_version, data.catalog}
        Shell-->>Service: native 执行结果
        Service->>Service: 校验 schema_version=3.0.0、tool_version 非空
        Service->>Shell: executeCLI("tools", ["list","--full","--json"])
        Shell->>RDC: 查询 tools list
        RDC-->>Shell: {schema_version, data.fingerprint, data.tools}
        Shell-->>Service: native 执行结果
        Service->>Service: validateDefinitions + validateApplicationOperations
        Service->>Service: assertRdcCatalogIdentity(版本目录 vs served catalog vs expected)
        Service-->>Caller: 返回冻结 ToolCatalog
    end
```

**图示来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)
- [rdcCatalogIdentity.ts:43-73](file://src/main/rdc/rdcCatalogIdentity.ts#L43-L73)

### `call` 的关键步骤
```mermaid
sequenceDiagram
    participant Orchestration as "编排器 / 工具执行层"
    participant Service as "RdcCliInvokerService"
    participant Watcher as "RdcOperationWatcher"
    participant Shell as "ShellInvocationService"
    participant RDC as "RDC-Tool 进程"

    Orchestration->>Service: call({toolName, args, contextId, runId, ...})
    Service->>Service: buildEffectiveArgs(toolName, args)
    Service->>Service: executeCLI("call")
    Service->>Watcher: watchRdcOperation(invocation, operation, requestId)
    Watcher->>Shell: invoke({command, args, cwd, env, timeoutMs})
    Shell->>RDC: 启动 RDC-Tool call
    RDC-->>Watcher: stream heartbeats / progress / native frames
    Watcher-->>Service: RdcOperationResult
    Service->>Service: parseRdcNativeResult(envelope)
    Service->>Service: validate ToolArtifactsSchema
    Service-->>Orchestration: ToolCallResult{ok,data,artifacts,...}
    Note over Watcher,Service: 取消时调用 daemon cancel 并携带 requestId
```

**图示来源**
- [RdcCliInvokerService.ts:240-400](file://src/main/rdc/RdcCliInvokerService.ts#L240-L400)
- [RdcCliInvokerService.ts:401-470](file://src/main/rdc/RdcCliInvokerService.ts#L401-L470)

### 关键设计要点
| 关注点 | 实现方式 |
|---|---|
| 禁止任意 Python/环境变量 | `PYTHONHOME`、`PYTHONPATH` 在执行时被清除，工作目录来自 settings 或 RDC-Tool 根目录。 |
| 只读快捷命令不走流式观察器 | `version`、`tools list` 通过普通 shell 调用；只有 `call` 走 `watchRdcOperation`。 |
| catalog 深冻结 | tools 及其 input_schema 被深冻结，防止运行时意外修改。 |
| settings 作为缓存键 | 不同 command、argsPrefix、workingDirectory、env 会生成独立 catalog 缓存。 |
| 异常路径统一 | `getRuntimeSummary` 捕获 catalog 加载异常并提供 `unavailableReason`；`call` 将底层异常包装为 `EXECUTION_ERROR`。 |

**分节来源**
- [RdcCliInvokerService.ts:201-320](file://src/main/rdc/RdcCliInvokerService.ts#L201-L320)
- [RdcCliInvokerService.ts:401-505](file://src/main/rdc/RdcCliInvokerService.ts#L401-L505)

## 架构总览
下图展示一个完整的 RDC-Tool 集成分层：用户可选的 profile contract 并不等同于允许执行的工具清单；真正允许执行的是经过 fingerprint 保护的 RDC-Tool catalog，再由 RDC-Agent 的策略进一步收窄。

```mermaid
flowchart TD
    A["内置 Agent Profile Contract"] --> B["RDC-Agent Profile 组合<br/>builtin < user < project"]
    C["可选工具手册<br/>guide members"] --> D["工具知识参考"]
    E["RDC-Tool 安装"] --> F["catalog + fingerprint"]
    F --> G["RdcCliInvokerService.loadCatalog"]
    G --> H{"expected catalog == served catalog?"}
    H -- 否 --> Z["拒绝执行<br/>RDC_CATALOG_MISMATCH / RDC_UPGRADE_REQUIRED"]
    H -- 是 --> I["可用 tool set"]
    B --> J["prepareTurn 冻结工具授权"]
    I --> J
    J --> K["execute / call RDC-Tool CLI"]
    K --> L["解析 RDC 原生结果"]
    L --> M["ToolCallResult<br/>data / artifacts / error"]
```

- **A→B**：builtin/user/project profile 按优先级合成有效 profile，但不会绕过 RDC-Tool catalog。
- **E→F**：RDC-Tool 负责提供二进制、Python、schema 与 catalog fingerprint。
- **G→H→Z**：如果安装的 RDC-Tool 不满足期望 catalog，应直接失败。
- **I→K→M**：即使 profile 允许某个 RDC 工具，仍需通过 catalog fingerprint 才能运行。

**图示来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)
- [rdcCatalogIdentity.ts:43-73](file://src/main/rdc/rdcCatalogIdentity.ts#L43-L73)
- [scoped-runtime-resources.md:1-40](file://docs/product/scoped-runtime-resources.md#L1-L40)

## 关键流程详解

### 用户选择或安装 RDC-Tool
RDC-Tool 本身不在本次仓库实现；仓库通过设置项引用已经存在的 RDC-Tool 安装：
- `settings.command`：通常对应捆绑 Python 可执行程序。
- `settings.argsPrefix[0]`：RDC-Tool CLI entry。
- `settings.workingDirectory`：缺省时回退到 RDC-Tool 安装根目录。

`getAvailabilityFailure` 会进行多项检查：
1. `enabled` 是否为真。
2. `command` 是否非空。
3. 如果 command 是绝对路径或包含路径分隔符，必须能定位到文件。
4. `argsPrefix[0]` 必须在安装内存在。
5. Python 与 CLI entry 必须属于同一安装根。

因此，“找不到 RDC-Tool”在 UI 层面可能表现为多种文本，例如命令不存在、CLI entry 缺失、或 Python 与 CLI 不属于同一安装。

**分节来源**
- [RdcCliInvokerService.ts:61-120](file://src/main/rdc/RdcCliInvokerService.ts#L61-L120)

### 解析 PATH 与安装根
Windows 默认候选根为 `%LOCALAPPDATA%/Programs/rdc-tool`，由 `rdcDefaultInstallationRoots` 返回；Linux 没有安装包默认根，只检查已配置根。安装根不是随意猜测出来的，而是从 Python 路径反向去掉 `binaries/<os>/<arch>/python/...` 后缀得到。

```mermaid
flowchart TD
    Start(["给定 Python 路径"]) --> Normalize["规范化路径"]
    Normalize --> CheckSuffix{"末尾匹配运行时 Python<br/>binaries/os/arch/python/*"}
    CheckSuffix -- 否 --> NoInstall["不是已知安装 → null"]
    CheckSuffix -- 是 --> CutRoot["去掉运行时后缀得到 root"]
    CutRoot --> RootOk{"root 是否为空根？"}
    RootOk -- 是 --> ForceDrive["Windows 空 drive 补 '/'"]
    RootOk -- 否 --> ReturnRoot["返回安装根"]
```

**图示来源**
- [rdcLayout.ts:70-110](file://src/main/platform/rdcLayout.ts#L70-L110)

### 计算 checksum / fingerprint
仓库中存在多个指纹概念，但不能混淆：

| 指纹 | 来源 | 用途 |
|---|---|---|
| RDC-Tool catalog fingerprint | RDC-Tool `tools list` 返回 | 标识 RDC-Tool 当前提供的 tools、schema 与 tool_count。 |
| RDC-Agent 期望 catalog fingerprint | `resources/agent-runtime/rdc-tool-catalog-identity.json` | 标识本构建生成的 skill guides 所依据的版本目录。 |
| Hook trust fingerprint | hook definition + script bytes + path identity + scope | 与 RDC-Tool catalog fingerprint 语义不同，用于钩子信任链。 |
| 其他 file identity | device/inode/mtime/size | 用于 capture、知识文件等静态资源身份比较。 |

Rdc-Tool catalog fingerprint 不是由 RDC-Agent 直接扫描 binaries 计算的；它从 RDC-Tool 自身输出获得，并由 `assertRdcCatalogIdentity` 与期望版本交叉核验。

**分节来源**
- [rdcCatalogIdentity.ts:1-73](file://src/main/rdc/rdcCatalogIdentity.ts#L1-L73)
- [rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

### 更新有效 catalog
`RdcCliInvokerService.loadCatalog` 成功后会把 catalog 加入 `validatedCatalogs`，并通过 `isAvailable` 判定该 settings 对应的 RDC-Tool 安装是否可信可用。catalog 被 deep frozen，其中的 `tools.input_schema` 也必须是冻结对象，这样编排层可以把它当作稳定契约使用。

当 `refresh=true` 或删除无效配置后，缓存会被清空并重新调用 RDC-Tool；这是解决“旧 Python 已替换为新版本”“tools 新增或 schema 变化”的主要刷新路径。

**分节来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)

### 执行命令与结果映射
所有 `call` 最终都走以下通道：
1. 合并 domain 请求参数为 effective arguments。
2. 注入 `runtime_owner`、`owner_lease_id`、`context_id` 等可选身份字段。
3. 通过 `executeCLI("call", ...)` 触发 RDC-Tool。
4. `parseRdcNativeResult` 解析 RDC-Tool 原生 envelope。
5. `ToolArtifactsSchema.safeParse` 校验 artifact 数组结构。
6. 成功时返回 `{ ok: true, data, artifacts }`。
7. 失败时统一包装为 `EXECUTION_ERROR`，不泄露 RDC-Tool 内部结构。

注意：错误消息不一定来自 RDC-Tool stderr；availability failure、catalog mismatch、upgrade required 等也可能直接以 stdout 为空、stderr 为诊断信息的方式返回，再由上层转为领域错误。

**分节来源**
- [RdcCliInvokerService.ts:240-470](file://src/main/rdc/RdcCliInvokerService.ts#L240-L470)

### Host 平台布局与基线版本
| 项目 | 说明 |
|---|---|
| Windows layout | runtime 位于 `<root>/binaries/windows/x64`，Python 为 `python/python.exe`，绑定模块为 `pymodules/renderdoc.pyd`，二进制库为 `renderdoc.dll`。 |
| Linux layout | runtime 位于 `<root>/binaries/linux/x64`，Python 为 `python/bin/python3.14`，绑定模块为 `pymodules/renderdoc.so`，动态库为 `lib/librenderdoc.so`。 |
| CLI entry | `<root>/cli/run_cli.py`，由 `settings.argsPrefix[0]` 指向。 |
| 默认安装路径 | 仅 Windows 提供默认根 `%LOCALAPPDATA%/Programs/rdc-tool`；Linux 只使用已配置或用户选择的根。 |
| 预期 catalog | 由 `rdc-tool-catalog-identity.json` 中的 fingerprint 与 toolCount 表示；当前仓库中 toolCount 为 129。 |

**分节来源**
- [rdcLayout.ts:1-110](file://src/main/platform/rdcLayout.ts#L1-L110)
- [host-platform.md:60-104](file://docs/architecture/host-platform.md#L60-L104)
- [rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

### Scope 隔离与用户级、项目级路径差异
Scoped runtime resources 定义了两个关键根目录：
- 用户级：`~/.rdc-agent`
- 项目级：`<project>/.rdc-agent`

这里要特别注意：**目录 scope 本身并不等价于“每个 session 拥有独立的 RDC-Tool catalog 副本”**。RDC-Tool catalog 是可配置的 Python 安装所服务的 catalog；不同 scope 下的 `~/.rdc-agent` 与 `<project>/.rdc-agent` 更常用于存放 agent、skill、policy、knowledge、memory、inputs、artifacts 等平台资源。但如果上层配置把不同 scope 关联到不同 `settings.command`、`workingDirectory` 或 `argsPrefix`，它们会作为不同的 settings 缓存键分别加载 catalog。

| 作用域 | 典型路径 | 与 RDC-Tool catalog 的关系 |
|---|---|---|
| 用户级 | `~/.rdc-agent` | 存储用户级 agent、skill、policy、knowledge 等；可配置独立 RDC-Tool。 |
| 项目级 | `<project>/.rdc-agent` | 存储项目级资源、inputs、artifacts；不应写入 session 临时数据。 |
| RDC-Tool 安装根 | Windows: `%LOCALAPPDATA%/Programs/rdc-tool`；Linux：已配置根 | 二进制、Python、schema 与 catalog fingerprint 所在处。 |
| 中间产物根 | `rdc-tool-intermediate` 等 | RDC-Tool/Agent 的中间工件，由 RDC host runtime env 驱动。 |

**分节来源**
- [scoped-runtime-resources.md:1-40](file://docs/product/scoped-runtime-resources.md#L1-L40)
- [RdcCliInvokerService.ts:61-120](file://src/main/rdc/RdcCliInvokerService.ts#L61-L120)

### builtin profile contracts 与 external tool guide 的区别
| 维度 | builtin profile contracts | external tool guide |
|---|---|---|
| 文件 | `scripts/builtin-profile-contracts.mjs` 校验内置 agent manifest | `scripts/generate-rdc-tool-guides.mjs` 使用 `rdc-tool-guide-catalog.json` 与 `rdc-tool-guide-members.json` 生成参考文档 |
| 目的 | 验证 bundled agent 的行为契约：allowed tools、forbidden tools、required skills、internal-only 限制等 | 为用户和 skill author 展示特定专业需要的 RDC 操作 |
| 运行时影响 | 与 Agent profile、policy、tool allowlist 一起参与权限装配 | 只提供参考信息，不授予执行权限 |
| 与 RDC-Tool catalog 的关系 | 不能绕过 RDC-Tool catalog；二者取交集或组合 | 必须以“与 app 发布时一致的 catalog fingerprint”为前提 |

这意味着：
- 一个 builtin agent 可以在 contract 中没有声明某些 internal tools，从而保证它不会主动调用 shell 或高风险工具。
- tool guide 可以帮助用户理解某个 RDC 操作如何使用，但它不决定能否执行。
- 如果未来 RDC-Tool catalog 增加操作，需要同时审查 guide 成员表、contract 与 fingerprint，而不只是新增文档。

**分节来源**
- [builtin-profile-contracts.mjs:1-40](file://scripts/builtin-profile-contracts.mjs#L1-L40)
- [generate-rdc-tool-guides.mjs:1-45](file://scripts/generate-rdc-tool-guides.mjs#L1-L45)

## 依赖与契约关系分析

```mermaid
classDiagram
    class RdcCliInvokerService {
        +isAvailable() bool
        +getRuntimeMetadata() ToolRuntimeMetadata
        +getRuntimeSummary(refresh) Promise
        +loadCatalog(settings, refresh) Promise
        +executeCLI(command, args, options) Promise
        +call(request) Promise
        +onInvocationTrace(listener) Function
    }

    class RdcCatalogIdentity {
        +packagedRdcCatalogIdentity() RdcCatalogIdentity
        +assertRdcCatalogIdentity(installed, expected) void
    }

    class RdcHostLayout {
        +target
        +runtimeDir
        +pythonExecutable
        +nativeLibrary
        +bindingModule
        +windowsPaths
    }

    class ToolCatalog {
        +schema_version
        +fingerprint
        +tools
        +tool_count
        +namespaces
        +runtime
    }

    class RdcToolProcess {
        <<external>>
    }

    RdcCliInvokerService --> RdcCatalogIdentity : "校验期望 catalog"
    RdcCliInvokerService --> RdcHostLayout : "推导安装路径"
    RdcCliInvokerService --> ToolCatalog : "构造并缓存"
    RdcCliInvokerService --> RdcToolProcess : "shell 启动"
```

**图示来源**
- [RdcCliInvokerService.ts:470-505](file://src/main/rdc/RdcCliInvokerService.ts#L470-L505)
- [rdcCatalogIdentity.ts:1-73](file://src/main/rdc/rdcCatalogIdentity.ts#L1-L73)
- [rdcLayout.ts:1-40](file://src/main/platform/rdcLayout.ts#L1-L40)

### 目录层级依赖
```mermaid
graph LR
    MainApp["RDC-Agent 主进程"] --> Invoker["RdcCliInvokerService"]
    Invoker --> PathCheck["rdcLayout"]
    Invoker --> IdentityCheck["rdcCatalogIdentity"]
    Invoker --> Shell["ShellInvocationService"]
    Shell --> RdcTool["RDC-Tool CLI"]
    RdcTool --> Binary["binaries/os/arch"]
    RdcTool --> Py["bundled Python"]
    RdcTool --> Schema["tool_catalog 与 schema"]
```

**图示来源**
- [RdcCliInvokerService.ts:1-30](file://src/main/rdc/RdcCliInvokerService.ts#L1-L30)
- [rdcLayout.ts:1-40](file://src/main/platform/rdcLayout.ts#L1-L40)

### Catalog Fingerprint 校验流程图
```mermaid
flowchart TD
    Start(["加载版本目录"]) --> ParseVersion["解析 RDC-Tool version --json"]
    ParseVersion --> VersionOk{"schema_version 与 tool_version 合法？"}
    VersionOk -- 否 --> Upgrade["返回 RDC_UPGRADE_REQUIRED"]
    VersionOk -- 是 --> LoadTools["调用 tools list --full --json"]
    LoadTools --> ValidateTools["validateDefinitions + validateApplicationOperations"]
    ValidateTools --> CompareVersions{"版本目录 fingerprint == tools list fingerprint？"}
    CompareVersions -- 否 --> CatalogMismatchA["RDC_CATALOG_MISMATCH"]
    CompareVersions -- 是 --> CompareExpected{"served fingerprint == expected fingerprint？"}
    CompareExpected -- 否 --> CatalogMismatchB["RDC_CATALOG_MISMATCH"]
    CompareExpected -- 是 --> Success["返回目录 fingerprint + tools"]
```

**图示来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)
- [rdcCatalogIdentity.ts:43-73](file://src/main/rdc/rdcCatalogIdentity.ts#L43-L73)

**分节来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)
- [rdcLayout.ts:70-110](file://src/main/platform/rdcLayout.ts#L70-L110)
- [rdcCatalogIdentity.ts:43-73](file://src/main/rdc/rdcCatalogIdentity.ts#L43-L73)

## 性能与可观测性

### 缓存策略
- `catalogs`：用于保存正在加载的 Promise，避免并发重复加载。
- `validatedCatalogs`：保存已通过 catalog fingerprint 校验的结果。
- `versions`：缓存某份 settings 对应的 RDC-Tool tool_version。
- settings 序列化后的 canonical JSON 作为三者的共同 key。

优点：
- 相同 Python 安装、CLI entry、环境和工作目录可复用 catalog。
- 不同 env 或 workingDirectory 不会被误用。
- 加载失败后会删除相关缓存项，允许重试。

风险：
- 如果用户在不刷新 settings 的情况下替换了磁盘上的 RDC-Tool，已缓存的 validated catalog 可能在下次调用前仍被视为可用；可通过显式刷新或重启应用消除。

### 超时模型
- `version`、`tools list`、`daemon`、`context`、`doctor`：使用控制命令固定超时。
- `call`：走 `watchRdcOperation`，受 `noProgressTimeoutMs`、cancel timeout 和 abort signal 共同约束。
- RDC-Tool 子进程的 `PYTHONHOME`/`PYTHONPATH` 被明确清除，减少因外部 Python 环境导致的慢速导入或路径扩展。

### 可观测性
- `onInvocationTrace` 可订阅每次 `call` 的请求与结果 trace。
- `createRuntimeMetadata` 记录 source、command、workingDirectory、intermediateRoot、version、catalog 是否存在等信息，用于诊断 RDC-Tool 是 configured/unconfigured、是否已加载 fingerprint。

**分节来源**
- [RdcCliInvokerService.ts:30-120](file://src/main/rdc/RdcCliInvokerService.ts#L30-L120)
- [RdcCliInvokerService.ts:240-320](file://src/main/rdc/RdcCliInvokerService.ts#L240-L320)
- [RdcCliInvokerService.ts:320-400](file://src/main/rdc/RdcCliInvokerService.ts#L320-L400)

## 故障排查指南

### 症状一：找不到 RDC-Tool
**可能原因**
- `settings.enabled` 为 false。
- `settings.command` 为空。
- `settings.command` 是指定路径但文件中不存在。
- `settings.argsPrefix[0]` 不在 RDC-Tool 安装中。
- Python 与 CLI entry 解析到的 realpath 不在同一安装根。

**建议操作**
- 确认设置的 command 是指向 bundled Python（例如 Windows `python/python.exe`）。
- 确认 argsPrefix 的第一项指向 `cli/run_cli.py`。
- 在 Windows 上检查 `%LOCALAPPDATA%/Programs/rdc-tool`。
- 如果刚升级 RDC-Tool，请重新加载 settings 并刷新 catalog。

**分节来源**
- [RdcCliInvokerService.ts:61-120](file://src/main/rdc/RdcCliInvokerService.ts#L61-L120)
- [rdcLayout.ts:70-110](file://src/main/platform/rdcLayout.ts#L70-L110)

### 症状二：路径中包含空格
RDC-Tool 安装根和路径主要通过 normalized absolute path 与 samePath 规则校验；Windows 路径会大小写折叠，POSIX 则按原样比较。若命令行参数本身带有空格，外层 `ShellInvocationService` 会负责拼接 shell/argv，而 RDC-Tool 侧应以 JSON 输入为主。排查时应检查：
- 是否通过 `command` 直接指定含空格的绝对路径。
- argsPrefix 是否指向正确的 `cli/run_cli.py`。
- workingDirectory 是否与 RDC-Tool 根一致。

**分节来源**
- [rdcLayout.ts:40-70](file://src/main/platform/rdcLayout.ts#L40-L70)
- [RdcCliInvokerService.ts:240-320](file://src/main/rdc/RdcCliInvokerService.ts#L240-L320)

### 症状三：checksum/fingerprint 不一致
这是预期的保护行为，而不是可忽略的 warning。`assertRdcCatalogIdentity` 会在以下情况抛出 `RDC_CATALOG_MISMATCH`：
- RDC-Tool 报告的版本 catalog fingerprint 与实际 `tools list` fingerprint 不一致。
- RDC-Tool 实际 serve 的 fingerprint 与本构建期望 fingerprint 不一致。
- tool_count 不一致。

**建议操作**
- 卸载或移除旧的 RDC-Tool。
- 安装与 RDC-Agent 构建匹配的 RDC-Tool 版本。
- 不要手动替换 binaries 或 Python 包，因为这很可能改变 catalog fingerprint。
- 如需升级 RDC-Agent，应同步升级 RDC-Tool。

**分节来源**
- [rdcCatalogIdentity.ts:43-73](file://src/main/rdc/rdcCatalogIdentity.ts#L43-L73)
- [rdc-tool-catalog-identity.json:1-4](file://resources/agent-runtime/rdc-tool-catalog-identity.json#L1-L4)

### 症状四：Python 依赖缺失
RDC-Agent 不直接安装 RDC-Tool 的 Python 依赖；这些属于 RDC-Tool 安装的责任。如果 bundled Python 被外部覆盖、virtual environment 被引入，可能出现依赖缺失。修复措施：
- 恢复 RDC-Tool 安装，使 bundled Python 与其 packages、bindings 保持配套。
- 不要把项目的 virtualenv 路径注入到 RDC-Tool 执行环境中。
- 检查 `PYTHONHOME` 与 `PYTHONPATH`；RDC-Invoker 会清除这两个变量，但不排除上游传入的环境污染了 Python 初始化。

**分节来源**
- [RdcCliInvokerService.ts:280-320](file://src/main/rdc/RdcCliInvokerService.ts#L280-L320)
- [rdcLayout.ts:1-40](file://src/main/platform/rdcLayout.ts#L1-L40)

### 症状五：命令行输出格式与 schema 不匹配
RDC-Agent 假设 RDC-Tool 以 JSON 形式返回原生 envelope，并进一步校验：
- `version`：schema_version 与 data.schema_version 必须为 `3.0.0`，且 tool_version 非空。
- `tools list`：必须返回受支持的 envelope schema。
- `call`：result 必须能被 `parseRdcNativeResult` 解析，且 `artifacts` 必须是符合 `ToolArtifactsSchema` 的数组或 undefined。

如果第三方工具伪装成 RDC-Tool，或自定义 RDC-Tool 输出缺失关键字段，会出现：
- `RDC_UPGRADE_REQUIRED`：版本或 catalog schema 不被支持。
- `RDC_CLI_PROTOCOL`：artifact 结构非法。
- `EXECUTION_ERROR`：底层异常被统一包装。

**建议操作**
- 不要直接使用非 RDC-Tool 的 Python 程序冒充 `command`。
- 如果 RDC-Tool 尚未达到支持版本，升级到具备当前 catalog contract 的版本。
- 保留原始 stderr 以便区分 RDC-Tool 内部错误与 RDC-Agent 协议错误。

**分节来源**
- [RdcCliInvokerService.ts:120-195](file://src/main/rdc/RdcCliInvokerService.ts#L120-L195)
- [RdcCliInvokerService.ts:401-470](file://src/main/rdc/RdcCliInvokerService.ts#L401-L470)

### 症状六：catalog 与 profile 或 guide 不一致
常见误解是把“profile 允许 RDC 工具”理解为“RDC-Tool 一定提供该工具”。实际情况是：
- profile contract 限制 agent 的行为。
- tool guide 提供操作步骤说明。
- catalog fingerprint 才决定 RDC-Agent 认为 RDC-Tool 当前能使用哪些工具。

修复方向取决于不一致的原因：
- 只想升级文档：先对齐 RDC-Tool catalog，再生成 guide members。
- 想调整 agent 能力：修改 profile contract，同时确认 catalog fingerprint 与 RDC-Tool 安装一致。
- 测试环境中自定义 catalog：确保 fixture catalog 的 fingerprint、tool_count、application operations 与预期一致，否则 `loadCatalog` 仍会失败。

**分节来源**
- [builtin-profile-contracts.mjs:1-40](file://scripts/builtin-profile-contracts.mjs#L1-L40)
- [generate-rdc-tool-guides.mjs:1-45](file://scripts/generate-rdc-tool-guides.mjs#L1-L45)
- [RdcCliInvokerService.test.ts:80-180](file://src/main/rdc/RdcCliInvokerService.test.ts#L80-L180)

## 结论
RDC-Agent 与 RDC-Tool 的关系是“主进程封装 + CLI 执行 + 强契约校验”，而不是“在主进程中重写 RDC JSON API”。这一设计的核心收益是：
- RDC-Tool 二进制、Python、schema、catalog 必须由同一安装提供。
- 目录被 catalog + fingerprint 保护，不允许被简单替换或损坏后继续使用。
- profile contract 与 tool guide 属于 Agent 行为和知识层面的约定，不等于 bypass RDC-Tool 安全性。
- Windows/Linux 安装布局由平台模块集中管理，避免在各处硬编码路径。
- 用户级和项目级 scoped resources 主要用于 Agent/skill/policy/knowledge 等范围化资源，RDC-Tool catalog 则由 settings 指定的安装实例提供。

在实际维护中，任何与 RDC-Tool 集成的变更都应考虑三条线：
1. 安装布局是否正确（Windows/Linux、Python、binding、CLI entry）。
2. catalog fingerprint 是否与期望版本一致。
3. 上层 agent profile 和 tool guide 是否与真实 catalog 同步。