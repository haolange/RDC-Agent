---
name: debugger-causal-method
description: Write Debugger First Bad Event, Hypothesis Matrix, and Counterfactual records on existing gpu.investigation kinds.
---

# Debugger Causal Method

Debugger 记录首次异常、可区分的解释与可恢复的因果实验。

## First Bad Event

形状：一条 Evidence（`kind: evidence`）加一条配套的 `observed_fact` Claim。

1. 从锚定的像素反向追溯内容来源，找到第一个出错的生产者：它读到的输入正常，写出的结果异常。再在这个 pass 内用目标区、控制区和更早的写入落到具体事件，记录当时的外观与覆盖范围。输入已经异常就继续往上游走；输入都正常而输出异常，错误就在这次运算、它的状态或常量里。
2. 按 $pixel-forensics 区分重建的片元历史、测试标志与格式限制，按 $capture-facts 核对现场。
3. 先写 WorldState，再写 `observed` 的 Evidence，见 $artifact-provenance。图像挂原始调用供核对事件、附件与通道。改走备用检查时，挂原检查失败回执和备用结果。
4. 配套 Claim 可以在 `scope.eventId` 里重复事件号，保持 `observed_fact`。

## Hypothesis Matrix

形状：一个 ClaimSet（`kind: claim_set`），成员是相互竞争的 `hypothesis` Claim。ClaimSet 由 General 汇总写出；被委派的 analyst 写成员 Claim。

1. 读计划里的知识检索一节；检索条件过窄就拆成对象、症状和机制再查。把线索转成可检验的特征，列出已匹配、不符及未知的适用条件。
2. 解释用 `claimKind: hypothesis`、`epistemic: inferred`、`experimentId: null`、非空 `scope`，连接 `supports`／`contradicts`。保留有依据且可区分的解释，其他已排除时一个就够。
3. 把区分检查列为 Task，写出支持与削弱各预测的读数。干预或追踪不可用时，查各路径的必要绑定和参数；前提关闭可排除该路径，开启只能保留。读数相同就保留不确定。

## Counterfactual

形状：一条合格的 Experiment，加一条 `causal_conclusion`（或 `declaresCounterfactual: true`）的 Claim。

1. 先取参照，再改值：为怀疑出错的值或运算取一个独立参照（来源见 $renderdoc-execution「交付标准」），比较后把不符写成 Evidence，变体取参照的值。怀疑的是精度时，参照按该节由全精度变体给出，取完基线直接做实验，再写这条 Evidence。有正常 capture 时，它在对应事件上的同一个量就是参照，对应关系用 `capture_compare` 的对齐结果证明。取不到参照时结论写成定位，下一步写明取哪种参照。
2. 围绕 `hypothesisClaimId` 在 `changedVariables` 记录实际改变的变量、目标与对照。同时改变多个变量是分组定位：结果记为观察，不写因果 Claim、不委派 Verifier，继续缩到单个变量。正常输出也受影响时，交代副作用。
3. 在同一回放对齐基线、干预、变体、撤销和恢复五份签名回执。按所问结果比较原始图像或读数。已有证据指向并行改动、重装配或采样差异时，选能分辨它的现场记录或对照。
4. 撤销并按原条件复测后，执行者按 $artifact-provenance 把实验写成 `recorded` 或 `rolled_back`。`result.accepted` 表示是否达到原假说的预期或实验验收条件；`result.summary` 写实际变化。
5. 比较预测与结果。只把这一个变量换成参照时症状随之改变、撤销后复原，且对照支持这一解释，才由 General 写因果 Claim 并送独立核验，写法是“这项干预使本回放的目标发生了什么变化”。`rootCause` 写到已验证的触发、位置、机制和范围，未知项标明。
6. 单变量实验成立后，同一轮请 Verifier 独立核验因果主张，并请预载对应方法的 analyst 解释机制（编排见 $renderdoc-execution）。机制检查能否定或改写因果结论时列成 Task；不能的写进下一步，取舍见 $renderdoc-execution「交付标准」。项目源码、设备内部行为等更深层判断各用自身的证据：打开的项目里有源码时，用 `project_map` 把出错的 shader 或 pass 对到文件，按它给出的证据等级措辞，并读那段源码核对。
