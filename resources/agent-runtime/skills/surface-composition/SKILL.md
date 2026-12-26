---
name: surface-composition
description: Compose a surface from the component catalog, every number, row and image bound to records.
---

# Surface Composition

Surface 是一棵组件树：`components` 平铺，每个带 `id`；`root` 指向根，布局组件按 `children`（tabs 按 `tabs[].child`）引用子组件，每个组件只被引用一次。数值、行、图像和取自结果的文本都写成绑定，由主进程解析；你只写标题、标签和叙述。

## 版式从问题倒推

首屏直接回答用户的问题，细节往下放，或收进 `tabs`、`collapsible`。

- 结论数字用 `stat`，`compareTo` 给对照；两三个并排放进 `row` 或 `grid`。
- 前后画面用 `imageCompare`；区域读数用 `pixelEvidence`，多个采样点跨状态用 `pixelSamples`。
- 一组值跨状态对照用 `valueTable`，`baseline` 指对照列，与它相等的格子显示「不变」。
- 分布或趋势用 `chart`（bar、line、timeline），逐行明细用 `table`。
- 叙述用 `text`，每个数写成 `{name}` 占位并在 `values` 绑定。要强调的一条结论用 `callout`，`claimId` 带出它的验证等级。
- 调查结构直接用记录：`claim`、`experiment`、`passGraph`、`resourceLifetime`、`gpuTiming`、`shaderDiff`、`captureAlignment`，论证顺序用 `evidenceChain`。
- 同级的几个视角用 `tabs`，一组相关组件用 `card`，段落标题用 `heading`。
- 下一步用 `actions`。`ask` 预置一句追问。聊天界面的 `openUsageReport` 打开本会话的上下文报告。视觉报告的 `exportDeveloperReport` 导出所绑定的技术报告。

## 交付

视觉报告写成记录，聊天里用 `present_ui`。回显列出每个组件解析出的值，核对一致后交付；被拒时一次列出全部失败路径，逐个改正后重写。

## 交互终答

主 Agent 和每位子 Agent 都为自己的终答选择表达方式。只需一句话时直接答。涉及差异、路径、取舍或参数时，把最能帮助判断的交互放在相关段落旁。子 Agent 只绑定授权材料和自己的产物。每个界面独立用 present_ui 校验，将返回的 Markdown 链接原样单独成段。一个界面最多 48 个组件、6 层。需要长篇视觉报告时仍由 Reporter 绑定 ready 报告单独交付。

模拟用 simulation，controls 的第一项为扫参横轴，其余控制曲线，series 用变量、数字、四则运算、幂 ** 和数学函数。inputs 可以按变量名绑定测量值。注明假设和单位，模拟结果不能当实测。例子

```json
{"root":"model","components":[{"id":"model","type":"simulation","title":"分辨率与像素负载","controls":[{"name":"scale","label":"线性缩放","min":0.5,"max":1.5,"initial":1,"step":0.05}],"series":[{"label":"相对像素量","unit":"%","expression":"100 * scale ** 2"}]}]}
```
