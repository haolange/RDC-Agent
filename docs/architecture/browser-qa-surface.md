# Browser App Surface（debug-only）

Browser 与桌面 Electron 共用同一套 renderer、`ElectronAPI` 产品接口、main runtime、状态目录与权限语义。允许差异仅限 transport 和 Electron 原生窗口容器：

| 路径 | Transport | 鉴权 |
| --- | --- | --- |
| Desktop | `preload` → `ipcRenderer` → `ipcMain` | 进程内信任边界 |
| Browser | `BrowserAppBridge` → localhost HTTP/SSE → IPC handler registry | One-time `/qa` bootstrap → HttpOnly `gpuBridgeToken-<port>` cookie（同源 `/app`）；explicit Bearer for programmatic clients |

唯一入口：launcher 记录一次性 `GET /qa?qaBootstrap=...`，消费一次后签发 bridge cookie，并重定向到**同一 bridge origin** 上的干净 `/app`。

同一 loopback 主机上的多个 QA 实例用各自监听端口命名 Cookie。浏览器可同时保留这些认证记录，Bridge 只校验其自身端口对应的 Cookie。

- In `browser-dev`, Vite is reverse-proxied through the bridge（含 HMR WebSocket）；浏览器不得直接打开 Vite 端口，也不再经跨端口 challenge / `gpuBridgeOrigin` query。
- 仅未打包构建在 `GPU_AGENT_BROWSER_QA=1` 时启动该 surface，打包产物无论环境变量如何都不启动；请求的 `Host` 必须是 bridge 自身（否则 421）；bootstrap 缺失、重复或无效返回 401。
- JSON body 上限 1 MiB，唯一例外是 `conversation:stageAttachments`（经 `x-gpu-invoke-channel` 与 payload.channel 一致校验后上限 96 MiB），用于 Browser QA 的 bytes 拖放/粘贴/隐藏 file input。

## 单轨接口

- `browser-dev` 只将文档入口 `/app` / `/app/` 映射到 Vite 根；`/app/App.tsx` 等真实模块路径保持原样。Vite 开发期 CSS HMR 经 `src/renderer/platform/devStyles.ts` 写入 constructable stylesheet，保留 `style-src 'self'` 与 `style-src-attr 'none'`，不放宽为 inline 样式。

