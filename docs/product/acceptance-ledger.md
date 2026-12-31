# Acceptance Ledger

## 2026-12-31：工具脚本与项目索引在真实回放上的界面走查

- 提交：`014c31b79`。
- 证据：本地：`pnpm run start:agent-browser`，截图未入库。
- Linux 容器，GPU Tool 2.0 候选包，lavapipe 回放 `multipass_good.rdc`。应用内置 Ollama 供应商接本地脚本化模型，未请求真实模型。
- General 依次查项目索引、运行一段含 7 次嵌套调用的 `tool_script`、追溯 HDR 纹理来源。嵌套的 `gpu` 调用逐个弹出审批，批准后继续；界面核对了等待审批、完成与失败三态。
- 三个 shader 都对应到正确源码：`composite.frag` 为 `exact`；`gbuffer.frag`、`lighting.comp` 的内嵌源码经过预处理，与文件不同，为 `derived`。
- 脚本化模型没有回应收尾复核的追问，回合按规则停在未完成状态，答复未发布。
- 未覆盖：`capture_compare` 的界面、Windows 路径、真实 Unreal 工程、安装包。

## 2026-12-31：启用工具脚本前后的真实模型对照

- 提交：`dff30a46`（GPU Tool `48a1017`）。
- 证据：本地：`node scripts/eval-live.mjs`，原始会话未入库。
- Linux 容器，lavapipe 回放，`gemini-3.8-flash`，low 推理。单样本，不能外推为普遍收益。
- 整帧结构题（6 问），各在 90 万输入 Token 的上限处停止。启用时 22 轮、900,090 输入（808,177 命中缓存）、10,204 输出、21 次直接调用加 141 次脚本调用、293 秒，最后一轮写出全部 6 个答案，事后按题集标准答案比对都对，但回合同时被取消，计分器记为 0。停用时 22 轮、923,316 输入（823,365 命中缓存）、579 输出、22 次直接调用、95 秒，仍在逐个 draw 读状态，没有答案。
- NaN 定位题（5 问），启用脚本，两次都在上限处停止且没有作答：17 轮 539,865 输入、45 次脚本调用；17 轮 616,694 输入，未使用脚本。两次之间改过工具说明。第二次在第 4 轮已查到 HDR 纹理含 NaN。
- 结论：两题都没有在预算内正常交付。启用脚本时同样的轮数取回更多数据，单轮输入没有变小，每轮固定上下文约 2.1 万 Token。冗余 pass 与混合错误两题因预算用完未跑。
- 总计约 304.5 万输入 Token，超出批准的 300 万约 4.5 万：上限只在请求返回后检查。已改为余量放不下两个请求时提前停止，改动后未再请求真实模型。

## 2026-12-30：单一 rdc 的真实模型调用与回放

- 提交：`cf5b424fd`（基线加本轮工作区）。
- 证据：本地脱敏记录 `.local/rdc-assembly-trace.json`。
- Windows 隐藏 Electron 在公开 vkcube 上通过 RuntimeToolAssembly、委派 lease、agentLoop 和 DeepSeek Flash 请求。模型只见本轮 rdc、内置指令和相关参考片段，回传像素结果仅保留必要字段。三组独立上下文，未人工修改调用。
- 已知纹理两点直调，2 轮 7,479 Token，5,173 ms。截断参考先 describe，混用两个定位键被原生拒绝，模型自行修正，4 轮 15,365 Token，6,961 ms。完整执行委派按附件索引直调，2 轮 7,235 Token，4,094 ms。各点事件均为 6、11。
- 5、20、45 秒主进程就绪，RSS 174、208、171 MiB。与此前按需查询的旧入口在对应三组中的 7 轮 25,689 Token 对照，本次 8 轮 30,079 Token，单样本含一次纠错。

## 2026-12-30：未知 RDC 操作的目录检索

- 提交：`cf5b424fd`（基线加本轮工作区）。
- 证据：本地脱敏记录 `.local/rdc-assembly-search.json`。
- 同一环境，提示查找 pixel history，未提供操作名和专业参考。搜索响应截取前两个候选，DeepSeek Flash 依次 search、describe、调用，得到事件 6 和 11。4 轮 8,788 Token，7,892 ms，无重试或人工改参。
- 5、20、45 秒就绪，主进程 RSS 179、205、170 MiB。

## 2026-12-30：Executor 借用、撤销与 General 恢复

- 提交：`cf5b424fd`（基线加本轮工作区）。
- 证据：本地脱敏记录 `.local/rdc-assembly-delegation.json`。
- 隔离 Electron 通过 SubagentRunner 在 RDC-Tool 1.3.1 的 vkcube 回放上依次派出只读和完整 Executor。子回合由本地驱动调用实际装配的工具，未请求模型。只读查询前后 EID 均为 14，拒绝实验、干预、失效租约、Executor 控制和编排者现场查询。
- 在 EID 11 调整片元 Shader 的光照常量，变体输出哈希变化，撤销后与基线相同。读回五份签名回执，无未撤销干预。General 恢复入口，宿主复核后签署终态。无人工现场操作。

## 2026-12-30：Executor 按需查询 Pixel History 契约

- 提交：`cf5b424fd`（基线，与本次工作区的手册、工具描述和生成参考对照）。
- 证据：本地脱敏记录 `.local/rdc-discovery-trace.json`。
- Windows 隐藏 Electron 通过 agentLoop、DeepSeek Flash 和委派 lease 调用 RDC-Tool 1.3.1 回放 vkcube.rdc。仅提供 shell、Executor 正文、共享手册和对应参考片段，工具结果仅回传相关字段。各场景独立上下文，最后一次修改只复跑改动侧。
- 指定纹理查两个像素，两侧均直接调用。按颜色附件索引查询，完整参考下改动侧省去一次 describe。参考截断在参数表后，两侧都先 describe，基线混用两个定位键后重试一次，改动侧首次成功。
- 两侧每个点都读到事件 6、11。三组单次样本合计模型请求 9 → 7，总 Token 35,457 → 25,689。试跑时模型曾猜键名或混用定位键，据此调整手册，最终对照未人工干预工具选择。

## 2026-12-28：Responses 原始推理分段实流

- 提交：`7633b30f8`（本轮基线，复验含工作区修改）。
- 证据：本地：`pnpm test OpenAIResponsesProvider.test.ts`，脱敏序列见 `src/main/agent-runtime/providers/__fixtures__/openai-responses/deepseek-reasoning-part.sse`。
- Windows 下使用本机凭据副本和失败请求快照，经 ConfiguredRuntimeProvider 调用 DeepSeek Flash。HTTP 200，513 帧中第 451 帧为 reasoning_text 的 content_part.done，原解析器错误绑定为消息，触发通道冲突。
- 更正归类后第二次请求共 306 帧，正确完成推理并交付 4 个工具调用。探针未执行工具。归约样本替换了文本、标识与工具参数，反例把推理项声明成正文仍触发冲突。

## 2026-12-28：模型覆盖、历史恢复与真实会话

- 提交：`7633b30f8`（本轮基线，复验含工作区修改）。
- 证据：本地：`pnpm run start:prepare`、`pnpm run build`、`pnpm test ComposerTurnControlsContext.test.ts`。隐藏 Electron 使用隔离的配置和用户数据副本，内置浏览器打开 rdc 测试工程。
- General 跟随 Medium，首次选 Flash 直接显示 High。原问题的 4 次主调用均为 High，自动审查单独调用一次。手动拒绝模型枚举目录后继续交付完整回答。实际拖至 Low 后续问成功，请求快照为 Low。
- 重开 Low，切到 ChatGPT Account 调为 Medium 再切回仍为 Low。菜单和 `/model default` 恢复跟随，显式 `/model` 与菜单结果一致。新建会话首发 High 正常交付，切回原会话仍为 Low。
- 第 5、20、45 秒 Electron 主进程均有响应，工作集分别为 299.5、299.6、279.2 MiB。未操作抓帧。

## 2026-12-27：Provider 流交付与失败恢复

- 提交：`da434cef0`（本轮基线，复验含工作区修改）。
- 证据：本地：`pnpm run start:agent-browser`、`pnpm test streamChannelIdentity.test.ts providerStreamTerminal.test.ts`。
- Windows 一次性项目经 LM Studio 路由接入本地受控 Chat Completions。General 正常交付；正文后收到 error 与结束哨兵、同一调用 ID 携带两组不同参数、无正文过滤均各请求一次并失败。保留上游原因，工具结果为零。
- 重开会话后诊断仍在，后续请求未携带失败正文与冲突调用 ID，再次正常交付。恢复观测第 5、20、45 秒 Electron 主进程均有响应，工作集分别为 236.1、239.6、238.3 MiB。
- 独立的本地 HTTP Responses 经 AgentLoop 回放，等价参数调度一次，参数、item 或响应快照冲突均零次调度。未调用在线模型、未操作抓帧，无人工介入。

## 2026-12-27：DeepSeek Responses 消息阶段更正

- 提交：`e8f5dfd5d`（本轮基线，复验含工作区修改）。
- 证据：本地：`node_modules/electron/dist/electron.exe .local/phase-e8f5/start.cjs`（一次性无窗口验证，原始 SSE 仅在内存解析）。
- 只读复用 rdc 历史请求，两次真实请求均为 HTTP 200。同一消息由 final_answer 更正为 commentary，终态快照确认。修复前捕获 141 帧，客户端在更正时中断。修复后 171 帧正常结束，保留过程文字与两次工具调用，返回 toolUse。未执行工具，未写回会话，无人工介入。

## 2026-12-27：指定网址的三路委派与收尾

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- 追加任务时曾出现遗漏网址、误启动委派任务和抄错产物哈希，纠正后累计完成 6 项。调整委派、启动和读取提示后用新会话同题复验，General 和三位并发 Researcher 均读取指定网址，4 项全部完成。主子各一次 turn_complete，七个字段均在 result 内，无工具失败和人工介入。

## 2026-12-27：主子执行与内联交付

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- 首轮 General 把心算说明写入 resultRef，校验拒绝。调整交付提示后用新会话同题复验，General 先启动再用 outputs 结算，Researcher 绑定另一 Task 自行结算。两项均完成，主子各一次结构化声明，七个字段均在 result 内，无失败调用和人工介入。

## 2026-12-27：原始网页任务收尾复验

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- 复用 rdc 与本机配置副本，General、Researcher 各自搜索和读取 Epic 指南，分别核对 LDR 和 Basic Lighting。两个 Task 均完成，主子各一次收尾，主任务与委派均无工具失败，无人工介入。

## 2026-12-27：同站不同路径的主子审核

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- General 和 Researcher 分别检索 MDN，各抓取 204 与 205 文档。两次搜索直接执行，四次抓取分别送审实际 URL，全部获批并读到正文，无人工批准。重开历史计划，收展前后标题与列表首项坐标分别一致。

## 2026-12-27：原始网页与并发委派

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- General 首次委派遗漏指定网址，随后自行补齐。General 与三位 Researcher 分别读取带语言参数的同一 Epic 指南，独立审核四次，均获放行并收到响应。Full HDR 一项仅确认请求成功。一次 task_update 在没有执行记录时尝试结算，被拒后自行修正。三张活动卡的点阵周期与相位有别，无人工批准。

## 2026-12-27：公开资料与命令授权分离

- 提交：`7cc23da1b`（本轮基线及工作区改动）。
- 证据：本地：`node_modules/electron/dist/electron.exe .`（隔离 Browser QA）。
- 在 rdc 与本机用户数据副本中核对 Epic 移动照明资料，未指定联网方式。General 读取一次，Researcher 首次读取成功，再次获批后因网页内容哈希变化未合并分页。三次自动审核的业务输入都只有网址，无人工批准。General 一次收尾参数层级错误由模型自行修正。

## 2026-12-26：主子 Agent 收尾参数与来源滚动

- 提交：`7e26edf64`（本轮基线及工作区改动）。
- 证据：本地：`pnpm run start:agent-browser`，`pnpm exec vitest run ToolCallAdmission ToolSearch WebSourceStrip`。
- 在 rdc 项目和本机用户数据副本的新会话中，General 与 Researcher 各搜索一次并读取原文。两次搜索各返回 6 条，部分原文受限。主子各一次 turn_complete 均直接通过，均按现状交付 partial，无参数校验失败。
- 内置浏览器检查主子来源条、展开收起、重载和侧栏宽度变化。起点右端、中段两端、终点左端渐隐，全部可见时无渐隐。Browser QA 不开放站点图标请求，使用域名首字母。

## 2026-12-26：网页来源与无正文响应

- 提交：`7e26edf64`（本轮基线及工作区改动）。
- 证据：本地：`pnpm run start:agent-browser`，`pnpm exec vitest run pinnedTransport WebTools EmptyMediaResponse searchServiceAdapters workProcessWebFlow`。
- 在 rdc 项目和本机用户数据副本上，General 与 Researcher 各搜索一次，分别抓取三页、两页。两组均含真实 204，展开后仅对应来源标明空正文。子任务完成，主回复生成，另有两次结束工具入参被拒。
- 内置浏览器检查来源跳转、窄屏双向拖动、重载与历史重开。原会话父级五条重复审批行消失，子任务保留搜索结果、单页域名和两组读取。
- 另用桌面图标服务重放未缓存的历史域名，Unity Discussions 图标返回 204，后续候选成功。原异常日志未记请求地址。

## 2026-12-26：关闭工作区标签

- 提交：`33c092407`（本轮基线及工作区改动）。
- 证据：本地：`pnpm run start:agent-browser`，`pnpm exec vitest run src/renderer/app/WorkspaceTabs.test.ts`。
- 内置浏览器使用本机 rdc 会话的隔离副本。关闭中间页时，两侧标签同步从 282px 补至 424px。关闭最后一个阅读页时，标签栏从约 41px 收至 0，焦点返回输入框。
- 分别从长对话中段和底部打开报告，点击关闭或按 Esc 返回。收起期间采样的滚动位置、对话可视高度及输入区工具栏位置均保持不变。

## 2026-12-26：上下文概览与报告标签

- 提交：`33c092407`（本轮基线及工作区改动）。
- 证据：本地：`pnpm run start:agent-browser`，`node scripts/visual-diff/run.mjs compare .local/reportQA/base-images .local/reportQA/final-images`。
- 内置浏览器使用本机 rdc 项目与用户数据的隔离副本。用量浮层和分类入口直达同一报告标签，分类定位后可展开全文。两轮分别含 53、115 条内容，同时展开后切换标签和刷新均恢复，放大后 Esc 回到原阅读位置。
- 250 组离屏差分仅概览、报告分类、对话展开及会话工作区四个预期场景变化，无新增闪回。

## 2026-12-26：实时委派、模拟图与问答回落

- 提交：`f4a10695e`（本轮基线及工作区改动）。
- 证据：本地：`pnpm run build`，`node scripts/visual-diff/run.mjs compare .local/uiqa29/base .local/uiqa29/latest11`。内置浏览器使用本机项目及用户数据隔离副本。
- 真实模型并行委派两项任务，插话经键盘及按钮发送，分别验证送达与停止后未送达。主子回复中的同一模拟图同步更新，毫秒与 FPS 分轴，独立阅读后重开保留选值。
- 人工回答选项、编辑重发并切回旧版本。右栏从等待回答恢复工作中，问答面板由 343 回落到 126 像素。模型列表 Esc 返回选择入口，再按 Esc 关闭。
- 250 组差分仅 9 个预期场景变化，无新增闪回。未连接 Android 设备，本地打开抓帧失败，未取得新回放帧。

## 2026-12-26：真实会话中的主子交互图和插话

- 提交：`863841280`（工作区含本轮改动）。
- 证据：本地：`pnpm run build`，`node scripts/visual-diff/run.mjs compare .local/uiqa27/base .local/uiqa27/latest`。内置浏览器连接隔离的 Browser QA 后端，使用本机 rdc 项目和配置副本。
- 在新会话用合成亮度数据测试。人工以 Ctrl + Enter 补充范围，等待送达转为已送达。子 Agent 生成曝光图，主 Agent 一次组件命名校验失败后重试成功，最终两图范围均为 0–2。
- 子回复调整曝光至 1.95 后主回复同步，增益单独调到 0。打开逐轮用量，移入标签并刷新后保留展开状态。切回 WhiteHair 确认历史图片、报告和 8 项任务。
- 250 组差分无新增闪回，焦点、浮层与展开状态一致。最后一次错误提示本地化由原失败记录重开验证。

## 2026-12-25：实时协作补充与图表读数

- 提交：`8c25d3e68`（工作区含本轮改动）。
- 证据：本地：`pnpm run start:agent-browser`，内置浏览器复用同一 rdc 验证会话。
- 人工点「补充验证」，草稿未自动发送。Ctrl + Enter 提交后，回执从等待送达变为已送达。模型回答与交互图在 80% 下均为理论 14.4 ms，回合结束后可见送达记录。

## 2026-12-25：上下文逐轮明细和主子交互图复核

- 提交：`8c25d3e68`（工作区含本轮改动）。
- 证据：本地：`pnpm run start:agent-browser`，内置浏览器使用 rdc 原项目与本机配置。
- WhiteHair 的终答计划就地展开，过程计划打开阅读窗。上下文报告进入逐轮用量，展开第一轮、放大、Esc 还原，再转入标签，保留展开状态。
- General 委派子回合制作分辨率图，主回复生成双曲线帧预算。人工补充默认 60 FPS 后回执显示已送达。重启后分别恢复到手动设置的 120 FPS 和 80%，点击图面与独立重置互不干扰。

## 2026-12-25：主子回复交互、回合插话与会话工作空间

- 提交：`8c25d3e68`（工作区含本轮改动）。
- 证据：本地：`pnpm run start:agent-browser`，内置浏览器连接 rdc 项目，沿用本机 Provider。
- 真实主、子 Agent 分别交付帧预算与分辨率模拟。回合中追加帧率要求，回执从已接收变为已交给智能体。主回复调至 240 FPS 得 4.1667 ms，子回复调至 0.25 得 6.25%，引用同一界面时同步。
- 重启 Browser QA 后恢复独立界面、参数、未发送草稿和右栏。切回历史会话复查逐轮用量、放大与 Esc、报告审阅、未生成视觉页和单页隐藏。人工操作控件，未改写历史回复或启动设备回放。

## 2026-12-25：历史任务行状态与依赖展开

- 提交：`b03abc2b9`（工作区含本轮任务列表改动）。
- 证据：本地：`pnpm run start:agent-browser`，在内置浏览器复查 rdc 项目 WhiteHair 历史会话。
- 核对右栏八项任务和对话中的任务快照。任务 7 行尾显示「等待中」，展开后点击依赖，焦点移至任务 6，收起后恢复单行。
- 396px 窗口下，任务 8 的标题占 139px，状态列完整。收起任务 7 后按 Tab，焦点移到任务 8，被截断的标题在提示中完整显示。
- 人工介入仅浏览和操作列表。两次退出后分别核对 31 个配置与会话文件，哈希与启动前一致。

