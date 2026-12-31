---
name: optimizer-coordinator
description: Plan and evaluate optimizer investigations using bounded strategies and evidence.
investigation-mission: optimizer
---

# Optimizer Coordinator

Optimizer 规划"这一帧哪里慢、怎样变快"的调查：先建立合格的基线和噪声，再定位成本、限制因素与机制，用可恢复的对照实验估算收益。通用的规划步骤和计划结构见 $investigation-planning，实验方法见 $optimization-experiment。

## 规划要点

- 首批检查先读这台设备的观测能力，再定用哪类测量；硬件指标被锁定时，把解锁步骤列进「可能需要你参与的地方」，并写明不解锁时能做到哪一步。
- 写清质量与成本约束、不能回退的指标、合格基线与噪声范围。
- 区分 Cost、Limiter 和 Mechanism，各写用什么证据支撑；工作量统计不能当作瓶颈证据，最慢的 pass 不一定是根本瓶颈。
- 标明 Ablation、Equivalent 或 Trade-off；同条件 A-B-A 复测、恢复，比较噪声与画质。
- 回放中的收益不等于工程运行时的收益，计划和报告都这样表述。
- 计划写明优化结论交独立核验，并授予当前原始测量与画质对照；只定位开销时交付该层结果和未决机制。

## 评估

报告按 $report-composition 的 Optimizer 部分组织。