- `src/shared/renderer-api/` 是唯一 `ElectronAPI` 工厂与 channel manifest；Desktop 和 Browser 各自只实现 transport，工厂都在 renderer 里调用（`src/renderer/platform/rendererApi.ts`）。处理器失败时 `/invoke` 返回 `{ success: false, error, appError }`（`INTERNAL_ERROR` 为 500，其余 422），客户端还原为与桌面相同的错误结果，由工厂抛成 `RendererIpcError`。
- manifest 中的全部 invoke channel 必须存在 main handler；启动时 `assertRendererIpcParity` fail-closed 校验。
- Browser bridge 仅接受 canonical manifest 中且已登记 capability 并已注册的 channel。未知、内部、未注册 channel 与不存在的明文 `settings:getProviderSecret` 返回 403。capability 映射是闭合 Record，禁止默认 `mutation` fallback。`conversation:answerPlanReview`、`conversation:answerToolApproval`、`conversation:answerUserInput` 是 `high-impact`：代答审批的 Browser QA 必须设置 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1`。
- `conversation:accessAttachment` 包含用户触发的宿主打开与定位，登记为 `mutation`。Browser QA 和 Electron 都按待发所有者或已发送会话解析原件。
- 事件流采用携带 cookie 的同源 `POST /events` fetch，保留 SSE 帧格式；不依赖原生 EventSource GET 的 Origin 行为。断流只重接同一事件流，不轮询应用状态；401/403 停止重连，最后订阅移除后 abort，迟到帧不得派发。
- Cookie 认证的 `/invoke`、`/events`、`/api/*` 必须带精确 Origin。`browser-dev` 同源反代 Vite 时不得把 cookie / authorization / `x-gpu-*` 转给上游。
- Secret 只可提交给主进程；renderer 只读取 `{ hasSecret, maskedPreview? }`，不得获得明文。
- Capture 当前图像读取 channel 在 Browser JSON transport 中严格解析 Node Buffer 的 `{ type: 'Buffer', data: byte[] }`，还原为 `Uint8Array`；非法字节拒绝。Desktop 仍使用原有字节返回类型，组件不感知 transport 差异。

## 产品能力矩阵

| 能力 | Desktop | Browser |
| --- | --- | --- |
| Workbench / Project / Session / Run | ✅ | ✅ |
| Conversation / Stop / Rewrite / Tool Approval | ✅ | ✅ |
| Work Process / Trace / Workflow / Context Usage | ✅ | ✅ |
| Settings / Language / Appearance / Models Override | ✅ | ✅ |
| Provider connect / secret status / secret submission | ✅ | ✅ |
| Agents / Skills / MCP / Hooks / Policy | ✅ | ✅ |
| Capture / Context / Device / Knowledge | ✅ | ✅ |
| Runtime Log / Command Execute | ✅ | ✅ |
| Memory approval / write / delete | ✅ | ✅ |
| Hook/MCP trust / revoke / test | ✅ | ✅ |
| Electron 原生窗口 chrome | ✅ | 浏览器标签页容器 |

上述 Browser 能力仍受 main-owned Zod、PermissionPolicy、approval token、MCP trust、`safeStorage`、session ownership 与 shell policy 约束；parity 不等于绕过权限。`command:execute`、`settings:patch`、`gpu-runtime:trustMcp`、`gpu-runtime:revokeMcp` 仅在 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 时开放，否则 fail-closed。

隔离 QA 若经用户授权复制加密 Provider 凭据，须连同同源 Electron `Local State` 一起复制，否则 `safeStorage` 无法解密；可用性以真实模型请求确认，结束后清除隔离副本，不触碰原件。

## 状态与实例

Browser QA / Browser-dev 在未显式指定 `GPU_AGENT_USER_DATA` 且未设置 `GPU_AGENT_USE_CANONICAL_USERDATA=1` 时默认使用经过校验的临时 `os.tmpdir()/gpu-agent/qa-*` userData，并在 `will-quit` 清理；显式路径或 canonical 开关才会共享真实数据。

- disposable 实例不启动本地 crash reporter，也不保留 minidump；显式 userData 的实例与桌面一样把 minidump 写到 `<appStateRoot>/crash`。
- 进入该 disposable 分支时，主进程在读取任何路径之前调用 `appPathService.isolateUserResourceRoot()`，把用户资源根指到同一目录下的 `.gpu-agent`，使 provider 配置与 `userData/secrets` 落在同一隔离边界，不读写真实 `~/.gpu-agent`。
- 只有显式 `GPU_AGENT_USER_DATA` 或 `GPU_AGENT_USE_CANONICAL_USERDATA=1` 才落真实 `~/.gpu-agent`。
- 两种载体不得同时占用同一目录；`instance.lock` 冲突应明确失败。
- 涉及真实本机数据的验收必须显式指定 userData。
- 设置文件损坏、不可读或不符合当前 schema 时，启动提示点名 `config.json` 和应用数据目录。启动期间读取本地数据文件失败也提示具体文件和数据目录。Desktop 显示原生错误框，headless 把同样的内容写到 stderr。二者都以非零状态退出。

`instance.lock` 回收不能只凭 PID 存活判断 owner：锁记录 owner 的进程身份（pid 与 birth，见 [`host-platform.md`](host-platform.md)），只有身份证明已退出（pid 不存在或 birth 不同，即 PID 被复用）才回收；身份不可读或未记录 birth 的活 pid 保持拒绝，也不向该进程发送终止信号。

应用正常退出时先停止接收请求、结束活跃回合，再停用 Browser QA 桥接。桥接停止监听后断开它拥有的事件流和开发态 WebSocket，已打开的浏览器页可以保留，应用仍能释放实例锁。

## 验证

- Ask 专项可用 `qa:ask` 经 Composer 发出双题请求。Working 展开后同时显示两题，Composer 完成选择和自由输入后核对两条回答都进入原卡。

- 外观对照须匹配主题预设、字号、语言、Composer Markdown 开关及当前 Agent；disposable 默认偏好不能代表正常用户配置。需要复现正常外观时，仅将 appearance 字段复制到自有隔离配置，记录来源与差异，不复制凭据或会话，也不改变产品默认值。普通输入与 Markdown 编辑/预览是同一 Composer 的现有设置，不是 Browser/Desktop 分叉；原生窗口缩放仍需单独验收。
- 契约：`createRendererApi.test.ts`、`bridgeSecurity.test.ts`、`BrowserAppBridgeServer.contract.test.ts`
- Smoke：`pnpm run smoke:agent-browser`
- 手动：运行 `start:agent-browser`，从最新日志复制完整的一次性 `/qa?qaBootstrap=...` URL，核对真实 Settings / Project / Session / usage、语言持久化与 parity；高风险 channel 分别在未设置与设置 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 时检查；仅在获授权的真实数据流程中显式使用 canonical userData。
- 对话走查：`node scripts/qa-ollama-stub.mjs [端口]` 在本机起一个确定性的 Ollama 协议桩（`/api/tags`、`/api/show`、`/api/chat` NDJSON），无需凭据或模型即可在 disposable 实例里连接内置「Ollama」供应商。
  - 默认回合是流式思考、一次 `glob` 调用与最终答复；用户消息含 `qa:loops`（多轮，含任务创建与更新）、`qa:long`（五轮并行工具调用加长答复，触发窗口化与滚动）或 `qa:plan`（Mission Agent 提交计划进入计划门）时走对应剧本。
  - 批准后的执行回合按真实契约以 `turn_complete` 声明 blocked（工作区没有 capture），运行时的跟进提示（以 `# ` 开头）和工具返回图像后补发的图像消息延续当前剧本而不是重开。
  - `qa:report`（默认模型选 `qa-vision:12b`，项目的 docs 目录下要有 `before.png` 与 `after.png`，差分渲染的项目步骤会写出这一对）用 `read_image` 读两张图，经真实 `investigation_write` 依次写 WorldState、Evidence、Claim、Experiment 与 ready Report，终答末段是报告链接，聊天里出结果卡；点卡上的「生成视觉报告」发出的固定消息由桩写一份绑定该报告的 ready 视觉报告。
  - 桩同时回答收尾复核（没有工具、规则以固定标记开头的请求）：每回合第一次 partial 申报退回并要求再查一次，其余申报接受。`qa:partial` 走"partial → 退回 → 再查 → 重新申报 → 接受 → 唯一终答"；`qa:partial-skip` 在退回后先写一版过早的答复，用来查看运行时把它送回、在工作过程里折叠成未发布答复卡的样子。
  - 它只是 QA 工具，不进打包产物，也不代表真实模型的质量。
- 运行态走查：桩启动后，用 `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1 TMPDIR=/dev/shm` 启动 disposable 实例，再运行 `node scripts/qa-walkthrough.mjs <日志> <截图目录> [--capture <file.rdc>]`。
  - 它经真实设置连接桩、经真实 Composer 依次发送 `qa:loops` / `qa:long` / `qa:markdown` / `qa:subagent` / `qa:plan` 剧本，按状态截图（首页、知识中心（经粘贴导入两张案例卡后再截列表与阅读）、模型服务、智能体、工具、钩子、常规、外观、Effort 与模型面板、运行中与完成的工作过程、任务、上下文用量、正文排版、子代理、计划门、阅读器、交接、浅色、英文、伪本地化、命令面板、720px），并断言滚轮能把消息列表向上滚动。
  - 每张非伪本地化截图都扫描默认画面的可见文字：出现 `session://`、12 位以上的十六进制哈希或 `HTTP 4xx/5xx` 即记为失败（用户与模型内容、展开的技术层、诊断与运行记录不扫描）。
  - 任何一步失败即非零退出。
  - 设 `QA_VIDEO_DIR` 时整段走查录成视频，截图日志带相对时间，便于剪出动效片段。
  - 截图目录放在仓库外，只留验收需要的一组。
- 结果评测：`scripts/evals/*.json` 是题集，每套绑定 GPU Tool 的一个或几个测试 capture（文件名加 SHA-256），题目与答案都来自真实回放。
  - `vkcube-lavapipe` 要求执行指定的回放查询、发布带原始证据引用的就绪报告，并逐题作答。
  - `multipass-*` 来自多 pass 样例的正常版与注入错误版：帧结构、NaN 来源、贴图接错、混合因子错误、过量 overdraw、多余的 pass。它们只看答案，不要求报告。`inputs` 给出 capture 在项目里使用的中性文件名，题面不泄露缺陷。
  - 每题的 `accept` 是判分正则，`examples` 给出应当接受和应当拒绝的回答。
  - `node scripts/eval-investigation.mjs --print-prompt [--tasks <文件>]` 给出题面，缺省为 `vkcube-lavapipe`。在应用里用任一模型完成后，`node scripts/eval-investigation.mjs <会话目录> [--tasks <文件>]` 从三方面判分，任一项不过即失败：
    - 答案：按会话最后的答复与 InvestigationReport 记录逐题判分。
    - 工具调用：题集的 `requiredToolCalls`（工具名加必须包含的参数）都要在 `session-context.jsonl` 里出现，且结果不是错误；`tool_script` 内部的调用同样计入。
    - 证据：报告结论回指的每条 observed 源 Claim 都引用了会话里实际记录的 Evidence（与 `S-EVIDENCE-01` 一致），每条 Evidence 的 artifactRef 都能解析到会话制品且 hash 一致。只有 `requiresReport` 的题集必须有报告。
  - `--faux` 对每套带录制回放（`faux.replay`）的题集，用脚本化 provider 驱动一个真实回合：agent loop、产品的 `gpu` 观察实例（原生结果来自录制回放，代替 GPU Tool CLI）、工具结果制品化与证据固定，需要时写 Evidence / Claim / Report，最后经终态追加写出会话，再用同一套判分。脚本化模型只从收到的工具结果推出答案。它是受控 fixture，不代替真实模型或真实回放的证据。
  - `--self-test` 检查判分器，以及每套题集：接受自己的正确示例，拒绝错误示例，引用的操作名都在 GPU Tool 的操作集合里。CI `build` 运行 `--self-test` 与 `--faux`。
  - `node scripts/eval-live.mjs` 用真实模型回答全部 `multipass-*` 题集：启动一次性实例，按 `--gpu-tool` 绑定安装，逐套新建项目与 General 会话、打开 capture、发送题面、判分，把会话目录和 `results.json`（得分、请求数、输入与输出 token、工具与脚本内调用数、耗时）写到 `--out`。
    - API Key 只从 `--api-key-env` 指定的环境变量读取，保存在一次性实例的加密存储里，结束时随实例删除。Linux 需要可用的系统密钥环，没有显示器时放在 `xvfb-run` 下运行。
    - `--max-input-tokens` 是必填上限：用完后不再开始下一套。剩余额度放不下接下来的两个请求时，取消正在进行的回合，因为已经发出的请求收不回来。
    - 权限保持默认。脚本只批准作用于回放的 `gpu` 调用；启动程序、访问受保护路径和覆盖文件的 `gpu` 调用以及其他工具的审批一律拒绝，因为没有人在场。`--without tool_script` 从 General 去掉一个工具，用来对比两次运行。样本很小，只报告测得的数字。
- 裁决回放：`node scripts/replay-verdicts.mjs <会话目录> [--user-data <目录>] [--project-root <目录>] [--gpu-catalog <tool_catalog.json>] [--all-turns] [--json <文件>]` 不调模型，把会话里出错的工具调用交给当前代码重新判一遍，报告哪些结论变了。
  - 输入是会话目录的 `session-context.jsonl`，它保存了完整参数、结果文本与 `details`。每个回合按自己的 `agentId` 重新编译工具集、Skill 交集、Policy 和权限设置：来源是当前的内置 manifest、`--user-data` 指向的应用数据（缺省为一个空目录，即只有内置设置），以及 `--project-root`（缺省按会话的 `projectId` 在该应用数据里查）。默认只看最后一个回合。
  - 能重判的：工具是否存在、是否在冻结工具集内、Skill 收窄、Policy 拒绝、参数 schema、权限策略的静态判定，以及给出 `--gpu-catalog`（GPU Tool 的 `spec/tool_catalog.json`）时的 GPU 操作名与参数。
  - 不能重判、只单列计数的：GPU 租约与签名回执、调用预算与回合内存里的准入拒绝记忆、收尾与 Mission 完成检查（依赖获批计划、Task 存储与审查读取）、收尾复核（要调模型）、委派准入。工具执行本身的失败不是裁决，也单列。
  - 记录的错误码只取结果的 `details.code`；没有码的旧记录按无码列出，不猜原因。
  - 每个调用输出一行：调用 id、工具名、记录的错误码、重判结论、是否变化，末尾汇总。不输出参数和结果文本，真实会话可以在本机直接跑。
  - 不给会话目录时跑内置夹具会话；同一个测试文件 `src/main/testing/verdictReplay.test.ts` 随 `pnpm test` 运行。
- 缓存归因：`node scripts/request-cache-profile.mjs <llm-calls 目录>... [--session <会话目录>]... [--json <文件>]` 读本机记录的请求快照（嵌套调用不在请求里，给出 `--session` 时从会话日志单独统计），按执行范围和请求链（主链、子执行、压缩、两种审核）报告缓存读取、每次请求与上一次第一处不同的位置、组成字节与工具返回占比。
  - 每行标出它是否紧跟一次压缩（`afterCompaction`）；汇总给出工具列表变化后与压缩后那一次请求未命中缓存的输入量，以及各请求链的请求总耗时（压缩链即压缩耗时）。
  - 「前缀稳定但未命中」按与上一次同链请求的开始间隔分成 5 分钟以上与以下：前者是缓存过期，后者是别的原因。
  - 按执行范围统计工具名与参数完全相同的重复调用（按调用 id 去重，压缩前的调用也算），以及按工具与错误码统计的失败，各列前几名；只输出名字、错误码与计数。
  - 只输出大小、哈希、段名与工具名，不含提示、消息或工具结果文本。`pnpm run check:request-cache-profile` 用合成快照测试它。
- 会话统计：`node scripts/session-profile.mjs <会话目录> [<llm-calls 目录>] [--json <文件>]` 回答一次调查怎样分工：各回合的 Agent、状态、申报处置与收尾复核结果；每次委派的目标 profile、胶囊各字段是否填写与字数、`negativePaths` 的适用与重查条件填写数、返回体字节；知识与网页工具调用次数；调查记录按种类的条数与 WorldState 的 kind、validity 分布；按错误码的失败数；工具内部发起的嵌套调用（`tool_script` 的 `nestedExchanges`）单列计数，不计入模型调用，其失败记在 `root-nested` 范围；审批卡（`conversation.jsonl` 工作轨迹里的 `approval`）按状态计数并按机制分组：自动审查升级给人、自动审查（规则或模型）、网络主机、人工卡；被拒调用按 `details.code` 分组到机制（策略与 skill 收窄、访问上限、宿主规则及其失败检查项、自动审查、用户、预算、capture 与编排者），并按 `toolCallId` 与卡片对上；没有码的失败单列为 `UNCODED`；各 Agent 对同一 URI 的读取次数（`investigation_read` 与 `artifact_read`，列出重复读取最多的几项）；压缩对照表（每次压缩一行：卡片的前后两个数、压缩前后各一次主链请求的实报 token、卡片「压缩后」与后一次实报输入的偏差；没有 llm-calls 目录时只有卡片数）；给出 llm-calls 目录时另报压缩次数与主链输入峰值。
  - 只输出 ID、名字、错误码、计数与字节数，不含参数、消息或结果文本，真实会话可以在本机直接跑。`pnpm run check:session-profile` 用合成会话测试它。
- 可读性：`GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 启动一个 disposable 实例（切换外观需要写设置），把日志路径交给 `node scripts/qa-readability.mjs <日志> [截图目录]`。
  - 它用这次的一次性 URL 进入，在 Settings › Appearance 切换深色/浅色并断言主题确实生效（未开放写设置时直接失败，不把深色结果记成浅色），对首页、设置与 720px 窄屏逐一检查可见文字小于 12px、文字对比度低于 WCAG AA（正文 4.5:1、大字 3:1）与水平溢出，有问题即非零退出。
  - 两个脚本共用 `scripts/qa-browser-shared.mjs`。
  - Playwright 来自 QA 环境；CI 只执行静态的一半（`check:design-tokens` 的排版角色规则）。
  - 打印日志时遮去 `qaBootstrap` 令牌。

## 原生交互性能观察

真实 `/app?qaPerformance=1` 安装 `InteractionPerformanceProbe`；普通入口不安装监听器或观察器。默认统计 Composer 模型入口、模型选择按钮及 Fast/Max/Effort 控件；增加 `qaPerformanceScope=transcript` 时统计真实消息列表内按钮与 summary；`qaPerformanceScope=devices` 统计正式 Remote 入口及菜单内按钮。`qaPerformanceWindowMs` 可指定 1–300000 ms 固定观察区间，用于没有点击的流式期间收集页面 Long Task。到期和 pagehide 会 drain 并释放观察器、监听器与计时器。

根元素 `data-gpu-qa-performance` 提供范围、实际区间、原生支持标志、观察条目数和汇总。

- `pointerToPaintP95Ms` 是基于原生 Event Timing、对未观察点击按 16 ms 补值的估算；必须同时记录 `eventTimingObservedCount` 与 `interactionCount`，不能将缺失 target 或尚未送达的条目视作已测得低延迟。
- Long Task 属于页面整体，按与区间相交计入完整任务时长，不能宣称全由 Transcript 引起。
- 前后比较须使用相同探针、内容、视口、外观、观察区间和动作；工具调用耗时与 RAF 不作为替代指标。

## Capture Replay QA

capture:getReplayState/getReplaySelection/readLivePreview 为只读面；applyReplayEvent/refreshFrame 为 mutation，复用共享 channel capability 表。人工与 Agent 共用同一实际 EID 回放轨道；不提供独立足迹浏览、播放或清空 IPC。状态事件为 capture:replayChanged，包含完整 scope/generation/revision，不含像素。QA 应覆盖跨 session 迟到结果、运行锁、非空回放与 GPU 归零原空态。真实 Android 显示验收必须来自设备屏幕与原生回执，不以 Browser 图片或 local export 代替。


## 右栏紧凑浏览验收

investigation:list 是只读能力，与Desktop共享factory/manifest/handler、active project/session校验和50项游标分页。验收必须覆盖摘要五项限制、超过50项的完整浏览、嵌套预览、ID复制、顶层Escape及焦点恢复、切session迟到隔离。QA项目/userData以外部临时脚本按当前存储格式或正式Bridge注入，不新增renderer demo、产品内固定数据或特殊授权路径；无模型/GPU调用的视觉fixture单独标识。


`llm:cancelProviderAccountLogin` 属 mutation，仅释放待登录的自有监听器，不撤销既有账号。Grok 浏览器回调是 main 独立 loopback listener，不借用 QA bridge，也不将令牌返回 renderer。带真实凭据的隔离 QA 使用同源加密凭据与 Local State 的自有副本；原始文件不修改，验收后清理副本。API/订阅目录、少量推理和 Browser UI 的证据分开记录。
