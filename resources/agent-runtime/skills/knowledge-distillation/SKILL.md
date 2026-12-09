---
name: knowledge-distillation
description: Distill reusable Knowledge and failed paths from a converged investigation into one knowledge_proposal record.
audience:
  - researcher
---

# Knowledge Distillation

材料按三层读，每个候选条目都找到可引用的来源即停：

1. Capsule 的 `acceptedFacts`、`hypotheses` 与 `negativePaths`。
2. 获授的 Checkpoint、Claim、Experiment、Challenge、Report 与 Task 结果，用 `investigation_list` / `investigation_read` 读。
3. 某条结论或失败原因需要原始依据时，用 `artifact_read` 读记录引用的工具结果、原生失败或压缩归档。

## 提炼

1. **有效路径**：从 Checkpoint 的 `established`、`rejected`、`completedExperiments` 和最终 Claim 还原从症状到结论实际走通的步骤；中途放弃且没有结论的分支不提炼。
2. **抽象**：把本 capture 的事件、资源和对象编号换成机制、条件和可执行的检查；具体环境写进 `scope` 的轴，正文不写。
3. **失败路径**：被证伪的假设和无效的检查写进 `negative`：情形、试过什么、为什么失败、证据、满足什么条件才值得重试。
4. **入选**：条目同时满足才写——`sourceRefs` 至少一条指向支持它的记录或工具结果；验证等级取所依据 Claim 或 Experiment 的等级；去掉 capture 专属编号后正文仍可执行或可判定。
5. **去重与冲突**：用条目的关键术语 `knowledge_search`，读命中卡的当前版本。已有卡在同一范围说明了同一机制时不写；范围不同用 `extend` 或 `narrow`；结论相反用 `conflict` 或 `correct`；被新结论取代用 `retire`。`relatedCards` 带 cardId、contentHash 和关系。

## 写入

通过的条目合成一条 `kind=knowledge_proposal`，`status=ready`，manifest `sourceRefs` 列出所提炼的调查记录。返回该记录的链接 `session://investigation/records/<artifactId>.json#<contentHash>` 与条目标题。没有条目通过时不写，返回"无提炼"和未通过的条件。
