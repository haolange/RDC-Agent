---
name: analyzer-architecture-method
description: Write Analyzer Architecture Model versions on existing gpu.investigation kinds without crossing Observed / Reconstructed / Authoring layers.
---

# Analyzer Architecture Method

Use this skill during Analyzer execution. The Architecture Model is written as `gpu.investigation` Session Artifacts.

## Three layers

Each Claim stays on the layer its evidence supports. This table is the layer definition the other analysis skills refer to.

| Layer | Content | `claimKind` | Epistemic / verification |
| --- | --- | --- | --- |
| Observed | Capture draws / dispatches / copies / barriers / presents | `observed_fact` | `observed` / `observed` |
| Reconstructed | Event / Resource / Pass structure derived from the capture | `derived_structure` | `derived` / `reconstructed` |
| Authoring | Engine / Material / RenderGraph hypothesis | `semantic_inference` or `hypothesis` | `inferred` or `unknown` |

`event.list_passes`, `graph.*` and `shader.get_fingerprint` compute the structure and give each item a `certainty`. `exact` is an operation the API recorded and supports Observed; `derived` follows from bound state or shader code and supports Reconstructed; `inferred` and `unresolved` belong in the Unknown Frontier until a check settles them.

## Incremental Architecture Model

Shape: one `ClaimSet` (`kind: claim_set`) titled Architecture Model, written by General from the member Claims delegated analysts write.

1. Have the executor compute the skeleton once: passes, render graph, resource lifetimes, and fingerprints of the shaders in question. Interpret it with `$pass-graph-analysis`, `$resource-versioning` and `$shader-ir-analysis`; add Observed facts the graph does not hold with `$capture-facts`, and comparisons with `$cross-capture-alignment`.
2. Include the observations and reconstructions the approved question needs, plus an explicit Unknown Frontier where applicable. Write an Authoring hypothesis when evidence suggests one, not to fill a layer. When the project's sources are open, `project_map` ties passes and shaders to files; its own evidence level decides how strongly the link may be worded.
3. Version by `supersedes` on the previous Architecture Model. Keep a continuing claim's logical `claimId` across versions and use a new ID only for a genuinely new claim; before retiring an ID, check the evidence that depends on it. Each version names what changed, what stayed, and what remains unknown.
4. Mark `ready` only with provenance (`$artifact-provenance`).

Before delivering, compare the requested coverage with the actual observations. A major relationship within the approved goal that an available, authorized query can still distinguish is checked, or the reason it cannot run is recorded. Pages or tails of an existing result that were not read are followed or searched, not reported as blockers. The Unknown Frontier records what remains uncertain; it does not show that coverage is complete. Minor resources and unavailable engine semantics need no tracing. Stop at `$renderdoc-execution` 「交付标准」.

## 多 capture：由应用管理身份

1. 使用批准计划冻结的 inputId、内容 hash 和设备，由拥有现场的 General 在同一产品 session 内按需通过 `gpu` 的 `capture_select(inputId)` 串行切换。应用负责现场释放、身份重准备和签名回执；遵守 `$renderdoc-execution` 的权限及恢复要求。
2. 每次切换准备完成后，委派 executor 在当前身份内采集计划所需的事件索引、action details、父链、pipeline shader hash/debug_name 和附件。保存每份原始事实及其 capture hash、产品 session、原生 replay 身份、event、operation 和证据引用。
3. 每份 capture 保持独立的 World State 与原生 replay 绑定。比较已保存材料，不跨身份借用 live lease，也不伪造 session/context/lease。调查结束时通过 `capture_restore` 恢复进入执行时的 capture、事件和目标，核对实际状态与回执；恢复失败须保留缺口。
4. 只问两份 capture 结构上差在哪里时，不必切换：`gpu` 的 `capture_compare(inputId)` 在当前回放旁临时打开另一份，返回确定性的对齐与差异，随后关闭。解读按 $cross-capture-alignment。需要另一份 capture 的像素、常量或耗时，再按上面的步骤切换。自己对齐已保存的事实时，marker_path 缺失保留 null，重复 marker 不唯一，不用跨文件 ResourceId 充当稳定键；没有 marker 的对应关系是启发式，保留反证和歧义。

读写方向在 usage 里可以为 null，由 `graph.*` 读取管线状态与 shader 代码判定；`unresolved_accesses` 不为零时，同一操作再调用一次会继续处理剩余部分。不能从空 usage 宣称“未使用”。回归对照先声明预期事实，保留原始结果、身份与 unsupported，再报告观察和推断。证据包仅是这些已有产物的组织方式，不创建宏或新的调查类型。

mesh 先区分 VS input 与 post-transform：输入位置、NORMAL、TEXCOORD0 按真实格式、布局与索引读取，保留坐标来源；归一化整数 NORMAL 不能直接解释成几何法线。输出只按已验证的反射布局解释，不能把 TEXCOORD 猜成法线。需要法线/UV 的 OBJ 使用显式 vs_input 空间及已确认的浮点属性；postvs OBJ 仍是位置预览，不能混入输入法线。没有可靠布局时明确 unsupported，读取失败另报错误；GS 未绑定是合法空结果。shader 的 resource_name、debug_name 与 debug_source_files 分别表达显示名称、自定义调试名和源码文件名，缺失名称为 null。工具字段和限制以本次冻结 catalog 及生成参考为准。
