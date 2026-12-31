# Scoped Runtime Resources（产品规格）

> 产品边界裁决：`ARCHITECTURE.md`。Runtime 执行细节：`docs/contracts/runtime-kernel.md`。

## Scope 与存储

用户资源根：`~/.gpu-agent`。项目资源根：`<project-root>/.gpu-agent`。无配置 workspace root、无旧目录 fallback、无静默迁移。用户资源根只由 `os.homedir()` 决定，没有环境变量覆盖；测试经 `HOME`/`USERPROFILE` 隔离，disposable Browser QA 在启动时把它指到自己的临时 userData（见 `docs/architecture/browser-qa-surface.md`）。

```text
~/.gpu-agent/
  config.json
  GPU.md
  agents/  skills/  mcp/  hooks/  policies/  knowledge/  memory/
  gpu-tool-intermediate/

<project-root>/
  GPU.md
  .gpu-agent/
    agents/ skills/ mcp/ hooks/ policies/ knowledge/ memory/
    inputs/ artifacts/ plans/
```

应用拥有的 session / task / trace / UI / log / cache / secret 在 Electron OS data 下，不得写入 `~/.gpu-agent` 或项目仓库。Project `.gpu-agent/.gitignore` 排除 `inputs`、`artifacts`、`memory` 与 runtime state；`plans/` 不排除。

优先级：`builtin < user < project`。整资源替换。Project disabled override 可故意遮蔽继承资源。Policy 只收紧；放宽、无效或不可比较的配置 fail-closed。每项 resolved resource 携带 `scope`、`sourcePath`、`sourceHash`、`overriddenSource` 与 `effectiveStatus`，Renderer 经 `gpuRuntime` preload API 读取，不直接访问文件系统、Secret 或任意 shell。`.policy.yml` `limits.contextCompactionPercent` 默认 100（不设限）；Settings → Policy 在自定义策略资源下方提供独立的全局运行设置，压缩阈值为 50–90、步长 5，作用于全部会话，不随 User / Project 资源切换改变归属；生效值为 `min(用户设置, policy)`。同区的「视觉报告」二选一：「按需」（缺省，用户请求时 Mission 在计划声明）与「每次调查都生成」（每份调查计划都列为交付物，完成合同要求写好），见 `ARCHITECTURE.md` 裁决 L「交付物」。GPU Tool CLI actions 与 secret 属本机边界，不能被 project 覆盖。

Settings scoped 编辑器（Skills / MCP / Hooks / Policy）与 Agents 同级导航：User | Project 作用域行 + Import/New + 详情编辑器。禁止装饰性 “GPU Runtime” kicker；禁止 Settings Diagnostics 导航。

## Profiles

首次上手说明不会复制官方资源或创建指令文件。已阅读标记属于 Electron 应用状态；用户/项目资源仅承载各自自定义内容。官方 Agent 文件直接位于 `resources/agent-runtime/agents/*.agent.md`。

四个默认入口是 `general`、`debugger`、`analyzer`、`optimizer`；另有九个默认内部 Agent（详见 ARCHITECTURE 裁决 A）。官方文件与 user/project 资源经同一优先级合成 effective snapshot；内部 Agent 默认不作为顶层入口。每个 Agent 的默认 Skill 随其配置解析；模型与推理档位由 Settings → Agents 按 Agent 解析（项目不能指定），子执行不继承父回合模型覆盖。历史非法 ID 继续诊断 `AGENT_ID_RESERVED_HISTORICAL`；资源读取不改写用户文件。

Agent 配置诊断使用单一结构化契约 `AgentManifestDiagnostic`：`code / severity / scope / agentId / sourcePath / message`。无效候选由资源解析器报告，主进程汇总时按规范化绝对来源路径、代码和原因去重；同一文件的不同原因保持独立。运行前检查按 Agent ID 与作用域定位，不解析英文文案或文件名子串。Settings 列表仅显示唯一问题数量，现有 TaskDialog 承载 User / Project 来源、完整路径与“这份配置未生效”的说明，原始原因按需展开；不推测替代定义。详情正文可滚动、框选和复制单条/全部，刷新为零条时不自动关闭已打开的详情。

