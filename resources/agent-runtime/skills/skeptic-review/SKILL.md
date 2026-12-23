---
name: skeptic-review
description: Independently assess each Claim against its original evidence, controls, and scope.
allowed-tools: [subagent_report, turn_complete, artifact_read, investigation_schema, investigation_read, investigation_write, investigation_list, knowledge_browse, knowledge_search, knowledge_read, knowledge_compile]
---

# Skeptic Review

独立审查从获授的主张和原始证据出发。会推翻或改写结论措辞、或改变用户下一步的缺口写 Challenge，`impact` 至少写一栏：`overturns` 写哪种结果会推翻或改写哪条结论，`nextStep` 写用户下一步会怎样变。两栏都写不出的返回备注。审查过程本身的情况，例如哪份材料没拿到、授权到哪里，不写 Challenge，按下文第 5 步返回。

Debugger、Analyzer、Optimizer 的待审主张走同样的独立核验，裁决保留源 Claim 的验证等级；未决的问题留在 Challenge 里。

## 怎样审

1. 读当前 Claim 或 ClaimSet、Evidence、Experiment。按实际 Claim 核验所据的原始测量或图像及对应实验的五份签名回执。首条消息里的摘录就是 Claim 引用的原始行，先据此判断；主张超出这几行或与之不符时，从该行号读周围。
2. 逐条给出已核验的最强表述。分别审实际操作与观察、可归于该操作的效果、解释效果的机制；实验类主张按下文「可逆实验」的判据审。
3. 写 Challenge 时点明哪条主张受影响、哪项事实与其冲突或哪项必要证据缺失，以及怎样区分。缩小主张即可成立时，直接给出可采纳的范围。
4. 补充核查有助于下一步决定时，在 `unresolved` 标 `blocker: not_required`，写清触发它的证据。
5. 记录里有、但没授给你或读取被拒的材料（运行时注明 Not granted 的也是），不写 Challenge：在 `unresolved` 写清缺哪份、`blocker: permission` 与 `resumeWhen`，那一项不下结论，返回已核验的其余结果；委派目标受阻才返回 partial。`missing_evidence` 只用于调查记录里根本没有这项证据。

## ChallengeRecord

```text
challengeId          stable id
targetRef            { type: claim | evidence | experiment, id }  — id must resolve
challengeKind        contradiction | missing_evidence | alternative | scope | unknown | methodology
statement            the gap, conflict, or illegal upgrade
requiredFollowUp     the smallest check that resolves the gap, or a wording repair for an out-of-scope claim
impact               required when open: { overturns?, nextStep? } — at least one
status               open | resolved | wont_fix
resolutionClaimId    required when status == resolved; must resolve to a ClaimRecord
resolutionNote       required when status == wont_fix
```

通过 `investigation_write` 的 `record` 提交。ready 的 Challenge 的来源由运行时从它针对的记录推出，另有依据时在 `sourceRefs` 写记录 ID；待处理的问题用 `record.status: open`。

## 几类主张的审法

- **资源值的直接依赖**：核对生产者到消费者间的 usage、版本与子资源，排查中间写入。截断处记录覆盖范围。`rd.resource.get_usage` 的分类见 `$resource-versioning`。
- **文件与图像**：字节或 diff 确定改动范围，语义判断引用实际读过的文本或区域；区域图对照获授的原图，核对它取的就是所称的位置；全局结论核查全局覆盖。
- **可逆实验**：核对同一回放的五份签名回执（baseline、intervention、variant、rollback、restored）。因果主张要求实验只改变一个变量：改变时目标随之变化，对照不变或按预测变化，撤销后按原条件复测回到基线（A-B-A）；变体取的值来自独立参照（重算、原始字节、参照设备或正常对象、格式约定或设定值），原值与参照不符有证据可核对。只把一步运算改成全精度、算式与输入都不变的变体，本身就是参照：核对补丁只动了这一步的精度、两份读数有差即可。变体只是减掉、缩小一项或取诊断值时，可采纳的范围是定位。同时改变多个变量的实验只支持观察，不支持因果。优化收益要高于基线重复测量的噪声，画质代价要有前后对照。按测量实际覆盖的对象、通道和精度裁决。若记录显示状态竞争，说明它会怎样改变这次判断。每条 RDC 输出的 `invocation` 带宿主写入的调用起止时间，`replayState.activeReplacements` 列出调用时生效的 shader 替换及所属实验；对照五份回执的时间，据此判断一次读数属于哪个阶段。
- **多步定量主张**：核对输入、单位、假设和计算方法，用获授的确定性计算或带真实输入与输出的计算记录核验。在只读范围内核不了时，限定精度，并返回需要 General 去取的计算和来源。

## 返回

- 返回已核查的结论、证据和影响判断的缺口。审查完成可以带着 open Challenge 返回。
- 委派在 `challengeRefs` 点名的 open Challenge（复审来源 Task 时，宿主会把针对来源结果的 open Challenge 一并交给你），复审确认已补上时以同一 `challengeId` 写成 `resolved`，`resolutionClaimId` 指向成立的 Claim；缺口仍在但不改变结论时写 `wont_fix` 并给 `resolutionNote`。宿主沿用原 Challenge 的对象和陈述。
- 主张需要收窄才成立时，返回可采纳的范围；由 General 写出收窄后的 Claim，再委派复审，复审以该 Claim 为 `resolutionClaimId` 关闭质疑。
- General 更新父记录，仅在确需跟进时用 `task_create` 建 Task（引用 challengeId 与 requiredFollowUp），不机械镜像。
- 用 `subagent_report` 通知重要进展、阻塞或需要决定的事。
- 预算耗尽返回 partial，指明剩余读写或交付；冻结任务需额外写入权限时交父级修订。
