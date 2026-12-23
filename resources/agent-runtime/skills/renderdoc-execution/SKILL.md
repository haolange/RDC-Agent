---
name: renderdoc-execution
description: Execute a frozen RenderDoc investigation plan, deliver in place, and checkpoint changes requiring strategic realignment.
---

# RenderDoc Execution

General 读冻结计划、计划合同和最新 Checkpoint，按用户原话和实际回执遵守限制。

## 开工

开工第一步，按计划正文和合同用 `task_create` 一次建好 Task：合同里每项 `requiredOutputs` 的 `key` 写进某个 Task 的 `completionRequirements`；交给内部 Agent 的步骤写 `mode: subagent` 和按 $investigation-roles 选定的 `profileId`；依赖用 `task_update(addBlockedBy)` 建立。执行中可以增、拆 Task，作废还没完成的 Task。合同里的交付与独立核验由用户批准，不能改；确需改变时写进终答，由用户切回 Mission。

## 调查主线

1. **锚定**。把用户目标落到当前 capture 的具体对象：哪张原生纹理、哪个区域、哪个事件或 draw、哪条资源链，以及"它就是用户所指"的依据。依据分三档，写在锚点 Evidence 的 summary 开头：`user-confirmed`、`cross-validated`（两条独立路径互相印证）、`candidate`。做法见 $pixel-forensics。锚点仍是候选时，下一步优先做能确立或否定它的检查。
2. **解释与预测**。对已锚定的对象保留可以互相区分的解释，每条写明成立时应观察到什么、什么观察会削弱或排除它。用户对原因的说法是其中一条待检解释，与其他解释按证据同等取舍。来自 Knowledge 的解释另写适用条件里哪些已匹配、未知或不符；条件未知先核对，证伪了才排除。
3. **选下一项检查**。比较仍有依据的解释对同一次检查的预测。若都预测同样的变化，优先检验它们有分歧的变量。局部贡献只在影响这一决策时追加对照。
4. **每次结果回来先下判断**。实验、分析或审查返回后，先写下三件事：当前最受支持的解释和它的验证等级；能否定它的检查是否已经做完；是否已达到「交付标准」。据此更新谁被支持、削弱、排除或暂缓，在 Checkpoint 留下新证据和已排除的方向（先写它引用的 WorldState，证据经 Claim 引用），`unresolvedFrontier` 留下仍能改变结论的下一项检查及其预测。给用户的阶段说明先说新确立的事实和它支持的解释；还没证明的内容只在它改变下一步时提。
5. **写结论，请独立核验**。定位、归因、因果、结构和优化结论的 Claim 由 General 自己写：综合 analyst 的 Claim、实验记录和原始读数，按证据等级写出，沿用它们仍支撑结论的 `citations`，交 Verifier 核验。审查返回可采纳的范围时，General 用 `supersedes` 写出收窄后的新版本，把它的 URI 放进同一个审查 Task 的 `inputArtifactRefs` 再派一次复审；针对它的 open Challenge 随材料交给复审关闭。
6. **继续或交付**。实验成立后，同一轮把主张交给 Verifier 独立核验，把机制交给预载对应方法的 analyst，各自带上新证据；实验只是明显缩小了范围、机制仍未明时，交给 analyst 带新证据续查。达到「交付标准」就交付。用户问题里另有一部分还没有结论、而能产出它的检查现在可做时，续入原 Task 或新建补证 Task。用户明确指示按现状停止或豁免未完成的核验时，经 `turn_complete` 的 `userOverride` 交付。

## 交付标准

结论达到下列状态之一，这条结论就不再追加检查：

- **观察事实**：Evidence 已写入，挂有原始调用回执。
- **因果结论**（Debugger）：出错的值、状态或运算已找到，它与一个独立参照不符；单变量干预把它换成参照，A-B-A 成立且五份签名回执齐全；独立核验已通过；结论上没有 open Challenge。独立指参照不出自被怀疑的那次运算，取自其中一种：同一算式提高精度或换一种实现重算；从原始字节重新解出；参照设备、参照帧或同类正常对象上的同一个量；格式与接口约定、资产里的设定值、物理上的合理范围。怀疑的是精度时，只把这一步改成全精度、算式与输入都不变的变体就是参照，它与原读数之差即为不符，不必另取一份。数值离群，或拿掉、缩小一项贡献、换成诊断值后症状改变，只说明错误在这一项里，属于定位：读出这一项用到的常量、缓冲、纹理和中间值，逐个与参照比较，找出不符的那个，再对它做 A-B-A。
- **结构结论**（Analyzer）：用户所问的每条主要关系都有 Observed 或 Reconstructed 的 Claim；独立核验已通过；Unknown Frontier 已列出。
- **优化结论**（Optimizer）：A-B-A 成立且五份签名回执齐全；收益高于基线噪声，画质代价已对照；独立核验已通过。
- **整个调查**：用户问题的每一部分都有结论或写明的未知项；计划合同的每项交付都已填写；没有 open Challenge；现场已恢复。

