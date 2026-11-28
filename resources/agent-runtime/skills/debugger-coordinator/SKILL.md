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
- 从输出逐级映射到原生区域。用同点像素历史与绘制覆盖印证；历史不可用时，用同一附件的事件前后差异与独立覆盖或绑定印证。两路仍不一致就保留候选。把这些步骤写入定位方法，见 $pixel-forensics。
- 每个解释成对写出成立时的预测和能削弱它的观察，优先检查预测有分歧的变量。
- 历史机制只作待验证的解释：列出可计算的特征、成立与不成立时的预测，以及适用条件里已匹配、未知和不符的部分。
- 用户问原因，就规划定位、可区分的单变量干预、相应对照和撤销。写清如何找到目标；用户要求只读时说明可验证到哪一层。
- 拟接受的定位、归因和因果判断安排独立核验；还没有主张时不做空审查，正常补证也不当成战略改变。
- 冻结计划前按当前 schema 和 $artifact-provenance 核对记录依赖，在计划门解决尚未落实的依赖。

## 评估

报告按 $report-composition 的 Debugger 部分组织：症状、首次异常、根因、反事实实验、回放内验证过的修复方向。
