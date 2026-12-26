<div align="center">

# RDC-Agent

**面向图形开发者的 AI 桌面工作台**

在同一个工作区里阅读项目代码、分析 RenderDoc 抓帧、对比渲染结果。

[**下载 Windows 预发布版**](https://github.com/haolange/RDC-Agent/releases) · [快速开始](#快速开始) · [English](./README.en.md) · [反馈问题](https://github.com/haolange/RDC-Agent/issues)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/workbench-dark.jpg">
  <img src="docs/media/workbench-light.jpg" width="100%" alt="RDC-Agent 工作台，左侧管理项目和会话，中间并排查看画面，右侧跟踪任务">
</picture>

<sub>工作台界面 · 示例会话 · [查看 AI 生成的角色对比图](docs/media/hair-shading.jpg)</sub>

## 从项目代码到一帧画面

RDC-Agent 是一款桌面应用。打开项目，就能和 Agent 一起读代码、查找 Shader、规划修改。导入 `.rdc` 后，你可以在同一个会话里追问某个像素是怎么画出来的，把回放结果和项目里的实现对照起来。

### 让 Agent 带着项目背景工作

每个项目都有自己的会话、抓帧和知识库。切回昨天的会话，之前的任务、图片和报告还在。常用的排查方法可以写成 Skill，团队的渲染约定可以放进项目知识库，下一次调查时直接查阅。

### 你决定调查方向和执行范围

日常开发直接使用 **General**。需要深入一帧时，选 **Debugger** 定位画面异常、**Analyzer** 梳理渲染流程，或用 **Optimizer** 评估性能开销。审阅计划后，点击 **执行计划**，General 会在当前会话里接手。

右侧可以查看正在进行的任务和当前抓帧。想知道 Agent 为什么得出某个判断，展开对话里的工作过程，就能看到它读取了哪些文件、调用了哪些工具，以及工具返回的结果。

### 在报告里看清差异

拖动分隔线检查同一位置的细节，或切换到并排视图观察整幅画面。打开报告，可以从结论回看证据、实验和未解决的问题。需要和同事讨论时，可以导出技术报告。

## 快速开始

1. **安装应用。** 从 [Releases](https://github.com/haolange/RDC-Agent/releases) 下载 Windows 安装包 `*-setup.exe`，或完整解压 ZIP 后运行 `RdcAgent.exe`。发行包无需 Node.js 或 pnpm。
2. **连接模型，添加项目。** 按首页清单配置模型服务和模型，选择项目目录。现在就能用 **General** 阅读代码、搜索 Shader 或规划修改。标题栏的「?」可以重新打开清单。
3. **连接 RenderDoc 回放工具。** 下载 [RDC-Tool 自包含包](https://github.com/haolange/RDC-Tool/releases) 并解压。在 **Settings → Tools** 检测安装或选择包含 CLI 和 Python 的 `rdc-tool` 根目录，验证并应用。无需另装 Python。
4. **导入抓帧。** 在 Capture 面板导入 `.rdc`，或将文件放入 `<project-root>/.rdc-agent/inputs/`。选择与抓帧匹配的回放环境。调查 Android 问题时，先确认目标设备能回放这份抓帧。

> [!IMPORTANT]
> 当前源码版本为 **0.6.0-rc.12 未签名预发布版**。可下载版本以 Releases 为准。请核对 SHA-256。若 Windows 提示未知发布者或组织策略阻止运行，请保留安全防护。

## 开发与文档

<details>
<summary>从源码运行 · Windows / Linux x64</summary>

使用 Node.js `>=22.13.0` 和 pnpm `11.7.0`。Linux 保存模型服务密钥需要已解锁的 GNOME Keyring 或 KWallet。详见[宿主平台说明](./docs/architecture/host-platform.md)。

```sh
pnpm install
pnpm run dev
```

浏览器验收可用 `pnpm run start:agent-browser`。常用检查和构建命令如下。

```sh
pnpm run typecheck
pnpm test
pnpm run check:gates
pnpm run build
```

</details>

<details>
<summary>回放环境与兼容性</summary>

RDC-Agent 0.6.x 的已验证组合包括 RDC-Tool 1.1.2 与 RenderDoc 1.45。Windows 自动检测会检查已配置的位置和 `%LOCALAPPDATA%/Programs/rdc-tool`。Linux 请手动选择解压目录。无需配置 PATH 或 Code Interpreter。

抓帧兼容性取决于 RenderDoc、GPU 和驱动。查看[回放环境说明](./docs/architecture/rdc-runtime.md)了解设备配置。

</details>

[文档索引](./docs/README.md) · [产品设计](<docs/product/RenderDoc Agent 完整设计书.md>) · [工程架构](./ARCHITECTURE.md) · [权限与运行时](./docs/contracts/runtime-kernel.md) · [界面设计](./DESIGN.md) · [License](./LICENSE)

[提交问题](https://github.com/haolange/RDC-Agent/issues)时，请附上复现步骤、预期结果和实际表现。请勿上传私有抓帧、密钥、用户数据或含敏感路径的日志。
