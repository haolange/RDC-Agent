# Work Process UI 验收清单

> 触发条件：Work Process 投影、工具行文案/图标或 transcript UI 改动后执行 `pnpm run check:work-process`、`pnpm run check:work-process-tool-coverage`。

## 运行态

- 顶层标题「工作中 / Working」+ Active Signal clipped-gradient 能量扫光（`active-signal-shimmer`，1.6s / 200% / 36% wash，循环整格平铺）。
- 还没有可见内容时只有这一行标题与时钟（不可点、无箭头）；结束时仍为空的回合不留「工作过程」。
- loop thinking 运行态默认展开（summary/raw/unknown 与 final-answer/收束 thinking 同一生命周期）。
- Active Signal「正在思考 / Thinking」。
- 每个有可见内容的模型段落各有一个活动节点；纯工具段也有节点。执行中的工具标题扫光，审批等待、失败、取消和完成后停止。
- `.work-process-label.status-running` **不得**设置 `color`（仅 `--active-signal-highlight`）；运行标签 shimmer 依赖 `color: transparent` + `background-clip: text`，任何后续规则覆盖 `color` 都会冻结为透明。
- `.work-process-label` 与 collapsed / header hover 只能给 `:not(.is-active)` 设 `color`；`.active-signal-text.is-active` 用 `inline-block`。

## 完成态

- 标题「工作过程 / Work process」+ meta；正常完成后整个工作过程自动收起，出错或停止时保持展开，手动开合优先。
- 段落不编号（没有「步骤 N」），也没有段落开关：思考、叙述与工具卡按发生顺序平铺。「跟随最新」运行中是限高视窗（顶部渐隐、平滑滚到最新、上滚暂停并出现「回到最新」），结束后收起；「显示全部」运行中完整铺开，结束后不收起。
- 每轮回复各有自己的过程；绿色圆点为已完成。运行中的耗时写“已运行”，终态写“耗时”，不能用“持续”暗示完成后仍在执行。
- loop thinking 完成后默认折叠「已思考 · {duration} / Thought for」+ 前置 quiet icon；时长只来自思考项自身的起止时刻；不贴「摘要」等类型徽标。
- 用户手动开合优先。单个或多个思考标题只出现在展开正文；折叠思考后同段 Commentary 仍可阅读。

## Commentary

- commentary 散文（markdown，不进 thinking 槽）。
- 未确认阶段文本立即增量显示；确认 commentary 或 final 不移动原节点。Tasks 快照、工具和文本按首次可见顺序排列，相同时间戳也保持事件顺序。

## 统一卡壳

- 审批卡、tool 卡、Asked 卡、计划卡、计划阅读面板、handoff 建议行、子代理委派卡、Task 行、Compact 摘要共用 `--transcript-card-*`。
  - 一次委派只出现一张卡；展开后任务原话直接可读，事实与引用、执行约束按数据出现，下方工作过程、最终回复、诊断独立折叠。
  - 运行卡首次展开自动打开工作过程，手动开合优先；已结束卡首次展开时下方各区收起。
  - 子过程复用主 Working Process 的行与工具详情，final 使用主回复 Markdown；真实空态、失败态和键盘焦点均须可辨。
- Compact 是正式卡片（`work-process-summary-card`），标题走 i18n `chat.workProcessCompactTitle`，保留 token/message 计数。
- Task 状态、审批 risk、`output_register`「已发布输出」走 i18n，禁止硬编码英文 `Blocked` / `In progress` 或 `` `${risk} risk` ``。
- 禁止 primitive token 直用与奇数 px；审批动作使用 `<Button>`。

## Tool 卡片

- Tool 是一行步骤：图标 + 动作与对象 + **结果摘要**同一行，状态、耗时、箭头在行尾；没有底色和边框。
  - 有结果时摘要显示计数或命令，运行中才回退 pattern/path/`$ cmd`。
  - 展开后文件列表、匹配、输出进入从标题下垂的细边框容器：族内容层 + 样式化 Raw 面板；默认不展开 Raw。
  - 无 verb/target 双轨 toggle、无 `toolGroup` 双层壳。
