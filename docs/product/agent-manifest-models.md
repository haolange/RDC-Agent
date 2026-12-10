# Agent Manifest 与模型选择

RDC-Agent 以 `.agent.md` 作为 agent 行为配置的唯一产品入口。Settings UI 读取和写入同一组文件，因此用户可以通过 GUI 或 Markdown 配置 agent。每个 Agent 用哪个模型和推理档位不在 `.agent.md` 里，而在 Settings → Agents（见「模型选择」）。

## Manifest 位置

Agent manifests 按 scope 解析，优先级 `builtin < user < project`，整资源替换：

- builtin：`resources/agent-runtime/agents/*.agent.md`
- user：`~/.rdc-agent/agents/*.agent.md`
- project：`<project-root>/.rdc-agent/agents/*.agent.md`

四个用户入口（`general` / `debugger` / `analyzer` / `optimizer`）+ 八个内部 builtin（`user-invocable: false`）：investigator、executor、researcher、reporter、verifier、structure-analyst、shader-analyst、pixel-analyst；user/project 可覆盖任一 builtin id 或新增合法自定义 id。旧的 custom-manifest fallback 已禁止；合法的自定义 id 按上述优先级解析（见 ARCHITECTURE 裁决 A）。保留 id 包括 ask/plan/edit、历史 S0 specialist id 与已退役的内部 id（generator、knowledge-scout、report-writer、pass-analyst、pipeline-analyst、resource-analyst）（见 `src/main/settings/settings-core/reservedAgentIds.ts`），禁止使用：剔出 effective snapshot 并诊断 `AGENT_ID_RESERVED_HISTORICAL`。运行时不写 user seed。设置中编辑内置 Agent 时采用 copy-on-write，向 User scope 保存整份声明；编辑 Project 覆写写回 Project scope。删除覆写后恢复下层声明。

Agent ID 来自文件名 stem，不再从 frontmatter 读取 `id`。

## Manifest 字段

每个 manifest 使用 YAML frontmatter 加 Markdown instructions；完整示例见 `resources/agent-runtime/agents/debugger.agent.md`。

支持的 frontmatter 字段：

- `name`
- `description`
- `argument-hint`（Composer 占位文字：中文为「向 {名称} 说明{提示}」，英文为「{名称}: {提示}」，因此提示写成名词短语）
- `description-translations` / `argument-hint-translations`（可选；仅支持 `zh-CN` / `en`，每项为非空、至多 1000 字符，至少一项，未知语言键拒绝。只在随应用分发的内置 manifest 里生效：界面按当前语言显示对应译文，缺少时显示原字段；Settings 写入用户或项目副本时从不写这两个字段，副本始终显示自己的文字。名称 `name` 不翻译）
- `target`
- `based-on`（复制内置时由 Settings 写入的内置 sourceHash，64 位十六进制；用于「内置已更新」提示，手写覆盖可省略）
- `icon`（图标预设）
- `accent`（`#RRGGBB`；驱动 Composer 边框流光、边缘泛光与 Effort 滑条色；Settings → Agents 可编辑）
- `enabled`
- `user-invocable`（Composer 的 Agent 菜单是否列出它）
- `disable-model-invocation`（为 `true` 时不能被其他 Agent 委派或调用：回合冻结的 `profileDelegates` 只保留已启用且未设此项的声明 delegates，只有人在 Composer 里选择时才运行）
- `tools`
- `agents`
- `skills`（强制全文 preload；空列表表示不预载，不等于不可发现）
- `mcp-servers`
- `handoffs`

已移除字段（禁止恢复）：`harness` 与 lean/standard 厚度档位。Skill 发现只有 Progressive Skill Index。

已移到 Settings 的字段：`model`、`reasoning-level`、handoff 的 `model`。声明任一字段的文件判无效（`AGENT_MANIFEST_FIELD_MOVED`），按 `builtin < user < project` 回落下层并显示点名该文件的诊断；不提供迁移或转换，用户自行从文件中去掉这些字段，或在 Agents 页对该诊断【删除覆盖】。handoff 的模型没有替代字段，目标 Agent 用自己的设置。

`handoffs` support:

- `label`（基础名称；与 agent 共同构成声明交接身份）
- `labelTranslations`（可选；仅支持 `zh-CN` / `en`，每项为非空、至多 200 字符的名称；声明时至少含一项，未知语言键拒绝）
- `agent`
- `prompt`（交接时作为用户消息发出的基础文本）
- `promptTranslations`（可选；格式同 `labelTranslations`，每项至多 4000 字符。批准或交接时按当时的界面语言选定一条写入 execution offer，之后发送、逐字核对与中断恢复都比对这一条；缺少该语言时用 `prompt`）
- `send`
- `surface`（`turn-end` | `plan-gate` | `hidden`；省略等于 `turn-end`。`turn-end` 在回合结束后和计划门出现，`plan-gate` 只在计划门出现，`hidden` 不出现。Settings 省略默认值）
- `requiredSkillIds`（批准后由接收回合 prepareTurn 实际预载；不能授权工具）
- `requiredToolIds`（接收回合在自己的天花板和冻结工具集内预先激活这些 id）

