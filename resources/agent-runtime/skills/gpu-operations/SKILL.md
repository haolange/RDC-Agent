---
name: gpu-operations
description: Plan and interpret GPU operations using shared CLI, identity, output, error, evidence, and side-effect rules. Execution belongs to the lease owner via the frozen Settings CLI binding.
audience:
  - general
  - debugger
  - analyzer
  - optimizer
  - executor
---

# GPU 操作

Mission 只读手册规划参数与成本。Executor 在借用的回放上用 `gpu`。只读委派可观察现场，完整委派可执行实验。

## 按需查阅操作

- 当前版手册或上下文已明确本次参数约束、`effects` 和所需的 `evidence_kind`，且前置条件满足时直接调用。换像素可复用同一契约。缺现场信息先观察回放。
- 用 `skill_read` 读 $debugger-gpu-tools、$analyzer-gpu-tools 或 $optimizer-gpu-tools 的 `reference="references/tools.md"`，截断时按整文件 hash 和 `offset`／`limit` 分页。
- 不确定选哪个操作时，Executor 用 `search` 在冻结目录找候选，按 `total`／`truncated` 判断覆盖。完整枚举用 `list`，将 `next` 原样传给 `cursor`。`available` 只表示静态准入。
- 契约不明或理解有误时用 `describe` 核对。例如像素历史的 `target` 只读到 `object` 时，先查子字段。按附件索引定位就只传索引，别再附带纹理 ID。

```json
{"discovery":{"kind":"describe","operation":"texture.get_pixel_history"}}
```

## 调用

```json
{"operation":"pipeline.get_state","args":{"event_id":42,"detail":"summary","sections":["output_targets","depth_stencil"]}}
```

- 提交 operation、业务 args，以及实验需要时的 `experimentId`。`capture_file_id`、`session_id`、context 等身份由主进程注入。capture 打开关闭、context 切换、remote、daemon 生命周期和全局设置走应用的专门入口。
- 能由一个操作算出的结构不自己拼：pass、依赖图、资源版本、来源追溯、捕获对比、shader 指纹和两次测量的比较都有现成的确定性操作。
- 一次只做一个操作，直接调用。发现、制品读取和互不依赖的观察（多个像素点、多个事件、多张导出）放在同一条消息里，宿主按顺序逐个执行；分页、干预、实验各阶段和恢复依次等结果。
- 要对一批事件、资源或像素重复同样的读取，再筛选、汇总成一个小结果时，用 `tool_script`：脚本里逐个 `tools.call('gpu', …)`，只打印结论需要的行。完整结果留在脚本里，不进入上下文；每次调用照常审批并留回执，需要引用的证据打印它的 `evidence.ref`。先直接调用一次看清返回结构，再写循环。只有一两次调用、要看图，或下一步取决于对结果的判断时直接调用。
- 声明 `external_tool` 的操作会启动外部程序，由用户批准。调用前用一句话说明要跑什么、为什么。被拒绝就换别的证据。
- 导出用本轮独有的文件名，按阶段保存证据。遇到重名就换一个新路径。大结果分页或限定区域。

## 读结果

- 先看 canonical envelope 的 `ok`，再读 `data`、`error`、`meta`、`artifacts`。合法的空集合有成功语义；读取失败、unsupported、预算耗尽和取消各自保留，不当成空值或零。事件结果核对 requested／applied／image EID。
- 制品包装的 `owner` 是产品会话；`gpuExecutionIdentity` 的 `contextId`、`replaySessionId`、`captureFileId` 对应 `runtime_context` 的同名字段，CLI 原生 `session_id` 是 replay。只有同名字段不一致才是归属反证，没读到就保持未知。
- 主进程资格化的原生失败标 `ok:false`、`source:main-qualified-native-failure`。只有 `mainValidation.preservationVerified=true`、`leaseState=retained` 且有 `nativeFailure.proof` 时，才能在原计划内继续；`quarantined` 或只有错误文字时不试探继续，也不自动重试被拒绝的操作。
- 现场重开后，旧的 shader-debug、replacement、remote handle 都失效，需要时由当前 replay 重新建立；capture hash 相同不能让旧 handle 复活。
- `system.get_capabilities` 的事件绑定检查只针对查询时的 active event；`not_currently_probed` 不说明其他 draw 被阻断，要在目标事件读 shader 和 `edit_plan` 再判断。`shader.get_source` 拿不到调试源码时，先验证回执里格式明确的 fallback。
- `export.screenshot` 和 `texture.render_overlay` 是展示画面，像素坐标不是源纹理坐标。在原生纹理上选区域或读像素前，核对事件、目标 texture、subresource 与尺寸；需要时用不带显示控制的 `export.texture` 导出原生纹理再定位。导出图只证明所属事件与纹理，不证明设备屏幕的呈现。
- `state=capture_initial` 只读捕获保存的帧前内容，不能同时传 `event_id`，缺来源就停下。
- 原生 shader debugger 的 `pc` 是 trace 中单调递增的 `stepIndex`，不是反汇编指令号、SPIR-V ID 或源码行号；`ContinueDebug` 的批次逐项消费，变量读回是截至该步的累积快照。

## 实验回执

- 按 `evidence_kind` 匹配实验阶段。基线、变体、恢复用同一 measurement 和采样条件，各存一份新文件；是否真有变化由 `metric.compare` 判断。干预和撤销用 intervention 和 rollback。普通像素查询可补充观察。
- 按 `edit_plan` 选有界操作或 `diff_text`；干预前可用 `shader.compile` 带同一补丁预览前后原文与差异。涉及新操作数时，把它的定义和用处一并挂到实验依据上，让人看得出改了哪个变量。
- 提交时核对目标事件、阶段、当前绑定 shader 和原文的 `expected_source_hash`。共用该资源的绘制都会看到变体。把定位和对照的原始读数挂到实验引用的证据上。
- 各阶段传同一 `experimentId`。把 `receipt.uri`／`receipt.expectedHash` 填入 `Experiment.executionEvidence`；可用 `investigation_read` 读实验设计，按时间找回签名回执。外层工具输出不能代签。
- `shader.edit_and_replace` 把变更登记到所属 replay；`shader.list_replacements` 枚举同一活动集合，`shader.revert_replacement` 撤销指定项。WorldState 的 `shaderReplacement`／`patchStack` 引用的是同一状态在基线、变体、恢复态各自的枚举回执。
- 确认冻结目录在本次权限下没有可达的数据写入或替换操作时，只能把该范围的 `dataState` 记为不适用；不可枚举、effects 未知或查询失败都保持 unknown。
- `runtime_context.hostControls` 的 `artifactCapacity` 是点时余量，不是预留；`operationBudget.noProgressTimeoutMs` 是每个 GPU 操作的无进展耐心，持续有进展的操作没有总时长，静默超过它的操作被判定卡住。字段 unavailable 时保持未知。