- 连续查找和读取按原顺序各自可见，每条都有单独的详情入口；追加调用或结算时，已有卡片保留展开状态与键盘焦点。
- 同一回合连续步骤行相隔 `--space-0-5`（2px），合成一张回合卡；叙述插在步骤之间时卡在那里断开。
- thinking/commentary → 首个 tool 与有可见叙述的 section 入口为 `--space-3`；无叙述 section、Tasks 快照及其他相邻事件统一 `--space-2`。窗口化前后不得重复计入间距。
- file/search/shell/git/web/memory/skill/mcp/runtime/interpreter/generic 族模板一致；Tasks 在主回合内每次实际创建/更新各留一张历史卡，批量创建一张，状态在提交时冻结，按事件 ID 去重。
  - 卡头显示添加/更新与完成数量，不显示伪工具耗时；每张卡列出全部 Task，每行是状态图形、会话内编号与标题，对齐卡头网格；右栏 Tasks 用编号节点（填充即状态）与标题呈现最新状态。
  - 每张历史卡初次出现默认展开，手动开合跨窗口化重挂载保持，后续更新不自动折叠或重开；旧记录以中性标题读取。
  - Compact 区分自动/手动并展示计数。
- turn_complete：卡头「已记录本轮声明」；含 unresolved 时列「剩余工作」（gap / 阻塞类型 / 已尝试 · 恢复条件），窄容器换行；旧结果仅显示声明。
- 每个 builtin tool 唯一 header glyph（`mcp__*`→`plug`）。
- 结构节点只标识起始及真实叙述入口，内部模型轮次不另打点。
- 节点通过实际卡头中心或叙述首行中心测量定位，字号、宽度和开合变化后重测；不保留固定偏移或分段尾线。
- 失败 summary → diagnostic 列表间距 `--space-2`（`.work-process-summary { margin: 0 0 var(--space-2) }`）。

## Active Signal 与 Composer 核心动效

- 动画名 `active-signal-shimmer`；`.active-signal-text.is-active` 为 clipped-gradient 能量扫光（`1.6s linear`、`background-size: 200%`、`repeat-x`、36% wash 两端对齐，无关键帧停顿）。
- Active Signal 与 Composer 绕光不受系统偏好影响；子代理点阵、靠近高亮、跟随视窗与进出场遵循 `prefers-reduced-motion`。
- 光标靠近高亮只在工具卡、子代理卡、计划卡与 Composer 外框上出现，指针设备专用，离开后 120ms 淡出。
- Composer 真实 busy 状态下锥形渐变以 2.85s 角度匀速旋转，在四角自然伸缩，固定圆角遮罩不旋转；停止后光层消失。用实际回合检查，不用临时 class 模拟验收。
- 门禁：`ActiveSignalText.test.ts` + `check:work-process` 扫描 `.work-process-label.status-running` 不得含 `color:`。

## Web 族

- 读取与搜索共用一行结果胶囊（网站图标 + 标题，高 `--chip-height`、间距 8px），不换行、不显示「+N」，从 70% 宽度起渐隐；favicon 仅经 main `web:resolveFavicon`→data URL，失败用字母 monogram。
- `web_fetch`：地球图标；单页卡头「读取 {站点} 的《{标题}》」，连续读取合并为「读取了 N 个网页」（同一步总合并，跨步中间无可见内容才合并），运行中胶囊依次出现、失败胶囊显示失败态，耗时为整组跨度；状态码、字节数、路径只在展开详情。
- `web_search`：放大镜图标，卡头「搜索『关键词』」，单独成卡；同一回合内后来读取过的结果胶囊正常亮度，没读过的淡一档。
- 汇总行不吞并网页组；默认画面不出现 `session://`、哈希与原始工具 id。

## 边界与排除

