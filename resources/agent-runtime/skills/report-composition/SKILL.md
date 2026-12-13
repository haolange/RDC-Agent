---
name: report-composition
description: Compose an Investigation report as a View that must not raise Claim rank or rewrite measured facts.
---

# Report Composition

报告（`kind=report`）投影当前 Claim、Evidence、Experiment 和 Challenge，保留原始数值、范围和验证等级。

## 结论怎样写

报告与终答同序：

1. **结论**（`reportContract.conclusion`）：出了什么问题、为什么，从核验过的主张写起。Debugger 写“哪项改动使哪里发生了什么变化”及机制，Analyzer 写用户所问的关系，Optimizer 写测得的收益及条件。按来源标 `[Observed]`、`[Reconstructed]`、`[Differential-Supported]`、`[Replay-Counterfactual]`、`[Inferred]` 或 `[Unresolved]`。只有部分结论成立时，先写最强的已核验发现和它指向哪里，再写尚未确定的部分。用户对原因有自己的说法时，写明它被结论支持、被削弱，还是没有检验。
2. **怎么验证的**（`evidence`、`verification`）：关键读数、实验前后、独立审查所读。
3. **下一步**：按 Mission 写，并标明依据强弱。Debugger 写工程里先查哪里、可试什么改动；Analyzer 写还值得追的关系和 Unknown Frontier；Optimizer 写改什么、预期收益与代价，以及在什么条件下成立。
4. **限制**（`limitations`）：只写会改变下一步的。

终答不写记录 ID、字段名和内部状态词。仅定位时写已找到的现象和位置。因果 Claim 待结算时，原始操作与读数照实交付。

## 写作步骤

1. 读 report schema 和本轮相关记录，核对最新审查实际看过的材料、结论和保留意见。
2. 在 `report.claimIds` 引用相关已保存的 `ClaimRecord` ID，不内联改写 Claim。
3. 版式只改布局和叙述；投影的 Claim 把来源写进 `compactProvenance`。
4. 用 `investigation_write` 写 `kind=report`。发布 ready 报告时按 schema 带齐 `reportContract`，含 `candidateStatus`。
5. 把终答采用的证据和复审结果逐项与报告对照。结论、核验覆盖或限制有变化，就用 `supersedes` 更新报告，在 `links` 引用所据复审的 `resultRef`，保留仍成立的缺口。无变化沿用原版。在 `turn_complete.evidenceRefs` 引用交付版的 `contentUri` 和 `contentHash`，终答与该版一致。

有成果而未完成时写 `draft` 报告，给出证据和缺口，按实情声明 `partial` 或 `blocked`。

只提本轮创建的 Session Candidate。固定章节由技术报告导出生成。

## 各 Mission 的章节

按编号投影已有记录：

- **Debugger**：症状、首次异常与读数、根因七元组、回放内修复方向。投影被审因果 Claim 及其实验（`experimentIds`），展示目标区与对照区干预前后及撤销结果。
- **Analyzer**：沿用户所问展示 Pass、资源版本及生产者与消费者。按需列 shader 指纹、跨 capture 对齐、模型版本和 Unknown Frontier，保留 Observed／Reconstructed／Authoring 层次。
- **Optimizer**：Frame Breakdown 与 Cost／Limiter／Mechanism，Ablation／Equivalent／Trade-off 实验，基线、噪声、变体、恢复值与视觉代价。量化高于噪声的回放收益和适用范围。

## 视觉报告

用户要视觉报告或计划的 `deliverables` 列出它时，在 ready 报告之后按 $surface-composition 写 `kind=visual_report` 绑定这一版，完成前写好；报告改版后重写。`highlights` 选直接回答用户问题的指标、对比或图。
