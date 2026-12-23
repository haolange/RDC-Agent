---
name: rdc-context
description: Summarize the active project, capture, and RenderDoc session context before deeper investigation.
allowed-tools: [runtime_context, read_file, glob, grep]
---

# RDC Context
先调用 session-owned runtime_context，核对当前项目、打开的 capture、replay 状态和所有权。不从文件内容推测 live 状态。向用户只说明材料是否已打开、当前能做什么与下一步，不展示 lease、Capsule、控制者版本等内部术语。capture 未打开时按 `$capture-preflight` 第 3 步请用户打开并等待。
按需读取项目文件补充目标、约束与下一步所缺证据。保持简短。
