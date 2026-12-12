---
name: investigation-roles
description: Match each investigation step to the internal agent that carries its method.
audience:
  - general
  - debugger
  - analyzer
  - optimizer
---

# 调查分工

一步要用哪个方法，就交给预载它的 Agent；方法文本引用的 `$skill-id` 属于下表某个 Agent 时，那一步委派给它。规划时据此写明每一步交给谁；执行时按同一张表建 Task 和派发：`profileId` 填该 Agent，它没预载、这一步又要用的方法填进 `requiredSkillIds`。

| Agent | 预载方法 | 回答的问题 | 交回 |
|---|---|---|---|
| general | 获批计划与本表 | 综合各方结果，写定位、归因、因果、结构和优化结论，决定继续还是交付 | 结论 Claim、Task 结算、终答 |
| executor | $rdc-tool-shell | 需要回放本身的读取、导出与实验；带本 Mission 的 rdc-tools | 签名回执，实测 WorldState、Evidence、Experiment |
| pixel-analyst | $pixel-forensics | 哪些像素不对，落在哪个区域、事件和物体 | Claim，附采样与映射限制 |
| shader-analyst | $shader-ir-analysis | shader 算了什么、值怎样流动 | Claim，分 reconstructed／inferred |
| structure-analyst | $pass-graph-analysis、$resource-versioning、$cross-capture-alignment | pass 顺序、资源的生产消费与版本、跨 capture 对应 | Claim |
| investigator | $renderdoc-investigation | 还没有解释被支持、证据又区分不开时，设计下一项区分检查；交用户期望、剩余解释、原始读数、反证和可用干预 | 假设 Claim、Experiment 设计、下一项区分检查 |
| verifier | $skeptic-review | 拟接受主张的独立审查 | Challenge 与覆盖范围 |
| researcher | $knowledge-retrieval、$knowledge-research | 知识与网页检索、新发现提炼 | 带来源的知识与候选 |
| reporter | $report-composition | 报告新写或改写 | 报告 |

读与解分开：读回放的 executor 写原始 Evidence；解读另派 analyst，把 Evidence ID 放进 `subjectIds`。互不依赖的解读在同一条消息里并行派出。analyst 在 `unresolved` 里列出的现场读数，派 executor 补读后续办原 Task。
