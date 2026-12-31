# 会话数据集整理

`scripts/datasets/` 把本机已经记录的会话整理成三种数据集：供人工审查的知识候选、可按客观答案评分的评测题、对话训练样本。它只读会话目录，只写调用者给出的输出目录，不上传任何内容。

## 从结论追到证据

会话记录本身就能从最终结论追到产生它的调用，整理脚本不另建索引或第二份存储：

| 环节 | 记录位置 |
| --- | --- |
| Claim → Evidence → 会话 artifact | `session-artifacts/investigation/`，artifact 引用带内容哈希 |
| artifact → 调用 | 大结果的 artifact 写有 `source.toolCallId`，GPU 回执正文写有 `toolCallId` |
| 调用 → 参数与结果 | `session-context.jsonl`：模型自己的调用，以及 `tool_script` 结果消息上的 `nestedExchanges` |
| GPU 调用 → 条件 | 结果 `details` 的 `gpuProvenance`（capture 的 sha256 与文件名、回放后端与设备、GPU Tool 目录指纹）、签名回执、结果里的 `trace_id`、WorldState 的 `replay` |
| 环境 | 回合记录的 `appVersion`、Agent（mission）、`executionIdentity` 与 `usage-ledger.jsonl` 的 provider 和模型 |

`gpuProvenance` 与 `appVersion` 只进结果 `details` 和回合记录，不进模型读到的文本。没有记录这两项的会话照常读取，对应字段为空。委派子执行的调用只有落成 artifact 的结果和回执可查（`origin: "delegated"`）。回执的 HMAC 密钥只在应用内，脚本只核对内容哈希，输出标明 `signature: "not-verified-offline"`。

```bash
node scripts/datasets/cli.mjs trace --session <会话 id 或目录>
```

`trace` 的输出是未脱敏的本机内容。

## 授权

默认任何会话都不导出。授权是用户逐个会话的显式操作，写在该会话目录的 `dataset-authorization.json`；按权限规则它属于应用自有的 `state/**`，不是工具的写入目标；shell 命令能否运行 `authorize` 仍由权限审批决定，批准这样的命令等于授权。三种用途分别授予，撤销后以后的导出不再包含该会话；已经写出的数据集需要用 `--force` 重新导出或自行删除。

```bash
node scripts/datasets/cli.mjs authorize --session <id> --use knowledge,benchmark,training --problem-class blending
node scripts/datasets/cli.mjs revoke --session <id> --use training
node scripts/datasets/cli.mjs list
```

默认读取应用自己的会话目录（`GPU_AGENT_USER_DATA` 生效），每个命令都可以用 `--sessions <dir>` 指定别的目录。

## 流程

授权 → 读取与选择 → 脱敏 → 去重 → 打标签 → 导出。未授权的会话除授权标记外不读取任何内容。任一记录不能按应用自己的 schema 解析时，整个会话以 `unparsable-record` 拒绝。

```bash
node scripts/datasets/cli.mjs export --use knowledge --out <dir>
node scripts/datasets/cli.mjs export --use benchmark --out <dir> --ground-truth scripts/evals/vkcube-lavapipe.json
node scripts/datasets/cli.mjs export --use training --out <dir> --llm-calls <llm-calls 目录> --exclude-provider <providerId>
```

模型供应商的条款可能禁止用其输出训练模型：每个样本记录 provider 与模型，`--exclude-provider` 把用过该供应商（含子执行与压缩请求）的会话排除。

### 结果怎样算已验证

`knowledge` 与 `training` 只收已验证的会话，满足任一条件：

- 一个 `recorded` 或 `rolled_back` 的实验结果被接受，五个执行证据引用都在且哈希一致；
- 有就绪的 InvestigationReport，用 `investigation_write` 写出它当前版本的那个回合里，最后一次 `turn_complete` 是被宿主完成门接受的 `completed`，报告引用的 Evidence 都能追到调用（其他回合的处置不算；找不到写出回合的报告，例如由委派子执行写出的，不按此条算 `verified`）；
- 会话提出的知识候选后来经人工写入知识空间，状态为 `verified` 或 `promoted`（用 `--knowledge <空间目录>` 给出）。

其余记为 `failed`（最后回合出错或停止，或处置不是 `completed`）或 `unverified`。

### 脱敏

凭据用应用的 `secretRedaction`，它还认 JSON 及 JSON 字符串里带引号的键值、npm／Hugging Face／GitLab token、大写的 `*_TOKEN` 变量、AWS secret access key、连接串的 `Pwd=` 和 `curl -u 用户:密码`。绝对路径（含 `//server/share` 和紧贴 `-I`／`-L` 一类编译参数的路径）、路径里的用户名、本机用户名与主机名、URL、邮箱、IP、设备序列号和会话 id 换成占位符，同一样本内同一个值得到同一个占位符。设备序列号从同名字段、字符串里的 JSON 字段与 `ANDROID_SERIAL=` 一类赋值、`adb -s` 和 `adb devices` 输出里认出。provider id 与模型 id 分开随样本脱敏（本地模型 id 常是 `.gguf` 路径）。含图片、二进制或长编码串的样本以 `binary-content` 拒绝；替换后仍匹配凭据、设备序列号或绝对路径规则的样本以 `redaction-unproven` 拒绝。脱敏按形状识别：正文里单独出现的人名、项目名、公司名，以及不带常见后缀的主机名识别不出来，对外提供前仍需人工抽查。

### 去重

比较任务（首条用户消息）、依次使用的工具与 GPU 操作、最终结论（没有时用最终回答）。折叠大小写与空白后相同为精确重复；词 3-gram 的 Jaccard 相似度不低于 0.9 为近似重复；保留最早的一个。`benchmark` 按任务、capture 与期望答案去重。

## 导出形状

每次导出写到 `<out>/<use>/`，已有同名文件时拒绝，`--force` 会先删除上一份 manifest 列出的文件。

| 用途 | 文件 | 内容 |
| --- | --- | --- |
| `knowledge` | `candidates.yaml` | 知识中心可导入的知识包；每张卡都是 `draft`，导入后仍走人工审查与晋升 |
| `benchmark` | `dataset-<id>.json`（每题一个） | `scripts/eval-investigation.mjs` 的用例形状（`capture` 含文件名与 sha256、`prompt`、`tasks`、`requiredToolCalls`、`groundTruth`），另有 `allowedTools`、`truthSource`、`sessionOutcome`、`labels` |
| `training` | `conversations.jsonl`（每行一个样本） | `id`、`providers`、`labels`、`tools`（工具定义）、`messages`（模型实际看到的用户、助手、工具消息；没有 system prompt、推理内容和嵌套调用） |

评测题的客观答案只有两个来源：`--ground-truth` 给出的用例文件（capture sha256 与任务原文都一致时采用，失败的尝试也可以进入），或已验证会话里唯一一个由回放反事实确认的出错事件。两者都没有时拒绝，不从回答里猜答案。

会话记录不含工具定义，`training` 从 `--llm-calls` 的请求快照读取；缺少任何一个被调用工具的定义时以 `no-tool-definitions` 拒绝。

`manifest.json` 写明用途、各阶段计数、按原因的拒绝计数、每个样本的会话 id 哈希与授权、GPU Tool 目录指纹、应用版本，以及每个输出文件的 sha256。

标签包括 mission、图形 API、GPU 厂商与架构（没有记录时为 `unknown`）、问题类别（授权时给出，否则 `unlabeled`）、结果、证据确定性、token 与请求数、模型调用与嵌套调用数、是否用过 `tool_script`。

`pnpm run check:datasets` 用合成会话测试整条流程。