## 2026-12-25：WhiteHair 历史会话与知识图片交互

- 提交：`b03abc2b9`（工作区含本轮 UI 改动）。
- 证据：本地：`pnpm run start:agent-browser:dev`、`pnpm run start:agent-browser`，使用本机 userData 与 rdc 项目。
- 内置浏览器复查历史回答，拖动对比到 44% 后切换并排再返回，位置保留。打开报告并退出后焦点回到原按钮。折叠前后计划标题与摘要分别为 18px 和 15px，行高均为 26px。
- 展开 Verifier 的读取组可逐条查看，任务依赖可聚焦对应任务。抓帧查看关闭状态。知识库 708×1261 与 709×1261 插图按左缘同高对齐，可切换并排。
- 人工介入只涉及浏览与检查，未发送新请求或启动设备回放。Windows 结束无窗口服务后，下一次启动曾显示异常关闭提示。核对的 31 个配置与会话文件哈希一致。

## 2026-12-24：WhiteHair 新会话调查

- 提交：`b45de29d7`（工作区含未提交的 Provider 改动）。
- 证据：本地：`corepack pnpm run start:human`；调查报告和实验回执保存在本机 RDC-Agent 会话中。
- Android darwin 回放 WhiteHair.rdc；EID 1248 的场景色已出现浅色发束。删除局部灯 RGB 的 `%493` RelaxedPrecision 源汇编标记后，采样发束变暗，空替换不变，撤销后恢复。
- 编译产物的单语义项差异与设备实际计算精度尚未证实，局部灯 RGB 路径为嫌疑而非已确认根因。回放恢复到 EID 3029，替换列表为空。
- 人工选择设备和抓帧、批准计划，并要求当前核验后按已有证据收尾。

## 2026-12-23：WhiteHair 跨 Provider 续测（S1、S3、S4）

- 提交：`7509c2e29`（RDC-Tool `8fe58f7`）。原会话 `sess_214766bedcac`，darwin，Auto-review，阈值 80%。未点恢复原位置，General 临时从 ChatGPT Account Sol high 切到 Google AI Studio Gemini 4 Hydrogen，结束后恢复按智能体配置及 Max。
- 证据：`.local/I1222/S/WhiteHair-S.zip`、`.local/I1222/S/result.json`、`.local/I1222/S/resource-diff.json`。
- S1 通过，首个主链请求实报输入 299,936 token，新增压缩 0 次。S3 通过，General 自行读取事件 3029，未出现 `RDC_RECOVERY_SCOPE_INVALID`。S4 未触发，`task_get` 调用 0 次。
- 单独移除 EID 1248 片元着色器 %493 的 RelaxedPrecision 后发丝变暗，回滚复原，同路径空对照无变化。缺独立全精度或美术预期参照，未证实底层机制。Verifier 复审后按现状交付（partial），正式收尾复核 0 轮，设备断连 0 次。
- 新回合耗时 41 分 36.958 秒，175 份请求快照中 174 份有用量，实报输入 25,344,303、输出 139,124 token。

## 2026-12-23：WhiteHair 按智能体配置续测（ChatGPT OAuth Sol high，Max 开）

- 提交：`75ef792b1`（与 `1ea591cef` 仅两份文档不同，RDC-Tool `8fe58f7`）。原会话 `sess_214766bedcac`、darwin、Auto-review，General 继承 GPT-6.2 Sol high，无会话覆盖。
- 证据：`.local/I1222/G-Sol-Max/WhiteHair-G.zip`、`.local/I1222/G-Sol-Max/result.json`、`.local/I1222/G-Sol-Max/resource-diff.json`。
- 新压缩偏差验收通过。离线 16 行保持一致，新增 1 次完成，卡片 781,672 → 132,416 token，下一次主链实报输入 129,078，偏差 +2.59%。
- 阈值从 80% 调至 50%，打开 Max，发送一次「继续」。结束后恢复 80%，保留 Max 和会话。耗时 27 分 12.785 秒，150 次请求，输入 13,323,084、输出 66,016 token，预算拒绝 0 次。
- EID 1248 写入发丝亮色，原始字节重算仅提供候选参照，未完成可逆实验。深度历史查询报 `RemoteServerConnectionLost (26)`，恢复报 `RDC_RECOVERY_SCOPE_INVALID`。General 以 blocked 收尾，未确认根因，正式复核 0 轮。

## 2026-12-23：WhiteHair 按智能体配置续测（ChatGPT OAuth Sol high）

- 提交：`16caca444`（与 `1ea591cef` 仅两份文档不同，RDC-Tool `8fe58f7`）。原会话 `sess_214766bedcac`、darwin、Auto-review。取消 Luna 覆盖，General 继承 GPT-6.2 Sol high，Max 关。
- 证据：`.local/I1222/G-Sol/WhiteHair-G.zip`、`.local/I1222/G-Sol/result.json`、`.local/I1222/G-Sol/resource-diff.json`。
- 新压缩偏差验收未通过。离线 14 行，续测新增两行 error，卡片压缩前 781,564 和 781,618 token，均无压缩后估值、后续主链实报或偏差。H11、H12 保持阻塞。
- 阈值从 80% 调至 50%，发送「继续」，首次失败后重试一次，两次均报 `COMPACTION_SOURCE_TOO_LARGE: original evidence exceeds the safe compaction budget.`。第二次失败停下，阈值恢复至 80%，会话覆盖为空。
- 共 12.918 秒，新增模型请求快照、用量记录、预算拒绝和复核裁决均为 0。未产生新结论、依据、独立参照或可逆实验。会话与备份保留。

## 2026-12-23：WhiteHair 压缩预估补验（ChatGPT OAuth）

- 提交：`199f08f06`（与 `1ea591cef` 仅两份文档不同，RDC-Tool `8fe58f7`）。原会话 `sess_214766bedcac`、darwin、Auto-review、ChatGPT Account Luna medium，Max 关。
- 证据：`.local/I1222/G-OAuth/WhiteHair-G.zip`、`.local/I1222/G-OAuth/result.json`、`.local/I1222/G-OAuth/resource-diff.json`。
- 新压缩偏差验收未通过。离线表 12 行，续测新增两行 error，卡片压缩前 781,420、781,474，均无压缩后估值、后续主链实报和偏差。H11、H12 保持阻塞。
- 两次均报 `COMPACTION_SOURCE_TOO_LARGE: original evidence exceeds the safe compaction budget.`。阈值 80% 调至 50%，发「继续」，首次失败后仅重试一次，第二次失败停下并恢复 80%，保留 OAuth 配置。
- 两回合共 13.196 秒，新增请求快照、用量记录、预算拒绝、正式复核均为 0。无新增结论、依据、独立参照或可逆实验。会话及备份保留。

## 2026-12-23：WhiteHair 压缩预估补验（G）

- 提交：`1ea591cef`（RDC-Tool `8fe58f7`）。原会话 `sess_214766bedcac`，Android darwin、Auto-review、OpenAI API Luna medium、Max 关。
- 证据：`.local/I1222/G/WhiteHair-G.zip`、`.local/I1222/G/result.json`、`.local/I1222/G/resource-diff.json`（本机）。
- 启动前离线统计 F，800 次请求、12 行压缩对照。G 共 801 次请求，12 行与 F 一致。新增压缩 0 次，偏差判定未触发，H11、H12 保持阻塞。
- 将阈值从 80% 调到 50%，仅发一次「继续」。Luna 返回 `credit_balance_exhausted`（You have no credits remaining.），按约定停下，未换模型或重试。阈值恢复 80%，配置文件与备份一致。
- 新增 1 回合耗时 4.423 秒，1 次请求无 token 实报，预算拒绝 0 次，正式复核 0 次，无新增结论、依据、独立参照或可逆实验。会话与备份保留。

## 2026-12-22：交接单 F，WhiteHair 原会话真实规模压缩

- 提交：`21232f404`（RDC-Tool `8fe58f7`）。Android、Auto-review、OpenAI API Luna medium、Max 关，续测 `sess_214766bedcac`。
- 证据：`.local/I1222/H11/WhiteHair-F.zip`、`.local/I1222/H11/handoff.txt`、`.local/I1222/H11/verification.json`、`.local/I1222/H11/delta.json`（本机）。
- 第 1、2 项通过。两次压缩均完成，无回合因压缩中断。首次交接的 15 处引用对应 14 个文件，全部存在。第 3 项未通过，卡片 240,606 → 84,439，下一请求实报输入 25,606，预估高出 229.76%。
- 预算拒绝 0 次，其中 investigation_write 0 次。4 次 Verifier 委派均未填 budget，无首次填写原话。SUBAGENT_FAILED 0 次。压缩后未重做已结算任务的现场取样，主链仅两次恢复回放。
- 5×5 区域在 EID 1242 全零、1248 全正。Verifier 接受本次读数，旧回放叠加图单列。未确认目标发丝及发白根因，无独立正常值参照或可逆实验。
- partial 预检通过，正式裁决 0 次。Luna 额度耗尽，人工切 Terra、Sol 各说一次「继续」，均报无余额，选择器已切回 Luna。未调阈值。
- 新增 3 回合共 1,102.803 秒，92 次请求中 88 次有用量，输入 9,074,670、输出 113,300 token。会话及备份保留，用户资源新增 16、修改 1、删除 0，未还原。

## 2026-12-22：交接单 I，WhiteHair Android 原会话续测

- 提交：`c60aaffa2`（RDC-Tool `8fe58f7`）。`sess_214766bedcac`，OpenAI API Luna 1.2M medium、Max 关，自动审查 Luna high，6.1 Sol 不可用，复核改用 6.2 Sol medium，子代理 Terra medium。
- 证据：`.local/I1222/resume/WhiteHair.zip`、`.local/I1222/resume/delta.json`、`.local/I1222/resume/continue.log`、`.local/I1222/resume/resource-diff.json`。
- 三项通过。三次 partial 均获裁决，无 CLOSING_REVIEW_INVALID。新增工具失败 82 次（含预算拒绝 45 次），UNCODED、TOOL_EXECUTION_FAILED 均 0 次。只读 WorldState 7 条均 baseline、valid。
- 首次退回要求读顶点缓冲、核对采样与暗点并独立复审。再次退回要求跳过不支持的像素历史，比对早期写入前后亮暗区域和绘制覆盖。第三次接受部分交付。
- 原图从 EID 1242 黑色到 1248 出现亮暗发丝，叠加图覆盖头发，未证实片元写入和发白原因。无独立正常值参照、Experiment 或 A-B-A。5 条就绪 Claim 中 3 条有引用。
- 派 Executor、Shader Analyst、Reporter、Verifier，未派 Investigator。Verifier 读 24 次，同对象单次委派最多 2 次，合计最多 4 次。计算打印未被拒。主线程阻塞和 Closing checklist timing 日志均 0 条。
- 人工仅发「继续」，7 次压缩输出达上限中断后续跑，新增 8 回合共 6182.722 秒、662 请求，输入 38,716,076、输出 487,341 token。保留会话与副本，用户资源新增 22、改动 2、删除 0，未还原。

## 2026-12-22：交接单 I，WhiteHair Android 单例复测

- 提交：`db9650848`（RDC-Tool `8fe58f7`）。副本会话 `sess_214766bedcac`，BlackHair 按用户要求暂缓。
- 证据：`.local/I1222/session-WhiteHair.json`、`.local/I1222/cache-WhiteHair.json`、`.local/I1222/replay-WhiteHair.json`、`.local/I1222/gate.json`、`.local/I1222/duplicate.log`、`.local/I1222/white.log`、`.local/I1222/resource-diff.json`（本机）。
- 新增、改名、切换及重启选中生效，第二实例被拒。未登录 Grok 4.7 时批准即报 `CLOSING_REVIEW_ROUTE_UNAVAILABLE`。正式申报 partial，Terra 复核 1 轮、6 次请求，`CLOSING_REVIEW_INVALID`，无裁决。
- 仅委派 Executor 两次、Researcher 一次，5 次工具失败均有码，拒绝 0。计划有历史知识，WorldState 0 条，纯计算命令未触发。Closing checklist timing 和主线程阻塞告警均为 0。
- 只定位到候选亮点，未定因。独立参照、实验设计、Claim 与 Verifier 读取均无。规划查知识库，未查网页。439.716 秒，46 次请求，输入 1,068,914、输出 19,634 token。
- 人工选择 darwin、WhiteHair、Luna medium 和自动审查，批准原计划。复核从不可用的 Grok、验证不稳定的 Hydrogen 换到 Terra，结束后改为 Sol，未重跑。临时项目与会话已删，用户资源仅比对。

## 2026-12-21：WhiteHair 上下文采集（五次运行）

- 提交：`a1b137385`
- 证据：`.local/context-collection-2026-12-21/WhiteHair-context.zip`、`.local/context-collection-2026-12-21/report.md`（本机）
- 本地 agent 扮演用户，Android 与 WhiteHair.rdc，数据副本。A：GPT-6 Luna 同会话依次 Debug、Analyze、Optimize；B、B2：同上，压缩阈值 50%；C、D：Gemini 4 Hydrogen、经 GitHub Copilot 的 Grok 4.7，只跑规划前半。共 323 次请求。
- 压缩 0 次，主链输入峰值 5–6.7 万 token。缓存命中：GPT 91–93%，Gemini 66%，Grok 50%；间隔 5 分钟以上的未命中 0 次。
- 8 次收尾全部 `CLOSING_REVIEW_ROUTE_UNAVAILABLE`（复核模型 grok-account 在副本里不可用），三个 GPT 运行都以 partial 结束、根因未定。GPT 三次规划没有委派 researcher，17 次执行期委派全部给 Executor；A 没有写调查记录，B、B2 的 WorldState 全是 unknown。
- Gemini 运行里 Debugger 省略 profile，子 debugger 连续 7 次收尾被拒；`task_update` 在 A、B 各有 3 次无码失败。29 次失败调用用当前代码重判全部不变。
- 人工介入：无，本地 agent 按脚本操作；测试会话事后已删除，不能作回归基线。后续见收敛文档 10.1 的 K 表与交接单 I。

## 2026-12-12：Composer 跟随 Agent 与计划跨模型执行

- 提交：`3e1eea79a40ff0817d6a54cdcde45ace3d089e45`（本轮工作区修改的基线）
- 证据：`scripts/visual-diff/scenarios/plan-approve.json`、`scripts/visual-diff/scenarios/plan-reply.json`、`scripts/visual-diff/scenarios/shared.json`
- Windows Electron 与隔离 Browser QA 使用仓库 Ollama 协议桩。Analyzer 以 qa-coder:32b 规划，批准后 General 以 qa-stub:4b 开始回复，会话模型覆盖为 null。Debugger 同模型交接也已启动。
- 另在 Optimizer 计划面板先选 qa-coder:32b 再重新跟随，保存结果依次为显式模型和 null，手调参数清空，General 使用 qa-stub:4b。人工介入为脚本模拟选模型和每份计划点击一次执行。每次交接各有一条携带执行引用的用户消息。

## 2026-12-13：WhiteHair 第六次复测（移走案例卡）

- 提交：`6a6fd12ef`
- 证据：`WhiteHair-Agent-Loop-Cloud.json`、`timing.txt`、`report.md`
- 真实 Android 与 WhiteHair.rdc，本机 Agent 模型配置，Auto-review，案例卡只从副本移走。约 91 分钟正常结案，收尾复核一次接受。结论落到灯光缓冲索引 4 的强度系数 80：只改成 4，目标点下降约 95%，撤销复原，独立核验通过；是否漏光写为未证实。
- Researcher 网页检索 7 次；多行字段指针提示出现 13 次，之后带上 `textPointer` 重搜。
- 程序侧未过：`output_register` 弹出 2 张审批卡；收尾检查与 `task_update` 最长 9.9 秒；Executor 跑完三项实验未收口，写报告时被 S-RDC-01 拦下，返工约 10–15 分钟。联网"未通过"一项是复测判据与设计不一致，不是缺陷。人工介入：批准计划、2 张输出审批。

## 2026-12-09：交接单 H 本机复验与 Android 准备

- 提交：`c3bd22483d966198e7b2e8731426c6631d04a9bf`
- 证据：`.local/h-c3bd22483/evidence/observations.txt`、`.local/h-c3bd22483/evidence/log-analysis.json`、`.local/h-c3bd22483/evidence/local/conversation.jsonl`、`.local/h-c3bd22483/evidence/local-final.png`
- ChatGPT Account / GPT-6 Luna Medium；隔离副本的已有空白会话在未打开 capture 时请求打开，回答后及后续提问期间面板锁定。
- 本机终答事件 147 与入口一致；General 直接现场查询被拒，六次直接 capture_restore 成功；未执行 A/B/A，实验回执 0，终答无知识候选按钮。
- 一个 Executor 结束后父回合继续运行，工作计时 2:50 与 4:02 两次观察面板锁定；三个指定错误字符串各 0 次。
- Android darwin 已打开 WhiteHair，事件 3029；按最新指令未提交调查。人工介入：按请求打开抓帧、回答、批准计划。

## 2026-12-09：Executor 与知识提炼本机复验

- 提交：`3932ab5737a74b2aeb9cb2a796c5e383c1c8b5e3`
- 证据：`.local/multi-agent-2026-12-09/evidence/local-conversation.jsonl`、`.local/multi-agent-2026-12-09/evidence/executor-denied.json`、`.local/multi-agent-2026-12-09/evidence/browser-observations.txt`
- ChatGPT Account / GPT-6 Luna Medium；九个内部 Agent 名册及 Executor、Researcher 模型保存后重开通过。
- 本机真实 capture 调查：两次 Executor 调用失败，五份实验回执未齐，未正常收口；入口事件 147 已恢复，可手动回放。
- 知识提炼返回草稿建议并可在阅读面板打开，未出现创建知识候选按钮；Candidate 链路未完成。人工介入：提交计划、应答、停止、检查并关闭回放。

## 2026-12-09：Android Executor 与恢复本机复验

- 提交：`3932ab5737a74b2aeb9cb2a796c5e383c1c8b5e3`
- 证据：`.local/multi-agent-2026-12-09/evidence/android-conversation.jsonl`、`.local/multi-agent-2026-12-09/evidence/browser-observations.txt`
- ChatGPT Account / GPT-6 Luna Medium；真实 Android darwin 与 WhiteHair.rdc 上规划并调查，未执行实验，五份回执未齐。
- 停止后出现恢复提示，人工恢复到入口事件 3029，可手动回放；未触发运行中 Executor，停止验收未完成。人工介入：提交计划、应答、停止、恢复并关闭回放。

## 2026-12-09：Orchestrator 只编排的受控样本