- 无 Reply 边界行（收束 thinking 归入普通折叠）。
- opaque/hidden 永不渲染 CoT 占位句（仅保留真实 tools/commentary/可见 thinking；answer-only 静默）。
- `error_recovery_*` 自动恢复遥测不进 Work Process 叙事（仅 Agent Activity / runtime log；禁止蓝字「错误恢复成功…」旁白）。
- Provider turn 最终失败：**一条** diagnostic（`CONVERSATION_LLM_REQUEST_FAILED` + 分类 userMessage + `technicalMessage`：`provider HTTP <status|n/a> · attempts <n>/<max> · <snippet>`）；`stopReason === 'error'` 时不 emit `empty_response_without_tool_call`。转录里失败文案只出现一次：作为消息正文并带「错误」标签；Working 只保留已经跑过的步骤，不再追加同文的诊断行。
- Request Inspector 不出现在消息流也不在右侧默认会话/Trace 面板。
- 真实事件驱动的逐条出现与短 CSS 入场（禁止假 stagger）。

## Assistant Full-bleed

- Composer 和用户气泡右缘沿对话外列。展开与折叠时，Working 状态点左缘与最终回复正文、Composer 左缘共线。Working 内部步骤左右等量内缩，跟随视窗与终态的卡片边界一致。
- 悬停工具卡、Tasks 卡头或可展开的任务原因时，只高亮当前层的标题。键盘焦点提供同样反馈，展开本身只改变箭头和正文。长标题换行后仍保持稳定的卡片尺寸。
- Ask 在 Working 展开时显示整批问题及配对回答：卡头与其它卡同一网格（问号图标 · 「正在询问 · N」…… 已答数），问题行的序号在图标列、问题（阅读字号、主文色）在标题列、回答或「等待回答」在其下。审批记录卡同样用卡头（盾牌图标 · 决定 …… 状态 · 耗时），理由在标题列下。等待、缺答和数据不完整分别标示，作答在 Composer 完成。
- 仅用户 prompt 使用气泡：平的中性填充（`--control-fill`），无阴影、无尖角，fit-content、右对齐。
- loop nest 用 `--space-3`。

## MessageMarkdown

- commentary、最终答案与 thinking/CoT：共用 `MessageMarkdown`（GFM、代码块 language+复制、KaTeX、Mermaid fail-closed）。
- thinking 槽位用 `.work-process-thinking-preview .markdown-body` 作用域压到克制尺度。

## 子代理结构一致性

- 子卡双行属于同一个 tool call，只有一个外卡交互入口；展开后无重复任务一级折叠和正文底壳。委派空集合不占行，零预算仍显示；终态后内部没有运行中思考或持续等待计时。
- 普通工具与子代理共用单行卡头布局；状态、耗时、箭头同一行。子代理点阵仅在折叠时位于分隔线下、渐隐任务预览的右侧，右端对齐，槽位宽不超过预览行20%/60px，按自身宽高选择8/6/4列与三/两行；不得撑高卡头。展开时预览和点阵节点均卸载，仅显示一份完整任务正文，加载时只显示正文读取状态。
- 任务原话与三个下方披露区连接在单一外卡内，标题与正文边界清晰，无标签空栏；工作过程、final 和详情独立开合。
- 委派次级事实与执行约束各为任务内的一条折叠行（标签在任务字段的标签列、摘要在值列、上方一条细线，不另起框），不使用工作过程、最终回复、实际发送内容的全宽分区行；默认收起，原文字段完整可达、真实零值保留，手动开合在更新和重挂载后保持。
- 主区触发器保持透明；工作过程、最终回复、实际发送内容是三条全宽分区行，名称用主文色，细线分隔，卡内除步骤自己展开的容器外不再套框；「复制诊断信息」是卡片右下角的动作。箭头固定右端，hover 低对比，键盘焦点有圆角轮廓。委派主文和 final 直接进入内容流；原始调用项独立按需展开，不可用回执无空按钮。长预览不挤走箭头，窄屏无横向溢出。
- 同一事件序列在主子过程共用一棵工具行语义 DOM，保持顺序、参数、原始回执、原始数据、错误及操作入口；子过程保留普通工具的卡头、分隔线、正文和展开详情，只用密度样式收紧间距。`background_wait` 沿同一树轻量展示并可展开原始回执；无真实进度比例时点阵仅循环表达活动，终态静止。
- 子过程内相邻 turn、thinking/commentary 到首工具、连续工具的间距与主过程相同；跨窗口化占位行仍保持 loop 边界节奏。
- 同一用户请求的后台子任务报告与完成只更新委派卡和 mailbox；父回复已结束后没有空 user turn 或额外 assistant 回复。
- 同一主题、字号和视口对照主子过程与 Markdown，检查宽屏、420px、键盘和焦点；生成参考图不能代替真实应用证据。

