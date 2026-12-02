---
name: report-composition
description: Compose an Investigation report as a View that must not raise Claim rank or rewrite measured facts.
---

# Report Composition

报告（`kind=report`）投影当前 Claim、Evidence、Experiment 和 Challenge，保留原始数值、范围和验证等级。

## 结论怎样写

报告与终答同序：

1. **结论**（`reportContract.conclusion`）：直接从核验过的主张写起。Debugger 写“哪项改动使哪里发生了什么变化”，Analyzer 写用户所问的关系，Optimizer 写测得的收益及条件。按来源标 `[Observed]`、`[Reconstructed]`、`[Differential-Supported]`、`[Replay-Counterfactual]`、`[Inferred]` 或 `[Unresolved]`。有可执行的方向就接着给出。
2. **证据**（`evidence`）与**验证覆盖**（`verification`）：关键读数、实验前后、独立审查读过什么。
3. **限制**（`limitations`）：只在影响用户选择下一步时交代一次。

仅定位时写已找到的现象和位置。因果 Claim 尚待结算时，原始操作与读数仍可据实交付。

## 写作步骤

1. 读 report schema 和本轮相关记录，核对最新审查实际看过的材料、结论和保留意见。
2. 在 `report.claimIds` 引用相关已保存的 `ClaimRecord` ID（读取时服务端解析），不内联改写 Claim。
3. 仅声明 `projectionKind` 的 Claim 须带非空 `compactProvenance`（`claimId`、`epistemic`、`verification` 一致且等级不超过来源最低者，`S-CLAIM-01`）。版式只改布局和叙述。
4. 用 `investigation_write` 写 `kind=report`。发布 ready 报告时 `reportContract` 带齐 `conclusion`、`evidence`、`verification`、`limitations`、`status`（只能是 `verified`／`conclusive`／`complete`）、`links`、`artifactIds`（非空）和 `candidateStatus`（`none`／`session-created`／`not-requested`）。
5. 把终答采用的证据和复审结果逐项与报告对照。结论、核验覆盖或限制有变化，就用 `supersedes` 更新报告，在 `links` 引用所据复审的 `resultRef`，保留仍成立的缺口。无变化沿用原版。在 `turn_complete.evidenceRefs` 引用交付版的 `contentUri` 和 `contentHash`，终答与该版一致。

有成果而未完成时写 `draft` 报告，给出证据和缺口，按实情声明 `partial` 或 `blocked`。尚无成果可直接说明阻碍。

通用章节：Goal、Input、Environment、Capability、Plan、Task Timeline、Evidence、Claims、Experiments、Challenges、Limitations、Artifact Index。只提本轮创建的 Session Candidate，按用户要求创建 Knowledge Candidate。

## 各 Mission 的章节

通过已有的 Claim、Evidence、Experiment 编号投影，不加报告专用字段或新 kind。

- **Debugger**：症状、首次异常与读数、根因七元组、回放内修复方向。投影被审因果 Claim 并在 `experimentIds` 引用同一实验，展示目标区与对照区干预前后及撤销结果。
- **Analyzer**：沿用户所问输出展示 Pass、资源版本及生产者与消费者，可回查证据。按需列 shader 指纹、跨 capture 对齐、模型版本和 Unknown Frontier，保留 Observed／Reconstructed／Authoring 层次。
- **Optimizer**：Frame Breakdown 与 Cost／Limiter／Mechanism，Ablation／Equivalent／Trade-off 实验，基线、噪声、变体、恢复值与视觉代价。量化高于噪声的回放收益和适用范围。