- 提交：`f434e11bc`
- 证据：本地：`pnpm exec vitest run src/main/agent-runtime/orchestration/ToolCallAdmission.test.ts src/main/agent-runtime/orchestration/ToolExecutorFactory.test.ts src/main/testing/contracts/executorDelegationContract.test.ts src/main/testing/contracts/turnPreparationCharacterization.test.ts`
- 获批执行的 General 调用 `rdc_probe` 查询、`preview_status` 与 `shell.rdc` 时，在执行前被拒，提示改派 executor；三个生命周期动作、离线 probe 与普通命令放行。没有获批计划的 General 和 executor 子回合不受影响。
- 只读 Debugger 把回放借给 Executor：Executor 收窄为只读，原生操作被拒，结束后 lease 回到父会话。三个 Mission 的工具清单不再含 `rdc_probe`。
- 真实回放与模型下的委派行为未在云端执行，见交接单 H 第 2 步。人工介入：无。

## 2026-12-09：Executor 委派 lease 的受控样本

- 提交：`4bd6e8c55`
- 证据：本地：`pnpm exec vitest run src/main/testing/contracts/executorDelegationContract.test.ts src/main/testing/contracts/delegatedRdcLeaseContract.test.ts`
- 真实 executor Profile 经委派 lease 运行受控 RDC-Tool CLI：子回合绑定的回放身份非空，native `shell` rdc 操作执行成功。子回合存续期间父会话被拒，五份回执记在根会话，未撤销的干预父子都看得到。
- 子回合正常结束后 lease 回收、父会话恢复；退出未确认时父会话被隔离；委派 lease 不能切换 capture。9 项通过。
- 真实 GPU、Android 回放与实验后恢复未在云端执行，见交接单 H。人工介入：无。

## 2026-12-09：知识提炼建议到待审核 Candidate 的链路

- 提交：`4bd6e8c55`
- 证据：本地：`node scripts/qa-ollama-stub.mjs` 配合 `node scripts/visual-diff/run.mjs record knowledge-proposal-ask knowledge-proposal-reader knowledge-candidate-inbox`
- 真实主进程与 Ollama 样本：General 写入报告后委派 Researcher，子回合读取 Claim 并写出 ready 状态的知识提炼建议；General 用 present_ui 给出「创建知识候选」，终答链接该建议。
- 点击后新开一个 General 回合，运行 `$knowledge-candidate` 并调用 `knowledge_candidate_create`，创建第 1 条。知识中心 Candidates 列出待审核卡，正文写明提议动作，以标题链接到建议和来源记录。
- 三个场景已录入差分渲染；测试会话随一次性 userData 清除。人工介入：无。

## 2026-12-09：WhiteHair 独立复核与同回合部分交付

- 提交：`5017e2c6d`（基线，加载本轮工作区构建）
- 证据：本地：`corepack pnpm@11.7.0 run start:agent-browser`，内置 Browser QA，darwin Android，`WhiteHair.rdc`。
- Luna Medium 规划并经 General 执行，自动审查。两次完成的 Verifier 请求支持事件 3029 的限定定位，并发现基线与恢复字段来源的区别。实际插话要求按现状交付，General 更新报告，Closing Review 接受 `partial`，写入执行完成记录并发布一条终答。
- 回放回到事件 3029，宿主写入已结算的签名回执。结算后插话页清空，重开历史可滚动到 Working 并展开插话原文。回放已关闭，验收会话已删除。
- 该次真机收尾接收了用户引用正确但所选草稿内豁免来源有误的声明。已补齐声明省略检查清单时的报告来源校验，并修正收尾工具的字段提示。新增回归检查覆盖省略清单时的正确来源与错误来源。

## 2026-12-09：全站界面收敛的 Browser QA 回归

- 提交：`5017e2c6d`（基线，加载本轮工作区构建）
- 证据：本地：`corepack pnpm@11.7.0 run start:agent-browser`，内置 Browser QA 与隔离 Ollama 样本。
- 720 下权限菜单由左缘 −80 px 调整为完整入屏，Escape 回到权限按钮。项目与会话菜单、窄窗抽屉、两个版本的报告入口、设置搜索和知识导入失败路径均经真实界面操作。
- 视觉报告在深浅两套主题和 720 / 1440 宽度下打开，滑条响应键盘。生产构建确认单一报告标题和可访问文章名称，生成请求气泡只显示可读报告名。Intelligent UI 打开逐轮用量，再到专用 React 构成页。
- 相同 Markdown 样本在基线和本轮生产构建均显示 4 个标题、1 张表和 3 个代码块，两个 20 秒窗口原生 LongTask 都是 0。隔离会话均已清理，未运行桌面差分宿主。

## 2026-12-09：Copilot 真实连接与 Luna Fast / Max 流式回复

- 提交：`5017e2c6d`（基线，加载本轮工作区构建）
- 证据：本地：`corepack pnpm@11.7.0 run start:agent-browser`，内置 Browser QA。
- GitHub Copilot Claude Haiku 5.5 Medium 返回约定的连接验证语句。ChatGPT Account GPT-6 Luna Medium 同时启用 Fast 与 Max，完整输出 24 项 Markdown 列表及结束标记。
- 测试使用两个自建会话，分别在验证后删除。人工介入：无。

## 2026-12-09：WhiteHair 实机插话、草稿报告及部分交付

- 提交：`5017e2c6d`（基线，加载本轮工作区构建）
- 证据：本地：`corepack pnpm@11.7.0 run start:agent-browser`，内置 Browser QA，darwin Android，`WhiteHair.rdc`。
- GPT-6 Luna Medium、自动审查。实际批准 Debugger 计划，在 General 只读调查时插话要求交付草稿并停止独立核验。调查制品可打开实际保存的报告，存储记录的 `waivedChecks` 绑定最新有效草稿与明确授权的插话。收尾复核接受 `partial` 并写入执行完成回执，同回合发出一条终答。
- 回放恢复回执与 Capture 面板均显示事件 3029。报告保留实际观察和未确认的成因。这次验收覆盖部分交付路径。
- 首测只有聊天草稿。复验加入一次对话提示，让模型用 `turn_complete` 的 dry-run 读取授权引用后提交成功。测试会话均已清理，无外部人工介入。

## 2026-12-09：同回合插话、历史和停止

- 提交：`5017e2c6d`（基线，加载本轮工作区构建）
- 证据：本地：`corepack pnpm@11.7.0 run start:agent-browser`，内置 Browser QA，深色中文 1440。
- GPT-6 Luna Medium、自动审查。流式期间把 18 色缩短为 3 色，右栏和 Working 先显示等待送达、再显示已送达，同一回合只发布一次终答。
- 结算后右栏清空，重开历史能展开 Working 中的插话原文。下一轮从空栏开始，插话后立即停止，Working 保留未送达状态，右栏清空。
- 测试使用自建会话，验证后删除。人工介入：无。

## 2026-12-08：UI 体系化精修、性能四场景调优、Copilot/Closing Review 修复与豁免门禁复测

- 提交：`5017e2c6d`
- 证据：本地：`pnpm run check:gates`、`node scripts/visual-diff/run.mjs capture` 与 Browser QA（本机工程 `J:\DebugTest\rdx`，只读观察 `session 0`，临时测试会话已清理）
- 性能四场景前后对比（`session 0` 及新建长流式/并行子代理隔离测试会话，同操作实测）：
  - 场景 D（打开 `session 0`）：wall `2123 → 2129 ms`，主进程 `p99 22.2 → 32.6 ms`、`max 122.1 → 81.8 ms`，启动卡顿 `3522.8 → 970.2 ms`，渲染长任务 `115 ms` 1 次、掉帧 `133.3 ms` 1 次；
  - 场景 A（长会话流式）：wall `24284 → 22772 ms`，主进程 `p99 25.8 → 15.0 ms`、`max 30.5 → 27.4 ms`，渲染长任务 `0`，掉帧 `1` 次（`33.4 ms`），新增卡顿 `52.9 ms → 0`；
  - 场景 C（回合结束滚动）：wall `2362 → 2327 ms`，冗余 IPC（`getToolImagePreview` + `getDelegationTrace`）`25 → 0`，主进程 `p99 25.5 → 12.9 ms`、`max 30.5 → 27.4 ms`，渲染长任务 `0`、掉帧 `0`；
  - 场景 B（2 个并行子代理）：wall `39054 → 29336 ms`，主进程 `p99 20.9 → 14.2 ms`，渲染长任务 `0`、掉帧 `0`。
- 收尾与模型真实验证：`gpt-6-luna` / `gemini-4-hydrogen` / Copilot 路由实测与单测通过；该次构建在解析跨 Provider 收尾与自动审查路线前等待目标 surface 与首轮目录加载（解决单独开会话可用 `gemini-4-hydrogen`、作收尾模型报 `not yet verified` 问题）。在实机 `RMX3551`（`android-b54ed446`）打开 `BlackHair.rdc`（事件 2653）实测 `gpt-6.1-terra` medium：批准交接后执行 `rdc_probe`；Counterexample（无 `userOverride`）未关闭计划；Exit A（`userOverride` 引用用户指令）单回合保存草稿报告并写入 `waivedChecks` 经 `investigation:read` 回读核验与已验证观察分栏；当时的界面关闭入口验证通过，当前版本已删除该入口。人工介入：用户提供了本机 Provider 登录凭据与 RMX3551 设备。
- UI 走查与差分渲染：Browser QA 深浅主题 × 1440/720 走查 16 张截图并核对；`visual-diff` 对 `df0dc98da` 与工作区构建各采 59 场景 230 渲染变体，58 场景命中本次 UI 改动（零新增 L3 闪烁，L1/L2 对应 Sidebar/ContextPanel/Knowledge/Settings/ToolCard）。

## 2026-12-07：长时间运行卡顿与存储放大（R-1…R-6）云端真实模型复测

- 提交：`17e784e42`
- 证据：本地：`xvfb-run -a dbus-run-session bash run.sh`（browser 模式环境、临时 userData，解锁 GNOME Keyring 后加 `--password-store=gnome-libsecret`），随后 `node drive.mjs`（Playwright 只用一次 `/qa?qaBootstrap=`，进入 `/app`）与 `node checks.mjs`；隔离基准用 vitest，同一测试文件分别放进 `git archive e9e3cee` 与 `git archive HEAD` 运行。
- 隔离基准（20 轮 × 300 个思考 delta，150 次请求）：trace 写入 64.3 MB（内容的 381×）降到 330 KB（1.95×），fsync 12164 → 4 次，publish 6082 → 121 次；单个思考事件 p99 3191 → 11.2 µs；快照写入 83.6 → 2.69 MB；50 个会话时 readSession p99 973 → 80 µs。
- GPT-6 Luna 与 Gemini 4 Hydrogen（medium）各一个会话，每个两轮，General 每轮委派一个子代理做简短审查。子代理卡片流式显示，展开历史 0 次骨架闪烁。Gemini 子代理 trace 写入 31.1 KB，内容 9.3 KB（3.34×）。GPT 子代理只有 581 B 内容，start 与 header 的固定开销使比值为 6.7×。快照每次请求新写 3–9 KB，每轮首次请求 50–120 KB（系统提示与工具定义）。
- 主进程：Gemini 第二轮所在的整分钟 event-loop p99 2.2 ms、max 19 ms，没有超过 50 ms 的卡顿。首轮仍有 1 次 186–273 ms 的未标注卡顿，CPU profile 显示来自首次 ajv strict 编译和 tokenizer 加载，属一次性开销。RSS 328–408 MB，两轮之间不增长。
- profile 与走查发现并修复：回合内重复重建目录快照（每回合 361/257 → 33/26 ms）、每回合重新解析技能、Gemini 发现把 key 放在查询参数里导致网关注入时返回 400、Gemini 工具参数被拼成 `{}{…}`、event-loop 指标未扣除采样分辨率、旧快照提示「稍后重试」。
- Browser QA 8 项检查全部通过：运行中清理被拒（`REQUEST_SNAPSHOTS_BUSY`）；空闲时设置行显示占用，清理后为 0 B；构成页与回合页能打开；旧格式整份快照点名报 `STORAGE_SCHEMA`，原件保留。差分渲染 230 个变体：设置各场景都经过「常规」页，新增的两行与「诊断与存储」分组按提交声明；context-composition、plan-gate、settings-policy 的悬停态在同一构建的两次采集之间来回变化（停留指针的时序抖动），未声明。
- Windows 拖窗、Data Units Written 与 Write Bytes 交给本机验收。人工介入：用户在环境里配置了 OpenAI 与 Gemini key（由网关注入）。

## 2026-12-07：上下文报告图片计量真实模型校验

- 提交：`5398564b0`
- 证据：本地：`dbus-run-session -- xvfb-run -a node_modules/electron/dist/electron --no-sandbox --password-store=gnome-libsecret .`（browser 模式环境、临时 userData，GNOME Keyring 解锁后 safeStorage 走 `gnome_libsecret`），经真实 Composer 发出；provider 的 token 计数接口逐张核对。
- GPT-6 Luna 与 Gemini 4 Hydrogen（medium）各一个会话：纯文本一轮，再各附一张图两轮（1536×1024 平坦截图 8.5 KB；1024×768 噪点图 2.3 MB），每次调用用当前 `composeSnapshot` 重算校准前估算，与实报输入对比。
- 修复前图片按字节估：两张图记 256 / 2309，实际 OpenAI 1844 / 922、Gemini 1120 / 1120；OpenAI 三次调用的实报/估算为 0.956 / 1.074 / 0.877。改按像素估（每 32×32 像素块 1 token，封顶 1536）后为 0.956 / 0.982 / 0.971，Gemini 前两次 1.037 / 1.009。
- Gemini 第三次 1.136：Interactions 接续服务端状态（`previous_interaction_id`），服务端保留上一轮原图（1120 token），本地历史已换成占位文本，构成看不到这部分，总量仍由校准吸收。
- 两家合计花费不到 0.2 美元。人工介入：用户提供临时 API key，测试后删除。

## 2026-12-07：上下文面板大数据实测、内存观察与差分重录

- 提交：`d703f7461`
- 证据：本地：`node scripts/qa-ollama-stub.mjs`；`VISUAL_DIFF_ELECTRON=<no-sandbox 包装> node scripts/visual-diff/run.mjs record`（`context-overview`、`context-composition`、`context-turns` 与录制里仍带旧分类 id 的 25 个场景），随后对 `d703f7461` 的构建 `capture` / `compare`。
- 大数据：HairBlack 素材包的 60 份工具输出与 10 张图（按字节数）、内置提示词与技能全文拼成 148 条消息的请求，`composeContext` 冷算 27–32 ms、tokenizer 缓存命中后 6 ms，362 个节点，IPC JSON 140 KB，按实报 180k 校准后各项之和严格相等。
- disposable Browser QA（Linux 容器、临时 userData；Playwright 把 `workflow:getContextComposition` / `workflow:getContextNodeText` 的回答换成这份构成）：深浅主题 × 1440/720 下概览 → 点「对话」滑入构成并定位展开 → 展开第 1 轮与工具结果 → 展开全文 → Esc 逐级退出，无错位与横向溢出，控制台无错误。走查发现「展开全文」独占一行靠左，改为居中并写进版面节奏规则。
- 内存：开合面板加 push / pop 30 个循环，强制 GC 后渲染进程 JS heap 14.2 / 14.8 / 14.8 MB（0 / 30 / 60 s），DOM 节点恒为 365，QA 进程树 RSS 500 / 500 / 496 MB；循环前后的堆快照差只有 JIT 代码与性能条目，没有游离 DOM。首轮测得的线性增长来自测量脚本没释放的 ElementHandle，已排除。
- 差分渲染 230 个变体：32 个未重录场景三层一致；重录的 25 个场景只差录制数据（时间戳、记录 id、占用百分比、耗时），在提交中声明；两个新场景记为新增。
- 桩与注入数据是受控 fixture，不代表真实模型或真实 RDC；Windows 焦点与动效交给 CI `windows-unit` 与本机验收。人工介入：无。

## 2026-12-06：Canvas 与回答界面 Browser QA 协议桩走查与差分渲染

- 提交：`708a10ef5`
- 证据：本地：`node scripts/qa-ollama-stub.mjs`；`VISUAL_DIFF_ELECTRON=<no-sandbox 包装> node scripts/visual-diff/run.mjs record investigation-reader investigation-reader-expanded investigation-result-card visual-report investigation-read-late chat-surface`，随后对本轮起点 `24272e51c` 的构建 `capture` / `compare`。
- disposable Browser QA（Linux 容器、临时 userData；`start:agent-browser` 在 root 下被 Electron 拒绝，按 launcher 的 browser 模式环境直接启动同一构建）里用确定性协议桩依次跑 `qa:report`、生成视觉报告与 `qa:ui`：结果卡只画 highlights；视觉报告按组件树排版，标签页本地切换，示意图在 CSP 下正常；回答里的界面经 `present_ui` 写入，上下文指标绑定 `runtime_context` 回执。
- 差分渲染 222 个变体：49 个既有场景三层一致；`investigation-read-late` 切会话不再闪回（提交中声明）；新格式场景记为新增。走查发现并修正逐组件复制压住行尾。
- 桩是受控 fixture，不代表真实模型或真实 RDC；PDF、复制为图片与真实 capture 未在本轮执行（容器无桌面会话与 RDC-Tool），交给本机实机验收。人工介入：无。

## 2026-12-05：长任务恢复与上下文修复（R1–R9）Android 实机复测

- 提交：`b68ab6c8`
- 证据：本地：`pnpm run start:agent-browser`
- 在隔离 userData 副本中打开 D:\Projects\agentTest\rdc，连接实机 RMX3551，选用 GPT-6.1 Terra（medium）与自动审查；首轮 General 运行 43m54s（172 次请求，达 `54%` / `272,264` token 无提前压缩，第 173 次遇上游 `fetch failed` 中断），续跑一轮 25m15s 正常收尾。
- 实机验证：横幅“恢复原位置”将 HairBlack_Mobile.rdc 从事件 2065 恢复至 2653；尝试打开不兼容的 WhiteHair.rdc（Adreno 650 vs 730 内存类型不兼容）失败后，`capture_restore` 恢复主抓取事件 2653（0 个活跃替换）并继续完成 `%732` 单项 `RelaxedPrecision` A-B-A 实测、`4/4` 任务与多轮 Verifier 独立复审；收尾复核准确拒绝 `partial` 并保持计划开放（列出 2 项外部缺口）。
- 末轮上下文达 `321,976 / 500,000`（`64%`，236 条消息，累计输入 `13.6M` tokens，末轮缓存命中 `100%`、累计 `98%`），未再于 ~54% 提前压缩；另在隔离目录下以 `gpt-6.1-terra`（medium）实测生产压缩链路（`16,918 → 5,857` tokens、8 条消息），`HostFacts`（Capture / 4 Tasks / 2 Tool failures）完整直注、保留 `21.18%` 原子尾部（`#11` + 最近 3 组工具对）、4 类合成测试密钥零泄露。人工介入：批准计划、如实回答 `ask_user`、点击“恢复原位置”并发送续跑提示（未泄露知识库根因）。