User 覆盖保持整资源替换。复制内置时写入 `based-on`（内置 sourceHash），内置变化后 Agents 页提示「内置已更新」并给出对比与恢复内置；手写覆盖没有基线时显示「覆盖内置（基线未知）」。仍声明模型字段的覆盖判无效并回落下层，迁移只在用户触发时执行（预览 → 备份 → 写入设置并去字段 → 原子替换）；不引入字段继承、旧字段别名、启动写入或自动迁移器。

被委派时，Agent 写调查记录的范围由 frontmatter `investigation-writes`（记录种类列表，取值限 Kind Registry）决定：子会话的 `investigation_write` 只接受列出的种类，嵌套委派再与上层授权取交集；未声明即一种也不能写（fail-closed），种类不在闭集内则整份配置无效并点名该文件。根会话不受它约束。内置声明：investigator 写 claim、experiment，executor 写 world_state、evidence、experiment，verifier 写 challenge，reporter 写 report、visual_report，researcher 写 knowledge_proposal。

自定义 Profile 新建时工具权限为空；运行时按 `AGENT_TOOLS_EMPTY` 拒绝零工具配置。Settings 的配置状态必须同时检查模型路由与至少一项工具授权，零工具时提示用户到「工具权限」选择能力，不显示「可用」。

Settings 的 Agents「新建智能体」沿当前 User/Project 作用域创建；Project 草稿冻结创建时的项目 ID，自动保存到该项目的 `.gpu-agent/agents`，切换项目不会把待保存草稿改写到新项目。User 草稿写入用户资源根；作用域切换只过滤所显示的定义，不暗中改变已有草稿的写入归属。

## Project Instructions

解析顺序：`~/.gpu-agent/GPU.md` → 项目根 `GPU.md` → 根到活跃目标目录链上的每个 `GPU.md`。拒绝 traversal/symlink escape；有预算与 provenance；不静默截断；不自动导入 `AGENTS.md`/`CLAUDE.md`。指令是模型上下文，不扩展文件系统或权限权威。

## 资源中的 GPU 引用

Agent 的 `tools` 与交接 `requiredToolIds`、Skill 的 `allowed-tools`、Hook 的 `matcher.tools` 和策略中的工具键统一使用 `gpu`。`shell` 只匹配命令，已有的命令限制不会覆盖 `gpu`。需要同时限制两者时分别声明。共享操作手册用 `gpu-operations`，可在 Agent 的 `skills` 或交接 `requiredSkillIds` 引用。旧标识会在保存或加载时报告，用户文件原样保留。历史会话保留当时的调用名称。

## Skills

目录：`skills/<skill-id>/SKILL.md`（可选 `scripts` / `references` / `assets`）。解析结果按 builtin/user/project 根目录缓存；每次读取都先核对各 `SKILL.md` 与其目录的修改时间和大小，变了才重新解析和计算 hash，所以文件编辑的生效时机不变。

Settings 的交接预载与 Agent 技能能力选择共享 runtime overview 的只读 `skillSelection` 投影，候选复用主进程实际解析结果及目标可见性，包含 builtin/user/project 的生效覆盖关系。它不是执行权限或冻结目录；读取失败与空目录分别呈现。UI 保留已选但缺失或目标不可用的 ID 并提示，不静默丢弃；新增选择去重且保留顺序，持久化仍为原有 ID 数组。技能资源编辑列表只显示名称/ID及必要状态，完整 description 保留在原文件正文中。

Progressive Skill 面：

- 非空短索引由 `SkillCatalogBudget` 注入（约上下文估计 2% 或 8000 字符回退）；
- 强制 preload：`.agent.md` `skills`、composer `$skill`、session `/skills` 武装；
- 缺失 id fail-closed；空 profile `skills` = 无作者 preload，不是无发现；
- `skills` / `skill_read` 保持 `core`；禁止 lean/standard/`harness` 档位。

### 多 Skill 激活与工具面

Skill `allowed-tools` **只能收窄、永不扩展** effective profile tool set。结束回合与跟踪 Task 的工具（`turn_complete`、`subagent_report`、`task_*`）不被收窄；`subagent` 仍被收窄。

prepareTurn 冻结多个预载 skill 时：

```text
allowedTools = ∩(skill_i) ∩ runtimeAllowlist
```

