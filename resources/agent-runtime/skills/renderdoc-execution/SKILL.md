---
name: renderdoc-execution
description: Execute a frozen RenderDoc investigation plan, deliver in place, and checkpoint changes requiring strategic realignment.
---

# RenderDoc Execution

General 读冻结计划和最新 Checkpoint，按用户原话和实际回执遵守限制。CLI 见 $rdc-tool-shell。

## 调查主线

1. **锚定**。把用户目标落到当前 capture 的具体对象：哪张原生纹理、哪个区域、哪个事件或 draw、哪条资源链，以及"它就是用户所指"的依据。依据分三档，写在锚点 Evidence 的 summary 开头：`user-confirmed`、`cross-validated`（两条独立路径互相印证）、`candidate`。做法见 $pixel-forensics。锚点仍是候选时，下一步优先做能确立或否定它的检查。
2. **解释与预测**。对已锚定的对象保留可以互相区分的解释，每条写明成立时应观察到什么、什么观察会削弱或排除它。来自 Knowledge 的解释另写适用条件里哪些已匹配、未知或不符；条件未知先核对，证伪了才排除。
3. **选下一项检查**。比较仍有依据的解释对同一次检查的预测。若都预测同样的变化，优先检验它们有分歧的变量。局部贡献只在影响这一决策时追加对照。根据实测更新谁被支持、削弱、排除或暂缓。
4. **在决策点记录**。锚定、解释取舍、实验和审查后，在 Checkpoint 留下新证据、已排除的方向；`unresolvedFrontier` 留下仍能改变结论的下一项检查及其预测。
5. **请独立核验**。形成拟接受的定位、归因或因果主张后，交给 Verifier 核验。
6. **继续或交付**。每次审查后按「够了」核对原目标。原问题仍有未答部分：有可读的具体输入就续入原 Task 或新建补证 Task，没有就写进报告的未知项并交付 partial；用户在计划批准后明确指示按现状停止或豁免未完核验时，经 `turn_complete` 的 `userOverride` 交付。

## 够了

到达下列状态就不再追加检查，除非用户原问题还有未答部分：

- **观察事实**：Evidence 已写入，挂有原始调用回执。
- **因果结论**：单变量干预的 A-B-A 成立且五份签名回执齐全；独立核验已通过；结论上没有 open Challenge。
- **整个调查**：计划的每个交付物键已填；没有 open Challenge；现场已恢复。

## 续跑与循环

- **Mission Loop**：需要改变调查目标、输入或战略时，保存 Checkpoint，写清依据，由用户切回 Mission。范围内的替代实验直接推进。
- 额度耗尽时声明 `budget_paused`；先做能决定下一步的检查，为恢复和收口留出余量。
- 压缩或续跑后回查用户原话、冻结计划、Checkpoint 和回执；计划估算只供排程。

## 现场与实验

- **切换与恢复**：跨 capture 用计划批准的 inputId 经 `rdc_probe` 的 `capture_select` 切换。当前事件向回放查询。结束前用 `capture_restore` 回到入口。
- **故障**：现场被隔离时先读 `runtimeRecovery`。宿主已重建就重取基线，按错误改换检查；没有恢复结果时，使用 `rdc_probe` 的 `capture_recover`。恢复预算已用尽就保存缺口、交付受阻结果并释放 Capture。
- **能力不支持**：unsupported 或输入附件限制（Pixel History、Shader Debug）不重试，改读事件前后区域值、生产者 pass 输出或别的纹理；都不行记 `blocker: capability`。
- **取图**：临时图不可读或缺颜色目标时，用 `rd.session.observe` 或导出写出。坐标以原生纹理为准。
- **留存原文**：审查需要原生文本或补丁时，调用前指定新输出路径。对回执的 `saved_path` 用 `read_file(pinEvidence=true)` 分页覆盖所需原文，核对整文件哈希，把各页 URI 连同回执授给 Verifier。
- **实验**：选有依据、预测可区分且可撤销的改动，由 executor 按 $rdc-tool-shell 为 experimentId 留 baseline → intervention → variant → rollback → restored 五份签名回执，写入 `executionEvidence`。撤销前保存影响本次判断的读数或图像。
- 在计划边界内用 `task_create`／`task_update` 调整 Tasks；用户没有要求时不写持久 Memory。

## 委派与独立审查

单次 lookup 和低成本查询由 General 直接完成；多步回放操作、Pixel History、Shader Debug 与替换、A-B-A 和 Replay Benchmark 用 `mode: wait` 交给 executor，Capsule 带 `domainExtensions.rdc.requiresLease: true` 和所需的 rdc-tools。证据不足以区分解释或审查发现目标仍未解决时，把用户期望、剩余解释、原始读数、反证和可用干预交给 Investigator，按 $renderdoc-investigation 选下一项检查，实测后带新证据复审。旧 Task 已结算时为新问题建 Task。知识检索用 researcher，独立审查用 verifier，按需委派专业分析。

派内部 Agent 前对照计划的必需 Task，把它的 `taskId` 传入 `subagent`，让结果回到该 Task。独立审查的依赖针对材料就绪的来源；某个大 Task 还在调查时，先结算实际已得到的定位材料，再续办后续问题。需要改变已冻结的义务时，经 `plan_artifact.taskRevisions` 修订。

- 新实验的 Claim 由绑定的 Verifier Task 独立核验：把 Claim 或来源 Task 的 ID 放进 `subjectIds`，运行时附上它依赖的证据与回执。
- 计划要求 typed Challenge 而仅收到文字时，由 General 核对来源后用 `investigation_write` 保存。

## 材料

- 用户指出的区域、参考图和对比条件用作锚点的“用户确认”依据。材料仍有影响判断的歧义时问用户一次。
- 参考图与 capture 的构图或曝光不一致时，跨图定量比较标为不可比；同一回放内的前后与目标区／控制区配对照常做。

## 交付

终答按以下顺序写：

1. **结论**：先回答用户的问题，按 $report-composition 写明最强的已证结果及其适用范围。因果记录待结算时照实写已做的操作和观察。
2. **证据**：关键读数、实验前后的对比、审查结果。
3. **限制**：只交代会改变用户下一步决定的边界。
4. **现场与后续**：分别说明实验是否撤销并复测、离场时是否返回入口；离场故障单列当前状态和处理方式。

准入拒绝只限制该动作。按 `remedy` 补齐 `agent` 项；宿主或用户前置缺失时记录出口，继续其他有区分力的检查。原条件未变时不重试被拒动作。

交付前同一条消息并行委派 reporter 按 $report-composition 写回影响报告的复审（仍受阻时为 draft）、researcher 按 $knowledge-distillation 提炼。有提炼建议时终答提一句，用 `present_ui` 的 ask「创建知识候选」带上记录链接与 $knowledge-candidate。