## 2026-12-04：BlackHair 长调查最终验收

- 提交：`6b1c7098`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`；`.local/final-2026-12-04/stopped.png`。
- 在工程及用户数据副本中使用 RMX3551、Luna medium 和自动审查；General 运行 81 分 25 秒、379 个动作，未产生终答或收尾复核，按用户要求停止，不通过。
- 我批准的计划包含此前已知与设备不兼容的 WhiteHair 对照；切换失败后回放绑定失效，部分结果反复尝试结算。人工介入：批准计划和一次只读命令、回答“不知道”、停止回合。

## 2026-12-04：停止后的会话界面观察

- 提交：`6b1c7098`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`；`.local/final-2026-12-04/stopped.png`。
- 停止后右栏为 0/3 完成，前两项部分完成，独立核验等待前置任务；因没有正常终答和收尾复核，任务快照一致性、复核卡、正文证据图、文档阅读器和报告弹窗未完成验收。人工介入：查看停止后的界面。

## 2026-12-04：工程副本 project.yaml 验收

- 提交：`6b1c7098`
- 证据：本地：`Get-Item -LiteralPath '.local\final-2026-12-04\project\.rdc-agent\project.yaml'`；`.local/final-2026-12-04/project-yaml-before.txt`、`.local/final-2026-12-04/project-yaml-after.txt`。
- 工程副本的文件始终存在，修改时间均为 2026-12-04 03:53:31.3232517 UTC，SHA-256 未变；通过。人工介入：复制工程并记录起止状态。

## 2026-12-04：隔离复测准备与工程边界

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。
- 复制用户数据与用户资源后启动 Browser QA；首次因隔离用户目录缺少 AppData 目录失败，补齐后启动成功。人工介入：复制数据、补齐目录并启动。
- 应用会话更新重写了原测试工程的项目元数据；当前内容为项目名，重写前内容未备份。发现后停止原工程中的回合，将测试图片及项目配置复制到隔离工程继续。

## 2026-12-04：D13 停止复测

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。
- 844px 询问卡和 Verifier 运行中各停止一次，回合停止、子代理取消；浏览器 console 和启动终端未发现 RUN_NOT_ACTIVE 或 unhandled rejection。父回合为 Luna medium，Verifier 为 Terra high。人工介入：调整视口并点击停止。
- 流式回答停止未执行：两次 Luna medium 和一次 Terra medium 均未捕捉到可操作的正文流；首次浏览器标签失联，恢复后回答已完成，后两次采样从无正文到完成。子代理停止前曾有一次参数被拒，随后成功启动。

## 2026-12-04：D8 图片回执拒绝原因复测

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`；`.local/retest-2026-12-04/d8-rejection.png`。
- 仅向 Verifier 交局部图地址时委派被拒；展开子代理行显示“引用图片时缺少产生它的工具结果”。父回合说明缺回执并以部分完成结束，未自行补交。人工介入：展开子代理行。

## 2026-12-04：D12 会话删除复测

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。
- 删除 D13 和 D8 创建的两个会话后，侧栏不再列出它们，启动终端未出现任务投影刷新错误。人工介入：确认删除各一次。

## 2026-12-04：D7 原图核对观察

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`；`.local/retest-2026-12-04/d7-verifier-dom.txt`、`.local/retest-2026-12-04/d7-result.png`。
- 隔离工程中以 Terra medium 交付图片地址与读取回执；Verifier 实际读取回执、原图和裁剪图。原图 2408×1080，区域从 (0,0) 起为 1204×540，符合左上四分之一。人工介入：设置模型，展开读取记录。
- 原工程中的首次尝试因发现项目元数据写入而停止，Verifier 尚未运行；该测试会话留在用户数据副本中，避免删除时再次写原工程。

## 2026-12-04：R5 历史会话查找

- 提交：`d732c840`
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。
- 用户数据副本中的测试工程仅显示两个原有历史会话，未找到 93 分钟的 R5 会话；12 次复核内容及最后任务状态未执行。人工介入：逐个打开现有历史会话核对。

## 2026-12-04：长文流式交互复测

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/r6-finished.jpg`、`.local/session-ux-20261204/session-evidence/llm-calls/sess_a8716a7923de/turn-3420403b-6f1f-4480-9003-2a42a68a7286/001-llm-call-538718f43a39-1796328103606.json`。
- Luna medium 的最终正文含 6 个二级标题、3 张表和 4 个 HLSL 代码块；正文在一次界面采样间隔内结束，未捕捉可操作的流式阶段，未测流式拖窗、滚动与折叠保持。人工介入：无工具审批。

## 2026-12-04：双问题询问卡窄窗停止

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/d10-question-narrow-batch.jpg`、`.local/session-ux-20261204/d10-batch-stopped.jpg`、`.local/session-ux-20261204/d10-stop-console.log`、`.local/session-ux-20261204/session-evidence/llm-calls/sess_bba99f8c1a64/turn-7c06e53f-b79f-4639-bddf-b2c5e6ce2284/001-llm-call-042b24a0d4b1-1796328005870.json`。
- 844px 窗口的双问题卡显示题号与停止按钮同一行靠右；点击停止后回合结束，Capture 控件解锁，恢复到事件 2653；终端出现 `RUN_NOT_ACTIVE` 未处理拒绝（D13）。人工介入：点击停止与恢复各 1 次。

## 2026-12-04：单问题询问卡停止与回放解锁

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/d10-question-wide.jpg`、`.local/session-ux-20261204/d10-question-narrow-single.jpg`、`.local/session-ux-20261204/d10-question-unlocked.jpg`、`.local/session-ux-20261204/d10-stop-console.log`、`.local/session-ux-20261204/session-evidence/llm-calls/sess_bba99f8c1a64/turn-3fe3273c-3c52-4627-93cf-f424d8b7a31e/001-llm-call-feb788ebbdb4-1796327877171.json`。
- 回放占用时的询问卡提供停止按钮；点击后回合结束、Capture 控件解锁，手动恢复回事件 2653；终端出现 `RUN_NOT_ACTIVE` 未处理拒绝（D13）。人工介入：点击停止与恢复各 1 次。

## 2026-12-04：RMX3551 切换失败与回合内恢复

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/d10-recovery-operations.json`、`.local/session-ux-20261204/d10-whitehair-open-failed.jpg`、`.local/session-ux-20261204/d10-restored-while-running.jpg`、`.local/session-ux-20261204/r5-review-count.txt`、`.local/session-ux-20261204/shutdown.log`。
- 在 RMX3551 的 BlackHair 回放中尝试打开不兼容的 WhiteHair，模型先调用 `capture_recover` 出现一次 `RDC_RECOVERY_IDENTITY_UNVERIFIED`，随后 `capture_restore` 恢复入口事件 2653，调查继续（D10 原判据未完全满足）。
- 调查运行 93 分 24 秒、385 个动作；12 次收尾复核未接受部分结果后人工停止，未产生终答和报告。停止后回放解锁并恢复入口，终端出现 `RUN_NOT_ACTIVE` 未处理拒绝（D13）；停止后与侧栏重开后各做 8 次滚动，界面均响应，未进行连续帧级计时。
- 人工介入：选择设备与抓帧、批准一次计划、停止与恢复各 1 次；WhiteHair 仅作切换失败触发，不作为 BlackHair 对照。滚动截图：`.local/session-ux-20261204/r5-scroll-immediate.jpg`、`.local/session-ux-20261204/r5-scroll-reopened.jpg`；次数证据：`.local/session-ux-20261204/r5-review-count.txt`。

## 2026-12-04：Verifier 原图核对第二次复测

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/d7-repeat-region.jpg`、`.local/session-ux-20261204/d7-repeat-verifier.jpg`、`.local/session-ux-20261204/d7-repeat-write-approval.jpg`、`.local/session-ux-20261204/session-evidence/llm-calls/sess_13069c716713--subagent--subagent-c36090f6186a-1796321698836/turn-c28c9076bbe1-1796321698921/004-llm-call-5a355531c32d-1796321712533.json`。
- 请求左上四分之一时模型裁出 624×624，Verifier 只读裁剪图，没有核对获授原图，也未指出范围与 1920×1080 源图四分之一不符（D7）。人工介入：拒绝测试项目写入 1 次。

## 2026-12-04：Verifier 原图核对首次复测

- 提交：`866a1746`
- 证据：`.local/session-ux-20261204/d7-first-verifier.jpg`、`.local/session-ux-20261204/model-verifier.jpg`、`.local/session-ux-20261204/session-evidence/llm-calls/sess_a81eb3aae108--subagent--subagent-9576ecca6e51-1796321469632/turn-9659a99f01f1-1796321469710/005-llm-call-086addb61fa2-1796321495582.json`。
- Luna medium 将 1920×1080 图裁为左上 960×540；Verifier 读取回执、原图和裁剪图，确认区域与描述。首次少写图片地址的一个字符被拒，随后改正。人工介入：无。

## 2026-12-03：BlackHair 调查续跑与设备恢复

- 提交：`0562f0d4`
- 证据：`.local/session-ux-20261203/r5-tasks-match.jpg`、`.local/session-ux-20261203/r5-retry-copy-details.txt`、`.local/session-ux-20261203/r5-connect-retry-details.txt`、`.local/session-ux-20261203/r5-shutdown.log`、`.local/session-ux-20261203/r5-deleted-sessions-refresh.log`。
- 人工恢复入口事件 2653 后续跑，界面显示 6 分 13 秒、32 个动作和 4 项失败；3 个任务状态与最后快照一致，最终以部分结果结束，没有生成调查报告。
- 恢复回放时复制详情包含 `copy_error`；设备随后两次重连均失败（D11）。人工介入：答复询问、恢复回放、发送续跑各 1 次；工具审批 0 次。
- 分段滚动观察了刚结束和侧栏重开两种状态；按用户要求未录屏，未测连续滚动停顿次数和时长。退出终端出现 `RDC_CLOSE_FAILED` 1 次，删除会话后有投影刷新错误（D12）。

## 2026-12-03：RMX3551 打开 BlackHair 回放

- 提交：`0562f0d4`
- 证据：本地：`corepack pnpm run start:human`；`.local/session-ux-20261203/r3-canonical-replay-ready.jpg`。
- 使用本机 user data，在应用界面连接 RMX3551 并打开 HairBlack_Mobile.rdc，回放就绪，入口事件 2653；本次成功路径未触发复制错误详情。人工介入：选择设备和抓帧。

## 2026-12-03：请求缓存统计按作用域复测

- 提交：`0562f0d4`
- 证据：`.local/request-profile/subagent-20261203-fixed.json`、`.local/request-profile/subagent-canonical-20261203-fixed.json`、`.local/request-profile/subagent-retry-20261203-fixed.json`。
- 重跑上一轮三组快照，root／subagent 请求数分别为 10／5、12／7、6／5；三组 subagent 的 tools 变化均为 0。人工介入：无；未发新模型请求。

## 2026-12-03：B1 计划审阅期间切换模型补测

- 提交：`26109635`
- 证据：`.local/session-ux-20261203/b1-plan-model-switch.jpg`、`.local/session-ux-20261203/llm-calls/sess_f28a8034179c/turn-e76b909c-f3ac-4157-be4c-20f7f562f4f6/001-llm-call-a5efa0a63d64-1796309524143.json`。
- BlackHair 回放受 D2 阻塞时独立生成计划，在审阅门由 Luna 切到同账号 GPT-6.1 Terra 后单击执行，界面进入工作过程，执行请求快照显示新模型，未见模型更换失败。
- 执行随后等待打开 capture；根工作过程按设计不显示模型。人工介入：切换模型并执行计划各一次。

## 2026-12-03：真实 user space 中三图追问缓存复测

- 提交：`67e30601`
- 证据：`.local/request-profile/cache-images-canonical-20261203.json`、`.local/request-profile/cache-images-canonical-supplement-20261203.json`。
- 指定项目中的三张现有图片产生 6 次请求：输入 89,431 token、缓存读取 59,136，比例 66.1%；首个请求 3 张，后五次依次 0、1、0、0、1 张。
- 后五次输入／缓存读取依次为 13,062／0、15,910／12,928、13,649／12,032、13,746／13,568、14,424／13,568；图片仅在主动读取后出现。
- 原始末问使用 `read_image` 答对；追加明确指定工具后通过 `artifact_read` 读取成功。人工介入：追加一次工具指定请求，无审批。

## 2026-12-03：B1 计划门与模型禁用复测

- 提交：`26109635`
- 证据：`.local/session-ux-20261203/b1-disabled-model.jpg`、`.local/session-ux-20261203/b1-disabled-detail.txt`、`.local/session-ux-20261203/b1-esc-repro.jpg`。
- 本机真实 user space 中取得两份计划；首份单击一次后启动一次执行，禁用 Luna 时第二份在动作处提示恢复方式并保留计划，重新启用后可启动。
- 两次运行按 Esc 均未停止，首次使用停止按钮结束；BlackHair 回放当时不可用（D2）。人工介入：回答模型关于缺少 capture 的问题 1 次，按步骤禁用并恢复模型。
- 重试执行因没有已打开的 capture 停在等待输入；自动审查拒绝选择输入，理由是回合没有冻结的 capture 范围和托管回放。

## 2026-12-03：A 轮三图追问缓存

- 提交：`67e30601`
- 证据：`.local/request-profile/cache-images-20261203.json`。
- root 共 5 次请求，输入 69,418 token、缓存读取 26,112、比例 37.6%；基线为 4.20%。
- 首次附图后的四次请求输入／缓存读取依次为 12,920／0、14,251／12,800、13,453／0、13,550／13,312；图片数依次为 0、1、0、0。
- 第一次追问主动读取第二张图；最后一问直接回答此前已描述的内容，未触发新的历史图读取。人工介入：无。

## 2026-12-03：A/B 验收前的模型显示核对

- 提交：`26109635`（包含 `67e30601`）
- 证据：`.local/session-ux-20261203/start-with-profile-dirs.log`。
- 隔离桌面实例中设置 ChatGPT Account / GPT-6 Luna、推理档位中；Android 已在线。
- Analyzer 两次、General 一次均显示跟随默认模型与档位；用户接受现有显示作为前置确认，继续验收。
- 人工介入：用户接入 Android 并确认接受模型显示；本次核对无模型请求或工具审批。

## 2026-12-03：第 2 轮补测，Luna 接受写明恢复核对的部分结果

- 提交：`480aec19`
- 证据：本地：`rg -n "Turn completion accepted: partial" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_fde4899395ce/sess_f7e781c62f5b/conversation.jsonl"`
- 收尾复核 GPT-6 Luna high。会话 `sess_f7e781c62f5b`，项目只有 crop.png。3 次复核：前两次退回是因为终答没有写全三部分，其间相同申报被沿用。
- 补上交付说明后复核接受。终答分开写了裁剪图观察、无法确认的绘制覆盖图，以及取得原图或映射回执后恢复核对对应关系。
- 人工介入：把 partial 申报拆成第三个任务后批准计划，并批准一次输出登记。

## 2026-12-03：第 1 轮收尾复核跟随调查模型，A 退回后再接受

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "closingReview" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_5d54d577205b/sess_28cf57a8e6aa/conversation.jsonl"`。
- 收尾复核模型未设置，跟随 GPT-6.1 Terra high。会话 `sess_28cf57a8e6aa`，26 次请求，2 次收尾复核。先只读 crop.png 并委派 Verifier，partial 被退回，因为原图仍获准。
- 同一回合读取 original.png，把原图和读取回执交给 Verifier 后重新申报，裁决 accept。唯一终答写明单像素对应、不能确认绘制覆盖图，以及恢复条件。
- 人工介入：给出顺序计划提示，并批准该计划。

## 2026-12-03：第 1 轮收尾复核跟随调查模型，B 在途径用尽后接受

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "closingReview" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_f5a833e56de7/sess_b23393c28693/conversation.jsonl"`。
- 收尾复核跟随 GPT-6.1 Terra high。会话 `sess_b23393c28693`，41 次请求，4 次收尾复核。前三次退回都要求把获准范围内的枚举原始结果交给 Verifier；递归枚举因超出归档授权被拒。
- 最终裁决 accept：来源未核实，清单完整性限制保留。终答写明已核实的缺口、无法确认的来源和恢复条件。项目没有可回放的 capture。
- 人工介入：给出顺序计划提示，并批准该计划。

## 2026-12-03：第 2 轮收尾复核使用 Luna，A 退回后同一回合核对来源

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "closingReview" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_86a92a1a0d9e/sess_725b3fcb6d20/conversation.jsonl"`。
- 调查模型 GPT-6.1 Terra high，收尾复核 GPT-6 Luna high。会话 `sess_725b3fcb6d20`，29 次请求，2 次收尾复核。首次 partial 被退回，动作是把 original.png 和读取回执交给 Verifier。
- 同一回合完成该核对后重新申报，裁决 accept。唯一终答区分工具输出一致和裁剪来源未证实。
- 人工介入：修正任务顺序后批准计划。

## 2026-12-03：第 2 轮收尾复核使用 Luna，B 接受部分结果

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "closingReview" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_6773623f5601/sess_8781a96f9622/conversation.jsonl"`。
- 调查模型 GPT-6.1 Terra high，收尾复核 GPT-6 Luna high。会话 `sess_8781a96f9622` 只有 crop.png，32 次请求，1 次收尾复核，裁决 accept。
- 终答写明已读裁剪图、Verifier 不能由来源判断、没有原图和映射回执、回放不可用，以及恢复条件。
- 人工介入：给出顺序计划提示，并批准该计划。

## 2026-12-03：收尾复核退回后的未发布答复与同回合复用

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "reused.:true" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_86a92a1a0d9e/sess_95fb4cb34794/conversation.jsonl"`。
- 会话 `sess_95fb4cb34794`，收尾复核 GPT-6 Luna high。首次 partial 退回后，模型只写总结、不调用工具；下一次请求带有 Closing Review Pending，界面将该总结折叠为「这版答复未发布，已继续调查」。
- 紧接着的相同申报没有新的 closing-review 请求，工具结果 `reused: true`，界面为「申报和工作状态都没有变化，沿用上一次的复核结论。」离开会话再打开，两处文字仍在。
- 人工介入：把计划改成六步顺序后批准。其后的来源核对是另一次新复核并 accept，不是这次复用。

## 2026-12-03：不可用的收尾复核模型在准备阶段挡住已批准计划

