# GPU Agent 2.0.0

**未发布 / Unreleased**

RDC-Agent 更名为 GPU Agent，与 GPU Tool 2.0.0 配套。两者须一起升级。

## 升级前先看

- 应用标识、数据目录和环境变量都换了新名字。GPU Agent 使用自己的数据目录，不读取、不迁移也不删除 `rdc-agent` 的数据和项目里的 `.rdc-agent`。历史会话留在旧版里查看，设置、API Key、自定义 Agent 与 Skill 需要重新配置，知识库可以在旧版导出、在新版导入。
- GPU 操作名按领域重新归类，不再带 `rd.` 前缀，工具 id 由 `rdc` 改为 `gpu`。自定义 Agent、Skill、Hook 和 Policy 里引用旧名字的地方需要改写。

## 新增

- **`tool_script`**：General 与 Executor 可以写一段脚本，连续调用多个工具、在脚本里筛选结果，只把结论交回对话。脚本运行在没有文件和网络能力的沙箱里，每次工具调用仍走原来的权限、审批、租约和回执。
- **工程索引与 `project_map`**：索引项目里的源码、shader、文档与构建入口，按内容增量更新，并用 shader 指纹、入口名、调试信息、marker 和资源名把 capture 对应到源码。每条对应关系标明证据等级。
- **两个 capture 的对比**：把当前回放与项目里的另一个 capture 按 pass、资源、shader 和状态对齐，列出差异。
- **三种 Mission 使用整帧分析**：Analyzer 从 Render Graph 与资源版本出发，Debugger 从错误像素反向追到最先出错的 pass，Optimizer 先确认设备能提供哪些指标，再判断瓶颈和收益。
- **会话数据集**：把获得授权的会话筛选、脱敏、去重后导出为知识、评测或训练数据，附来源清单。没有授权标记的会话不导出。
- **真实 capture 评测**：六套带已知缺陷的 capture 题集，可以用脚本化模型回归，也可以接真实模型测量得分与 token。

## 平台与下载

目前提供 Windows x64 安装包，未签名，Windows 可能提示未知发布者。请从本仓库 Release 下载，并核对随附的 SHA-256 与 SBOM。首次使用需配置 Provider 与 GPU Tool 的安装目录。

具体真实模型与设备验证范围见[验收账本](https://github.com/haolange/GPU-Agent/blob/main/docs/product/acceptance-ledger.md)。不同 capture、设备和 Provider 的结果可能不同。

## English

RDC-Agent is now GPU Agent and pairs with GPU Tool 2.0.0; upgrade both together. It uses its own data directory and neither reads, migrates nor deletes `rdc-agent` data. New: `tool_script` for multi-step tool programs in a sandbox, a project index that maps captures to source, capture comparison, Missions built on whole-frame analysis, consented session datasets, and evaluation suites on real captures. See the acceptance ledger for the scope of live model and device validation.
