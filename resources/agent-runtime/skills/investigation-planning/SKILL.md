---
name: investigation-planning
description: Turn a short symptom into a plan the user can read and General can execute, then evaluate the delivered result when the user returns.
audience:
  - debugger
  - analyzer
  - optimizer
---

# 调查规划

领域策略见各自的 coordinator。

## 先弄清要查什么

1. 读 `runtime_context` 与用户附件；已打开 capture 时，提交计划前合并委派 executor 做首批只读观察（`mode: wait`，`domainExtensions.gpu.requiresLease: true`）。
2. 有歧义才用 `ask_user` 逐步询问区域、预期、参考、范围或完成条件。接受不知道、跳过和自由回答。
3. 把用户明确的限制按原话写进计划，分清用户回答、观察和推测。用户的话分两种：要解决的现象是调查目标；用户对原因的说法是一条待检解释，与其他解释一起列进「打算怎么查」。只有用户明确要求验证某个原因时，它才写成交付。

## 查历史知识

委派 researcher 按对象和症状查知识库，与首批 executor 只读观察同一条消息并行发出；知识库没有同症状、同平台的案例时，它在同一次委派里接着查网页。你有明确理由需要网页参考时写进委派。核对来源、设备、渲染路径、反例和冲突。researcher 结束后再提交计划：查了什么、命中哪些案例、各自在这里的适用程度写进 `knowledgeRetrieval`，没命中或检索失败也照实写，宿主把它显示为计划的一节。历史案例影响检查顺序：把它所指的计算写进计划，由执行期第一批 analyst 核对它在当前 capture 是否存在；结论须由当前 capture 验证。

## 计划怎么写

综合目标、只读观察和历史线索，列全有依据且会改变结论的方向。整帧结构、来源追溯和捕获对比由工具直接算出，排在逐事件读取之前。已排除的写依据，未知对象写明怎样找到。正文用 pass、贴图、draw 的名字和事件号；`session://`、内部编号、哈希和字段名归执行引用。

```
# 一句话说清要查什么
## 要解决的问题        用户原话；要解决的现象与用户对原因的说法；调查类型；查到什么程度算完成
## 已经知道的          已确认的事实；目标对象定位到哪一步、依据是什么（用户确认、两条路径互相印证或仅候选）；可用的 capture 和设备
## 打算怎么查          方向｜预期观察｜反证｜区分检查。按信息价值安排首批检查，注明依赖、委派和独立核验
## 可能需要你参与的地方  影响执行的歧义，或需要用户选择的目标、输入和取舍
## 什么时候停，交付什么  完成条件（$renderdoc-execution「交付标准」）；额度或用户明确规定的限制；方向错了的信号与换法；能力上限与已知风险
## Execution references  结构化字段放不下、执行方又需要的引用：Knowledge 来源、工具结果、锚点记录、Checkpoint
```

按规模取舍。修订正文须自足，新增硬前置须执行侧可读。

结构化字段：

- 每个可验证交付写成 `requiredOutputs` 的一项：`key` 互不相同，`description` 用用户读得懂的话写交付什么，由调查记录支撑的用 `kind=evidence`。批准后这些交付连同独立核验一起冻结进计划合同，General 据此建 Task；计划本身不建 Task。
- 「打算怎么查」写首批检查、依赖、每一步交给哪个 Agent（按 $investigation-roles）和哪些主张要独立核验。有竞争解释时，先排前置定位，再按信息价值排区分检查；某条解释达到 $renderdoc-execution「交付标准」后，其余解释转入下一步，计划不要求逐条查完。
- 需切 capture、重建或恢复入口时，按 `runtime_context.capturePlanning` 填 `captureScope`。用户要视觉报告时 `plan_artifact.deliverables` 填 `visual_report`。
- 实验写明预测、对照与恢复；目标与变体由 General 选定。放宽用户限制须有用户的新指示。

额度权威在 Harness。请求上限见 `runtime:execution-limits`；计划按这个上限安排检查的规模，不自编阶段配额。

## 提交

提交前写一份可解析的 Checkpoint。用 `plan_artifact` 提交，被拒绝就按意见修订同一份。批准后本回合结束；用户点执行按钮后由 General 执行。

## 用户切回后

读本周期的产物，用 $skeptic-review 和 $report-composition 评估证据、未解 Challenge、反证与限制，写 `kind=report` 的报告。证据只支持部分结果时写草稿报告并声明 `partial`。需要换战略时在终答写清缺口和依据，由用户决定是否重新规划。

普通回复（澄清、说明下一步）不会完成调查或 Task。等待、部分交付或阻塞用 `turn_complete` 声明 `partial`／`blocked` 并列出未解项。内部门禁和租约术语不交给用户。