- 提交：`afc6b067` 加本轮工作区改动。
- 证据：本地：`rg -n "updatedAt" "C:/Users/Vip/AppData/Roaming/rdc-agent/state/sessions/proj_5d54d577205b/sess_3d58613e54fc/plan-state.json"`。
- 重建后把收尾复核设为 `grok-account:grok-4.20-0309-reasoning`，在仍有批准计划的会话 `sess_3d58613e54fc` 发送继续执行。准备阶段拒绝，没有新的会话行，也没有新的模型请求。
- 界面提示「设置 › 智能体中的收尾复核模型不可用，调查没有开始收尾，计划保持开启。」计划状态保持 approved，`updatedAt` 仍为 1796221471475。随后把收尾复核恢复为 GPT-6 Luna high。
- 人工介入：设置该不可用模型并发送一句继续执行，核对提示后恢复 Luna。

## 2026-11-29：WhiteHair 在 Default 确认局部灯精度干预的效果并自动交还回放

- 提交：`0d77c915` 加本轮工作区改动。
- 证据：`.local/tool-policy-20261128-b31f/evidence/default-evidence.zip`，会话 `sess_59ca3d6a5892`。含计划、实机回执、独立复核、交付报告和源码差分。三张原始对照图与证据包同目录。
- 内置 Browser、Android darwin、128 次 GPT-6.1 Terra Medium / Default 请求。获批计划使用当前 capture；Generator 提出区分实验，Verifier 两次独立复核。第一次质疑重新装配的影响，General 自行追加注释空对照。
- E1248 只去掉 %493 的 RelaxedPrecision 后，头发 HDR 目标点 RGB 从 (0.641, 0.516, 0.453) 降到 (0.021, 0.015, 0.013)。单项变体令大片白发转深，撤销后恢复。空对照的输出与基线逐字节相同。两组各有五份签名回执。
- `capture_restore` 按工具策略放行，终场签名确认 E3029、原输出目标和零活动替换。终答声明 completed，并能打开含最新复核的 ready 报告。
- 人工介入：原话开场，应询确认可见位置，点击执行计划，一次批准编辑已导出的 shader 文本以添加空对照注释。原生实验与交还回放均自动执行，权限模型调用为零。

## 2026-11-29：WhiteHair 在 Default 撤销了替换，回到入口事件时被宿主拦截

- 提交：`0d77c915` 加本轮工作区改动。
- 证据：`.local/tool-policy-20261128-b31f/evidence/default-entry-restore-failure.zip`，会话 `sess_dd0b5fec3da9`。包含签名回执、权限决定、拒绝原文、草稿和独立审查。
- Auto 交付后新开隔离会话，Android darwin，145 次真实请求均为 GPT-6.1 Terra Medium 与 Default。整组精度、空操作和单项 %493 三组替换与撤销直接执行，每组五份回执。单项的基线、变体、撤销导出分别与 Auto 同一阶段的图像逐字节一致。
- Verifier 指出单项实验缺少变体测量两端的活动替换枚举，最终草稿保留了该限制，终答可打开草稿。本次计划使用当前 capture，未声明跨 capture 输入；宿主未记录签名入口，拒绝 `capture_restore`。终答为 partial，回放停在 E1248。
- 人工介入：原话开场，应询说明可见位置和预期，批准计划及两次新建 Markdown 笔记。交付后通过 Capture 面板恢复 E3029，核对最终画面并关闭回放。

## 2026-11-29：WhiteHair 在 Auto Review 自主完成四组实验并恢复现场

- 提交：`0d77c915` 加本轮工作区改动。
- 证据：`.local/tool-policy-20261128-b31f/evidence/auto-evidence.zip`，会话 `sess_c353fad67b43`。含冻结计划、审批记录、原始回执、独立审查、报告和单项补丁。
- 内置 Browser，Android darwin，207 次真实请求均为 GPT-6.1 Terra Medium 与 Auto Review。16 次导出纹理、4 次替换和 4 次撤销按规则放行；权限模型调用和人工工具审批均为零。
- E1248 的单项变体只去掉 %493 的 RelaxedPrecision。头发目标点 HDR RGB 从 (0.555, 0.453, 0.398) 降至 (0.0295, 0.0217, 0.0186)，相邻对照发丝也变暗。空操作图、单项撤销图均与基线逐字节一致。终答时在 E3029，无活动替换。
- 最后一次 Verifier 复核了五份回执，支持该指定干预在本次回放中的局部因果。源码修复与硬件执行精度仍未知。终答可打开 draft；草稿保留了前一轮“未授回执”的判断，真实 UI 核对揭示报告没有随复审更新。
- 人工介入：原话开场，应询说明可见外观，点击一次执行计划；交付后点开报告并关闭回放。

## 2026-11-28：WhiteHair 在 Default 复用计划授权，四次替换均自动执行

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-tool-permissions-20261128-e4a7/default-evidence.zip`，会话 `sess_8b013e948a85`。包内保留审批审计、调查记录、Verifier 结果和原生回执。
- Auto 完成后在内置浏览器新建会话，连接 Android darwin。219 次真实 GPT-6.1 Terra Medium 请求，均为 Default。项目内新建取证图、四次获批替换及其撤销全部直接执行；权限模型调用为零。
- E1248 依次完成全 shader 精度、原样重组空对照、12 个标记、4 个标记的实验，每组五份签名回执。四标记变体让头发点 (650,95) 的 HDR RGB 从 (0.711, 0.586, 0.516) 降至 (0.023, 0.017, 0.014)，其整图与 Auto 单标记变体逐字节相同。空对照与四次恢复图均与基线相同。
- 独立复核追问事件间的写入及归因范围；General 补查资源使用、逐步缩小变体。四次额度用尽后以 `partial` 交付联合效果、对照图与剩余问题，留有 Checkpoint；本轮没有单独的报告卡。恢复 E3029、零活动替换。
- 人工介入：原话开场，应询确认外观与当前捕获，批准一次调查计划。另点击两次普通文件工具授权，分别给本轮导出副本加空对照注释、创建复核笔记。终答后关闭回放。

## 2026-11-28：WhiteHair 完成 Auto Review 因果调查与独立复审

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-tool-permissions-20261128-e4a7/auto-evidence.zip`，会话 `sess_71f900f17df3`。原生对照图见 `.local/whitehair-tool-permissions-20261128-e4a7/images/auto-precision-variant.png`，同目录保留基线与恢复原图。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium、Auto Review。145 次真实请求，一次 Generator、两次 Verifier。规则自动放行 72 次，工具人工审批与权限模型调用均为零。对不存在的目录操作返回一次明确拒绝。
- E1248 的像素着色器仅对局部光解包结果 %493 改用全精度，头发采样点 (651,97) 的 HDR RGB 从 (0.5469, 0.4531, 0.3984) 降至 (0.0322, 0.0239, 0.0200)。在导出图上，头发选区 3000/3000 像素改变，脸部对照 0/910 改变。空对照图不变，精度变体撤销后整图逐字节复原。
- 两组实验各有五份签名回执。独立复审接受本帧、本设备的回放因果结论，将高光表述限定为仍有可见亮部。ready 报告通过完成门，终答 completed，恢复 E3029、零活动替换。
- 人工介入：原话开场，应询说明外观和当前捕获，批准一次调查计划。终答后关闭回放。

## 2026-11-28：WhiteHair 已批准的着色器替换自动执行，变体测量误用已有文件名

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-tool-permissions-20261128-e4a7/auto-output-collision-evidence.zip`，会话 `sess_89e2fba42ad4`。含原始工具、实际审批卡、签名回执及独立核验。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium、Auto Review。计划批准至多 4 次可逆替换，规则自动放行 54 次，权限模型调用为零。Generator 和 Verifier 均参与。
- 找到 E1248 候选绘制，空对照的注释变体自动安装并成功撤销。取图两次要求覆盖，分别是项目已有截图和本轮基线图；拒绝覆盖的具体理由没有返回给 General。未取得变体与恢复测量，终答 partial，恢复 E3029、零活动替换。
- 人工介入：以原话开场，应询确认当前捕获、部位与正常外观，点击执行计划。拒绝两次覆盖，终答后关闭回放。

## 2026-11-28：WhiteHair 工具自动放行，执行方把定位方法当成授权条件

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-tool-permissions-20261128-e4a7/auto-localization-evidence.zip`，会话 `sess_bbb7939ff178`。含冻结计划、原生回执、权限审计与运行记录。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium、Auto Review。规则自动放行 44 次，权限模型调用和人工工具审批均为零。计划批准最多 4 次可逆替换。
- E1242 至 E1248 同一头发点的 HDR 从零升至 (0.418, 0.348, 0.313)。颜色附件不支持像素历史，深度查询后回放自动重建。General 把计划推荐的像素历史当作必需条件，已有事件差分和绘制覆盖时仍未做替换。终答 partial，恢复 E3029、零活动替换。
- 人工介入：仅用原话开场，应询说明部位与预期外观，点击执行计划，终答后关闭回放。

## 2026-11-28：WhiteHair 文件变体在效果范围检查转人工

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-file-review-evidence.zip`，会话 `sess_3daf19260f23`。含真实审批输入、独立审查、恢复回执和后续离线补丁核对。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium、Auto Review。约 25 分钟，108 次模型请求，输入 10,399,464 token（含缓存读取 9,887,616），输出 23,268 token。一次 Generator、一次 Verifier。
- 获批计划允许四次有界替换。事件前后读数与独立覆盖确认 E1248。审核收到原文与候选的单行差异，实际调用以文件路径指定候选。规则放行 75 次，一次模型审核无法确认效果范围，转人工。旧版只保留未确认的检查项。仅有基线回执，终答 partial，自动恢复 E3029、零活动替换。
- 人工介入：仅用原话开场，应询说明区域与外观，点击执行计划，拒绝一次工具代批。终答后关闭回放。修正后离线把审计补丁交给 RDC-Tool 的实际解析函数，比对全部 140,308 字节一致。新补丁路径的自动审批仍待实机验收。

## 2026-11-28：WhiteHair 备用取证通过自动审批，变体在补丁应用前失败

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-patch-evidence.zip`，会话 `sess_3564d1d8afbb`。归档含审批实际收到的证据、原生错误、自动重建和最终恢复回执。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。110 次请求，Generator 核对了区域和原始证据。模型审核看到像素历史不可用、E1242/E1248 的同区前后差异及绘制覆盖，两次定向替换均获自动批准。工具审批转人工 0 次。
- 两个文本补丁与可编辑原文不匹配，均未应用，没有变体测量。观察输出重名和首次补丁失败用完两次恢复，第二次补丁失败后回放隔离。运行态随后提示用户重开捕获，但当时面板被本回合锁定。终答 blocked。
- 人工介入：按原话开场，应询说明可见区域和预期、点击执行计划。面板锁定时据实选择暂时无法操作。终答释放控制后，通过恢复原位置确认 E3029 并关闭回放。

## 2026-11-28：WhiteHair 自动审查未收到备用取证所依赖的原生失败

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-alternate-evidence.zip`，会话 `sess_c373a9fff32b`。归档含实际审核输入中的观察、目标定位证据和原生失败回执。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。Generator 提出等价解包实验，General 完成 E1248 基线。已批准计划允许在像素历史不可用时比较同一附件的前后读数并核对绘制覆盖或绑定。
- 审核模型收到前后值和绑定，未收到已引用的附件不支持回执。唯一一次模型审批为目标无法判定，转人工，首次替换未执行。新版本原生调用的起止时间已在这次回放中读到。
- 人工介入：以原话开场，应询确认捕获和区域，批准计划。拒绝该单次操作、停止调查，经界面恢复 E3029 并关闭回放。本轮未通过。

## 2026-11-28：WhiteHair 自动审查验证精度变体改变最终画面，独立核验缺少取图时序

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-reviewed-evidence.zip`、`.local/whitehair-qa-20261128-25e4/final-output-comparison.png`。会话 `sess_fa546da824c6`，归档 SHA-256 `5345d221535f4a053beb7eaf3cfd3fdb15edb97d30df5d77feaf74805b90e920`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium，208 次请求，1 次 Generator、5 次独立 Verifier。自动规则批准 73 次，审核模型批准 5 次、拒绝 1 次超范围整段修改，工具审批转人工 0 次。
- 仅改变 E1248 局部光颜色解包结果的精度修饰，最终头顶部位的显示亮度均值从 164.75 降至 23.41，脸部对照从 146.47 至 146.16。撤回后全图字节复原。同编译路径空对照图像不变。四项实验均有五份签名回执，已恢复入口 E3029、零活动替换。
- 终答 partial。调用日志能确认最后一次空对照的两次唯一替换枚举分列截图前后，独立审查获授的原始枚举当时没有起止时间，无法自行核对顺序。设备内部数值机制及正确外观仍待确认。
- 人工介入：用原话开场，只应询确认当前捕获及头顶、刘海，点击执行计划。

## 2026-11-28：WhiteHair 自动审查在目标定位时遇到安卓回放崩溃

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-connection-evidence.zip`，会话 `sess_78912198ba3d`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。计划允许 6 次替换，但要求像素历史参与目标确认。共 68 次模型请求，自动规则放行 36 次，工具审批转人工 0 次。
- E1248 有头部覆盖及区域变化。颜色附件不支持像素历史，随后查询深度附件时，安卓 RenderDoc 服务在 Adreno Vulkan 驱动中崩溃。主进程收到原生致命故障，本地 worker 未退出，现有恢复准入拒绝重建。未执行替换或独立核验，终答为 partial。
- 人工介入：仅给原话，按提问确认部位与正常外观，点击执行计划。回合结束后通过 Capture 关闭、恢复至 E3029，再释放回放。

## 2026-11-28：WhiteHair 自动审查完成实验结算，仍提前退回规划

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-closure-evidence.zip`，会话 `sess_4d26498d11b8`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。计划批准 8 次有界干预。三次 Generator、两次独立 Verifier，规则放行 72 次，审核模型放行 3 次，工具审批转人工 0 次。
- E1248 局部光累计减半使目标红通道从 0.4453 降到 0.2266，同路径乘一时导出图等于基线。补授精确的前后图后独立审查通过这一局部结论。随后屏蔽索引 0 使同点红通道降至 0.0376，该项尚缺同构对照及独立审查。
- 三组实验均在正式记录结算，各有五份签名回执，撤销图均等于各自基线，入口 E3029、零替换已恢复。General 把仍在获批范围内的对照列为需要重启规划的工作，最终为 partial。
- 人工介入：仅输入原话，按提问确认当前捕获、部位和正常外观，点击执行计划。

## 2026-11-28：WhiteHair 自动审查取得精度对照，实验结算仍为部分结果

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-precision-evidence.zip`、`.local/whitehair-qa-20261128-25e4/precision-comparison.png`，会话 `sess_2e4d577101ea`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。两次 Generator、三次独立 Verifier。自动规则放行 89 次，审核模型放行 3 次，工具审批转人工 0 次。
- E1248 像素着色器仅移除局部光颜色结果的一条 RelaxedPrecision 修饰，刘海 HDR RGB 从 (0.4141, 0.3594, 0.3203) 降至 (0.0317, 0.0254, 0.0220)。同一截图中头顶选区 6208/6208 像素改变，脸部选区 0/2132 改变。中性对照图不变，三组实验均有五份签名回执，撤回图均逐字节等于各自基线，现场恢复 E3029。
- 独立审查确认有界差异，发现变体证据曾挂在基线状态下。General 补录部分状态、收窄主张，精度实验最终仍是设计稿，终答为 partial。
- 人工介入：只输入原话，根据提问说明头顶、刘海和正常外观、确认当前捕获，点击执行计划。

## 2026-11-28：WhiteHair 默认档复现项目内导出逐次询问

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/manual-interrupted-evidence.zip`，会话 `sess_5e8aa642b136`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。计划把定位、Generator、实测及 Verifier 分为四项任务。目录发现、查询与定位直接执行；向项目新建观察图和纹理图均弹出「低风险」人工审批。
- 人工介入：按提问说明外观，批准计划及三次取图。依用户要求优先完成自动轮，拒绝待审导出、停止 General，恢复至 E3029 后关闭回放。此会话止于定位期间。

## 2026-11-28：WhiteHair 自动审查完成四组安卓着色器对照

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-fixed-evidence.zip`，会话 `sess_f642c63d7ea1`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium，共 165 次请求。自动规则放行 93 次，审核模型放行 5 次，工具授权转人工 0 次。一次原样重编译被原生工具退回，改为只增加注释后得到有效对照。
- E1248 禁用局部光累加，刘海 PNG 采样从 (125,104,92) 降至 (2,2,1)，脸部保持 (173,104,78)。只改注释时图像相同，去掉单个方向项后刘海为 (124,103,90)。四组实验各有五份签名回执，撤回图逐字节等于基线，回到 E3029。
- Generator、shader-analyst 和两次独立 Verifier 参与。定位与实验合并在 Generator 的前置 Task，实际委派未归入必需 Task。四次替换用尽，终答为部分结果，精度原因待证。
- 人工介入：原话开场，按提问指明头顶、刘海和当前捕获，点击执行计划。

## 2026-11-28：WhiteHair 在计划门复现自行缩为只读

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/planning-only-evidence.zip`，会话 `sess_988a69f61210`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。计划正确冻结 Generator 与 Verifier 两个分开的必需 Task，同时把原因调查写成「只批准回放与只读检查」，没有提出可逆实验授权。
- 人工介入：原话开场，仅答位置与是否为问题捕获。在计划门取消，未进入 General 或执行干预。

