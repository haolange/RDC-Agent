---
name: debugger-gpu-tools
description: Operation knowledge for Debugger planning and owning execution to localize rendering faults, test competing causes, and verify restoration.
audience:
  - debugger
  - general
  - executor
---

# Debugger GPU Tool

定位渲染错误时挑选 GPU 操作用这本手册。Debugger 规划时只读，现场观察委派给 Executor；执行由 Executor 预载。通用的调用和结果规则见 `$gpu-operations`，每个操作的参数见 [工具参考](references/tools.md)。

## 选择路径

1. **先画出来源**。锚定目标像素后，用 `graph.trace_provenance`（带 `resource_id`、`event_id` 与 `pixel`）得到写出它的版本、事件和上游资源，再沿这条链逐级读同一区域：上游读数正常、这一级输出异常的版本，就是第一个出错的生产者。链上每一级只查它自己的输入，不必遍历整帧。
   - 起点之后按整个资源追溯：下一级读哪个区域由上一级的采样坐标决定，见 `$pixel-forensics`。`may_persist` 表示旧内容可能残留，要连同更早的版本一起核对。
   - `frontier` 是 `before_frame` 时，问题在帧开始前就存在：查 `state=capture_initial` 的内容、上一帧结果或静态资源。
   - 同一资源有很多次写入时，在它的版本序列上二分，不逐个 draw 检查。
2. **缩小事件区间**。在出错的 pass 内用 action tree、search、details、parent chain 和状态变化点找 First Bad Event。`event.get_action_tree(event_id=...)` 只读该节点及子树；相邻事件用 `event.search_actions` 的 `event_id_min`／`event_id_max` 限定范围。核对分页、深度、节点预算和截断，没读到的不当作不存在。
3. **从像素出发**。从当前事件的输出目标开始；用户没给坐标时，先受控导出再 `read_image` 找候选区域，坐标映射按 `$pixel-forensics` 核对。区域难以落到单点时，用 `texture.get_region_values` 读原生纹理上的有界矩形，再选目标点和邻近控制点。配对使用 pixel value／region／history／stats／histogram；亮度或区域统计本身不是异常或因果证据。
   - 候选区域属于哪个对象还不确定时，从对象侧核对：`texture.render_overlay` 的 Drawcall 高亮或 `texture.diff` 的事件前后差异给出 draw 的实际覆盖。
   - 批量写记录前，先做能排除解释的最小只读配对：同一原生纹理、subresource 和坐标上，取事件前后的目标点与控制点，再看 history 里各片元的 valid、passed、shader-out、pre/post-mod。回执缺字段或读数矛盾时保留 unknown，不以猜测值设计干预。
4. **读候选事件的输入**。按需读 pipeline sections、bindings、constant buffers、vertex/index、post-transform mesh 和 shader source/reflection；失败不当成空绑定。Pixel History 给出 surviving `primitive_id` 而归属未知时，先试 `shader_debug.start`，再用 `mesh.get_drawcall_mesh_config` 的有界范围核对；索引、顶点属性、纹理／常量和 shader 路径在同一回放里闭合，才提高归属等级。
5. **与正常的捕获对照**。计划里有正常 capture 时，先由持有回放的 General 用 `gpu` 的 `capture_compare(inputId)` 取结构差异，再决定逐项读什么。Executor 没有这个动作，需要的差异由任务说明带入。差异只是候选，最先出现的不一定是根因；结构完全相同而画面不同，说明差在资源内容或常量。解读见 `$cross-capture-alignment`。
6. **干预**。按证据选择能区分解释的 shader 调试或替换。`shader.get_source` 返回 `source_available=false` 时，按 `fallback_args` 指定的 target 读反汇编和本次 `edit_plan`。展示用反汇编只读时，查可编辑的中间表示。修改所检验的变量，记录实际生效范围。`allowed_edit_inputs` 是可选输入形式，`allowed_ops` 只限制结构化便利操作。记录真实 replacement，按 baseline → variant → restored 撤销和恢复。
   - 需要工作文件构建变体时，用 `export.shader_bundle`（`disassembly_target` 与编辑视图一致）导出，核对 manifest 后做最小 diff，再用 `shader.compile.source_path` 验证。
7. **导出最小证据**。只导出支撑当前 Claim 的内容；unsupported 不是空结果。

结果里把直接读取、工具投影和推断分开。某项检查排除了一个解释时，写明适用的事件、subresource 和参数；不能定位就选下一项检查。

- `event.get_api_calls` 看真实的类型化参数；`resource.get_details` 的初始化关联追到 chunk，首次使用不是创建证据。
- `event.get_resource_usage` 回答"这个事件绑定了哪些资源"，`resource.get_usage` 回答"这个资源在哪些事件被用到"；一项失败后按实际失败判断另一项是否可用。
- 顶点输入、viewport/scissor、blend/stencil、push constants 和资源状态从所需的 pipeline sections 读；实际的 sampler 与 descriptor 范围用来区分空槽、错误视图和未访问的描述符。
