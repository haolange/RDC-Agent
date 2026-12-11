---
name: skeptic-review
description: Independently assess each Claim against its original evidence, controls, and scope.
allowed-tools: [subagent_report, turn_complete, artifact_read, investigation_schema, investigation_read, investigation_write, investigation_list, knowledge_browse, knowledge_search, knowledge_read, knowledge_compile]
---

# Skeptic Review

独立审查从获授的主张和原始证据出发。会推翻或改写结论措辞、或改变用户下一步的缺口写 Challenge，`impact` 至少写一栏：`overturns` 写哪种结果会推翻或改写哪条结论，`nextStep` 写用户下一步会怎样变。两栏都写不出的返回备注。

## 怎样审

1. 读当前 Claim 或 ClaimSet、Evidence、Experiment。按实际 Claim 核验所据的原始测量或图像及对应实验的五份签名回执。
2. 逐条给出已核验的最强表述。分别审实际操作与观察、可归于该操作的效果、解释效果的机制。因果判据见 $debugger-causal-method。
3. 写 Challenge 时点明哪条主张受影响、哪项事实与其冲突或哪项必要证据缺失，以及怎样区分。缩小主张即可成立时，直接给出可采纳的范围。
4. 补充核查有助于下一步决定时，在 `unresolved` 标 `blocker: not_required`，写清触发它的证据。
5. 必需材料读不到时，把该条的缺口、`blocker` 与 `resumeWhen` 写清，返回已核验的其余结果；委派目标受阻才返回 partial。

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

通过 `investigation_write` 提交；ready 的 Challenge 用 `sourceRefs` 引用已读记录的 artifactId 与 contentHash。

## 几类主张的审法

- **资源值的直接依赖**：核对生产者到消费者间的 usage、版本与子资源，排查中间写入。截断处记录覆盖范围。`rd.resource.get_usage` 的分类见 `$resource-versioning`。
- **文件与图像**：字节或 diff 确定改动范围，语义判断引用实际读过的文本或区域；区域图对照获授的原图，核对它取的就是所称的位置；全局结论核查全局覆盖。
- **可逆实验**：核对同一回放的五份签名回执、目标与对照的变化及撤销后复测。按测量实际覆盖的对象、通道和精度裁决。若记录显示状态竞争，说明它会怎样改变这次判断。
- **多步定量主张**：核对输入、单位、假设和计算方法，用获授的确定性计算或带真实输入与输出的计算记录核验。在只读范围内核不了时，限定精度，并返回需要 General 去取的计算和来源。

## 返回

- 返回已核查的结论、证据和影响判断的缺口。审查完成可以带着 open Challenge 返回。
- 复审时此前的 open Challenge 已补上，以同一 challengeId 写成 resolved，不另建。
- 主张需要收窄才成立时，返回可采纳的范围；由 General 写出收窄后的 Claim，再委派复审，复审以该 Claim 为 `resolutionClaimId` 关闭质疑。
- General 更新父记录，仅在确需跟进时用 `task_create` 建 Task（引用 challengeId 与 requiredFollowUp），不机械镜像。
- 预算耗尽返回 partial，指明剩余读写或交付；冻结任务需额外写入权限时交父级修订。
