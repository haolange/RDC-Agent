---
name: optimizer-gpu-tools
description: Operation knowledge for Optimizer planning and owning execution to measure costs, run controlled shader interventions, and verify visual and numeric restoration.
audience:
  - optimizer
  - general
  - executor
---

# Optimizer GPU Tool

Optimizer 可按需只读本手册及引用，在计划前核对参数、输出、采证和调用成本；执行由 Executor 预载。先读 `$gpu-operations`，再按实验 Plan 读取 [工具参考](references/tools.md) 的相关条目。它只提供测量和操作知识，不改变工具、会话或路径权限。

## 选择路径

1. **先问设备能告诉你什么**。`device.get_capabilities` 给出这个 GPU 上每种观测能力的状态：`available` 直接用；`locked` 把 `unlock` 的步骤告诉用户，由用户决定；`unsupported` 就换证据，不用别的数字顶替。计划和结论都建立在实际可用的能力上。
2. **定位成本**。`metric.get_event_durations` 找最贵的事件；`event.list_passes` 把它们归到 pass。事件会重叠执行，耗时之和不是整帧时间；整帧用 `metric.get_frame_timing`，它含回放调度空隙，不是原程序的帧时间，不支持时不用热点之和替代。
3. **区分限制因素**。先取 invocation、覆盖与图元等管线统计，它们说明工作量，不说明硬件在等什么。`metric.list` 里 `category` 为 occupancy、latency、bandwidth、memory 的硬件指标才说明后者，用 `metric.sample` 按事件取。`source` 是真实来源；`mapping=native_only` 的指标只在同一 GPU 上比较。
4. **需要时间线、厂商指标或整段采样时用 trace**。`trace.collect` 记录，`trace.query` 按 event、pass、span 或 interval 汇总，可用分组以返回的 `groupings` 为准。读数时看 `coverage` 与 `undersampled`：短于采样间隔的工作只有估计值。`gaps` 写明缺了什么，没有事件标签就只归因到驱动的 render pass 或时间段。
5. **统一操作不够时用厂商操作**。`nvidia.*`、`android.*`、`arm.*`、`apple.*` 保留厂商自己的参数和名称，导出的表格用 `artifact.read_table` 读；没有对应操作的能力用 `native.run`。会启动外部程序的操作需要用户批准，先说明为什么要跑它。
6. **看结构上的浪费**。`graph.get_render_graph` 的 `unread_outputs`、`graph.get_resource_versions` 的 `overwritten_unread`，以及 pass 附件里不必要的 load/store，是不依赖计数器的候选；`frame_end` 的输出可能被下一帧或呈现使用，先核对再下结论。
7. **做实验**。先读 edit plan 和能力，再绑定 experimentId 执行 compile/replace。baseline → intervention → variant → rollback → restored 每段都保存主进程签名回执和配对观察；错误 replacement、回滚失败或恢复测量不一致时实验不能关闭。
8. **判断收益**。基线、变体、恢复用同一个测量操作、相同的范围、samples（至少 2）与 warmup，交给 `metric.compare` 判断：`within_noise` 不是收益，`undetermined` 要增加采样，条件不一致会被拒绝。画质用同一 event、subresource、区域与格式的纹理 diff 或 image diff 对照，形状不一致、NaN/Inf、infinite PSNR 按明确状态解释。

只输出能复核收益与质量约束的最小证据。停止时报告已测方法、噪声边界、未测路径和恢复状态。工具不提供“优化原因”或“安全回滚”的快捷答案；这些结论由 `$optimization-experiment` 的实验纪律产生。