- `skill_read` 只读取方法，不重新收窄本回合冻结工具集；
- Skill 的 `references/` 文本通过同一个 `skill_read(skill_id, reference, offset?, limit?)` 渐进读取，`reference` 相对当前有效 Skill 的 `SKILL.md`，不得相对工作区猜路径。沿用 profile 可见性和 builtin/user/project 覆盖解析，限制精确引用路径、禁止绝对路径/穿越/符号链接，复用文本大小、二进制及分页门禁，返回原文件完整字节 SHA-256、来源与截断状态。读取不执行脚本、不增加普通文件根、不授予 edit_file/read-before-edit 资格，也不刷新在途权限或 GPU 绑定；本次读取的引用 hash 是方法来源观察，不冒称已预载引用正文。
- 某个 skill 未声明或声明空列表：该 skill **不参与**收窄；
- 元工具豁免（如 `skills` / `skill_read` / `ask_user` / `tool_search`）由 `intersectSkillAllowedTools` 保留；
- 实现：`combineActiveSkillAllowlists`（`RuntimeToolPolicy.ts`），Orchestrator 执行路径调用。

单测：`RuntimeToolPolicy.test.ts`（含多 skill 交集）。

## Hooks

官方 builtin 目录：`resources/agent-runtime/hooks`。解析顺序与 ScopedResourceResolver 相同：`builtin < user < project`。`.hook.yml` 生命周期命令；结构化 `command`+`args`；禁止 `shell: true`。Hook trust fingerprint = parsed definition + 所有 resolved 脚本/参数文件 bytes + canonical realpath + scope/provenance + PATH 解析后的 executable identity；任一变化 → `needsRetrust`。builtin 默认信任且内容变化必须随仓库发布；user/project 必须显式 trust。旧仅-YAML-hash trust 在首次加载时失效并要求 retrust（不静默沿用）。运行时事件（12 canonical，单一 `HookEngine`）：`session.before-start` / `session.after-end`、`turn.before-start` / `turn.after-end`、`tool.before-call` / `tool.after-call` / `tool.on-error`、`context.before-compact` / `context.after-compact`、`agent.before-handoff` / `agent.after-handoff`、`permission.denied`。

## Memory 与 Knowledge

Memory：显式 search/read/write/delete；写入需用户意图或交互审批；删除需确认；禁止轮次自动抽取/consolidation/全索引注入。

Knowledge Center 是三列 UI（Spaces / List / Detail），消费 Query / Index / Compile / Candidate / Read / Topics / Write；独立 `knowledge` IPC，主要通道为 `knowledge:overview` / `query` / `card` / `read` / `compile` / `index:rebuild` / `candidates` / `candidateCreate` / `previewImport` / `import` / `image` / `write` / `promote` / `topics:*`。知识库只有 user `~/.gpu-agent/knowledge` 与 project `<项目>/.gpu-agent/knowledge`，会话不是知识库。拓扑为 **六 lane** markdown-first，正文以 Markdown 为唯一来源；canonical 读根对 `read_file` / `read_image` / `glob` / `grep` 免审批。查询可按 scope、时间和索引版本分页，指定不存在的空间 ID 时明确报错并返回可用 ID；主题及同义词可批量提议、预览和确认，提议本身不改写分类。持久写入须显式人类确认：`knowledge:import` 先由主进程原生对话框确认（取消返回 `{ cancelled: true }`），再把源 hash/mtime/size 复核后的内容写入所选空间 staging / Draft，不自动 Candidate。Candidate / Draft / review 落在 session durable store；写路径 realpath + 原子替换。不生成、不自动注入 prompt。Embedding capability / Semantic lane 已删除，**禁止恢复**。目标态见 `ARCHITECTURE.md` 裁决 C / G。

Agent 与 Knowledge Center 共用版本读取规则：`summary` 可不带 hash 首次读取；`section`、`range` 和 `full` 必须携带当前搜索或摘要返回的 `contentHash`，缺失或变化时明确要求刷新。`knowledge_read` 省略 mode 时仍是 `full`，所以同样需要 hash；返回的章节标题、层级、行号和总行数与该次读取的正文版本一致，供后续精确选择。

`knowledge_read` 在 Agent 主动读取卡片后，为声明图片保留知识根相对路径和角色，并仅在当前空间 realpath 与冻结 Knowledge 读根匹配、图片 realpath 未越界时返回可直接交给 `read_image` 的 `readImageArgs`。知识相对路径不按工程路径解释；缺失读范围、文件消失或链接越界分别显式返回 `readError`，不猜根、不回退。该参数不新增授权，也不代表像素已读；实际图像、类型及 hash 仍以正常 `read_image` 成功结果为准。卡片和图片不会因此自动注入初始 Prompt，持久内容/schema 不变。