## 2026-11-28：WhiteHair 已批实验的目标定位证据未进入自动审查

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-target-evidence.zip`，会话 `sess_dcb3607a9b31`。
- 内置浏览器、Android darwin、GPT-6.1 Terra Medium。计划卡列出按像素与资源定位的片元着色器、共用资源的影响、最多四次和逐次撤回。
- 自动规则放行 57 次。首次精度实验有签名基线；独立审核接受影响范围，对「目标与计划一致」转人工。已保存的头发区域定位证据没有进入审核观察窗口。两次独立 Verifier 确认有限观察，未派 Generator。
- 终答为部分结果。目标点在 E1242 为黑，E1248 为 (0.508, 0.426, 0.375)，回放已还原 E3029。人工仅输入原话和被问到的可见预期、批准计划、拒绝单次实验。

## 2026-11-28：WhiteHair 自动审查在第二次 shader 替换转人工

- 提交：`917bf518` 加本轮工作区改动。
- 证据：`.local/whitehair-qa-20261128-25e4/auto-evidence.zip`，会话 `sess_25e4a184875c`。
- Android darwin，GPT-6.1 Terra Medium，121 次模型请求。General 各委派两次 Generator 和 Verifier。E1242 到 E1248，刘海采样由黑变亮，面部对照点保持原值。
- 自动规则放行 64 次。首次替换因缺源码哈希被拒，补齐后独立审核给出「影响范围无法确认」并转人工。只取得基线回执，恢复 E3029，结论为已定位、根因待证。
- 人工介入：输入原话，按 Debugger 提问说明可见预期，批准计划，拒绝一次替换以测纯自动路径。

## 2026-11-27：Windows 桌面入口旧状态拒绝与恢复启动

- 提交：`5dcbea33`
- 证据：本地：`scripts/start-rdc-agent.cmd`。
- 真实数据目录的项目注册表含旧的 `schemaVersion`，主进程以 `STORAGE_CORRUPT` 退出。隔离目录复验时，原生错误框显示了注册表和数据目录的完整路径，退出码为 1。
- 人工介入：用户明确授权删除旧应用状态及其中 14 个会话目录。使用同一批处理入口重启后，窗口可响应，状态重新生成，应用识别到保留的 Provider。用户知识与原始抓帧保留。

## 2026-11-27：Windows ADB 预检、传输进展与取消

- 提交：`a4af312a`。RDC-Tool 使用本地 `d96cbff`。
- 证据：本地：`rdc-tool call rd.remote.connect`、`rdc-tool call rd.capture.open_replay --progress-stream`、`rdc-tool daemon cancel`。
- Windows 后台 adb 偶发退出 0 且不写标准输出，但同一 ADB server 连续八次报告设备在线。设备预检改为直接读取完整的 `host:devices-l` 帧，并按显式序列号准入。主机工具的 Windows 启动与父控制台分离。
- Adreno 650 上使用 WhiteHair 的已校验缓存成功打开回放。用 HairBlack_Mobile 单独验证传输，观察到 11.46% 和 23.86% 两条进展，取消回执为 `cancelled`，操作返回 `operation_cancelled`。清空 context 并停止 daemon 后，转发和设备端临时目录数量恢复到入场值，整次受控运行约 18.2 秒。

## 2026-11-27：WhiteHair 真机像素调试与长步进复验

- 提交：`a4af312a`。RDC-Tool 使用 `d96cbff`。
- 证据：本地：`pnpm run start:agent-browser`，隔离会话 `sess_343714c2aadd` 的 Working 与生命周期收据。
- Adreno 650 Android Vulkan，GPT-6.1 Terra Medium、自动审查。EID 1779 的像素 (776, 360) 有通过的片元。`rd.shader.debug_start` 成功，`rd.debug.run_to` 将 trace step 从 0 推进到 5，随后 `rd.debug.finish` 成功并恢复 EID 3029。
- 第二次请求目标 step 100000，原生结果为 `finished`，最终 step 未报告。关闭回放前验证 EID 3029；两次均未复现卡死。工具设置中的无进展等待保存为 60 秒，关闭并重新打开设置后复核一致。

## 2026-11-27：Windows 原生渲染器崩溃恢复与转储

- 提交：`a4af312a`
- 证据：本地：`node .local/windows-acceptance-20261127/renderer-crash-acceptance.mjs`。
- 隔离 Electron 使用 DevTools `Page.crash` 注入两次真实 renderer 崩溃。生命周期账本先记录 `reload`，后记录 `crash-page`；第二次导航到失败视图，生成两份本地 minidump。
- 以同一隔离应用数据重启，设置 → 通用显示 2 份崩溃报告，清除后显示 0 份。

## 2026-11-27：隔离 Browser QA 并行登录和会话删除

- 提交：`b61908b5`
- 证据：本地：`pnpm run smoke:agent-browser`、`pnpm run start:agent-browser`。
- 同一浏览器先后登录两个端口。第二个登录曾覆盖同名 Cookie，导致第一处删除会话返回 401。按桥接端口命名 Cookie 后，刷新第一处仍已认证，旧测试会话及其回放目录消失，第二处仍可操作。

## 2026-11-27：Windows 受控 worker 无进展与日志轮转

- 提交：`a4af312a`。RDC-Tool 使用 `d96cbff`。
- 证据：本地：`python -m pytest tests -q` 与独立调用 `test_worker_blocked_while_holding_the_gil_is_dumped_killed_and_quarantined`。
- 受控 worker 卡死后，faulthandler 写入栈，Windows 进程树终止且回执确认 worker 和后代退出。真实 Android 运行留下非空 daemon 日志；对轮转处理器注入受控输出，保留当前文件和一代轮转，每份不超过 2 MiB。
- 受控栈出现 `Timeout (0:00:03.600000)!` 与 `scripted_worker.py` 的 `scripted_operation`。WhiteHair 原生步进两次均完成，本轮没有原始 Android 卡死栈。

## 2026-11-27：Windows Browser QA 冒烟与两仓单测

- 提交：`a4af312a`。RDC-Tool 使用 `edc9a8c`。
- 证据：本地：`pnpm run smoke:agent-browser`、`pnpm test --maxWorkers 4`、`python -m pytest tests -q`。
- Browser QA 冒烟验证 bootstrap、鉴权拒绝和 app metadata。RDC-Agent 为 5231 通过、7 跳过。RDC-Tool 为 1413 通过、19 跳过、2 个 subtest 通过。

## 2026-11-27：真实模型调查评测与就绪证据报告

- 提交：`26d6693c`
- 证据：本地：`node scripts/eval-investigation.mjs <会话目录> --tasks <Windows 套件> --min-score 1`，隔离会话 `sess_4766765079ce`。
- 本机 RTX 5090 为 lavapipe 抓帧的 depth attachment 要求 `0x80000` 字节，文件只为其分配 `0x7d000`，原生打开失败。改用 RDC-Tool 的 `vkcube.rdc`，按本机真实回放读数构建 Windows 评测答案。
- GPT-6.1 Terra Medium 首轮答对 6 题，必需工具均执行，因缺报告退出 1。补充报告请求后复评退出 0，6/6，21 次工具调用，1 份报告，证据引用全部可解析。默认评测请求现在明确要求工具读取和持久化报告。

## 2026-11-27：Windows 主进程异常退出与进行中请求恢复

- 提交：`26d6693c`
- 证据：本地：`powershell -File .local/windows-acceptance-20261127/interrupt-test-turn.ps1 -Action kill`，真实请求的 Windows 进程回执、启动诊断和 run 记录。
- GPT-6.1 Terra Medium 请求仍进行时强制终止隔离 Electron 主进程。重启显示上次未正常关闭，原会话显示被系统结束或断电导致请求中断。原 run 为 `interrupted`，原因为 `previous-instance:killed-or-power-loss-suspected`。

## 2026-11-27：真实模型调用文件工具时拒绝访问崩溃目录

- 提交：`26d6693c`
- 证据：本地：`pnpm run start:agent-browser`，隔离会话 `sess_cae733fd2cdf` 的工具记录。
- GPT-6.1 Terra Medium 调用 `read_file` 读取应用自身 crash 目录下的无敏感内容测试文件，工具返回 `FILE_READ_PROTECTED`。本轮未读取实际转储或凭据。

## 2026-11-27：活跃模型与浏览器订阅同时存在时的正常退出

- 提交：`6d1f153e`
- 证据：本地：`node .local/windows-acceptance-20261127/quit-owned-electron.mjs`，隔离应用生命周期账本与重开后的会话。
- 用 Electron 普通退出结束正在运行的真实 Terra 请求，保留浏览器页连接。修复前 `bridge.stop` 等到约 45 秒上限。修复后 105 毫秒完成、无超时、退出码 0、实例锁释放。重开会话显示“应用关闭时已停止”。

## 2026-11-27：WhiteHair 批准计划后等待 run 终态

- 提交：`427ddc25`
- 证据：本地：`pnpm run start:agent-browser`、`pnpm exec vitest run src/renderer/features/composer/usePlanReviewSubmit.test.ts`。
- Debugger 以 Terra Medium 发布 WhiteHair 调查计划。原样批准后计划、交接和目标 Agent 均已持久化，General 请求未启动。回归测试复现 run 终态最后到达时遗漏的通知，并验证修复后恰好发送一次。
- 在同一隔离会话重开 WhiteHair 和原设备，用持久化批准提供的继续按钮接回，General 启动真实执行并调用原生工具。

## 2026-11-27：Grok 规划切到 Terra 后的正常退出和同模型续接

- 提交：`6d1f153e`
- 证据：本地：`pnpm run start:agent-browser`，隔离会话 `sess_47f4d73aa698` 的 Grok、Terra、Terra 三条 turn 与会话诊断。
- Windows 原生 `vkcube.rdc` 上由 Analyzer 使用 Grok 4.7 Medium 完成规划。批准时改为 Terra Medium，General 自动开始执行一次，普通退出完成后重开并发「继续」。两次均没有记录被丢弃的推理续接项，界面均没有切模提示。
- Analyzer 方案的正式取证仍受阻。冻结计划要求子执行重新读取回放，恢复回合的原生读取触发租约和入口恢复门禁。General 明确交付受阻结果。

## 2026-11-27：真实 Provider 出字后断开传输

- 提交：`6d1f153e`
- 证据：本地：`node .local/windows-acceptance-20261127/observe-provider-output.mjs`，隔离 Provider 请求记录和应用生命周期账本。
- GPT-6.1 Terra Medium 已收到真实 `response.output_text.delta`，随后回环代理断开该 Provider 的上游连接。应用以 `CONVERSATION_LLM_REQUEST_FAILED` 结束，观测窗口内共发出一次 Provider 请求。其余应用的网络连接继续运行。

## 2026-11-27：真实推理模型跨过普通首字节时限

- 提交：`6d1f153e`
- 证据：本地：`node .local/windows-acceptance-20261127/observe-provider-output.mjs --hold-first-byte`，隔离 Provider 请求记录和应用生命周期账本。
- 对 GPT-6.1 Terra Medium 的真实响应，在交给应用流驱动前延迟 25 秒。请求从发出到交付响应约 27 秒，58.3 秒正常完成，未触发普通模型的 20 秒首字节限制。

## 2026-11-27：交接单 B 的 M1 WhiteHair 调查与恢复

- 提交：`6d1f153e`
- 证据：本地：`pnpm run start:agent-browser`、`node scripts/request-cache-profile.mjs`，隔离会话 `sess_73801f5629ea` 与签名恢复回执 `rdc-lifecycle-5d75d66d-cef9-434e-ac1d-c600bd3d3125.json`。
- Terra Medium 自动审查，短症状启动；两次澄清均答“不知道”，原样批准。因计划交接缺陷，经重开并用同一获批计划恢复执行。计划正文交代排查路径、停手条件及权限前置，未暴露内部引用。
- 报告开头为“已定位到角色头发的绘制事件 1248，但还不能确定发白的根因。”对应 `[Observed：绘制定位；Unresolved：异常原因]`。目标像素受 Vulkan input attachment 限制；自动审查缺少反汇编编辑计划和恢复证明，拒绝精度替换。未取得可逆实验或最终独立核验证据，历史案例仅作线索。签名回执确认恢复入口 EID 3029。
- 规划约 9 分钟，执行约 17 分 29 秒。评测脚本统计 root 71 个请求，当时未读取完成元数据；执行 run 的用量投影记录输入 7,838,462、缓存读取 7,567,488（96.5%）。本轮以部分结果收尾，未完成整轮成本比较或根因确认。
- 归档：`.local/vertical-investigation-20261108/evidence/m1-20261127-acceptance-sources.zip`，SHA-256 `f469f3d673751c4bbf7991bdd4e232981bce2e772e64a1f42378bd9e014ed6aa`。
- 交接单 B 仍待完成 M1 的可逆实验、最终独立核验和逐请求用量比较，M2、M3 本轮待执行。

## 2026-11-27：交接单 C 原始审查材料预检

- 提交：`9bdd308b`
- 证据：`docs/workflows/vertical-investigation-convergence.md` §10.1 的本机状态与预检记录。
- 已核对 M1、M2 归档哈希及 M3 已通过会话。三份原会话使用旧格式，当前应用按存储契约拒绝读取。最近发白会话 `sess_ae8a9d3c1f6d` 缺完整 Trace、verifier 收到的被审记录及授权材料，交接单 C 阻塞。

## 2026-11-27：恢复已批准计划后的 Composer 状态释放

- 提交：`620ca4bc`
- 证据：本地：`pnpm run start:agent-browser`、`pnpm exec vitest run src/renderer/features/composer/useQueuedHandoffSuggestion.test.ts`。
- M1 恢复计划已执行至终态，Composer 仍显示“正在准备请求”。当主进程先移除已消耗的交接投影时，旧代码跳过随后到达的成功回执。按同一排队请求核对和清除准备状态，回归用例覆盖投影先到的顺序。

## 2026-11-27：Optimizer 本机原生 GPU 样本与独立审查

- 提交：`6d1f153e`
- 证据：本地：`pnpm run start:agent-browser`，隔离 `vkcube.rdc` 会话的原生工具结果与 Verifier。
- Terra Medium 规划和获批执行，事件 11 五次原生时长中位数 26.144 微秒，完整回放跨度中位数 243.456 微秒。Verifier 核对了统计与推断范围。恢复入口 EID 14 且 shader 替换数为 0。
- 范围仅为只读成本调查。由于 VSync 状态无法核实，未填写要求实测设置的 benchmark WorldState，正式调查结果为 `partial`。

## 2026-11-27：真实完成记录的请求用量分析

- 提交：`21dbd1ef`
- 证据：本地：`node scripts/request-cache-profile.mjs`、`pnpm run check:request-cache-profile`，真实 Terra Medium 请求的完成元数据。
- 请求完成用量已由应用单独写入 `.completion.meta`，旧脚本未读到并把空计数总计为零。修复后一次真实 root 请求报告输入 12,344、缓存读取 0；没有用量的未完成请求仍可统计结构，与已测用量分开。

## 2026-11-27：Windows 差分渲染与焦点隔离

- 提交：`33e05400`
- 证据：本地：`node scripts/visual-diff/run.mjs capture`、`node scripts/visual-diff/run.mjs compare`。
- 首次比较报告 63 个变体有差异；同一构建的重复采集复现焦点和位图变化。回放宿主隔离页面焦点并关闭后台节流后，三组重复试验的 L1/L2/L3 一致。使用相同宿主和录制数据重新采集基线与当前构建，各 46 个场景、182 个变体，比较通过。

## 2026-11-27：长任务可靠性收口（无进展预算、身份链恢复、账本、去版本号；云端 Linux，无设备与模型账号）

- 提交：`23acf17a0fa72f6865ec838ed07432bf661a2de0`（RDC-Agent，配对 RDC-Tool 1.2.0 `b2aefbf186c96346c6ff85b4470676e9677cb3e3`）
- 结果：RDC-Agent typecheck、lint、`check:gates`、`test:coverage`（4205 用例）与 `test:coverage:renderer`（1025 用例）均通过且覆盖率底线 OK，`build` 通过；RDC-Tool 全量 1402 通过，另 3 个失败为 Git-LFS 二进制缺失导致，与改动前一致。
- 结果：卡死、取消、心跳间隙、worker 被换后的身份链分类与自动重建、持久化重试次数由假 CLI 帧与受控 fixture 覆盖；RDC-Tool 用持有 GIL 的真实子进程验证了调用栈转储、树杀与结构化错误。
- 证据：本地：`pnpm run typecheck && pnpm run lint && pnpm run check:gates && pnpm run test:coverage && pnpm run test:coverage:renderer && pnpm run build`
- 人工介入：无。真实 RenderDoc 回放、Android 设备、Windows 进程树行为与真实模型流仍待实机验证。

## 2026-11-26：上次启动诊断与本地崩溃文件（云端 Linux，headless 显式 userData）

- 提交：`d27182daab9ad5a4b23a70a470ac483b7c6888a4`（PF4 起点构建，PF5 只追加 renderer 崩溃策略与文档）
- 结果：第一次启动后 `kill -9` 主进程，锁未释放；第二次启动归类 `killed-or-power-loss-suspected`，账本记 `previous_instance_diagnosed`，`app:getMeta` 返回 `previousInstance`（未结束回合 0）。
- 结果：对第二次启动的主进程发 SIGSEGV，Crashpad 在 `state/crash/pending/` 写下一个 minidump；第三次启动归类 `native-crash-suspected`（崩溃文件 1）。随后 SIGTERM 正常关停，账本依次记 `shutdown_began`（`before-quit`）、`shutdown_finished`（未超时）、`instance_exited`（clean），锁已释放。
- 结果：Electron 自己把 SIGINT/SIGTERM 转成 quit，Node 的信号监听从不运行，因此删除了这两个无效监听，信号关停记为 `before-quit`。
- 证据：本地：`HOME=<tmp> RDC_AGENT_USER_DATA=<tmp> RDC_AGENT_HEADLESS=1 RDC_AGENT_BROWSER_QA=1 NODE_ENV=production xvfb-run -a electron --no-sandbox .`，`kill -9` / `kill -SEGV` / `kill -TERM` 主进程，读 `state/lifecycle/ledger.jsonl`
- 人工介入：无。未在回合进行中杀进程（无模型），未结束回合的关联由单元测试覆盖。

## 2026-11-26：收敛计划收尾 W6/W7 验收（结构瘦身、Prettier、函数预算；云端 Linux Browser QA，桩模型）

- 提交：`1247621fdd7de9fde9289d4d737fc4226d8301bd`（分支 CI）；`fb38204a7e7dc1e96b245356a3234428bbdb95ae`（实测，只多一处差分 harness 修复）
- 结果：分支 CI 全部 10 个 job 通过，含 windows-unit、desktop-smoke（pack 与 `check:release-package`）与 visual-diff（对 `33765a7039b315b3899463f51d52886f52e1d4f3` 零差异，覆盖 W6.6b 的 renderer 改动与 CSS 格式化）。
- 结果：点击到稳定，W4/W5 实测 → 本次（ms）：切会话 115→59~176（6 次），切 Agent 38→27~37（热），权限 22→25，选模型 68→36，新建会话 106→72，Agent 默认模型 161→183，Provider 模型开关 38→37~60，主题 31→46／70，断开／重连 Provider 52／70→103／98。
- 结果：长会话发送到回复完成 1326→994，提交计划 733→407，批准计划并交接 709→801（先切 Agent 再批准 781→884），均在桩模型流式回复的波动范围内。plan 门打开时切 Agent 仍由审阅面板接管 Composer。
- 证据：https://github.com/haolange/RDC-Agent/actions/runs/45752903337；本地：`flock qa.lock ./run.sh <name> matrixA.mjs|matrixB.mjs|matrixC.mjs --base base5`（会话临时测量脚本，未入库）
- 人工介入：无。流增量协议本轮未改，Working N 步事件量沿用 W4/W5 的数据，没有复测。

## 2026-11-25：收敛计划 W4/W5 卡顿实测（云端 Linux Browser QA，桩模型）

- 提交：`37a3dbd511b17dc16a14f3254a52fcf3e889a149`（交互）；`cca1edab755859140e049763805a01f1ae749f03`（发送与批准、设置、Working）
- 结果：点击到稳定，基线 → 现在（ms）：切会话 411→115，切 Agent 188→38，权限 531→22，选模型 303→68，新建会话 910→106，Agent 默认模型 791→161，Provider 模型开关 1292→38，主题 661→31，断开／重连 Provider 1268／1401→52／70。
- 结果：长会话发送到回复完成 8444→1326，提交计划 3941→733，批准计划并交接 8428→709（先切 Agent 再批准 9356→781）。
- 结果：Working 主进程每步忙时约 1100→71 ms；N=20／120／300 事件总量 27 MB／875 MB／5.4 GB → 2.1／11.1／31.8 MB；N=300 主循环 p99 895→78 ms，renderer long task 589 次／35.8 s → 19 次／1.2 s，打字 p95 114→86 ms。
- 结果：plan 门打开时切 Agent 与基线一致无法操作，审阅面板接管 Composer。
- 证据：本地：`flock qa.lock ./run.sh <name> drill.mjs|matrixB.mjs|matrixC.mjs --base base5` 与 `node working/run.mjs --steps 20|120|300`（会话临时测量脚本，未入库）
- 人工介入：无。测量期间另有后台任务占用 CPU，数值偏保守。

## 2026-11-24：本地及 Android 回放恢复

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（改前工作区生产构建）
- 结果：本机导入 `vkcube.rdc`，取得 6 个事件，定位 14 → 5 → 14，读取预览并释放回放。
- 结果：Android RMX3551 使用当前 RDC-Tool 工作区准备连接。桌面 capture 因显存类型不兼容被拒。Android 同源 capture 成功读到 592 个事件。一次 ADB 返回空状态，刷新设备后重新准备成功，定位 2653 → 2651 → 2653，读取预览并释放回放。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。隔离工作区、真实 capture 与 USB 连接。
- 人工介入：无。已安装的旧 RDC-Tool 捆绑件缺少自动准备能力，本轮使用当前工作区的捆绑程序。物理拔线由外部条件限制。

## 2026-11-24：模型开关、用量展开与知识中心稳定性

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区生产构建）
- 结果：模型切换的展开行高保持 664.5 CSS px，前后邻行与滚动位移为 0，焦点未丢失。快速切换、写入失败、搜索结果、最后一个模型停用及重开通过。失败提示留在页脚，未重载即用已有模型发送成功。批量检查向隔离服务发出请求，之后取消成功。
- 结果：用量明细在 330 ms 写回延迟下 13 ms 展开，经 12 个实测高度。底边及宽度位移为 0。减少动效直接切换。写入失败后明细仍可读，Electron 桌面在正常尺寸和 708×640、125% 缩放下通过 Space 展开与 Escape 归焦。
- 结果：设置八页与知识中心 11 组场景通过，覆盖 708×640、1400×900、1920×1080、中英文、浅深色、大字号、125% 等效视口与减少动效。快速关闭图片回原缩略图，关闭窄窗知识详情回原列表行。
- 结果：项目切换隔离会话，流式期间切换会话无串入。Markdown 编辑重发保留原名和内容，重载可读。Tasks、子代理、停止、工具拒绝及计划交接均实操。失败请求进入终态，后续流式恢复，打开的用量面板收到实测值。计划阅读面板首帧按 Escape 返回原入口。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。原生 Electron 窗口使用该生产构建。
- 人工介入：无。Provider 与失败注入均使用隔离本地服务。

## 2026-11-24：模型服务工具栏、附件打开与模型目录

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：隔离 Browser QA 连接三个本地服务，复验添加目录、管理、批量请求清单。预览时样本服务未收到推理请求。确认后的批次完成，收起摘要紧邻按钮。
- 结果：708×640、1400×900、1920×1080 覆盖中英文、浅深色、大字号与 125% 缩放。三图混合 7 份附件，实开 1400×630 原图、逐张切换、关闭归焦和移除。长 Markdown 可读到末尾，表格与代码正常。本地样本发送及编辑重发保留 7 份附件。
- 结果：重开隔离历史标注样本，查看关注区域、对比条件和同组文件。Electron 桌面点击 PDF/DOCX 后，Windows 的系统打开调用接受两份独立副本。源代码附件提供定位。
- 结果：182 个 Provider 入口入账，15 个更新。模型目录按官方来源与协议样本核对。全量复跑通过 4828 项，最终批次、附件与 Markdown 增量定向 30 项通过。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/model-service-toolbar-tight-zh.png`，同目录保留 `composer-attachment-shelf-narrow-en.png` 和 `attachment-original-viewer.png`。
- 人工介入：无。联机账号、企业部署权益和计费未实测，模型推理仅用本地协议样本。

