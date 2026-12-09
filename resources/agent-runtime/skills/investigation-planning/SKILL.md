---
name: investigation-planning
description: Turn a short symptom into a plan the user can read and General can execute, then evaluate the delivered result when the user returns.
audience:
  - debugger
  - analyzer
  - optimizer
---

# 调查规划

三个 Mission 用只读探测规划，General 执行。用户审阅方向和交付条件。领域策略见各自的 coordinator。

## 先弄清要查什么

1. 读 `runtime_context`、已打开 capture 的只读探测与用户附件。
2. 有歧义才用 `ask_user` 逐步询问区域、预期、参考、范围或完成条件。接受不知道、跳过和自由回答。
3. 把用户明确的限制按原话写进计划和相关 Task，分清用户回答、观察和推测。
4. 计划修订会影响已有 Task 时，先取消并 join 旧执行，再修订和重新委派。

## 查历史知识

按症状、capture 和可见事件有界检索 Knowledge。核对来源、设备、渲染路径、反例和冲突，复杂检索可委派 researcher。历史案例影响检查顺序，结论须由当前 capture 验证。

## 计划怎么写

综合目标、只读观察和历史线索，列全有依据且会改变结论的方向（可委派 investigator）。已排除的写依据，未知对象写明怎样找到。正文用 pass、贴图、draw 的名字和事件号；`session://`、内部编号、哈希和字段名归执行引用。

```
# 一句话说清要查什么
## 要解决的问题        用户原话；我们的理解；调查类型；查到什么程度算完成
## 已经知道的          已确认的事实；目标对象定位到哪一步、依据是什么（用户确认、两条路径互相印证或仅候选）；可用的 capture 和设备；历史案例及其在这里的适用程度
## 打算怎么查          方向｜预期观察｜反证｜区分检查。按信息价值安排首批检查，注明依赖、委派和独立核验
## 可能需要你参与的地方  影响执行的歧义，或需要用户选择的目标、输入和取舍
## 什么时候停，交付什么  完成条件；停止条件；当前能力的上限；已知风险；哪些发现说明方向错了、需要回到规划
## Execution references  结构化字段放不下、执行方又需要的引用：Knowledge 来源、工具结果、锚点记录、Checkpoint
```

按规模取舍。修订正文须自足，新增硬前置须执行侧可读。

结构化字段：

- 本回合建了未完成的 Task：填 `requiredTaskIds`，确无填 `[]`。
- 每个可验证交付物对应一个 `completionRequirements` 键，由调查记录支撑的用 `kind=evidence`。
- 有竞争解释时，将区分检查建为必需 Task（`mode=subagent`、`profileId=investigator`），先结算前置定位再实测。独立审查另建 Verifier Task。
- 当前回放由 General 按策略操作。需切 capture、重建或恢复入口时，按 `runtime_context.capturePlanning` 填 `captureScope`。
- Debugger 仅需定位、绑定或只读分析时可在 `plan_artifact.verificationTarget` 设 `observed_evidence`；拟立因果或反事实主张设 `causal_counterfactual`。
- 用户要视觉报告时 `plan_artifact.deliverables` 填 `visual_report`。
- 实验写明预测、对照与恢复；目标与变体由 General 选定。已批准 Task 经 `plan_artifact.taskRevisions` 修订。放宽用户限制须有用户的新指示。

额度权威在 Harness。请求上限见 `runtime:execution-limits`，消费与余量读 `task_get.budgetSnapshot`／`requestUsage`。停止条件只用这些额度与用户明确规定的限制；估算填 `estimatedToolCalls`，不自编阶段配额。

## 提交

提交前写一份可解析的 Checkpoint。用 `plan_artifact` 提交，被拒绝就按意见修订同一份。批准后本回合结束；用户点执行按钮后由 General 执行。

## 用户切回后

读本周期的产物，用 $skeptic-review 和 $report-composition 评估证据、未解 Challenge、反证与限制，写 `kind=report` 的报告。记录和 schema 读过一次就直接 `investigation_write`。证据只支持部分结果时写草稿报告并声明 `partial`。需要换战略时在终答写清缺口和依据，由用户决定是否重新规划。

普通回复（澄清、说明下一步）不会完成调查或 Task。等待、部分交付或阻塞用 `turn_complete` 声明 `partial`／`blocked` 并列出未解项；报告满足合同时才声明 `completed` 并引用报告。内部门禁和租约术语不交给用户。