## Provider Account

Provider 账号登录、Catalog 与凭据模型见 [`docs/architecture/provider-architecture.md`](../architecture/provider-architecture.md)。

## MCP

MCP 由 scoped `.mcp.json` 与 exact effective Agent profile 决定；pool 按 `projectRoot + descriptorHash` 隔离，以 ref-counted lease 保证 Project 切换不关闭在用连接，leased pool key 贯穿工具装配与执行。

## Context Usage

Composer 的 context usage 环与弹窗由 `RunContextUsageSummary` 驱动：占用率分母是 `promptBudgetTokens`（可执行 prompt 上限，不再扣模型输出上限），完整窗口写入 `contextWindowTokens`，输出上限写入 `maxOutputTokens`，压缩线写入 `compactionThresholdTokens`。窗口占用率与本 run In/Out 来自 provider 上报的真实 usage。切换 agent model 或 1M/Max tier 后、下一次发送前，renderer 用当前 `EffectiveModel` 的 `contextBudgetTokens` 对 `lastKnownUsage.occupiedTokens` 做纯派生预览（百分比带 `~`），不写 store、不发 IPC、不写用量账本；发送后由 prepared 与 `workflow:runUsageChanged` 的真实 usage 接管。

Cache 统计范围是当前 Agent Run：`cacheSavedTokens` 为累计 hit，命中率为 `hit / (hit + miss)`（分母为 0 时缺省）。归一化在 provider usage 出口完成：优先原生 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，否则 `hit = cacheRead`、`miss = max(input − hit, 0)`；无原生且无 cacheRead 时不产出 hit/miss，缺遥测时 UI 不伪造 0。分类 breakdown、用量账本与上下文报告共用一套分类：

| id | 内容 |
|---|---|
| `system_prompt` | 核心约定与 Agent Profile 段，逐段 |
| `instructions` | scoped 指令文件，逐来源文件 |
| `skills` | 预载技能全文；技能目录按条目逐行拆 |
| `runtime_context` | 运行时事实、工具能力、权限、执行限额与请求尾部说明 |
| `tools` | 本次请求生效的内置工具定义 |
| `mcp_tools` | 生效的 MCP 工具定义，按服务器分组 |
| `subagents` | `subagent` 工具定义；可委派的 Agent 名只作说明，不虚构逐目标的 token |
| `conversation` | 压缩摘要，之后逐轮的用户消息、回答、思考、工具调用与结果、图片 |
| `deferred_tools` | 未激活的 MCP 工具，只计 schema 估算量，不缩放、不占 free |
| `free` | prompt 上限减去已用 |

各项按实际请求窗口（请求快照里的 segments、tools 与 messages）由 `composeContext`（`src/main/agent-runtime/context/contextComposition.ts`）计量：有 tokenizer 时用它，否则 chars/4。图片按像素估算（`src/main/runtime/imageTokens.ts`）：每 32×32 像素块计 1 token，单张封顶 1536，读不出尺寸的按封顶计；provider 按分辨率或固定档位计费，与压缩后的字节数无关。请求快照脱敏图片时保留宽高，供回读时计量。Provider 报告了输入 tokens 时，占窗口的叶子按 `实报 / 估算和` 等比缩放，舍入余数给最大叶子，总和与实报严格相等。发送前估算、账本与上下文报告走同一函数，三者同源。会话部分逐条消息计量：每条消息的计量结果按模型与该消息在快照里的 part hash 缓存（`src/main/agent-runtime/context/contextCompositionPieces.ts`），每次组装重新放置节点，节点 id 与逐条现算时相同；同一条历史消息在一轮的多次请求里只计一次。快照的存储格式见 `docs/architecture/gpu-runtime.md` 的「请求快照存储」。

`workflow:getRunUsage` 使用唯一对象参数 `{ sessionId, runId? }` 并校验 run/session ownership；`workflow:runUsageChanged` 是 `SessionScopedPayload<RunContextUsageSummary>`。active 与 background session 经同一 projection reducer，迟到事件按 session + turn/run identity 丢弃；terminal 不清空 `lastKnownUsage`。

