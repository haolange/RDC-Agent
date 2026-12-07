# Reports

用户输出文件与 run-scoped artifact 投影的领域入口。

当前实现入口包括 `ArtifactStore`、`OutputRegistrationTool` 和 `SessionRecordStore` 的 run 路径。Investigation 垂直记录不走此目录，只存在于 session-owned `rdc.investigation`。

`developerReport/` 生成调查报告的技术报告 zip：`collectDeveloperReportInput` 从调查记录、回执、冻结计划与会话 Task 收集输入（相关记录读不到只计数，不让导出失败），`composeDeveloperReport` 是纯函数，输出 `report.md` 与要打包的图片清单（有绑定该版报告的视觉报告时，`developerReportFigures` 另写「图示」一章：数值按解析结果写出，图表写成数据表，示意图写成 Mermaid，Pass 图写成 Mermaid 流程图（重建或推断的节点与边用虚线），资源生命周期与跨 capture 对齐写成表格，Shader 差异写成 diff 代码块，图片与其它章节共用核验过的资产），`developerReportZip` 按 hash 核验图片并打包。调用入口是 IPC `investigation:exportDeveloperReport`。
