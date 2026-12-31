---
name: analyzer-gpu-tools
description: Operation knowledge for Analyzer planning and owning execution to reconstruct passes, resources, bindings, shaders, and data flow without overstating author intent.
audience:
  - analyzer
  - general
  - executor
---

# Analyzer GPU Tool

Analyzer 可按需只读本手册及引用，在计划前核对参数、输出、采证和调用成本；执行由 Executor 预载。先读 `$gpu-operations`，再按 Plan 读取 [工具参考](references/tools.md) 的相关条目。

## 选择路径

1. **先算骨架**。`event.list_passes` 列出 pass 及划分依据，`graph.get_render_graph` 给出依赖边、帧前内容和无人读取的输出，`graph.get_resource_versions` 不带资源时列出全部生命周期。这些结果是确定性计算，不要再用 action tree 和 usage 手工拼一遍。
2. **沿问题追**。从用户所问的输出用 `graph.trace_provenance` 反向追溯，给出 `pixel` 时第一步只含真正写入它的事件。`frontier` 说明停在哪里：`before_frame` 是静态资源或上一帧结果，`max_depth`／`max_nodes` 表示还能继续。mip 链、图集和数组用 `granularity=subresource`。
3. **处理说不清的边**。每项带 `certainty`。`inferred` 与 `unresolved` 先看 `unresolved_accesses`：不为零就再调用一次继续判定；仍不清楚时，在那个事件读 pipeline sections、绑定和 shader，或比较事件前后的同一区域。
4. **读 shader**。`shader.get_fingerprint` 判断是否同一份代码，再对代表性的 shader 读 source、disassembly、reflection 与 constant block。代码行为、反汇编和作者意图分层记录。
5. **说明成本**。只需要相对成本时用 `metric.get_event_durations`；事件会重叠执行，耗时之和不是整帧时间。需要硬件指标或时间线时先看 `device.get_capabilities`，再用 `trace.collect` 与 `trace.query`。
6. **导出最小证据**。只保存复查需要的纹理、buffer、mesh、shader 或 cbuffer。

报告保持 Observed / Reconstructed / Authoring 分层，对应关系见 `$analyzer-architecture-method`。空绑定、空采样、后端 unsupported 与读取失败分别记录。pass 为什么存在、属于哪种引擎机制是带证据的推断，不写成工具原始事实。

资源枚举的 descriptor_store 可继续由 `resource.get_descriptors` 按范围读取；当前 draw 的实际访问与存储中尚未访问的槽位是两种不同事实。初始化关联通过 `resource.get_details` 追到 `event.get_api_calls` 的 chunk；不得虚构创建调用栈。采样器参数、布局/状态快照及管线完整数组保留原始索引。