每次 provider 调用向根会话的 `<sessionDir>/usage-ledger.jsonl` 追加一行（`src/main/agent-runtime/context/usageLedger.ts`）：类别（本轮、子代理、压缩）、Agent、provider/model、In/Out 与缓存、费用、按 `inputTokens` 缩放好的分类 breakdown 与 prompt 上限、这次调用请求的工具、指向这次请求快照的 `request`（turn 与 requestId，压缩为 null），压缩另记压缩前后的 tokens。子代理与它的嵌套子代理记在派出它的根回合下（`usageLineage` 在子代理运行期间登记归属），后台子代理不属于任何回合；ephemeral 根不写账本。本 run 的 In/Out 与环只累计会话自身回合的调用。每行按严格 schema 读回、不带格式版本，坏行让读取以 `STORAGE_CORRUPT` 点名该文件失败并保留原件，不迁移。重启后的「上次实测」按 run 折叠会话自身回合的行，与在线累计同一算法。

`workflow:getUsageReport({ sessionId })` 把账本折叠成逐轮报告：每轮的调用（各带 `request`）、峰值占用、最后一次自身请求的分类与 prompt 上限，后台任务另列，按 Agent 汇总与总计；会话不存在时返回 null。`workflow:getContextComposition({ sessionId, request? })` 读一份请求快照的 manifest 与它的 completion，只读取构成缓存未命中的 part，即时组装成逐项构成，不另外落盘；不给 `request` 时取根会话最近一次自身请求，子 scope 必须属于该根会话。叶子只带不超过 600 字符的预览，图片只带格式、宽高与字节数；`workflow:getContextNodeText` 按 64K 字符一页读某一项的全文。`runtime_context` 向会话自身的回合返回 `usage`（最新请求的分类、占用比例与本 run 合计），子代理与 ephemeral 为 null，聊天界面经 tool output 指针绑定它。

## Reasoning

Reasoning 使用 `raw | summary | opaque | none | unknown`。语义来自 Provider/Model contract，不从 OpenAI/Anthropic compatibility protocol 推断；有文档证据的 App-managed 路由解析为 `raw`，真正未核实的第三方路由才是 `unknown`。Work Process 展示规则见 [`docs/ui/workbench-and-transcript.md`](../ui/workbench-and-transcript.md)。

## 任务匹配与交接预载

General 默认只预载 execution-orchestrator；renderdoc-investigation 按真实调查目标匹配，简单问答不路由。显式 Skill、profile 默认 Skill 和 execute 合同的 requiredSkillIds 合并去重；prepareTurn 校验可用性与工具权限交集，冻结来源，来源变化要求重新准备。skill_read 仍只读方法，不重算在途权限。

Agent `max-turns` 属于 profile 资源，按 builtin < user < project 整资源替换解析，再与 policy 取较小者冻结进 prepareTurn。未声明 `max-turns` 时不设固定上限。Skill 用计划中的顺序与估算组织调查。执行者沿当前分支找回用户明确给出的限制，对照工具回执遵守。工具权限由实际工具、模式和策略决定，既有资源预算由宿主执行。

Mission 必须先经 `plan_artifact` 计划门：用户点声明的 continue handoff 才冻结 Plan 并放行同 hash / 同 target 的 execute。RenderDoc Mission 的 execute 合同只绑定编排方法：共享执行方法、分工 `investigation-roles` 和对应领域方法。内部 Agent 预载的方法与 GPU 操作手册不进 General（`scripts/builtin-profile-contracts.mjs` 断言），由分工表指到对应 Agent：Executor 自带 `gpu-operations`，专业手册随委派经 `requiredSkillIds` 交给它，Debugger 使用 `debugger-gpu-tools`，Analyzer 使用 `analyzer-gpu-tools`，Optimizer 使用 `optimizer-gpu-tools`。General 可发现四本手册；每条 Mission 可按需只读共享手册和对应的专业手册及引用，提前核对参数、输出及调用成本，其它专业手册保持不可见。知识可见性沿用 builtin/user/project 覆盖与来源解析，不自动预载、不授予执行或工作区编辑权限。Mission 的 plan-only、General 的 requiredSkillIds 真正预载与冻结工具交集不变；手册成员表是知识覆盖，不是权限表。未知操作、身份覆盖、路径越界或未满足前置条件仍在主进程执行前拒绝。