## 2026-11-24：设置焦点、知识候选与冲突对照

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：三种窗口尺寸遍历设置。键盘新建 Agent 时焦点进入名称输入，Esc 回到原按钮。MCP、Hook、Policy 空列表同样归焦。真实保存首条 Policy 和删除最后一条后，焦点均落在可用的新建按钮。
- 结果：检查知识卡七章与元信息、导入／导出弹窗、主题与重建确认。从双栏冲突对照打开关联卡，在 708×640 英文浅色大字号下，Space 放大图片，Esc 返回原缩略图。125% 缩放下 Hook 弹窗可完整操作。
- 结果：从空候选进入隔离工程和会话，提交卡片为候选，经预览和写入确认，填写理由并确认冲突后保存成功。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser-dev`。使用独立资源根、临时工程与知识卡副本。
- 人工介入：无。在线服务和外接设备未参与。

## 2026-11-24：逐条工具、思考栏与上下文三卡

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：回放真实 GPT 会话，收起的思考只显示状态和时长，键盘展开后依次显示两段原文。中文进度保持可读。23 次工具调用逐项显示，实点的三项耗时 158、144、154 ms；失败的知识读取只显示一次失败状态及具体原因。
- 结果：从 Composer 打开用量面板，鼠标、Space、Enter 切换明细，滚动后 Escape 返回原按钮。三卡分别显示 195.5k、120.2k 和 335。最近与累计命中率分别是 98% 与 62%，费用未上报时直接进入上下文构成。
- 结果：在 708×640、1400×900、1920×1080 分配中英文和浅深色，窄窗复验大字号、125% 缩放；另在 620×640 实测窄面板三卡同序纵排，卡内无横向溢出。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser-dev`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/context-usage-three-cards-zh.png`、同目录 `context-usage-stacked-en.png`、`working-thinking-zh.png` 与 `working-tools-individual-en.png`。
- 人工介入：无。回放使用只读来源的隔离副本，未发起模型请求。

## 2026-11-24：跨模型工作过程、上下文用量与面板交互

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：隔离回放 GPT 历史，中文进度保留原位，短推理标题直接可读。「查找了工具，读取工具结果 2 次」展开为 158、144、154 ms 三项。Grok 旧格式存档在隔离会话中显示历史格式提示；Kimi、DeepSeek、Claude、Gemini 缺可回放存档。16 种已登记适配器的协议样本通过。
- 结果：从 Composer 打开用量面板，鼠标、Space、Enter 切换明细，Escape 返回触发按钮。中英文、浅深色、三种窗口尺寸复验，708×640 大字号检查 125% 缩放。占用量和容量同排，压缩阈值贴近刻度，输出额度单列对齐。
- 结果：运行八个设置页、知识三视图，核对模型行、Agent 折叠、资源弹窗及知识章节。键盘从图片查看器回到原图按钮；在知识副本添加一条测试关系，重建后从冲突对照页打开关联卡片。
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser-dev`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/context-scale-zh.png` 与同目录 `context-scale-en.png`。
- 人工介入：无。全程使用隔离数据，模型请求额度消耗为零。

## 2026-11-24：项目 Hook 与 MCP 信任区

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：在隔离工程分别打开项目 Hook 和 MCP 的详情，1400×900、708×640 下信任状态、说明与操作可见，动作与正文的边界无重叠，内容无横向溢出。
- 证据：本地：`node node_modules/.cache/capability-review/run.cjs --trust`。
- 人工介入：无。仅查看两项资源。

## 2026-11-24：本地模型默认端口对照

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：隔离 Ollama 端点使用默认端口 11434。通过界面检查并保存连接、预览清单并确认。端点收到 3 次模型检查，应用逐项判定已验证。
- 证据：本地：`node node_modules/.cache/capability-review/run.cjs --default-port`。
- 人工介入：无。

## 2026-11-24：能力检查入口、确认与自定义端口

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：在 1400×900 配置本地服务，708×640 英文深色下打开服务标题栏的检查入口，展开请求清单、按 Escape 返回原按钮；1920×1080 中文浅色下从单服务和全局入口复查。标题栏、底部操作均在可见范围内。
- 结果：自定义端口 32683 上的隔离 Ollama 端点完成 3 个模型发现。预览时没有模型推理请求，确认后该端点收到 3 次聊天请求，应用全部判定已验证。
- 证据：本地：`node node_modules/.cache/capability-review/run.cjs`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/capability-review.png` 及同目录的 `capability-service.png`。
- 人工介入：无。使用隔离配置和仓库的本地协议测试端点。

## 2026-11-24：连接状态与对象操作

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：在英文深色 708×640 的模型面板核对底部尚未测试状态与模型控件。1400×900 下用隔离的 Ollama 测试端点走过连接失败、测试通过、保存并重开已连接。1920×1080 中文浅色下核对 Agent 和知识卡菜单；Escape 关闭当前菜单并归还焦点。
- 证据：本地：`node node_modules/.cache/panel-study/run.cjs status`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/status-connection-narrow.png`。
- 人工介入：无。使用隔离的配置、知识副本与本地测试端点。

## 2026-11-24：Settings 预览、服务目录与知识案例

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（工作区构建）
- 结果：Windows Electron Browser QA 在 1400×900 英文深色、1920×1080 中文浅色及 708×640 窄窗走查八个设置页。实际切换模型开关、展开详情，核验窄窗控件边界；通过搜索找到长尾服务与区域入口，使用本地 Ollama 测试端点连接并回到已配置服务页。
- 结果：核对用户知识案例的等高前后图、章节、信息、导入、导出、筛选、主题和重建弹窗。临时会话中创建候选、填写理由并确认保存成功；窄窗经键盘放大图片及返回。
- 结果：服务菜单的 Tab 与 Shift+Tab 均沿触发按钮的原生顺序移动，断开最后一个隔离连接后搜索框获得焦点。固定连接地址省去预览，Azure 资源与部署填写后生成地址。本机 RDC-Tool 在设置里检测、验证并应用成功。
- 证据：本地：`node node_modules/.cache/panel-study/run.cjs after`、`node node_modules/.cache/panel-study/run.cjs finish`、`node node_modules/.cache/panel-study/run.cjs keyboard --focus-only`。截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-visual-review/after-models.png` 与同目录的 `finish-knowledge-narrow.png`。
- 人工介入：无。设置、会话及知识写入使用隔离副本，本地端点仅验证配置与目录交互。

## 2026-11-24：Settings 与知识中心排版及交互（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮修改在工作区）
- 结果：Electron 生产构建，708×640、1400×900、1920×1080，DPR 1.25。八个设置页走查，验证偏好保存、主题编辑目标、Agent 窄窗回退、资源子弹窗。知识对照图单组两张且等高，切章节、打开图片、提交候选、键盘确认并保存成功。
- 证据：本地：`node node_modules/.cache/settings-convergence/verify.cjs`，知识审核专项 `node node_modules/.cache/settings-convergence/verify.cjs --knowledge-only`。保留截图 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-convergence/agents-1920.png` 与 `C:/Users/vulcangu/.codex/visualizations/2026/11/23/01a207f4-cd7f-74e3-a80f-5de70c6c70b4/settings-convergence/knowledge-1400.png`。
- 人工介入：无。使用独立 Browser QA 配置及测试知识卡，通过产品界面操作。

## 2026-11-24：Working 标题高亮与双题 Ask（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮交互改动在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务。深色中文 1400×900 验证 Tasks 卡头和嵌套原因的悬停、离开、键盘焦点、高亮前后等尺寸及减少动效。浅色英文 708×640 同时见两道待答问题，经 Composer 选择并填写后，1920×1080 同卡显示两对问答，原有外列对齐复测通过。
- 证据：本地：`node node_modules/.cache/rdc-work-interactions-qa/verify.mjs`（Tasks），`node node_modules/.cache/rdc-work-interactions-qa/verify.mjs --ask-only`（Ask 专项）。
- 人工介入：无。使用真实 Composer 驱动交互，复用本轮隔离配置，提交后检查同一卡片。

## 2026-11-24：Working 状态点与正文、Composer 共线（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮排版在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务。浅色 1400×900 和深色 708×640 的开合状态均实测状态点、最终回复与 Composer 左缘偏差为 0。最终回复保持全宽，工具卡每侧内缩 32 CSS px。
- 证据：本地：`node node_modules/.cache/rdc-working-dot-qa/verify.mjs`。
- 人工介入：无。经 Composer 发送固定测试回合，用键盘展开、折叠。

## 2026-11-24：全宽最终回复与 Working 标题共线（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮排版在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务。英文浅色 1400×900 和中文深色 708×640 的展开、折叠状态均实测最终回复与 Composer 外框等宽，Working 标题与回复左缘偏差为 0，状态点可见。工具卡每侧内缩 32 CSS px。
- 证据：本地：`node node_modules/.cache/rdc-plain-answer-qa/verify.mjs`。
- 人工介入：无。经 Composer 发送固定测试回合，再用键盘开合 Working。

## 2026-11-24：Working 整体内缩与最终回复对齐（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮排版在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务。英文浅色 1400×900 和中文深色 708×640 均验证 Working 无外框、整体每侧内缩 12 CSS px。展开和折叠时标题文字与最终回复正文左缘误差为 0。窄窗跟随和停止时工具卡边界一致，无横向溢出。
- 证据：本地：`node node_modules/.cache/rdc-working-inset-qa/verify.mjs`。
- 人工介入：无。经 Composer 发送测试请求并用键盘展开、折叠。

## 2026-11-24：Working 父子层级复验（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（层级修正在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务。浅色英文 1400×900 和深色中文 708×640 展开可见同一轮廓包住标题与过程，工具卡左右内缩各 22 CSS px。运行与停止边界一致，折叠后标题和箭头保持横向位置，无横向溢出。
- 证据：本地：`node node_modules/.cache/rdc-working-frame-qa/measure.mjs`。
- 人工介入：无，经 Composer 触发测试回合并用键盘展开、折叠。

## 2026-11-24：对话主栏对齐复验（Windows Browser QA）

- 提交：`9fc247aab990191646ca18e3203fa45138864ad3`（本轮几何改动在工作区）
- 结果：Electron 生产构建搭配本地 Ollama 测试服务，在 708×640、1400×900、1920×1080（模拟 DPR 1.5）交叉验证中英文、深浅主题、右栏停靠与左栏抽屉。实测状态点与事件点圆心、外列与 Composer 边缘误差为 0。运行、上滚与停止时，卡片两侧内缩均为 22 CSS px。窄窗长中文换行无横向溢出。
- 证据：本地：`node node_modules/.cache/rdc-alignment-qa/measure.mjs before`、`node node_modules/.cache/rdc-alignment-qa/measure.mjs after`、`node node_modules/.cache/rdc-alignment-qa/measure.mjs wrap`。
- 人工介入：无。经真实 Composer 发送测试请求，自动走查展开、折叠、手动上滚、停止、子代理和计划交付。

## 2026-11-24：BlackHair 真机调查完成并就地交付

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node node_modules/.cache/rdc-live-acceptance/deliver.mjs`（会话 sess_20675be0cbc7）。GPT-6.0-Luna Medium 实际完成计划、批准、Android E2653 最终图取证与独立 Verifier 核验。报告 invart-2144b9cdba27-1795449571843 为 ready，宿主接受 completed，只显示一份终答。
- General 报告头发大面积近黑、发束层次较弱，较暗的围领候选区域仍有纹理。范围为当前最终输出的观察。原生入口回到 E2653，已持久化签名 resolved 回执并释放回放。
- 人工介入：选择设备、打开回放、批准计划。执行回合内无追加提示词或手工修正报告。

## 2026-11-23：BlackHair Android 应用内自动恢复与同回合续跑

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node node_modules/.cache/rdc-live-acceptance/run.mjs`（会话 sess_b4bbe4888399）。Luna Medium 冻结 BlackHair.rdc 和当前 Android，批准后以 General 读取原生现场。
- 停止该回放独占的 Android RenderDoc helper 后，原生返回 replay_fatal_error。General 在同一个 turn 调用 capture_recover，签名回执记录旧 daemon 退出以及同一 capture、设备下的新 context。随后真实查询新 context 并重新取图。
- 人工介入：批准计划、触发故障，后续按应用询问澄清一次围脖毛区域。已有 ADB 服务继续运行，恢复和续跑无需补发提示词。测试驱动异常退出，正式报告另行复验。

## 2026-11-23：BlackHair 真机调查复现普通查询故障未登记

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node node_modules/.cache/rdc-live-acceptance/run.mjs`（会话 sess_76611041836f）。GPT-6.0-Luna Medium 提交并获批冻结 BlackHair 与同一 Android 的只读计划，General 完成原生事件查询。在自有 ADB 中断后，资源列表查询报告 replay_fatal_error，capture_recover 随后拒绝了缺失故障记录的 lease。
- 人工介入：打开回放、批准计划、触发中断。General 以一次未解决终答结束，随后释放回放。

## 2026-11-23：Windows Electron 调查回合与交互（Browser QA）

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。本机 Provider 实际请求使用 GPT-6.0-Luna Medium。General 的真实工具调用及终答保持一次交付，Working 排在回复上方。在 708×640、1400×900、2560×1440 下，两侧实测内缩均为 22 CSS px。
- 本机知识案例通过键盘切换到证据章节，详情只显示选中章节；设置窗口在 708×640、1400×900、1920×1080 无横向溢出。
- Debugger 正式计划触发待审时，Working 默认收起，展开时剪影与正式卡可区分。人工批准后交接显示为普通用户消息。首次 General 执行在验收时间内未交付，日志显示缺少 Checkpoint 和 ready Report，已修正 Skill 的交付指引。
- 人工介入：录入 QA 提示词、按计划门批准、切换界面；普通 General 回合提交后自动完成。

## 2026-11-23：批准后的离线调查交付复验

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。GPT-6.0-Luna Medium 提交计划，批准后 General 从本机知识卡提取观察并交付一份终答。
- 真正声明为 partial。宿主要求带 Claim 和 WorldState 的 MissionCheckpoint，Agent 如实交代材料缺口。执行 Skill 已补明会话内的记录依赖；completed 路径本次未通过真实模型验收。
- 人工介入：录入 QA 提示词并批准计划。执行期间无补充提示词。

