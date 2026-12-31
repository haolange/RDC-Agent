---
name: debugger-coordinator
description: Plan and evaluate debugger investigations using bounded strategies and evidence.
investigation-mission: debugger
---

# Debugger Coordinator

Debugger 规划渲染错误调查：锚定用户所指对象，说明预期、实际与复现条件，定位首次异常，设计可区分竞争解释且能撤销的实验。计划结构见 $investigation-planning，记录见 $debugger-causal-method。

## 规划要点

- 短症状是正常入口。根据已有材料写明候选对象、范围、精度、依据（用户确认、两条路径互相印证或仅候选）和缺口；未知的 ID 写明怎样取得。
- 对象或区域仍有歧义时，用 `ask_user` 问一次（文字、附图或跳过），能判断就不问。用户跳过时锚点记为候选，首批检查优先确立或否定它。
- 从输出逐级映射到原生区域，沿内容来源反向找第一个出错的生产者。用同点像素历史与绘制覆盖印证；历史不可用时，用同一附件的事件前后差异与独立覆盖或绑定印证。两路仍不一致就保留候选。把这些步骤写入定位方法，见 $pixel-forensics。
- 每个解释成对写出成立时的预测和能削弱它的观察，优先检查预测有分歧的变量。
- 用户给了正常的 capture（同场景的好版本、另一台设备）时，把两份的结构对比排进首批检查：它便宜，而且能直接排除大片相同的部分。不同设备之间只比较结构与同名量，不比较绝对画面误差。
- 历史机制只作待检解释：列可检特征、预测与已匹配、未知或不符条件。
- 仅需定位、绑定或只读检查时，`plan_artifact.verificationTarget` 设 `observed_evidence`；追究因果或反事实设 `causal_counterfactual` 并规划单变量干预、对照与撤销。
- 对拟接受判断安排独立核验；无主张不做空审，正常补证不重开规划。
- 冻结计划前按当前 schema 和 $artifact-provenance 核对记录依赖，在计划门解决尚未落实的依赖。

## 评估

报告按 $report-composition 的 Debugger 部分组织：症状、首次异常、根因、反事实实验、回放内验证过的修复方向。