专业参数参考由 `scripts/generate-gpu-tool-guides.mjs` 生成并记录 catalog fingerprint。默认生成与 `pnpm run check:gpu-tool-guides` 使用本库 `scripts/fidelity/gpu-tool-guide-catalog.json` 源快照，独立检出不依赖相邻仓库。更新时显式执行 `node scripts/generate-gpu-tool-guides.mjs --catalog <GPU Tool>/spec/tool_catalog.json`，同次刷新参考与源快照；`--check --catalog <path>` 只读核对指定来源。快照仅供开发生成校验，不随应用分发，不作为运行时 catalog；产品执行仍读取 prepareTurn 冻结的同一配置 CLI。

Plan、声明交接、显式预算与领域完成校验见 [runtime-kernel.md](../contracts/runtime-kernel.md#通用-harness-与声明续跑)。

## 内置方法文本的撰写规则

`resources/agent-runtime/agents/`、`resources/agent-runtime/skills/`、`resources/agent-runtime/prompts/` 下的 Profile、Skill 和 prompt 决定产品里的 Agent 怎样调查。它们是产品数据，由 PromptPlan 在运行时注入模型：不是本库源代码，也不是写给编码 Agent 的指令。根目录 `AGENTS.md` 只约束修改本库的编码 Agent，产品运行时不读取它（见上文 Project Instructions）。部分文本被测试钉住，修改它们是在修改一个受测的产品制品，按下面的规则做：

- **验证等级随主张表达**。首句用设计书 7.3 的等级回答用户的问题。直接操作和观察用 Observed，结构重建、差分、回放因果用各自的验证等级。影响下一步决定的边界放在结论之后；推断与未决项分别用 Inferred、Unresolved。
- **写正向主线，不堆禁令**。说明下一步怎样判断和行动。权限、身份、消费、来源和 schema 已由代码强制的约束，不在方法文本里复述。
- **一条标准一个出处**。同一条判据只在一个 Skill 里定义，其他 Skill 用 `$skill-id` 引用，不各写一份；生成方和审查方依据同一份定义。
- **工具用法写在工具上**。只有拥有某个工具的 Agent 才应读到它的用法：绑定某个工具的说明写进该工具的 description，或 PromptPlan 的 Effective Tools 段（例如 Tasks 能力）。`prompts/` 下的 core prompt 每个 Profile 都会读到，只写与工具无关的通用规则。core prompt、Profile 正文与预载方法只点名该 Agent 冻结工具集里实际有的工具，由 `src/main/testing/investigationSystemContract.test.ts` 逐个 Profile 核对。
- **按 Agent 的提示预算**。长度约束的对象是每个 Agent 组装出的系统提示，不是单个文件：`scripts/fidelity/instruction-budgets.json` 给每个规划、执行和内部 Agent 一个字节上限，`src/main/testing/InstructionCost.offline.test.ts` 组装各 Agent 的 PromptPlan 并断言不超限，同时打印相对基线（默认 HEAD，`GPU_AGENT_OFFLINE_COST_BASE` 可指定）的前后字节。上限内自由增删：新增的句子对应一次真实失败或某个 Mission 的缺口；删除按它是否还改变模型行为判断，不要求等量抵消；句子写完整，不为省字节压成短语。只有某个 Agent 有意承担更多职责时才手工上调它的上限，并在提交说明里写明原因。
- **继续配一个能核对的交付标准**。停止或继续的条件写成可核对的状态，调查一律引用 `renderdoc-execution` 的「交付标准」一节（收尾复核读同一节），不用相称、最小、有价值这类程度词。
- **Handoff prompt 是用户声明**。它作为用户消息出现在对话里，只用一句话说明执行哪份计划；执行方法由 `requiredSkillIds` 预载，不在 prompt 里复述。基础 `prompt` 用英文且不含中文，中文版写在 `promptTranslations.zh-CN`，专业名词保留英文。
- **不写案例**。方法文本、代码和知识里不出现具体案例的对象、事件、资源编号或原因。
- **改完核对**。运行 `src/main/testing/investigationSystemContract.test.ts`、`pnpm run check:investigation-system` 和上面的预算测试；被测试钉住的字符串需要改动时，同步更新测试。
