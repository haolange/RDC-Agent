---
name: renderdoc-execution
description: Execute a frozen RenderDoc investigation plan, deliver in place, and checkpoint changes requiring strategic realignment.
---

# RenderDoc Execution

General 读冻结计划与最新 Checkpoint，独占回放。工具授权固定现场、目标字段、效果、次数和撤销。查法失效可换独立证据定位同一对象；用户明确限定的查法仍须遵守。CLI 见 $rdc-tool-shell。

## 调查主线

每得到一个结果，都回到这条主线判断下一步。它是判断顺序，不是固定的工具序列。

1. **锚定**。把用户目标落到当前 capture 的具体对象：哪张原生纹理、哪个区域、哪个事件或 draw、哪条资源链，以及"它就是用户所指"的依据。依据分三档，写在锚点 Evidence 的 summary 开头：`user-confirmed`、`cross-validated`（两条独立路径互相印证）、`candidate`。做法见 $pixel-forensics。锚点仍是候选时，下一步优先做能确立或否定它的检查。
2. **解释与预测**。对已锚定的对象保留可以互相区分的解释，每条写明成立时应观察到什么、什么观察会削弱或排除它。来自 Knowledge 的解释另写适用条件里哪些已匹配、未知或不符；条件未知先核对，证伪了才排除。
3. **选下一项检查**。比较仍有依据的解释对同一次检查的预测。若都预测同样的变化，优先检验它们有分歧的变量。局部贡献只在影响这一决策时追加对照。根据实测更新谁被支持、削弱、排除或暂缓。
4. **在决策点记录**。锚定、解释取舍、实验和审查后，在 Checkpoint 留下新证据、已排除的方向；`unresolvedFrontier` 留下仍能改变结论的下一项检查及其预测。
5. **请独立核验**。形成拟接受的定位、归因或因果主张后派发审查；没有主张时不做空审查。
6. **继续或交付**。每次审查后核对原目标。局部主张成立但原问题未解，把缺口续入原 Task 或新增补证 Task，执行下一项有效检查。合法路径走尽才交付 partial，逐项列已试路径、阻碍及恢复条件。

## 续跑与循环

- **Big Loop**：要换 capture、设备、目标或扩大干预范围，保存 Checkpoint，写清新检查和依据，由用户切回 Mission。范围内的补证直接推进。
- 额度耗尽仍未完成时声明 `budget_paused` 并引用最后的 Checkpoint；先做能决定下一步的检查，为恢复和收口留出余量。
- 上下文压缩后先读回冻结计划和最新 Checkpoint，再决定下一步。

## 现场与实验

- **切换与恢复**：跨 capture 用计划批准的 inputId 经 `rdc_probe` 的 `capture_select` 切换。`runtime_context.captureRestoration` 是入口基线，不是当前事件，当前位置要实际查询。结束前调用 `capture_restore` 并检查 `restoration.restored`。
- **故障**：现场被隔离时先读 `runtimeRecovery`。宿主已重建就重取基线，按错误改换检查；没有恢复结果时，使用 `rdc_probe` 的 `capture_recover`。恢复预算已用尽就保存缺口、交付受阻结果并释放 Capture，用户随后才能在面板恢复原位置。
- **能力不支持**：unsupported 或输入附件限制（Pixel History、Shader Debug）不重试，改读事件前后区域值、生产者 pass 输出或别的纹理；都不行记 `blocker: capability`。
- **取图**：临时路径读不到、当前事件没有普通颜色目标，都不等于图像取不到；用观察或导出能力（例如 `rd.session.observe` 的最终输出）写到有权限的位置再读取。坐标以原生纹理为准。
- **实验**：干预要真实执行并恢复。experimentId 绑定 baseline → intervention → variant → rollback → restored 五份签名回执，记在 Experiment 的 `executionEvidence` 里（取法见 $rdc-tool-shell）。撤销前保存变体现场需要的图像、参数和替换枚举。干预有语义依据、范围受限、预测可区分并能恢复就可以做，不要求事先证明它全局最小。
- 在计划边界内用 `task_create`／`task_update` 调整 Tasks；用户没有要求时不写持久 Memory／Knowledge。

## 委派与独立审查

单次 lookup、必要抽查及低成本操作由 General 直接完成。证据不足以区分解释或审查发现目标仍未解决时，把用户期望、剩余解释、原始读数、反证和可用干预交给 Generator，按 $renderdoc-investigation 选下一项检查。General 串行实测并带新证据复审。旧 Task 已结算时为新问题建 Task。知识综合用 knowledge-scout，独立审查用 verifier，按需委派专业分析或写作。

派 Generator 或 Verifier 前对照计划的必需 Task，把它的 `taskId` 传入 `subagent`，让结果回到该 Task。独立审查的依赖针对材料就绪的来源；某个大 Task 还在调查时，先结算实际已得到的定位材料，再续办后续问题。需要改变已冻结的义务时，经 `plan_artifact.taskRevisions` 修订。

独立审查（委派与续审的通用做法见 execution-orchestrator）：

- 审查 Task 绑定 `profileId=verifier` 和独立的来源 Task；Capsule 的 `inputArtifactRefs` 授予被审记录的 URI，运行时会补授它们依赖的证据和实验回执。General 自己读取 skeptic-review 不等于独立审查。
- 对 Challenge 补证或收窄 Claim，以 `resolutionClaimId` 记录处理。收窄只解决该条主张的措辞，原目标按调查主线继续。`not_required` 备注列入未知项。计划要求 typed Challenge 而仅收到文字时，由 General 核对来源后用 `investigation_write` 保存。

## 材料

- 用户给出的区域、参考图和对比条件可以作为锚点的"用户确认"依据，不是已验证的原因，也不是修改授权。对象或区域确有歧义、材料又判定不了时，问用户一次。
- 参考图与 capture 的构图或曝光不一致时，跨图定量比较标为不可比；同一回放内的前后与目标区／控制区配对照常做。

## 交付

General 的终答就是交付，按这个顺序写：

1. **结论**：第一句写证据支持的最强结论，后面跟一个等级标签，取自结论所依 Claim 的 `verification`：`[Observed]`、`[Reconstructed]`、`[Differential-Supported]`、`[Replay-Counterfactual]`；没有经过验证的陈述标 `[Inferred]` 或 `[Unresolved]`。实验合格（定义见 $debugger-causal-method）时，结论就写成因果。一条结论一个标签，要点里不重复限定语。
2. **证据**：关键读数、实验前后的对比、审查结果。
3. **未知项与未覆盖的范围**：单独成段，放在结论之后。
4. **现场与后续**：现场是否已恢复，是否需要用户决定。

准入拒绝只限制该动作。按 `remedy` 补齐 `agent` 项；宿主或用户前置缺失时记录出口，继续其他有区分力的合法检查。原条件未变时不重试被拒动作。

在会话内写 WorldState、Claim、Checkpoint 和 ready Report。核验、Challenge 与现场恢复闭合后，用报告 URI/hash 声明 completed；受阻如实声明 partial 或 blocked。
