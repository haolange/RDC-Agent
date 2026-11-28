---
name: skeptic-review
description: Independently assess each Claim against its original evidence, controls, and scope.
allowed-tools: [subagent_report, turn_complete, artifact_read, investigation_schema, investigation_read, investigation_write, investigation_list, knowledge_browse, knowledge_search, knowledge_read, knowledge_compile]
---

# Skeptic Review

独立审查从获授的主张和原始证据出发。影响结论的缺口写 Challenge，其余返回备注。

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
status               open | resolved | wont_fix
resolutionClaimId    required when status == resolved; must resolve to a ClaimRecord
```

通过 `investigation_write` 的 `record` 提交。ready 的 Challenge 在信封写 `sourceRefs: [{ artifactId, expectedHash }]`，取已读调查记录的 artifactId 和 contentHash；待处理的问题用 `record.status: open`。

## 几类主张的审法

- **资源值的直接依赖**：核对生产者到消费者间的 usage、版本与子资源，排查中间写入。截断处记录覆盖范围。`rd.resource.get_usage` 的分类见 `$resource-versioning`。
- **文件与图像**：字节或 diff 确定改动范围，语义判断引用实际读过的文本或区域；全局结论核查全局覆盖。
- **可逆实验**：核对同一回放的五份签名回执、目标与对照的变化及撤销后复测。按测量实际覆盖的对象、通道和精度裁决。若记录显示状态竞争，说明它会怎样改变这次判断。
- **多步定量主张**：核对输入、单位、假设和计算方法，用获授的确定性计算或带真实输入与输出的计算记录核验。在只读范围内核不了时，限定精度，并返回需要 General 去取的计算和来源。

## 返回

- 返回已核查的结论、证据和影响判断的缺口。审查完成可以带着 open Challenge 返回。
- 审查者写自己的 Challenge。General 更新父记录，用 `task_create` 为每个 open Challenge 建 Task（subject 引用 challengeId 和 requiredFollowUp）。
- 预算耗尽时返回 partial，指明剩余的读取、写入或交付。冻结任务要求额外写入权限时，交父级修订计划。
- 用 `subagent_report` 通知重要进展、阻塞或需要决定的事。

保留源 Claim 的验证等级。Checkpoint 的 `openChallenges` 引用已保存的问题，父级负责报告与持久化选择。