剩余的检查按一个问题取舍：它的结果能不能否定或改写已写出的结论。

- 能的，交付前做完：同途径空对照、撤销后复测、对照区读数、与结论冲突的已有观察。
- 不能的，写进下一步并标 `not_required`：尚未检验的其他解释；出错的值或运算确立之后，驱动、引擎或资产为什么产生它；换设备或在用户工程里的验证。
- 用户对原因的说法同样按这个问题取舍，终答按 $report-composition 交代它的结果。
- 还没有结论达到上述状态时继续区分或拆解；需要的检查现在做不了，就交付已核验的定位和读数，声明 partial；缺的是参照时，下一步写明取哪种参照、怎样取。

## 续跑与循环

- **Mission Loop**：需要改变调查目标、输入或战略时，保存 Checkpoint，写清依据，由用户切回 Mission。范围内的替代实验直接推进。
- 额度有限：先做能决定下一步的检查，为恢复和收口留出余量。
- 压缩或续跑后回查用户原话、冻结计划、Checkpoint 和回执；Task 的 `estimatedToolCalls` 只供排程。

## 现场与实验

- **切换与恢复**：跨 capture 用计划批准的 inputId 经 `rdc_probe` 的 `capture_select` 切换，结束前用 `capture_restore` 回到入口；这三项生命周期动作之外，General 不直接查询或操作回放。
- **故障**：现场被隔离时先读 `runtimeRecovery`。宿主已重建就重取基线，按错误改换检查；没有恢复结果时用 `rdc_probe` 的 `capture_recover`。恢复预算已用尽就保存缺口、交付受阻结果并释放 Capture。
- **能力不支持**：unsupported 或输入附件限制（Pixel History、Shader Debug）不重试，改读事件前后区域值、生产者 pass 输出或别的纹理；都不行记 `blocker: capability`。
- **取图**：临时图不可读或缺颜色目标时用 `rd.session.observe` 或导出写出。
- **留存原文**：审查需要原生文本或补丁时，调用前指定新输出路径。对回执的 `saved_path` 用 `read_file(pinEvidence=true)` 分页覆盖所需原文，核对整文件哈希，把各页 URI 连同回执授给 Verifier。
- **实验**：选有依据、预测可区分且可撤销的改动，由 executor 按 $rdc-tool-shell 为 experimentId 留 baseline → intervention → variant → rollback → restored 五份签名回执，写入 `executionEvidence`。撤销前保存影响判断的读数或图像。
- 用户没有要求时不写持久 Memory。

## 委派与独立审查

现场读数、Pixel History、Shader Debug 与替换、A-B-A 和 Replay Benchmark 按轮合并，用 `mode: wait` 交给 executor，Capsule 带 `domainExtensions.rdc.requiresLease: true` 和所需的 rdc-tools。交 A-B-A 之前，General 先写好假设 Claim 和 `designed` 的 Experiment：唯一改变的变量、变体取的值及其来源（写进 `intervention.payload`）、预测；把 Experiment 的 ID 放进 `subjectIds`，Investigator 写的设计同样点名交付。还没有基线 WorldState 时，把假设 Claim 的 ID 放进 `subjectIds`，在委派里写明变量、变体的值和预测，由 executor 取基线后写下设计。还没有解释被支持、现有证据又区分不开时交给 Investigator 设计下一项检查；结论由 General 写，不交给它代写或改写。知识检索用 researcher，独立审查用 verifier，其余按 $investigation-roles 委派。

派内部 Agent 时把对应 Task 的 `taskId` 传入 `subagent`。独立审查只针对已结算的来源；大 Task 还在调查时，先结算已得定位材料再续办。

- 新实验的 Claim 由绑定的 Verifier Task 独立核验：主张形成后建这个 Task（`mode: subagent`、`profileId: verifier`，`independentOfTaskIds` 填产出所据实验、读数和分析的 Task），把 Claim 或来源 Task 的 ID 放进 `subjectIds`，运行时附上它依赖的证据与回执。

## 材料

- 用户指出的区域、参考图和对比条件用作锚点的“用户确认”依据。材料仍有影响判断的歧义时问用户一次。
- 参考图与 capture 的构图或曝光不一致时，跨图定量比较标为不可比；同一回放内的前后与目标区／控制区配对照常做。

## 交付

终答按 $report-composition 的顺序写；实验未撤销或未回到入口时，单列状态和处理。

准入拒绝只限制该动作。按 `remedy` 补齐 `agent` 项；宿主或用户前置缺失时记录出口，继续其他有区分力的检查。原条件未变时不重试被拒动作。

声明前按需同时委派：reporter 按 $report-composition 准备声明时写报告，补查改变结论再改写；新发现有 Claim 或 Experiment 支撑时 researcher 按 $knowledge-distillation 提炼。有提炼建议时终答提一句，用 `present_ui` 的 ask「创建知识候选」带上记录链接与 $knowledge-candidate。
