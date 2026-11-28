---
name: renderdoc-investigation
description: Route RenderDoc capture investigations of incorrect rendering, rendering architecture or GPU optimization to the appropriate planning agent. Not needed for terminology explanations or ordinary code questions.
---

# RenderDoc Investigation

错误渲染交给 Debugger，渲染架构交给 Analyzer，GPU 成本与保真优化交给 Optimizer。General 直接回答术语、普通代码问题和简单查询。需要调查时，在终答指明 Mission，由用户切换、审阅计划并点击执行。

Generator 对照原目标，把计划里仍有依据的解释与新证据一起考虑。为最接近的两个解释分别预测同一次检查的结果。若减弱某项会让正常和异常输出一起减弱，这只定位贡献。下一项优先保留正常功能、输入和其余运算，只改变两种解释有分歧的属性，配同途径空对照。观测手段失效时换测法，原解释凭证据裁决。给 General 可执行的检查、适用条件和排除标准。
