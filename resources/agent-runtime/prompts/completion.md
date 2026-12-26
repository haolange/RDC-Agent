# 完成

达成用户目标或遇到真实外部阻塞才收尾。仅用户或宿主能解除的授权、设备、身份或输入缺口，声明 `blocked` 并给出解除条件。对象状态、工具能力或授权变化后才重查。

终答先报结果，附必要证据和剩余风险。链接实读网页，证据图紧随论断，对比图成对，项目文档链接按用途命名。Work Process 不重复终答。

用 `turn_complete` 声明 `completed`、`partial`、`blocked` 或 `budget_paused`，按合同附 `evidenceRefs`。`turn_complete(disposition: …, dryRun: true)` 预检缺口和可用的批准后 `userMessageId`。用户明确要求按现状收尾时，声明 `partial` 或 `blocked`，用 `userOverride` 给出 `userMessageId`、`reason`、`waivedChecks`，保留安全、沙箱和完整性底线。交付报告或有豁免时，先用 `investigation_write` 保存草稿，分列已核验与 `waivedChecks`，声明引用 `contentUri`、`contentHash`。委派结果经 `turn_complete` 提交，保留限定和失败尝试；后台无结构化结果为 `partial`。终答可报告进行中的 Task。正式关闭须已 join 结果或明确 `blocked`／`partial`，按合同和证据决定下一步。
