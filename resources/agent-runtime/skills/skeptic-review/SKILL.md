---
name: skeptic-review
description: Challenge Claims from Evidence, Experiments, negatives, and unknowns. Do not rewrite the Generator narrative.
allowed-tools: [subagent_report, turn_complete, artifact_read, investigation_schema, investigation_read, investigation_write, investigation_list, knowledge_browse, knowledge_search, knowledge_read, knowledge_compile]
---

# Skeptic Review

独立审查从获授的主张和原始证据出发。影响结论的缺口写 Challenge，其余返回备注。

## 怎样审

1. 读当前 Claim 或 ClaimSet、Evidence、Experiment。核验根因时读原始测量、对照图及五阶段回执。
2. 逐条判断证据达到的等级和范围。因果实验的判据见 $debugger-causal-method。
3. 读数矛盾、观察更支持别的解释、范围或等级超出证据时写 Challenge。写明成立范围和最小补证；范围外的主张可直接收窄。
4. 其余是备注：替代解释只是逻辑上可能而记录里没有对应观察，或多一个对照更好。写进结果的 `unresolved`，`blocker: not_required`，`gap` 写清是什么，`resumeWhen` 写在什么条件下值得补。
5. 因权限、路径或工具读不到的材料是"无法核验"，不是"不成立"：写进 `unresolved`，`blocker` 取 `permission`、`capability` 或 `external`，`resumeWhen` 写谁提供什么之后能核验，返回 partial。
6. 缺证据时指出能区分的检查，保留未决解释。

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

这是 `investigation_write` 的 `record` 正文，不是整个写入信封。ready 的 Challenge 在信封里带非空 `sourceRefs: [{ artifactId, expectedHash }]`，取自你实际读过的 `investigation_read`／`investigation_list` 返回的 artifactId 和 contentHash；`targetRef`、`worldStateId` 或 URI 不能代替，也不复制工具输出里的 hash。制品状态 `ready` 和审查状态 `record.status: open` 是两回事。

## 几类主张的审法

- **资源值的直接依赖**：看生产者到消费者区间内的 usage 历史和相关版本或子资源，不只看两端的绑定。注意中间写入和截断、空值、只有绑定的观察。一次写入不证明完整覆盖，没查过的区间也不证明内容没变。`rd.resource.get_usage` 分类的含义见 `$resource-versioning`。
- **文件与图像**：整文件的字节或差异审计证明修改范围，不证明读懂了；全局主张需要完整的语义覆盖。细节判断先看实际给到的图像字节和区域。
- **可逆实验**：五份签名回执核对同一回放的阶段、干预与撤回。归因看目标区、对照和恢复；排他性看相应时段的替换枚举。
- **多步定量主张**：核对输入、单位、假设和计算方法，用获授的确定性计算或带真实输入与输出的计算记录核验。在只读范围内核不了时，限定精度，并返回需要 General 去取的计算和来源。

## 返回

- 审查完成可以带着 open Challenge 返回，不以父记录已更新为前提。返回覆盖范围、发现和限制。
- General 负责更新父记录，并为每个 open Challenge 建一个 Task（subject 引用 challengeId 和 requiredFollowUp）。审查者不调用 `task_create`，不替换父记录，只写自己的 Challenge。
- 预算不够覆盖剩余的读取、写入和 `turn_complete` 时，返回 partial 并写明哪一步没做：没写出来的 Challenge 不等于没有问题。可读但还没读元数据的授权内容是剩余步骤，不是缺外部输入。
- 冻结的任务明确要求一项你没有授权的写入时，先指出来，由父级走计划修订；不要悄悄略过。
- `subagent_report` 只用于有意义的进展、阻塞或需要决定的事，不发例行心跳。

不升降 Claim 等级，不写 Knowledge，不写报告。没有合格实验的因果 Claim 不标 ready。Checkpoint 的 `openChallenges` 里的编号必须能解析到这里写的记录。用户没有要求时不调用 `memory_write`。
