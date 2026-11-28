---
name: debugger-causal-method
description: Write Debugger First Bad Event, Hypothesis Matrix, and Counterfactual records on existing rdc.investigation kinds.
---

# Debugger Causal Method

Debugger 记录首次异常、可区分的解释与可恢复的因果实验。

## First Bad Event

形状：一条 Evidence（`kind: evidence`）加一条配套的 `observed_fact` Claim。

1. 用同一 capture 里的目标区与控制区、以及更早的写入，找到最早出现症状的区域；没有参考图也可以做。记录外观和覆盖范围，不预设什么是正确的。
2. 按 $pixel-forensics 区分重建的片元历史、测试标志与格式限制，按 $capture-facts 核对现场。
3. 先写 WorldState，再写 `observed` 的 Evidence，见 $artifact-provenance。图像挂原始调用供核对事件、附件与通道。改走备用检查时，挂原检查失败回执和备用结果。
4. 配套 Claim 可以在 `scope.eventId` 里重复事件号，保持 `observed_fact`，不设 `declaresCounterfactual`，不带因果的 `experimentId`。

## Hypothesis Matrix

形状：一个 ClaimSet（`kind: claim_set`），成员是相互竞争的 `hypothesis` Claim。

1. 读计划的 Knowledge 检索；未做或条件过窄就拆成对象、症状和机制来查。把线索转成可检验的特征，列出已匹配、不符及未知的适用条件。
2. 解释用 `claimKind: hypothesis`、`epistemic: inferred`、`experimentId: null`、非空 `scope`，连接 `supports`／`contradicts`。保留有依据且可区分的解释，其他已排除时一个就够。
3. 把最小区分检查列为 Task，写出支持与削弱各预测的读数。干预或追踪不可用时，查各路径的必要绑定和参数；前提关闭可排除该路径，开启只能保留。读数相同就保留不确定。

矩阵里的行不在这里升级为 `causal_conclusion`。

## Counterfactual

形状：一条合格的 Experiment，加一条 `causal_conclusion`（或 `declaresCounterfactual: true`）的 Claim。

1. 围绕 `hypothesisClaimId` 比较变体、基线与用户期望。症状随正常输出一起消失，只能定位贡献。一个变量可贯穿多步运算：保留输入和算法，检验完整路径的预测，再逐段回退定位。联合干预的结论限于整组。
2. 用 RDC-Tool CLI 实测并留读数与对照图。归因依赖唯一活动替换时，在各阶段测量前后枚举替换，用同一回放的 `invocation.startedAt`、`completedAt` 对齐回执。重装配、编译或替换可能影响输出时做同途径空对照，缺测时收窄结论。
3. 基线、变体、恢复的 Evidence 绑定对应 WorldState。用 `supersedes` 更新设计稿，填实测状态、五份签名回执和撤销结果，结算为 `recorded` 或 `rolled_back`，再读现行版本。
4. 干预改变症状、撤销复原且对照成立，写引用该 `experimentId` 的因果 Claim，根因填七元组 `rootCause`。旁证缺测只限制依赖它的主张；它对因果判断必需且仍可测，就在授权内重测。已解释本回放的症状时，更深层机制单列未知。
5. 因果成立后，原因若指向一个可以直接读到的输入（一张贴图、一个常量），读出它并把读数写进结论。

不写 Knowledge，不调用 `memory_write`。
