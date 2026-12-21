---
name: artifact-provenance
description: Enforce ready provenance and cite investigation artifacts only by id and hash.
---

# Artifact Provenance

写入、升级或引用 `rdc.investigation` 记录时用这份方法：先按依赖顺序持久化，再满足 ready 的三个条件；委派审查时，按对象交出审查对象。

## 按依赖顺序写

1. 原始工具输出可以先采集。写 Evidence 前要有与实际观察状态相符的 WorldState，Evidence 绑定它；draft 也一样要能解析。WorldState 可以如实留下未知或未测量的字段，不为凑必填项编造安全性、排他性、读数或零值，也不把新观察挂到无关的旧 WorldState 上。`kind` 与 `validity` 写 `unknown` 即可：宿主按本回放的签名回执填成 baseline、restored_baseline 或 experiment 与 valid，与回执矛盾的写法会被拒绝。
2. Evidence 先于派生的 Claim。Claim 依据的是长文本里的某几行（反汇编、IR、补丁、长 JSON）时，把这几行写进 `citations`：复核会随 Claim 收到它们；写入结果回显首尾两行，对不上就改正行号。
3. Experiment 引用的 hypothesis Claim 和基线 WorldState 要先持久化。签回执的一方复测后写 variant／restored 的实测 WorldState，再把 Experiment 连同五份回执写成 `recorded` 或 `rolled_back`；不写占位状态或前向引用。
4. 能解析的引用不等于状态等价，也不足以让记录 ready。
5. Claim 的陈述只写关于 capture 的事实、范围和验证等级。谁读过哪些材料、授权到哪里由运行时记录，不写进陈述。

## ready 的三个条件

1. 至少一个来源。不写 `sourceRefs` 时运行时从正文引用的记录推出；写了就用记录 ID、版本 ID 或 URI，都要能解析。
2. 来源钉在一个版本：省略 `expectedHash` 时运行时取当前版本，写了就必须等于来源当前的 sha256；本记录的 `contentHash` 等于 `contentRef` 字节的 sha256。
3. `kind` 经闭集 Kind Registry 解析到 `recordType + schema`，正文通过该 schema。

用 `session://` 或 `investigation_read`／`investigation_list` 返回的身份引用，不编造 hash。正文变了而 hash 没变的记录是 `stale`。

## 委派审查时交出哪些材料

- 被审的 Claim、Experiment、Evidence 或来源 Task 的 ID 放进 `subjectIds`：运行时按审查材料表附上它们依赖的记录、回执和制品，缺材料就拒绝委派并列出缺项。`inputArtifactRefs` 只放没被任何记录引用的叶子材料；图像连同列出它的回执授予，只放图像 URI 会被拒绝。
- 审查者要看小段原文或差异时，General 用 `read_file` 的 `pinEvidence: true` 取回持久的 URI 再授予；它只保存实际返回的窗口。`totalLines` 和整文件 hash 是身份，不证明每一行都已交付，按显示范围、截断和续读覆盖所需的全部页。
- 产出报告或其他文本结果的 Task，审查对象是那份结果本身：钉住并授予它。审查只覆盖被授的那个版本，结果变了就要对新版本再审。
- Executor 成功的 `rdc_probe` 只读观察也返回持久的证据 URI，授予时保留它记录的身份和 `truncated` 状态；它不是签名回执。
- 审查材料要包括可能限制或反驳这条主张的已有观察，不只是支持它的两端。资源值的直接依赖要附上可用的中间 usage 历史及其覆盖范围；给不全就写明缺口。
- 每条 RDC 输出的 `invocation` 已含校验过的参数和调用时间。压缩后某条历史原生输出缺了请求参数时，owning 的 General 可以对它的 URI/hash 用 `artifact_read.includeRecordedRequest=true` 取回记录的请求；做覆盖审计时用 `includeRecordedOperationIndex=true` 取回该操作的已提交请求索引。两者都只覆盖已提交的结构化请求，不是签名回执或当前回放证据；审查者需要另行授予，不能自己查询。记录不到的保持不可得，不为补历史重新执行原生操作。