Profile 还可声明通用字段 `access-ceiling`（`read-only` | `workspace-write` | `full`，省略为 `full`）和 `completion-contract`（`final-answer` | `investigation-report`，省略为 `final-answer`）。领域 mission 不写在 profile 上。需要调查报告合同时，预载的 Coordinator Skill frontmatter 声明 `investigation-mission: debugger | analyzer | optimizer`；没有任何预载 Skill 声明时 prepareTurn fail-closed。

自定义规划者不必占用保留 id。例如项目内 `gpu-planner.agent.md` 可以声明 `access-ceiling: read-only`、`completion-contract: investigation-report`，预载一份自有 Skill，并在该 Skill 写 `investigation-mission: debugger`。交接用 `surface: plan-gate` 指向执行 profile。保留 id 仍是 `ask` / `plan` / `edit`，不新增内置 `plan` profile。

译文与声明一同冻结进计划选项及建议行。UI 按当前语言显示译文，缺少该语言时使用基础 label；不按目标 Agent 改写名称。批准/交接仅提交 agent+label，译文不写入批准身份或 execution offer。改名后不迁移历史批准，不接受旧 label 别名；旧计划不再匹配时须修订或重规划并重新批准。

Composer 与 orchestrator 的切换列表来自 `enabled && userInvocable` 为真的 `.agent.md` 定义。

## 模型选择

模型只存用户设置 `~/.rdc-agent/config.json` 的 `agentModels`（必有段，未设置时为空绑定）：`default` 是默认模型与推理档位，`byAgent[agentId]` 可只设模型或只设档位，缺的字段逐项取默认。可选的 `review` 是自动审查使用的模型与档位，同样逐项回落到默认，在 Settings → Agents 的「自动审查模型」一行编辑；它随回合冻结，从不沿用被审回合的模型，见 [`../contracts/permissions.md`](../contracts/permissions.md)「自动审查」。可选的 `closingReview` 是获批调查收尾复核使用的模型与档位，在「收尾复核模型」一行编辑：它从不回落到默认模型；未设置时沿用本次执行的模型与档位，只设档位时用执行的模型按该档位重新规划，设了模型则用该模型（未设档位时取模型默认）。它同样随回合冻结，设了却无法规划时获批执行在准备阶段失败，不借用其它模型，见 [`../contracts/runtime-kernel.md`](../contracts/runtime-kernel.md)「收尾复核」。项目不能指定模型。子执行按目标 Agent 解析，不继承父会话。Settings 改动立即生效于下一次请求。

这是会话未显式选择时的初始模型；都未设置时 Composer 提示选择模型，不静默选择目录中的其它模型。Composer / 计划卡的模型和 Effort、Fast、Max 保存在会话 `modelOverride + turnControls`，首次建会话前使用 Composer 草稿，不写回 Agent 文件。进入计划审批不切换到交接目标的默认模型；批准前将继承的当前模型与参数落地到同一会话。

## Tool Tokens

Manifest 的工具名是 canonical token，以 `CANONICAL_TOOL_TOKEN_EXPANSIONS` 与 `REJECTED_TOOL_TOKENS` 为准（`src/shared/constants/agentToolTokens.ts`）。Session 身份经 `runtimeContext` token 展开为 `runtime_context` 工具；RDC 只读查询用 `rdc_probe`。

被拒绝的 token：`todo`、`search_codebase`、`bash`、`handoff`、`agent`、`agent_handoff` 以及旧的 RDC context token；分别改用 `task`、`glob`/`grep`、`shell`、声明交接按钮 / `subagent`、`runtimeContext`。禁止把 `agent` 静默映射到 `subagent`。

Tasks 能力由 route 与冻结工具集决定，不是独立 profile：只读 route 仅注入 `task_list` / `task_get`；可写 route 仅在冻结工具集确实包含 mutation 工具时才宣称可写（`task_create` / `task_update` / `task_stop`）。text-only route 不接收 tool schemas，Prompt 不得模仿或反复搜索不可用的 Tasks 工具。`askUser` token 仍是用户询问工具。`debugger` / `analyzer` / `optimizer` 是 Mission Planning Orchestrator；`general` 是 Execution Orchestrator。Mission 为 plan-only（见裁决 J）；General 在 policy 允许时可使用 `shell` / `write` / `edit` / `runtimeContext`。ask/plan/edit **不是**现行 agent 身份。

## Plan 输出与 RDC Shell Actions

`plan_artifact` 人机门、execution offer 与声明交接见 `ARCHITECTURE.md` 裁决 D 与 J；Open `.rdc`、预览与关闭等固定原生操作及其边界见 `ARCHITECTURE.md` 裁决 J 与 [`docs/contracts/runtime-kernel.md`](../contracts/runtime-kernel.md)。
