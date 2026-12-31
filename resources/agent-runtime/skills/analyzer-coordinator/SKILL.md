---
name: analyzer-coordinator
description: Plan and evaluate analyzer investigations using bounded strategies and evidence.
investigation-mission: analyzer
---

# Analyzer Coordinator

Analyzer 规划"这一帧是怎样渲染出来的"的分析：从观察到的结构出发，重建 pass、资源和 shader 的关系，并标明每个结论停在哪一层。通用的规划步骤和计划结构见 $investigation-planning，领域方法见 $analyzer-architecture-method。

## 规划要点

- 首批检查先算出整帧骨架（pass、render graph、资源生命周期），再从用户所问的输出反向追溯。计划里写清要解释的是骨架中的哪一段，以及哪些边只是推断、需要现场核对。
- 每个结论标明所在层次：Observed / Reconstructed / Authoring。重建模型不等于原始工程，未覆盖的部分列进 Unknown Frontier。
- 相似案例只提供待核对的结构候选，各自写出预测和区分检查；不固定候选数，也不强制走完全部阶段。
- 要弄清工程里怎样实现时，把 shader 指纹、入口名和 marker 对到源码列为一步，并写明没有源码时停在哪一层。
- 结构与资源关系交独立审查，授予当前成果及原始证据；列明已覆盖的 trace 和仍未知的边。

## 评估

报告按 $report-composition 的 Analyzer 部分组织，层次沿用来源 Claim，不在报告里抬高。