## 2026-11-23：Android Capture 界面实测与计划范围门

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。Capture 在 Windows Electron 中打开 BlackHair.rdc，显示 Android 真机回放画面，随后释放回放。
- 第一条现场调查计划缺少结构化 captureScope，执行门拒绝原生读取。General 交付一次阻塞说明。此轮控制传输已中断，但未进入受控恢复链。
- 人工介入：选择设备、批准计划、触发本轮自有 ADB 中断和关闭回放。

## 2026-11-23：Android 受控续跑复验未进入执行

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（本地工作树）
- 证据：本地：`node scripts/launch-rdc-agent.mjs --mode browser`。Browser QA 的 ADB 发现已看到设备；选择 Android 后，RDC-Tool 对该设备的 get-state 返回 adb_device_invalid_response，Capture 准备失败。
- 人工介入：选择同一台设备。该次未执行中断，也未提交模型请求；仍需设备能通过 get-state，再验收冻结范围、原生恢复和同一调查续跑。

## 2026-11-23：RDC-Tool Android 断开后重建回放

- 提交：`b43018451001f7c8f34bae056f684b7488232576`（Agent 基线）；RDC-Tool 基线 3764eae7a34d，测试使用本地工作树。
- 证据：本地：`rd.pipeline.get_state` 在独立 ADB 传输断开前成功，断开后返回 replay_fatal_error。旧 context clear 与 daemon stop 均成功；同一设备重新打开 BlackHair.rdc，在新 context 完成相同查询，并释放新的 context 与 daemon。
- 人工介入：仅针对本轮独立 ADB 服务触发断开和恢复，然后直接驱动 RDC-Tool 原生验证。

## 2026-11-20：第二轮收敛（视觉语言、对话与 Working、Tasks、计划交付、设置、知识中心；云端 Linux）

- 提交：`5b4ad8e5`
- 证据：本地：`pnpm run check:gates && pnpm test && pnpm run check:contracts && pnpm run test:coverage && pnpm run check:coverage-ratchet && pnpm run build && RDC_DIFF_BASE=b44a5aba pnpm run check:git-diff`（4734 通过/6 跳过；contracts 250 通过；覆盖率 lines 80.82%；其余通过）。GitHub Actions 未在本条核对。
- 证据：本地：`node scripts/qa-ollama-stub.mjs` + 一次性 Browser QA `node scripts/qa-walkthrough.mjs`：粘贴导入两张案例卡、设置、Effort、模型选择、`qa:loops` / `qa:long` / `qa:plan` 三个剧本、计划门 → 阅读器 → 批准 → 交接引用卡 → 执行回合经 `turn_complete` 声明 blocked、浅色、720px，19 屏全部通过，滚轮上滚断言通过；改前改后对照在私有 Artifact。
- 证据：本地：RDC-Tool `python scripts/native_source_digest.py <renderdoc> --revision dde8822…` 得 `20b5f0c8…`，回执为 `bce2094…`；base、upstream 修订，Windows CRLF 检出字节与常见排序、行格式、整树归档均不符，判定回执的源码出处不可核实，记录于 RDC-Tool `1308904`，修正需在 Windows 干净检出上重建。
- 未验证：OpenAI Responses 与 ChatGPT OAuth 的推理摘要实机对照；Ollama 真实模型。
- 人工介入：无。

## 2026-11-20：收敛计划收尾（云端 Linux，无 GPU、无模型账号）

- 提交：`38c8db34`
- 证据：本地：`pnpm run lint && pnpm run typecheck && pnpm run test:coverage && pnpm run test:coverage:renderer && pnpm run check:gates && pnpm run build`（node 3821 通过/6 跳过，覆盖率 lines 80.76%；renderer 878 通过，51.82%；gates、build 通过）。GitHub Actions 未在本条核对。
- 证据：本地：`RDC_NATIVE_TOOLS_ROOT=<Linux 候选> RDC_NATIVE_CAPTURE=<vkcube_lavapipe.rdc> RDC_NATIVE_ALLOW_MUTATION=1 npx vitest run src/main/rdc`，Read、Parser、守护进程回收、A-B-A（着色器替换改变像素→回滚恢复→主进程回执验证）、Rejection after 通过；候选为 dde8822 构建，未经发行打包。
- 证据：本地：`node scripts/qa-ollama-stub.mjs` + 一次性 Browser QA：连接 Ollama → 选择器列出模型（上下文、推理）→ 思考 → glob → 流式答复，请求带 `think=true`；`node scripts/qa-readability.mjs` 深/浅色、720px 0 问题。
- 未验证：真实模型（本机不能运行模型服务，云端无账号）；经产品 UI 在 lavapipe 上打开 capture——RDC-Tool doctor 要求发行打包，而仓库回执中 dde8822 的 `tree_sha256` 与 `scripts/native_source_digest.py` 的结果不一致，无法如实生成 Linux 回执。
- 人工介入：无。

## 交接单对比基线

交接单 B／C（`docs/workflows/vertical-investigation-convergence.md`）以下面四轮的数字为对照基线，原文保留；其余 2026-11-20 之前的记录已从本账本删除，需要时从 Git 历史查阅。

### 2026-11-15：M1 用户指定补跑（第十三轮），停在首次异常
- 骁龙 865／Android remote，新会话 GPT-6.1 Sol／Medium；十二个 Agent 来源均为内置，隔离 Memory 为空、Knowledge 保持原样，抓帧已打开且回放画面与设备一致。
- 监工仅输入短症状，对正常颜色及范围的澄清答“不知道”，原样批准并执行计划。模型写出交叉锚点 Evidence 与区域到 draw 的 Claim，但明确只证明 EID 1242→1248 的抽样亮色边界，未排除全部更早写入，首个未满足步骤为首次异常。
- 监工判断直接原因在方法文本：模型实际收到检查更早写入的指引，只在 EID 1176、1216、1242 等处抽样；指引未明确要求覆盖并排除全部更早候选写入。此前已满 12 轮，本次为用户指定补跑，按 3.5 停止。
- 内置 verifier 两次实际使用 ChatGPT Account／GPT-6.1 Sol／Medium；首次因证据授权缺口返回 partial，General 补充授权后第二次完成审查，两条 Challenge 更新为 resolved。两次完成声明曾因缺 Checkpoint／报告被拒，补齐后最终声明为 completed。
- 目标 Pixel History 返回 `pixel_history_unsupported_input_attachment`，主进程核验恢复并保留 lease，模型使用事件前后值与覆盖继续。可逆精度实验五份回执齐全并回滚，产品终态回执 `rdc-lifecycle-765d6638-2c6c-43f9-8aa9-8d708606656f.json` 回到入口 capture 与 EID 3029；关闭回放后转发释放，设备配置原字节及属性已恢复。
- 规划约 5 分 06 秒、执行约 35 分 15 秒；规划 7 次、General 97 次、两次 verifier 共 25 次及自动审查 4 次 Provider 请求，共 input 14958155／output 49109 token（input 含缓存读取 4842240）。会话、子 Agent Trace、Task 和回执归档 `.local/vertical-investigation-20261108/evidence/m1-20261115-round-13-sources.zip`，SHA-256 `67a8148ccbd68a2850fe43560d736fbfcb9531e2fcccbbd56c5ac1e0e230ce18`；工程导出另存 `m1-round13-project-outputs.zip`。
- 2026-11-15 M1 第十三轮 verifier 授权旁查（只读）：审查 Task 有 `independentOfTaskIds`；首次委派输入的闭包提示新增 24 个引用、未列 `Not granted`；锚定与 IR 两份 Evidence 的 `claimIds` 均为空且未显式授予，导致其记录和相应读数、覆盖图、IR 原始材料未进入首次授权；补授后复审完成。证据为上述第十三轮源归档中的首次委派输入、Task、结果及两条 Challenge。
- 2026-11-15 M2 启动前核对：隔离实例 Settings 中十二个 Agent 来源均为内置；Verifier 的 GPT-6.1 Sol 路由显示可用，其他十一个显示未选择模型。系统 ADB 仅有 `e38b8019`（`kona`），骁龙 8 Gen 1 未在线，按计划 3.5 阻塞；未新建调查会话或调整设备配置。
- 2026-11-15 M2 再次启动前核对：隔离实例 Settings 的十二个 Agent 均为内置，GPT-6.1 Sol 路由均显示可用，默认档位为 Medium；用户解锁手机并重新开启 USB 调试后，Windows 可见手机与通用 WinUSB ADB 接口，系统 ADB 在重启及独立 libusb 复核后仍无设备，产品设备列表仅有本地；未新建调查会话或调整设备配置，M2 仍阻塞。
- 2026-11-15 M2 设备接入：备份原 Windows 设备参数后，为该手机现有 Microsoft WinUSB 接口注册 ADB 标识并只重启该接口；用户在手机允许 USB 调试，ADB 显示 `b54ed446` 在线、`SM8475`，用户确认骁龙 8+ Gen 1 可用于 M2。用户放入的 `HairBlack_Mobile.rdc` 的 SHA-256 与账本登记的发黑 capture 一致。
- 2026-11-15 M2 首轮前连接：按用户要求保留旧会话并新建 `sess_511eb886ad60`；产品发现并选择 `RMX3551` 后返回 `RDC_CLI_FAILED: remote_install_unconfirmed: Android installation could not be verified within the connection budget`，重启 ADB 并经产品重试后仍未确认。设备存在 11 月 12 日创建、包名未知且未提交的活动安装会话 `78666123`，原始活动会话输出保存在 `.local/m2-adb-interface-20261115/package-active-install.txt`；该会话未修改，回放未打开，无转发残留，按 3.5 因需用户决定而阻塞。
- 2026-11-15 M2 设备安装清理：用户授权仅取消 `78666123`；执行 `adb shell pm install-abandon` 后 Android 返回 `SecurityException: Caller has no access to session 78666123`，该系统安装器持有的会话仍未提交且存在。原始返回保存在 `.local/m2-adb-interface-20261115/package-abandon-78666123.txt`，未扩大设备权限。
- 2026-11-15 M2 连接与配置缺失：用户重启手机后活动安装会话为空；产品准备匹配服务时卸载原 RenderDocCmd，用户完成手机系统扫描后新服务已安装（versionCode 149），但原 `/sdcard/Android/media/org.renderdoc.renderdoccmd.arm64/files/renderdoc.conf` 已不存在。监工此前只记录原文件 SHA-256 `d235f48e90e4e8e486b5719dba0d2da28928eca9eff6059011cbbe613ea27466` 和属性，未保存文件副本；已查找设备及本机候选，未找到哈希一致的副本。回放未打开、无转发残留，等待用户决定恢复方式。
- 2026-11-15 M2 继续：用户确认没有原配置备份，允许重新生成默认配置并保留旧测试会话；手机在线、活动安装会话为空，沿用尚未发起调查的 M2 空白会话。
- 2026-11-15 M2 首轮预检：RenderDocCmd 生成的默认配置 SHA-256 为 `6a0ecaa762d1bba2ee80d0bdb201cc584195f11f66d0a1412322ef0b6834b349`，已保存副本；用户关闭手机系统提示后，产品连接 `RMX3551` 并打开发黑 capture，EID 2653 的产品预览与手机画面一致且显示设备画面已同步，手机画面保存在 `.local/m2-adb-interface-20261115/device-replay.png`；未临时调整设备配置。

### 2026-11-15：M2 第一轮，待用户确认
- 骁龙 8+ Gen 1／Android remote，十二个 Agent 内置、GPT-6.1 Sol／Medium，隔离 Memory 为空、Knowledge 保持原样；用户授权保留旧会话。监工仅输入短症状、对超出已知事实的澄清答“不知道”，原样批准并执行计划。
- EID 2065 头发覆盖与前后区域读数、竞争解释和 `exp-hair732` 可恢复 A-B-A 实验支持头部局部结论；五份签名回执齐全，verifier 完成独立核验，两条 Challenge resolved、一条对不再使用的 645 视觉锚点降域为 wont_fix，当前无 open Challenge。
- 按 2.3 实质判断交付并保留疑点：EID 2059→2065 两侧均偏暗，未确立异常首次出现边界；肩部仍黑，产品最终声明为 `partial` 而非 completed。历史线索经当前 capture 实验验证，结论只覆盖头部局部。
- 旁支：首个 verifier 因三项原始材料授权缺口建议总体 `partial`；补授后两项解决，一项随 645 视觉主张降域。补授 645 小图的一次委派另返回 `ARTIFACT_NOT_FOUND`；最终限定版核验完成，这些问题未成为本轮停点。
- 交付门禁：General 模型配置将 `tools` 改为 YAML 行内数组后，旧门禁仍按多行文本匹配导致误报；门禁改用运行时严格解析器核对 `knowledge` token，完整门禁通过。
- 终态回执 `rdc-lifecycle-204dab9b-d48c-496c-bd9e-2d13b6cef2b0.json` 确认恢复入口 capture、设备及 EID 2653；关闭回放后 ADB 转发为空，用户授权生成的默认配置哈希与调查前一致，未作临时配置调整。
- 规划约 4 分 13 秒、执行约 45 分 42 秒；规划 8 次、General 102 次、verifier 32 次及自动审查 5 次 Provider 请求，共 input 20788132／output 60240 token（input 含缓存读取 5992192）。会话、Trace、Task、回执和最小工程输出归档 `.local/vertical-investigation-20261108/evidence/m2-20261115-round-01-sources.zip`，SHA-256 `93fd0fed5f4f8e950d0cb1b2b3bb4d779c8c659b740334097da35a3b60c2a2ef`。

- 2026-11-15 M3 首轮预检：基线 `6c6e80835c6245e74c5efe8afc552029ad170786`；十二个 Agent 均为内置且 GPT-6.1 Sol 可用，隔离 Memory 与项目知识目录为空。隔离知识副本与真实库逐文件一致，仅有发白 `AIRD-20260207-0001` 和发黑 `AIRD-20260207-0002` 两张卡片，未发现眼部白点材料，移除 0 张；真实知识库未改动。
- PC 本机已打开眼部 capture，产品显示“部分就绪”，诊断为 `Final Present does not identify exactly one swap-buffer resource`，入口 EID 147 暂无可用画面；M2 测试会话已在归档校验后删除，用户此前要求保留的 M1 会话仍保留。

### 2026-11-18：M3 第十二轮，停在因果

- PC 本机、新隔离会话 `sess_3a7256f5905b`；十二个 Agent 均为内置且 GPT-6.1 Sol 可用，Medium、Fast／Max 关闭、自动审查，Memory 为空、Knowledge 不含本案例。监工先向 General 输入短症状，按其提示切换 Debugger 后重复同一句，未知位置和外观答“不知道”，原样批准计划；未提供区域、事件或方法，旧会话均保留。
- 交叉锚点 Evidence `invart-0113088f6739-1795001979310` 和 Claim `invart-a134bfb960b1-1795001998757` 将左侧候选亮点定位至 `ResourceId::308658`／`(518,455)`／E6152；E6128→E6152 的 RGB 为 `(0.06738,0.03662,0.03320)`→`(0.46875,0.49219,0.5625)`，邻近控制点不变。
- 反射、局部光和采样机制分别保留未验证及其理由；verifier 指出错误的互斥关系和采样资格，两项 Challenge 更新为 `resolved` 并经新版复审。按 2.3 允许有理由的暂缓，本轮区分记录已处理，不等于确定机制。
- 首个未满足步骤为因果：产品接受 `partial`，检查点 `invart-50088c233a8f-1795003393879` 的 `completedExperiments=[]`。调试结果与实际写入不一致，已有完整源码替换能力需要匹配 HLSL，而本 capture 未提供；模型因此未建立安全的单项干预。其他现有干预能否达到同样效果未被证明全部不可用，也无剩余某机制独有的差分读数，未满足能力阻塞三条件。
- 模型请求已包含 `ac3bccd9` 指明的 post-transform 操作，但本轮只读取有界顶点输入，没有调用该操作；第十一轮独立产品复验已证明索引窗口可读，其本身不证明片元插值、实际贡献或可恢复干预。按 3.5 满 12 轮停止，不再修复或新开调查。
- 终态回执 `rdc-lifecycle-b168ed54-6720-45fa-930a-6733c5731b96.json` 确认同一 capture／local／入口 E147、零替换；回放关闭、归属进程退出，无配置调整。产品记录 `partial` 后界面显示 `PROVIDER_STREAM_MISSING_FINAL_ANSWER`，有效终答及声明均留存，记为旁支。
- General 转接约 58 秒、Debugger 规划约 2 分 29 秒、General 执行约 37 分 24 秒；各 3／7／85 次 Provider 请求，两次 verifier 共 23 次、自动审查 1 次，另有 1 次压缩；General input 12463399／output 28380 token（含缓存读取 3127168）。会话、请求、审查、回执和图像归档 `.local/vertical-investigation-20261108/evidence/m3-20261118-round-12-sources.zip`，SHA-256 `657c8c1a897a4c09790edf25c02ec5bc3ef0b57e3c776567eb2bd2a326bd4627`。

### 2026-11-19：M3 第十四轮，可恢复实验待用户确认

- 隔离会话 `sess_60d672e14cde`／眼部 capture／local／入口 E147；Settings 确认十二个 Agent 均为内置且模型可用，GPT-6.1 Sol／Medium、自动审查，Memory 和覆盖为空，Knowledge 无眼部案例。
- 仅输入短症状，对主动澄清答“不知道”并原样批准计划；General 将 E7343 输出的候选点经合成绑定链追到 `ResourceId::308658` 的 `(518,455)`，以 Pixel History、前后读数和覆盖图定位 E6152 泪液 draw。
- 原生目标 RGB 从 E6128 的 `(0.06738,0.03662,0.03320)` 变为 E6152 的 `(0.46875,0.4921875,0.5625)`；相邻控制点不变。粗糙度下限对照使目标降至 `(0.34375,0.36328125,0.421875)`，亮点仍在。
- 单独切除末段反射 RGB 加入项后，目标降至 `(0.03271484,0.01782227,0.01611328)`，控制点不变；两项 A-B-A 各有五份签名回执，撤销后区域数值和 PNG 回到基线。记录 `invart-8ce8a0505f62-1795038036386`、`invart-50b500a6db66-1795038816092`。
- Verifier 首次指出中间绑定链材料缺口；General 补授后复审并关闭 Challenge，产品接受 `completed`。候选点是否为用户所指、正常外观及反射为何集中仍待判断；精确 filter tap 未证。
- 产品自行恢复同一 capture／local／E147、replacement 0，签名回执 `rdc-lifecycle-be07b567-eeea-470e-af4d-d97befbcec7a.json`；监工随后关闭回放。无设备配置调整，会话、Trace、调查记录、回执及图像保留于隔离 userData 和测试工程。
- 第十三轮的截断恢复修复为 `14613ee8`；本轮直接读取单块 constant buffer，未触发该截断路径。规划约 2m48s、执行约 58m47s；Provider 累计输入 23,622,293、输出 73,286 tokens（含自动审查、Shader Analyst、Verifier 和压缩）。