- 以相同事件序列核对主子过程：直属工具 rail 隐藏不影响子执行 rail；无叙述 turn 不留空白，嵌入起始内边距仅一次；完全重复的摘要/输出默认呈现一次但原始回执完整。
- 带真实 toolCallId 的 钩子输出按事件 ID 去重并归入对应工具卡：完成信息仅在展开详情，警告/错误在收起态提示；不改变工具自身状态。
  - 无有效关联的生命周期诊断及旧记录仍留在原事件位置；其中历史 Hook 完成输出使用共享骨架的紧凑卡，默认只显示标题，展开可读原文，不按相邻位置猜测工具归属。
  - 没有真实 commentary 或可见 thinking 的 turn 不补造叙述，`已思考`仍用共享摘要组件。
  - 子过程工作区顶部 4px、底部 8px，起始侧留出与主 Working 相同的轨道内缩（32px），子过程的回合轨道和节点落在卡内而不压在卡边上；子过程的步骤行不套「一回合一卡」；视觉对照覆盖工具边界和下一 turn 间距。
- 独立 钩子输出卡与前一工具的边框间距沿用同层事件 space-2，收起和展开一致；嵌套步骤、Tasks 快照与窗口化占位不重复增加外距。窄屏卡片同宽、页面无横向溢出；下一段有真实叙述时才使用 space-3。
- 定位请求只传任务 ID 和待回填的候选卡，不读取或改写右栏的状态。普通工具与 `background_wait` 均使用共享 `ToolRow`；后者的事件语义与紧凑样式须分别核对。

## 计划卡、图片、依赖与连续轨道

- 回复中的计划卡：只在已结束且已批准的回复出现；折叠同 Working 卡的摘录与渐隐，点开就地展开核验后的全文（不弹阅读器），卡头与「收起计划」收起，展开态的选择与链接不触发开合。
- 计划整卡点击/键盘打开；无独立阅读按钮；选中文字不打开；短内容无mask，溢出时按最后可见文字的Range位置，在末尾2lh前缓后快地降至透明（过渡不超过可见正文高度的一半），不把渐变落在Markdown空白。阅读器采用Composer上方同宽实色卡片，短内容自然收缩、长内容限高滚动；关闭返回同一计划入口，重挂载和历史入口均可恢复。
- read_image成功相邻组的数量、四张摘要、+N、每批20项详情及原始调用顺序可核验；错误/取消/其他工具打断分组。独立加载与局部重试、缺引用、会话切换、受控预览分辨率及弹层焦点须真实验证。
- 意见栏单行32px与大字号/多行自然增高；点阵4px/4px且不撑高卡片；容器宽高与缩放变化均检查，不以生成图尺寸验收。
- 依赖等待：pending 灰色空心圆/等待前置任务；真实blocked黄色。前置取消/受阻/完成证明失效、依赖解除不自动启动、历史快照保真分别验证。
- 交接：send:true不预填、不夹带草稿附件Skill；明确未提交才重试，不明结果先对账；旧请求释放后出现真实新用户锚点。
- 连续轨道：纯工具、两段说明、Tasks/审批/Plan 混排、单工具运行、真实并行和子代理六类。节点对齐标题或首行，展开卡片不改变其锚定；横线止于文字前，竖线只连节点圆心，单节点无竖线。核对换行的 commentary 与已确认 final 不穿过轨道。
- 动态边界：相邻普通调用逐张结算、24→25窗口化、连续新增/结算、展开/收起、子过程分页，检查逻辑起点、连续线、8/12px间距和用户披露状态；每条可见调用有独立入口，失败卡显示操作名、一次失败状态和原因；真实并发可同时亮蓝，pending、审批和依赖等待不误蓝。

## 验证命令

```bash
pnpm run check:work-process
pnpm run check:work-process-tool-coverage
```
