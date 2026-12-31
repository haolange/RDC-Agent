# 项目索引（Project Intelligence）

`src/main/project-intelligence/` 为打开项目的工作区维护一份源码索引，并把捕获里的 GPU 事实映射回源码。
模型经只读工具 `project_map` 使用它。索引是项目文件的派生缓存，不是事实源。

## 索引内容

每个条目记录项目相对路径、类别、大小、mtime、内容 sha256 与提取出的事实。

| 类别 | 文件 | 事实 |
| --- | --- | --- |
| `shader` | HLSL、GLSL、各着色阶段扩展名、`.metal`、`.usf`/`.ush`、`.shader`/`.cginc`/`.compute`、`.slang`、`.wgsl` 等 | 入口函数、其他顶层函数、include 目标、声明的资源名、Unity Shader 名与 Pass 名 |
| `source` | C/C++、C#、Java、Kotlin、Rust、Swift、Go、TS/JS、Lua、Python、Objective-C | 作为 GPU 调试标签的字符串（含行号）、引用的 shader 文件名 |
| `doc` / `skill` | Markdown、rst、adoc；`.gpu-agent/skills` 下的项目 Skill | 标题与三级以内小节名 |
| `build` | CMake、Make、MSBuild、Unreal、Unity、Gradle、Meson、Bazel、Cargo、`package.json` 等入口文件 | 构建系统名 |

提取只用正则：先去掉注释，再匹配单个声明；不做预处理、宏展开或语法解析。匹配不到即未知，缺少某条事实不说明文件里没有它。

## 边界

- 只读项目根内的文件，不跟随符号链接与 junction；应用自身的 crash 与凭据目录即使落在根内也跳过。
- 跳过 `glob`/`grep` 同样忽略的依赖与输出目录（`src/main/runtime/workspaceIgnore.ts`），以及 `Binaries`、`Intermediate`、`Saved`、`DerivedDataCache`、`obj`、`.vs`、`.idea`、`__pycache__` 与含 `CMakeCache.txt` 的构建树。`.gpu-agent` 只读 `skills/`；含 `Assets` 的 Unity 项目里 `Library` 只读 `PackageCache`。
- 上限（`PROJECT_INDEX_LIMITS`）：60000 个文件、单文件 1 MiB、遍历 600000 项（目录里的每一项都计数，不论是否可索引）、每文件 300 条事实。超过文件数时按 shader、build、skill、doc、source 的顺序保留。
- 被忽略的目录、超大、二进制、不可读、链接、超限文件与截断事实都计数，经 `project_map overview` 返回。
- 索引不完整指下列任一项：超出文件数、有应收文件没读（超大、不可读、链接，按类别计数；扩展名相同的二进制资产不是源码，只计数）、有目录没列出（不可读，或链接名看不出是哪类文件、可能是目录）、有文件的事实被截断、遍历截断。被忽略和受保护的目录不属于项目。此时 `overview`、`find`、`locate` 的每个回答都写明 `partial index` 和缺了什么，结构化数据带 `partial: true`。

## 增量与存放

- size 与 mtime 未变的条目原样复用；变化的重新计算 hash，hash 相同复用事实；消失的删除。
- 每个项目一个 JSON：`<userData>/state/project-index/<项目根 realpath 的 sha256 前 32 位>.json`（`AppPathService.projectIndexPath`），原子写。从不写入用户项目。
- 文件读不出或不符合严格 schema（含其他格式写下的文件）时从项目重建，并记一条运行日志。它只含可由项目重新得出的内容，因此按缓存处理。
- 打包产物在 `projectIndexWorker` 里构建；同一项目同时只构建一次。最后一个等待者取消时构建停止。完成后 10 秒内的请求直接用结果。

## 捕获到源码（`locate`）

输入：入口名、调试源文件名、内嵌源码（原文或 sha256）、资源名、pass/marker 名、shader 指纹。
指纹标识编译后的字节码，源文件里没有它，只会在结果里说明未使用。

| 确定度 | 条件 |
| --- | --- |
| `exact` | 恰好一个文件的内容等于内嵌源码。给原文时忽略 BOM、换行符与文件末尾空白的差别，给 sha256 时逐字节比较 |
| `derived` | 调试文件名按最长路径后缀只匹配一个文件，或入口名加资源名只有一个文件同时满足；两条证据指向不同文件时不成立 |
| `inferred` | 多个文件并列，或只有部分证据（仅入口、仅资源、pass 名） |
| `unresolved` | 没有任何匹配，不返回候选 |

被漏掉的内容可能藏着第二个候选时不给出 `derived`：遍历截断、有目录没列出、有 shader 或与匹配文件同类的文件没收进来；只靠入口名加资源名的匹配在有 shader 事实被截断时同样不给出。`exact` 依据内容相等，不受此限。

## 回合上下文

General 与三个 Mission 的顶层回合，在冻结工具集含 `project_map` 且项目有 shader 文件或 GPU 调试标签时，
追加一段易变的 `runtime:project-index` 事实（`prompt/ProjectContextFact.ts`）。
等待索引最多 1.5 秒；首次构建超时的回合不带这段，构建继续。索引失败记运行日志，回合照常。
