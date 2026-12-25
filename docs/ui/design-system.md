# RDC-Agent UI / Design System

权威链（单向，不循环）：[`ARCHITECTURE.md`](../../ARCHITECTURE.md)（产品边界与工程不变量）> [`DESIGN.md`](../../DESIGN.md)（UI/UX 原则）> 本文（刻度、token、组件规则）> 主题文档（[`workbench-and-transcript.md`](workbench-and-transcript.md) 产品规格，以及各验收清单）。`AGENTS.md` 是执行纪律，不是视觉权威。

实现与预览入口：

- [`src/renderer/styles/design-system.css`](../../src/renderer/styles/design-system.css) 是样式入口；token 在 [`design-tokens.css`](../../src/renderer/styles/design-tokens.css)，动效在 [`design-motion.css`](../../src/renderer/styles/design-motion.css)，基础样式在 [`design-base.css`](../../src/renderer/styles/design-base.css)，系统减少动效在 [`design-reduced-motion.css`](../../src/renderer/styles/design-reduced-motion.css)。
- [`src/shared/theme/`](../../src/shared/theme/)：preset catalog、`compileThemeChrome`、`rdc-theme`、compose accent 派生。
- [`designs/rdc-agent-design-system/index.html`](../../designs/rdc-agent-design-system/index.html)：可交互预览。

## 视觉定位

### 信息层级

默认面只回答四个问题：在做什么、做完没有、结论是什么、我能做什么。每个对象的信息按三层归属，层与层之间不重复：

| 层 | 何时可见 | 放什么 |
|------|------|------|
| L1 表面 | 默认 | 动词加对象的标题、失败及原因（红色一句话）、Working 耗时、需要用户处理的状态、主要动作 |
| L2 展开 | 点开这一项 | 排好版的内容预览（网页标题与首段、文件片段、命令输出）、参数与原始回执（工具卡片体系的 Raw 层，默认收起）、执行事实（后台、Agent、模型）的悬停与详情 |
| 不上界面 | 只经「⋯ › 复制诊断信息」或错误旁的「复制详情」进剪贴板；运行时事件看运行记录抽屉 | `session://` 地址、call id、哈希、revision、canonicalId、agent id、内部路径、HTTP 状态码、字节数、行数、协议、端点、证据来源、能力协商、上下文档位授权方式 |

没有「诊断」折叠块：技术事实不是界面的一层，只是一次复制动作（`patterns/CopyDiagnostics` 的 `CopyDiagnosticsMenu` / `useCopyDiagnostics`）。Working 卡片的原始回执层是用户定的保留资产，不在此列。失败的 HTTP 状态码写进 L1 的错误句。原生披露统一使用 `Details`；已有复杂交互继续由专属组件组合，不能在整行按钮内嵌套开关或其他按钮。

减法有边界：错误、权限待确认、未保存、写入确认、会产生费用的操作始终可见；原始回执、子代理实际发送的载荷、产物哈希校验失败的状态一次点击可达；未知显示「—」、真实零值显示「0」、未声明的能力不显示成「关闭」；中途失败不汇总成全部成功，隐藏的思考不补造；移进悬停提示的信息必须有可访问名称或 `aria-*`，键盘聚焦可达。

上手教程中的教学图用于解释真实入口和操作关系，不作为装饰背景。中性底色图卡以实色边框接入深浅主题，关键标注使用可访问的 HTML/i18n；教程以清晰的图文比例与留白辅助阅读，不改变工作台的信息密度。示例状态必须明确区别于当前配置。

### 组件与样式归属

`ui` 提供受控基础控件与容器，`patterns` 提供跨产品面组合，`features` 拥有专属交互与状态协调。独特视觉同样组件化，但 Composer 光环、Effort 与 Capture 操作不提升为无真实消费者的通用框架。Pattern 读取投影、通过 props 回调表达写入意图；实际 store action 由 feature 或 app 持有。

专属 CSS 与组件就近维护，按 shell、输入、工具栏、内容与动效等稳定职责命名；不要按行数切成数字文件。迁移保持级联顺序、选择器优先级、变量作用域与容器查询，删除被替代文件和引用。共享弹层统一复用 TaskDialog、overlay stack 和 focus 管理；图片等特殊内容用专属内容布局保留展示空间。视觉调整必须针对明确缺陷，与结构迁移分开记录。

RDC-Agent 是 **现代精密工作台**：工作区高密度，其余处从容。裁决见 [`DESIGN.md`](../../DESIGN.md)「视觉定位」。

- 层次由分层实色表面、柔和 elevation（`--token-elevation-1/2/3`：卡片 / 浮层 / Sheet 与对话框）和 1px 半透明描边共同建立；不靠加粗边框或加深底色堆层次。
- 圆角宽松：输入框 `--radius-md`（8），卡片 `--radius-card`（10），Sheet 与对话框 `--radius-sheet`（18）；按钮、选择器触发器、分段控件与胶囊标签用 `--control-radius-pill`（全圆）。
- 动效只服务可追踪的状态变化与质感：披露展开 `--motion-disclosure`、选中指示器 `--motion-indicator`、浮层进出 `--motion-overlay`（进场与退场成对）、运行指示与保留资产；规则见「动效」。
- 字体：随应用打包 Inter 与 JetBrains Mono（`@fontsource-variable`，可变字重，许可信息保留在字体文件元数据中），中文落到系统字体；Appearance 选择的字体覆盖默认栈。标题用 `--tracking-heading` 轻微收紧；不使用全大写加宽字距的分组小标题，分组靠分隔线与留白。
- 不使用无状态含义的装饰性背景；仅有两处例外：Terminal 抽屉的表面渐变（见「Terminal 抽屉」）与空工作台工具卡的轻量 accent 渐变（顶部 ≤8% 混色与 2px 顶线）。Transcript 顶部渐隐遮罩属于滚动边缘处理，不算背景装饰。backdrop blur 只允许模态全屏遮罩（`--modal-backdrop` + `--modal-backdrop-filter`）；Dropdown / popover / chrome 仍为实色。Active Signal、Composer 绕光与 Effort 是核心状态视觉，保留完整动效。
- 单一 accent 只承担 focus、链接、被选中的选项标记（单选圆点、主题预览块）与 Composer 的 Send；工作过程这类图示选项的选中块用主文色描边；开关开启和每个面唯一的主操作一样是反色（主文色轨道、面板色旋钮），不靠色相；状态色只表达状态。「所在位置」的选中（导航、列表行、分段选中块）是中性填充块 `--token-selection-bg` 加主文色，不画指示条，下划线页签的指示线也用主文色：填充块本身是形状，不靠色相区分；forced colors 下由 `design-base.css` 重绘为 `Highlight`。
- 灰色只表示「未开始或不做了」：任务状态色见 `--token-task-*`，完成是绿色而不是灰色。
- accent 实色上的文字与图形用 `--token-text-on-accent`；滑块拇指、关闭状态的开关旋钮与档位圆点是控件表面，恒用 `--token-control-knob`（两套主题都是浅色，带细边与阴影）；开关开启时轨道用 `--switch-on-track`、旋钮用 `--switch-on-knob`。
- 工作区（对话、Working、列表）保持信息密度；设置、知识中心与空态给出清晰分组与留白，不用堆叠边框盒子分隔内容。

### 五条规则与三档疏密

整个应用的外观由五条规则推出，新面、新组件先对照它们，再看下面的刻度表。规则的出处是五家参考的实测（Antigravity、Grok Build、Grok 网页版、Claude 桌面版、Manus Studio）：中性灰底、细边框圆角分组容器、胶囊控件、反色主按钮、紧凑的设置窗口。

1. **一组设置是一个容器。** 分组标题（正文字号 600）放在页面上，组里的行放进一个细边框圆角容器（`--container-border` / `--container-radius` / `--container-fill`），行与行之间一条 `--token-border-muted` 发丝线；可管理的对象（服务卡、列表栏、模型表、本机工具、空资源）用同一个容器。Transcript 卡片仍是无边框的 `--surface-group`。
2. **颜色是信号。** 每个面唯一的主操作是反色胶囊（主文色底、面板色字，Grok 的写法）；开关开启同样反色。强调色只给状态标记（单选圆点、被选中的预览块、焦点、链接）与 Composer 自己的 Send。其余按钮、选择器与分段是中性填充。状态色只在真有状态时出现。
3. **同一种东西只有一个样子。** 按钮、下拉触发器、分段轨道是同一张胶囊控件面（`--control-fill`、全圆角、无描边，悬停 `--control-fill-hover`）；文字输入框是圆角矩形，在填充上保留一条 `--token-border-muted` 边界，因为它要被认出是可以打字的地方；分段的选中块是 `--control-thumb` 胶囊（图片选项块保留卡片圆角）；选中态只有 `--token-selection-bg` 一种。
4. **层数越少越安静。** 窗口底 → 浮起的主面板与右栏 → 内容；内容里最多再有一层卡片，不卡片套卡片。弹窗与浮层是独立的一层，保留自己的边框与阴影。
5. **默认只露结论和入口，细节点开再看。** 复杂规则放进二级页（行末 `›` 进入，页顶「返回 + 标题」）。Working 步骤行的信息分层与回合轨道是保留资产（见「审美契约」）；步骤默认一行，列表、输出与路径点开再看。

三档疏密：规则相同，松紧按面分档。

| 档 | 用于 | 分寸 |
|------|------|------|
| 填表 | 设置、对话框 | 设置是紧凑窗口（最大 64rem × 46rem，导航 216px），页面内容铺满面板，不留居中窄列；分组间 `--space-8`，行上下 `--space-3`，标签与说明行高 `--leading-snug`、间距 `--space-0-5`；设置里的按钮用 sm（28） |
| 阅读 | 回答正文、计划与知识全文 | 全屏最重：reading 字号、主文色、不加框、固定行宽 |
| 干活 | 左栏、右栏、Working、智能体与资源列表 | 最密：单行为主，靠图标与次级色分主次，不用卡片分隔每一项 |

## 审美契约（验收数值）

「形式可以丰富，信息必须克制」拆成可测量的数值。屏幕验收与 `check:ui-contract` 以本表为准；调整分寸时同时改本表与门禁。

| 维度 | 契约值 |
|------|------|
| 表面信息量 | 每行最多 1 个图标 + 1 句主文 + 1 个紧贴对象的数字（耗时）；不出现第二句。Working 步骤行的结果摘要（命令本身或「4 个文件」这类结果）是标题的后半句，不算第二句 |
| 说明 | 需要解释的用次级正文（正文字号、次级色）写在标签下，不用 12px 灰字，也不全靠 ⓘ；12px 只给时间戳和耗时；最浅的说明灰只给占位与禁用 |
| 字号与字重 | 4 档：18 / 15 / 14 / 12；字重三档：400 正文，500 控件与列表标题（按钮、胶囊、徽标、导航选中、列表名），600 只给标题与分组标题 |
| 文字层级 | 3 级：主文、次要、禁用；强调色只用于进行中、选中、主操作 |
| 状态色 | 完成绿、进行中强调色、受阻琥珀、失败红、取消灰加删除线；完成项标题保持主文色 |
| 表面禁止项 | `session://`、8 位以上十六进制哈希、原始工具 id 与 `snake_case` 标识、HTTP 状态码、字节数、原始 provider / model id、原始枚举、回执句、「诊断」折叠：默认画面出现 0 次 |
| 溢出渐隐 | 单行放不下时不换行、不写「+N」；从宽度 70% 处开始渐隐，到末端完全透明（`OverflowFade`） |
| 跟随视窗 | 高 `min(40vh, 360px)`；顶部遮罩 0% 全透明、18% 处 25% 不透明、45% 处完全不透明；跟随滚动 200ms 缓动 |
| 动效时长 | 微交互 120ms；展开与面板 180–240ms；循环氛围动效 1.5–2.9s；每个进场都有退场；一条 transition 只有一条缓动 |
| 悬停定位 | 只作用于 Working 里可点开的行标题：静止为次级色、字重 400，悬停或键盘聚焦时变主色、600，颜色 120ms 过渡；用隐藏的粗体副本预留宽度，文字不跳；图标、耗时、状态、展开正文、叙述与思考段落不变；不加背景、不加描边；只在 `hover: hover` 指针设备上出现 |
| 控件唯一 | 一个概念一个控件；同一个数字一屏只出现一次 |
| 图标 | 只有 `ui/Icon` 一套，线宽 1.6，行内 16px；文字当图标为 0 |
| 胶囊 | 高 `--chip-height`（24px），网站图标 `--chip-icon-size`（14px），标题用正文角色，胶囊间距 8px（4px 网格）；回答里的来源胶囊与本地胶囊（项目文档、项目图片、调查记录）同一外观，本地胶囊以文件 / 图片 / 产物图标区分 |
| 圆角与间距 | 卡片 10，面板 14–18，胶囊全圆；间距走 4px 网格，行间距 8–10 |
| 解释的去处 | 会影响决定的说明用次级正文写在标签下；只是补充的放进 `data-tooltip`；能让控件自己说明的（预览缩略图）就不另写 |
| 行的两端 | 一行要么两端都有内容（左边标签或标题，右边数值、状态或动作），要么只有一个主体；只在一侧放一个小字、另一侧空着的标题行为 0，分组靠分隔线与留白 |
| 动作的位置 | 属于整个区块的动作并入它的头部行右侧，不在头部下方单独占一行（计划展开后的导出、保存、复制在「计划 · 状态」那一行；计划门的模型胶囊与停止在「实施此计划？」那一行）；卡片末尾的主要动作可以成行，作为卡片的收尾；长内容末尾的「收起」「展开全文」居中，是那一行唯一的主体 |
| 次级正文的数量 | 一个区块至多一句次级正文，放在区块标题下；其余补充进 `data-tooltip`；行尾不挂灰字 |
| 对齐 | 标签左对齐，数值右对齐并用等宽数字，同一列基线对齐 |

**保留资产**：Working 步骤的信息分层（标题行「图标 · 标题 · 结果摘要 · 状态 · 耗时 · 箭头」、标题下的内容层、展开详情、原始回执层；2026-12 起按用户要求从每步一卡改为一回合一卡、卡内步骤成行，见「Transcript 卡壳」）、「已思考 · 时长」、Active 扫光、Composer 折射边缘、Max 粒子、子代理点阵、Working 行的悬停定位、Working 回合轨道（每回合的节点与连续竖线，比只列步骤的 harness 多出的「回合」层次）与 Composer 聚焦边框的 Agent 色相。减法不碰它们，只清理其中露出的调试字段；`check:ui-contract` 为每项保留一条回归检查。

## 刻度（唯一真值：`src/renderer/styles/design-tokens.css`）

| 维度 | 变量 | 取值 | 用法 |
|------|------|------|------|
| 控件高度 | `--control-height-sm/md/lg` | 28 / 32 / 36 | pill、列表行、导航项、输入框、按钮统一落在此三档；只展示不操作的胶囊用 `--chip-height`（24） |
| 圆角 | `--radius-sm/md/lg/xl/2xl/full` | 6 / 8 / 10 / 14 / 18 / 9999 | 控件、输入与按钮 `md`；卡片 `--radius-card`（lg）；Composer 壳与浮层 `xl`；Sheet 与对话框 `--radius-sheet`（2xl）；pill `full` |
| 间距 | `--space-*` | 4 基（另有 `--space-0-5` 2px） | panel 内边距 `--space-3`（工作台右栏 inspector 外壳同此）；section 间距 `--space-5`，设置页分组间 `--space-8`；禁奇数 px；分栏用整数份额（`1fr 2fr`、`32fr 68fr`），份额加起来小于 1 时被最小宽度卡住的一栏会让另一栏拿不满剩余空间 |
| 字号 | `--type-<角色>-size` / `-line` | 见下表 | 只引用四个角色；`data-font-scale` 的 small / large 同时重映射全部角色；meta 是 12px 下限 |
| 行高 | `--leading-none/tight/snug/normal/relaxed` | 1 / 1.25 / 1.375 / 1.5 / 1.625 | 正文 `normal`，紧凑标题 `tight`；设了排版角色字号的规则优先用同角色的 `--type-*-line` |
| 时长 | `--duration-fast/base/slow` | 120 / 180 / 240ms | `--transition-*` 是 `duration + --ease-standard`；状态动效用 `--motion-disclosure` / `--motion-indicator`（`--ease-emphasized`）与 `--motion-overlay` |
| 字距 | `--tracking-tight/heading/normal/wide` | -0.02 / -0.011 / 0 / 0.04em | 大标题收紧、标题轻收、正文默认、kbd 等少量标签加宽 |
| 阴影 | `--token-elevation-1/2/3` | 卡片 / 浮层 / Sheet 与对话框 | 只表达层级；不叠加装饰光晕 |


**排版层级（唯一一套，四档）**

| 角色 | 字号 / 行高（medium · small · large） | 用于 |
|------|------|------|
| `title` | 18/26 · 17/24 · 20/28 | 页面、对话框与面板标题，每屏最多一个 |
| `reading` | 15/26 · 14/24 · 16/28 | 回复正文、计划与知识卡全文；列表页标题（600） |
| `body` | 14/22 · 13/20 · 15/24 | 界面默认：工具行、任务、设置项、列表行、按钮、字段名、输入框 |
| `meta` | 12/18 · 12/18 · 13/20 | 只用于时间戳、耗时这类紧贴对象的数字（下限），不写句子 |

CSS 写法：`font-size: var(--type-body-size); line-height: var(--type-body-line);`。字重三档：`--font-normal`（400）正文；`--font-medium`（500）控件与列表标题；`--font-semibold`（600）只给页面、对话框、面板与分组标题。中文系统字体（Microsoft YaHei UI、PingFang SC）没有 500 字重，500 下中文保持常规体、只压实拉丁字母；600 会把中文渲染成整套粗体，所以不用于高频出现的控件与行标题。等宽字体只换字族（`--font-mono`），字号跟随所在角色。门禁拒绝任何非角色字号（包括对角色做缩小计算）；`display`、`heading`、`item`、`label`、`caption`、`overline`、`code` 角色已删除，不得恢复。

## Primitive → Semantic 迁移对照

组件 CSS 只能引用右列。左列 primitive 仅允许出现在 token 定义层。

| Primitive（禁止出现在组件 CSS） | Semantic（使用这个） |
|------|------|
| `rgb(var(--color-bg-0))` | `var(--token-bg-app)` |
| `rgb(var(--color-bg-1))` | `var(--token-bg-shell)` |
| `rgb(var(--color-bg-2))` | `var(--token-bg-panel)` |
| `rgb(var(--color-bg-3))` | `var(--token-bg-raised)`；作为 hover 底色时用 `var(--token-interactive-hover)` |
| `rgb(var(--color-surface-overlay))` | `var(--token-bg-overlay)` |
| `rgb(var(--color-border-subtle))` | `var(--token-border-muted)` |
| `rgb(var(--color-border-default))` | `var(--token-border-default)` |
| `rgb(var(--color-border-secondary))` | `var(--token-border-card)` |
| `rgb(var(--color-border-strong))` | `var(--token-border-strong)` |
| `rgb(var(--color-accent-500))` | 焦点环 `var(--token-border-focus)` |
| `rgb(var(--color-accent-ink))` | 强调文本/图标/描边 CTA `var(--token-accent-primary)`、链接 `var(--token-text-link)` |
| `rgb(var(--color-text-primary))` | `var(--token-text-primary)`（主文） |
| `rgb(var(--color-text-secondary))` | `var(--token-text-secondary)`（次要） |
| `rgb(var(--color-text-muted))` | `var(--token-text-disabled)`（禁用与占位） |
| `rgb(var(--color-text-disabled))` | `var(--token-text-disabled)` |
| `rgb(var(--color-success \| warning \| error \| info))` | `var(--token-status-success \| warning \| error \| info)` |

**带 alpha 的 primitive**（如 `rgb(var(--color-bg-3) / 0.78)`）不能直接换成语义 token（token 已包含 `rgb()`）。改写为 `color-mix`：

```css
/* 迁移前 */
background: rgb(var(--color-bg-3) / 0.78);
/* 迁移后 */
background: color-mix(in srgb, var(--token-bg-raised) 78%, transparent);
```

边框 token 已内含 alpha，**禁止**再追加 `/ 0.65`。

## 状态与交互态

Settings 是紧凑窗口（最大 64rem × 46rem，导航 216px），页头与正文共用面板内边距（`--space-8`），内容铺满面板；关闭按钮留在窗口右上角。

- 用途与风险写在所属字段下方，正文说明按阅读行长控制，编辑器、列表与预览按内容需要分配宽度。
- 常规页个人资料集中在一行，语言使用紧凑分段控件，工作过程的两个选项以同一组步骤呈现「跟随最新」的顶部渐隐和「全部展开」的完整时间线，全局指令说明留在编辑框上方。
- 外观页的应用显示模式用「跟随系统 / 浅色 / 深色」分段控件，两张预览选择唯一编辑器的目标，窄容器纵向排列。
- 每张预览使用本身的主题编译结果绘制导航、正文、代码字体和强调色操作。
- 主题预设、配色、字体、对比度、导入与复制都作用于该目标。
- 字号和 Composer Markdown 使用普通设置行。
- Agent 指令随内容增高，最小两行、最多视口高度 45%，之后内部滚动。
- 独立技能与策略的全文编辑区使用可用空间。

- 状态类一律 `is-*`：`is-active` / `is-selected` / `is-running` / `is-disabled` / `is-error`，并配对应 `aria-*`。禁止裸 `.active` / `.current`。
- 任何定义了 `:hover` 的可交互选择器必须同时有键盘对应：同一元素的 `:focus-visible`、`:focus-within` 或 `:focus` 规则（`check:ui-contract` 的 `hover-focus-pair`）。只有滚动条与 aria-hidden 的拖拽手柄是纯指针。
- 焦点与悬停必须看得出差别：悬停只抬表面或提亮文字，键盘焦点画焦点环。把 `:hover` 与 `:focus-visible` 写进同一条规则再去掉 outline 的写法由 `focus-same-as-hover` 拒绝。
- 焦点环统一 `--token-border-focus`；禁止 `outline: none` 而不提供等效焦点样式。
- 在文本框里按 Enter 提交、选中或关闭之前，先用 `lib/ime` 的 `isImeComposing` 排除输入法组字（Chromium 报 `isComposing`，WebKit 报 keyCode 229）。组字时的 Enter 只用来上屏候选词，Escape 只用来取消组字。
- **Windows 高对比度（forced colors）**：系统会重绘全部作者颜色、去掉阴影并压平底色。`design-base.css` 用系统色补回只靠阴影或底色表达的状态：键盘焦点是 `Highlight` 焦点环，选中项（`aria-selected`、`aria-current`、`is-selected`）是 `Highlight` 底与 `HighlightText` 字，禁用是 `GrayText`。这组规则只在 forced colors 下生效，并有意压过组件规则。
- **读屏播报**：Transcript 有一个礼貌的 live region（`features/transcript/ReplyAnnouncer`）。每条助手回复在完成时读一次（去掉 Markdown 标点，约 300 字处按词截断），流式输出不逐字播报。切换会话或清空消息时清除上一次播报，打开会话时已有的历史回复保持静默。
- 按压态：可点击控件都有 `:active` 反馈（轻微压暗或 0.98 缩放），时长 `--duration-fast`。
- 动效由真实交互与运行生命周期驱动，规则见「动效」。

## 双体系（摘要）

| 体系 | 数据 | 作用域 |
|------|------|--------|
| 全局 Appearance | `appearance.theme` + `chromeThemes.light\|dark` | Shell、Settings、transcript、全局 CTA/focus |
| Compose Agent | `.agent.md` `accent` → `--composer-mode-accent` / `--composer-effort-*` | Composer 边框、send、Effort/Max 色相；运行态 `is-running` 使用 token 化 energy orbit |

- Light/Dark（含 system）影响两套体系的亮度调制。
- 不提供 translucent sidebar。
- 主题分享格式：`rdc-theme:`（拒绝 `codex-theme-v1:`）。
- 预设：RDC（默认）+ Absolutely / Ayu / Catppuccin / Dracula / Everforest / GitHub / Gruvbox / Linear。

## CSS 入口

- 唯一全局入口：`src/renderer/main.tsx` → `styles/global.css` → `design-system.css`。
  - `design-system.css` 只按 token、motion、base、reduced-motion 顺序导入，不在入口文件里写规则。
  - 唯一的断点表在 `styles/global/breakpoints.css`：1280（设置导航收窄）/ 1100（终端活动表）/ 960（Settings / Knowledge 模态改为单列）/ 920（`RIGHT_RAIL_DRAWER_BREAKPOINT`，右栏改为覆盖式抽屉，见 `src/shared/constants/layout.ts`）/ 720 / 640 / 480，不得新增其他 max-width 断点。
  - 左右抽屉各自从所在一侧滑入。
  - 720 与侧栏折叠对齐；feature 选择器留在所属 feature 样式，不写进 global。
- 禁止恢复 `styles/tokens/*` 或未接线的 `oklch-themes.css`。
- 生产 CSP：`style-src 'self'`（无 `unsafe-inline`）+ `style-src-attr 'none'`。Appearance chrome（`applyChromeTheme`）与组件动态样式必须走 constructable stylesheet（`adoptedStyleSheets` / `useDynStyle` / `assignDynStyle`），禁止 `<style>.textContent` 或 `element.style` 注入。
- Settings 文件不带格式版本；合法的 `appearance.chromeThemes` 用户配置经严格 schema 校验保留，其他格式写下的文件在启动时明确报错并保留原文件。

## Token 使用规则

- **必须**引用语义 token（`--token-*`），禁止在组件 CSS 中直接用 primitive token（`--color-bg-3`、`rgb(var(--color-accent-500))` 等）。
- `--token-*` 完整定义在 `src/renderer/styles/design-tokens.css` 的语义层。
- 字号只引用排版角色 `var(--type-<角色>-size)` / `var(--type-<角色>-line)`，**禁止** px 字面值与对角色做缩放计算。
- 间距必须用 `var(--space-*)` 变量，**禁止**奇数像素值（3px、7px、9px）。
- 行高只用 `var(--type-*-line)` 或 `var(--leading-*)`，字距只用 `var(--tracking-*)`；`0`、`normal`、`inherit` 是复位，不算取值。字号不写 em、rem 或 px，等宽字体也跟随所在角色。
- media query 只用断点表（`styles/global/breakpoints.css`）里的宽度。
- 每个没有回退值的 `var(--name)` 都必须有定义（renderer CSS、在运行时设置它的脚本，或 `src/shared/theme`）。引用不存在的变量会让整条声明在计算时失效并继承父值：`--font-regular` 曾让 400 字重继承成 600，`--line-normal` 曾让行高继承父值。

## 按钮规则

- 动作按钮只有一套：`.button`（基类） + `.button-primary / button-secondary / button-ghost / button-danger`，定义在 `src/renderer/ui/Button.css`（由 `styles/global.css` → `ui/kit.css` 导入）。列表行、披露（summary）、菜单项、Select / Popover 触发器等不是动作按钮，分别由 `ListRow`、`Details`、`Menu`、`Select`、`Popover` 承担，不受此条约束。
- React 层用 `<Button variant="primary|secondary|ghost|danger|reset" size="sm|md|lg">`（`src/renderer/ui/Button.tsx`）。`reset` 去掉按钮铬，只在不会被 `.button` 特异性盖过现有菜单内边距时使用。
- 按钮是胶囊（`--btn-radius` = 全圆角）：普通按钮是中性填充 `--control-fill`、无描边（透明边框保留盒子，forced colors 下由系统画边界）；主要动作是反色胶囊（`--btn-primary-bg` = 主文色，字为面板色），一个面最多一个，其余动作用 secondary 或 ghost。单选分段是胶囊轨道加 `--control-thumb` 胶囊选中块，不画描边。输入框保持圆角矩形。默认控件高度 md，设置与紧凑工具栏 sm。Composer Send 保留 Agent accent 实色的领域契约。
- **禁止**新增第三套按钮类名，禁止在 feature CSS 中重复定义按钮样式。
- 原生 `<button>` 只出现在 `src/renderer/ui/`：外观属于领域的控件（会话与项目行、导航项、窗口按钮、披露头、卡片触发器）用 `ui/PlainButton`，它没有自己的样式，只固定 `type="button"` 并转发 ref。门禁：`check:ui-contract` 的 `bare-button`（上限 0）。

### 多行输入与全文编辑

共享 `Textarea` 是多行纯文本输入唯一实现。`sizing="content"` 从一行随内容增长，默认最多八行再内部滚动，清空后收缩；初始/异步值、宽度和字体变化及折叠展开均重新测量。动态尺寸使用 CSP 允许的 constructable stylesheet，不使用内联样式，不提供手动拖拽角。

`sizing="fill"` 用于技能、策略等全文编辑：上级 flex/grid 传递剩余高度，标题、标识与操作栏按内容占位，正文吸收余高并内部滚动，不叠固定像素上限。窄屏资源列表限高、正文保留可用编辑面积。Composer 的发送、IME、快捷键保持领域所有权；CodeMirror 是专用 Markdown 编辑实现，不复制普通 textarea 的测量逻辑。CodeMirror 不进入口 chunk：它按需加载（`features/composer/composerMarkdownLoader.ts`，应用空闲时预取），加载完成前 Markdown Composer 显示同尺寸的普通输入框并绑定同一草稿，编辑器接管时若输入框有焦点则把焦点与光标（末尾）交给编辑器；思考行是否可见所用的 Markdown 解析器同样按需加载，加载前非空文本一律可见，加载后重新判定。

## 颜色使用规则

- 强调色（`--color-accent-*`）只用于：焦点环、链接、进行中状态、被选中的选项标记与 Composer 的 Send（见「组件与样式归属」的 accent 条）；主要动作与开启的开关是反色，不用强调色。不得用于正文、装饰或多处背景。全局 accent 来自 Appearance chrome 编译，不接管 Composer。
- 强调文本、图标与描边 CTA 读 `--token-accent-primary`（primitive `--color-accent-ink`）：`compileThemeChrome` 从 accent-400 出发，沿同一色相向远离背景的方向调亮度，直到在 `bg-1…bg-3` 上都达到 4.5:1；实心 accent 面上的文字/图标读 `--token-text-on-accent`（`--color-text-on-accent`），取近黑与近白中对比更高者。Composer Send 同理读 compose 派生的 `--composer-mode-on-accent`。任何主题与自定义 accent 都不再靠人工挑色保证可读。
- **对比度由编译器保证**：`compileThemeChrome` 对每个读出来的颜色调用 `readableOn`，在 `bg-0…bg-3` 与浮层表面上检查。
  - 文字色阶（主文、次要、tertiary、muted）与状态色（success、warning、error、info）要求 4.5:1，焦点环 `--color-focus-ring`（`--token-border-focus` 的来源，起点是 accent-500）与控件边界 `--color-control-boundary`（`--token-border-control` 的来源，起点是叠在面板上的强边框；未勾选的复选框只靠它辨认）要求 3:1。
  - 只移动不达标的值，达标的原样输出；禁用文字 `--color-text-disabled` 按 WCAG 豁免。
  - `src/shared/theme/compiler.test.ts` 逐个扫描全部预设的深浅两套。
  - 默认 RDC 主题被移动的值：浅色焦点环从 2.5:1 的 `27 157 204` 移到 `24 140 181`，浅色 info 从 1.7:1 的天蓝移到 `5 110 156`；控件边界深色为 `114 114 114`、浅色为 `126 131 137`（原先复选框用默认边框，约 1.3:1）。
  - 默认 RDC 主题是中性石墨：深色表面 `#141414`、墨色 `#f0f0f0`，浅色表面 `#fafafa`、墨色 `#1a1a1a`，强调色仍是 RDC 青。设置文件里仍是旧默认（深色 `#0f1115` / `#f4f6f8`，浅色 `#fafbfd` / `#151d27`）且预设为 RDC 的主题读入时跟随新默认；改过的值原样保留（`followCurrentRdcDefault`）。
- 状态色（success / warning / error / info）只用于语义状态，不得挪作装饰。
- **双体系**：全局 chrome（`chromeThemes.light|dark` → `compileThemeChrome`）驱动 shell/Settings/transcript；Composer 第二套由当前 agent 的 `.agent.md` `accent` 派生 `--composer-mode-accent` 与 `--composer-effort-*`（边框、send、Effort/Max 滑条、Max 字色、Max mode / Fast 角标开态）。禁止这些 compose 控件再读 `--token-border-focus` 或裸 `--token-effort-*` 作为唯一色源。Light/Dark 只调制 compose 派生色的亮度，不替换色相来源。`--token-effort-*` 仅为 compose 变量缺省回退，禁止挪作其它装饰或背景。
- Effort 弹层的 Max mode / Fast mode 只在模型支持时出现：unsupported 不占位，fixed 显示为锁定开启，selectable 才允许切换。收起胶囊只在对应模式开启时前置图标。
- Agent accent 必须可配置（`.agent.md` + Settings → Agents GUI）；`AGENT_SEED_ACCENTS` 仅用于 builtin seed 初值，不是运行时权威。
- `--token-context-*` 色阶专用于上下文面板的分类：分段条、类别色点、环形图扇区，以及构成树类别行的图标，不得挪作其它装饰或背景（类别行不铺分类色的底）。
- 表格（`patterns/presentation` 的表格块、逐轮用量调用表）：最左列与最右列靠外一侧不留内边距，表格文字与上方标题同一条边线；数字列的单元格与表头一起右对齐。
- `--token-dataviz-*` 只给图表的标记（柱、线、点、图例色块）着色，规则见「数据可视化」；文字永远用文字色，强调色与状态色不进图表序列。
- 不得引入非 `design-tokens.css` / `compileThemeChrome` 定义的新颜色；需要新颜色时先在 `--token-*` 或 chrome 编译层添加并说明用途。
- Composer 运行态用 `--composer-mode-accent` 驱动 `composerEnergyOrbit`：`.composer-energy` 是固定的圆角光环，持有 2px exclude 遮罩与分层 drop-shadow；其中的 `.composer-energy-sweep` 是边长等于光环对角线的锥形渐变层，起始角 −130° 减去渐变 28° 的前导，`transform: rotate` 2.85s 匀速转满 360°。锥形渐变的颜色只取决于绕中心的角度，转动居中的渐变层等同推进起始角，四角光带伸缩不变，而转动在合成线程完成，不逐帧重算样式与重绘。光层不截获指针，不旋转遮罩，不使用径向光斑沿四边平移。停止后光层卸载，accent 同时用于边框、send 与 Effort。

## 数据可视化

图表与前后对比只展示调查已经记录的东西：数字来自回执与记录，派生只有差值、比值、变化百分比与样本的中位数、均值、最小、最大、求和；视图不做图像差异计算，不跨 capture 比较。不引入图表库，图表是 `src/renderer/ui/charts/` 与 `src/renderer/patterns/investigation/blocks/` 下的 SVG 组件（几何用属性，颜色用类），其余 SVG 仍只在图标与少数登记的所有者里。

- **配色**：`--token-dataviz-series-1…6` 按固定顺序取（蓝、橙、青绿、黄、品红、绿），不循环；第七个序列并入「其他」或拆第二张图。深色是同一组色相为深色表面重新取的步进，不是另一套色板。两套都经数据可视化校验脚本验证：相邻 CVD ΔE ≥ 10、正常视觉 ΔE ≥ 20；前三色两两之间也通过（深浅各自 ΔE ≥ 12）。浅色下橙、青绿、黄、品红对浮层表面不到 3:1，所以每张图都带直接标签或数据表。
- **实验三相固定色**：`--token-dataviz-baseline` / `-variant` / `-restored` 依次是序列 1–3，所有图里基线、变体、恢复用同一色；恢复叠在基线上时用虚线。实线与虚线另表示「观察到」与「重建或推断」。
- **标记**：柱最粗 24px（分组时 14 / 10px），数据端 4px 圆角、基线端方角；线 2px；网格与轴是 1px 发丝线（`--token-dataviz-grid` / `-axis`）；噪声带用 `--token-dataviz-noise`。须线（最小到最大）用次要文字色 1px。
- **标签与图例**：两个及以上序列必有图例；只有少量柱时在柱端写值，多了交给悬停提示与数据表。轴刻度取整，单位只在轴上写一次（同一张图共用一个显示单位：s / ms / µs）。
- **图表组件**：`BarChart`（横向柱，可带最小到最大须线）、`LineChart`（按序类别的 2px 折线，缺值断线，少量点时画点，悬停出十字线与各序列值）、`TimelineChart`（每行一段起止区间，共用一条轴，瞬时事件至少 1px）。三者共用 `chartScale`、图例与数据表。
- **数据表**：每张图有「查看数据」，表格列出全部值（图只画最大的若干行时，表仍列全并在图下说明）；聊天卡里的预览图不带数据表，完整的图一键可达。悬停命中区比标记大，是指针专用的冗余信息（`aria-hidden`），数据以表格为准，十字线因此是 `check:ui-contract` 登记的指针专用悬停。
- **前后对比**：`ui/ImageCompare` 是唯一的对比组件：滑条（分隔线 `role="slider"`，←/→ 每次 2%，Shift 10%，Home / End 到两端）、并排、差异图、恢复后四档，按有无图像出现；两张图像素尺寸不同时不拉伸，自动改并排并写明原因；任意一张进 `ImageViewer`。知识插图在同高且宽度只差一列时可沿左缘等比对齐，测量图仍要求像素尺寸完全相同。
- **Surface 渲染器**：`patterns/presentation/SurfaceRenderer` 按 id 递归画主进程解析好的组件树，不认识调查记录类型（ESLint 拒绝它与 `ui` 导入调查类型或 `patterns/investigation`）。布局：stack 上下排列；row（2–3 列）与 grid（2–4 列）用容器查询，每列放不下时依次减列直到一列；card 是带细边框的分组；tabs 用 `ui/Tabs`（下划线或分段），选中项只留在本次渲染；collapsible 用 `ui/Disclosure`，缺省收起。叶子：指标（「之前 → 之后」共用一个显示单位，占比不写相对变化）、文本（`{name}` 占位按界面语言写入绑定值）、标注（色调 + 图标，论断的验证等级由所属方画在标题旁）、徽标、图像与区域裁切、前后对比、柱 / 折线 / 时间线图、表格、数值表（与对照列相等的格写「不变」，值在悬停提示里）、示意图（标「示意图」）、动作按钮。标题、徽标与动作不加框，其余叶子各在一个框里（同一「复制为图片」与不可读写法）；读不到的组件写「证据不可读」，原因只进「复制详情」。所在表面由 `PresentationSurfaceContext` 给出：会话、显示方式（`page` 阅读页带每个组件的动作；`print` 把标签页与折叠块全部展开、各带标题；`card` 聊天卡只画 highlights，对比为缩略图、图表不带数据表；`live` 就地操作的界面（回答里的界面与用量报告），标签页、折叠块与动作可用，没有逐组件复制；回答里的界面顶层组件首次出现时以 `rise-in-4px` 依次进场），以及所属方注入的正文、领域组件、验证等级与动作渲染器，组件因此不依赖 Markdown 栈与 Composer。用量报告是第三种表面（`usage`），由宿主组合，tokens 用紧凑记数（12.3K）、费用按美元写（不足一美分保留四位小数），逐轮列表的分段条与类别列表沿用上下文面板的分类色。
- **调查组件**：`patterns/investigation/blocks/` 画视觉报告里的调查组件（论断、实验、像素证据、Pass 图、资源生命周期、GPU 耗时、Shader 差异、跨 capture 对齐、像素采样、证据链）。它们经表面的 `renderBlock` 注入，仍放在呈现组件的框里（同一「复制为图片」与不可读写法），呈现积木因此不必认识调查类型。Pass 图从左到右按依赖分层，观察所得的节点与边实线、重建或推断的虚线，并固定标注「重建的模型不等于原作者的设计」；选中一个 Pass 高亮它的上下游，其余变淡；图较大时大分组折叠成一个节点，点开展开；缩放用按钮、聚焦后的 + / − / 0 与触控板捏合（Ctrl + 滚轮），普通滚轮仍滚动页面，拖动平移，双击背景复位。资源生命周期每个资源一行，读、写、读写、绑定各用不同形状与序列色，标记以外一条细线连起首末使用。GPU 耗时复用图表组件，固定标注「回放收益不等于项目实际收益」，不画显著性判断。Pass 图与生命周期各带「查看数据」，Shader 差异复用 `ui/DiffBlock` 并折叠未变的行。像素采样每格一个色块（SVG `fill` 属性）加通道值，与该行首格相同的格写「不变」；证据链按论证顺序列出论断与证据，各带验证等级或认识状态。
- **打印**：视觉报告导出 PDF 时，工作台在窗口外按页宽（A4 减 15mm 边距）另排一份打印面，切到浅色主题并显示「正在生成 PDF…」遮罩，等字体、图片与图示就绪再打印；打印样式只显示打印面，组件不跨页断开，标题与分组标题不与下文分页。无论成败都恢复主题与布局。
- **上下文分类色**：八个占窗口的类别按固定顺序各取一色（对话 1、技能 2、规则与指令 3、系统提示 4、子 Agent 5、工具定义 6、运行时上下文 7、MCP 工具 8），`--color-dataviz-7` / `-8` 只为这套固定分类补的两档，图表序列仍只到 6。延迟加载工具用弱化文字色、空闲用轨道色，都不占序列色。深浅两套经校验脚本验证：相邻 CVD ΔE 最差 11.1、正常视觉最差 21.1。分段条与环形图相邻扇区之间留 2px 表面间隙。
- **环形图**：`ui/charts/DonutChart` 画一次请求各类别占 prompt 上限的份额，从顶部顺时针按分类顺序排列，剩余部分是轨道；中心只写一个数（已用百分比）加一个词，环本身不写字。扇区与旁边的行联动悬停，其余扇区变淡；扇区的悬停提示是指针专用的冗余信息（`aria-hidden`），读屏读整张图的名字，逐项数字在旁边的构成树里。
- **实验五步条**：基线、干预、变体、回退、恢复五格，每格图标加文字写「已核验 / 缺失 / 无效」，颜色只重复图标与文字已表达的状态。

## 新增组件规则

每个新组件必须：
1. 覆盖所有交互状态：rest / hover / active / focus / disabled（按需加 loading / error）。
2. 通过 CSS 变量控制 variant，不得在选择器里硬编码颜色。
3. 不使用内联 `style={{}}`，动态值（宽度百分比、JS 计算值）例外。
4. 文件行数不超过 300 行（组件）/ 200 行（hook / service）。

## 信息取舍

卡片、弹窗、独立标签和打印共用相同的内容边界。交互图保留模拟标识、读数、单位和可操作的参数，公式绑定不生成折叠区。插话用原文、时间和单一投递状态构成一条回执。不要给已清晰表达的状态再加一段机制说明。

## 空态

所有空态使用统一 `<EmptyState variant title description? actions? visual?>`，三种形态各有用途：`inline` 是列表里没有行时的一行安静说明（Sidebar、Knowledge 列表、能力选择）；`panel` 是带创建动作的空资源：它的东西本该放进的那个容器（同一细边框圆角），里面居中一句主文、一句次级正文与创建动作；`page` 填满所在栏位并居中，用于「选择一项查看详情」和 Right Rail。空态用正文字号次级色写一条状态或可执行的下一步，例如「暂无任务」或「请先导入 .rdc 文件」。有结果后移除空态。

- 消费方不再自己包边框盒子。
- Right Rail 各标签通过 `visual` 槽显示中性、紧凑的线框图（`RightRailEmptyVisuals`），配一句 honest copy；不用彩色等距场景、渐变或模糊阴影。
- 需要操作时把按钮放进 `actions` 槽。

**阅读面板与披露**：计划全文、上下文面板、项目文档与调查记录共用 `ReadingSheet`：占据 Composer 上方的阅读区，按内容高度展开、最多到可用高度；头部、状态条与底部固定，正文是唯一滚动区，不出现双重滚动；工作台外（组件目录）居中显示。
  - 两档尺寸：`size="reading"` 是上面的阅读区；`size="expanded"` 离开阅读区，按知识中心的 16:10 公式（`88vw × 86vh` 内接，硬顶 `120rem × 70rem`，`≤720px` 留 `--space-4` 边距铺满）居中。切档只换外框，正文仍是同一个滚动区，阅读位置靠浏览器的滚动锚定保持。
  - 有展开档的面板由所属方传 `onEscape`：Esc 先收起展开档，再次 Esc 才关闭；关闭按钮与点背景直接关闭。
  - 一个面板里有多页时用 `ui/PageStack`，面板传 `back` 在标题左侧放返回键（朝左的 `ui/Chevron`），`titleRef` 让换页后焦点落到新页标题，`bodyRef` 交给页栈按页保存滚动位置。Esc 依次收起展开档、返回上一页、关闭；返回后焦点回到打开这一页的那一行。
  - 在另一层浮层（如 `TaskDialog` 列表）之上打开时，面板升到 `--z-overlay`，Esc 与焦点所认的栈顶层也是视觉上的最上层。受控披露用 `Disclosure`：箭头由组件绘制并随 `--motion-disclosure` 旋转，关闭时不渲染正文，开合由所属方决定（流式、最新步骤或用户手动）。普通配置项的按需展开继续用原生 `Details`。

**状态徽标与任务标记**：`Badge` 的 `soft` 变体按状态着色（成功、警告、错误、强调），`outline` 变体只做元数据标签（来源、类型、服务商），不暗示状态。`TaskStatusMarker` 每个显示状态一个字形：待开始灰色空心圆、进行中强调色旋转弧、已完成绿色实心对勾、部分完成绿色半实心圆、受阻琥珀色暂停、执行失败红色实心叹号、已取消灰色斜线；颜色只来自 `--token-task-*`，「失败」由 main 从当前执行派生，renderer 不推断。

**确定进度**：`ui/ProgressBar` 只用于总量已知的工作，值来自调用方报告的真实计数，不按时间推进、不编造比例；`active` 用进行中强调色，`done` 用完成绿。右栏 Tasks 不用进度条，进度由编号节点的状态与卡头「已完成 N/M」表达。旁边已有说明文字时它不抢焦点；单独出现时（`standalone`）可聚焦，计数在悬停提示与读屏中读出。总量未知的等待继续用 `Spinner`。

共享空态区分紧凑区块与填充面板用途。带动作组的资源空态以有边界的中性实色承载标题、说明和动作；只有文案的紧凑空态不画边框盒，就地显示一行（或标题加说明）安静文字；Tools 的 MCP 保持紧凑，独立资源页使用剩余空间。资源列表行以实色表面、细边框和明确 hover/focus/selected 状态承载内容，长名称可换行，状态不能被挤掉；技能 description 不在列表展开。

## Composer 附件卡

Composer 底栏用量环悬停显示占用百分比，点开是上下文面板（概览、上下文报告、逐轮用量三页，规则见 `docs/ui/workbench-and-transcript.md`）。概览首行显示占用率、来源和已用／可用 Token，分段条标出压缩阈值，下面一列平铺各类别，本轮可生成量另列；「详细用量」承载三张统计卡与已知费用。底栏圆环沿用 `--control-height-sm` 外框，与发送按钮同为 28px。SVG 保持正方形，百分比按长度缩放，与圆弧之间留出可读间距。

- 待发附件排在书写区上沿，容器背景与 Composer 一体。图片以圆角缩略图作为唯一主动作，待发移除按钮在悬停、焦点和触屏下可达。文件卡显示类型和名称，完整名称可由键盘或悬停读取。
- 图片点击进入共用 `ImageViewer` 并按需读取原图。同条消息的图片可在查看器切换。Markdown 点击打开 `ReadingSheet`，其他常见文档交给系统关联应用。源代码和其他附件在文件夹中定位。关闭后焦点回到原附件。
- 新附件的描述与对比写在消息正文。历史附件的标注继续作为只读内容展示。有加载失败、拒收或模型读图限制时，在对应附件处提示。
- 移除叉仅 hover / `:focus-within` 显现；键盘聚焦时常驻。
- 颜色、字号、间距只引用 `--token-*` / `--type-*` / `--space-*`；样式在 `composer-attachments.css`，禁止回到 `app-shell.css` 的 primitive token chip。
- `<=480px` 卡片缩尺、托盘限高滚动，不得挤掉底栏控件。

## Transcript 卡壳

审批卡、Asked 卡、计划卡、计划阅读面板、handoff 建议行、子代理委派卡、Tasks 快照卡、图像缩略图与展开后的 Working 步骤共用 `--transcript-card-*` 变量：与设置分组同一种细边框容器（`--container-border`、`--container-fill`）。

- Working 的工具、图片、网页与 Compact 是步骤行，每步自己没有底色和边框，相邻行 2px，图标、标题、结果摘要、状态、耗时和箭头同一行；一个回合里连续的步骤行合成一张卡（一回合一卡，思考与叙述在卡外），回合层次由卡与轨道一起表达；展开是挂在标题下的细边框容器（规则见 `workbench-and-transcript.md`）。
- 普通工具和子代理共用 transcript 卡头组件：图标、标题、状态、耗时和箭头同一行；子代理与 Tasks 快照是容器，卡头下方为正文。
- 子代理的任务预览另占一行，与卡头共用点击和键盘入口；预览常规字重、次级文字色，溢出才淡出。
- 卡片展开后直接排列冻结 capsule 的原话字段，不保留「委派任务」一级折叠或重复正文底壳；事实与引用、执行约束仅在有内容时出现。
- 工作过程、最终回复与诊断为独立透明披露区，固定右端箭头和清晰 focus-visible。
- 主子过程共用 Working Process 内容、回合卡片与工具行组件。子过程保留紧凑密度。同一步内连续成功读取同类产物可按组展开，保留各自的回执、耗时与动作计数。任务快照中可定位的依赖项可跳到该快照内对应任务。
- 最终回复直接复用主回复 Markdown。
- 运行点阵只表达非确定性活动，不把时间映射成完成比例；终态静止并固定耗时。
- 缩略图经 `conversation:getToolImagePreview` 取 `data:` URL。
- 用量阅读面板的占用率与 token 分数共用一行，阈值紧随占用条。
- 明细顶部的 Tokens、Cache、Reasoning 三卡共用标题与主数字基线。
- 卡内标签靠左，等宽数字靠右，累计命中／未命中一对数值整体换行。
- 面板可用宽度不超过 38rem 时依次变成单列。
- 费用按实际回执显示在三卡下，再列上下文构成；未知指标显示「—」，已知零值显示「0」。

Tasks 历史卡在主回合每次真实创建或更新后各留一张，卡头以「添加任务／已更新任务」区别事件，右端显示当刻 `已完成 / 总数` 和固定箭头，不显示伪造的工具耗时。

- 批量创建只生成一张卡。每行顺序为 `ui/TaskStatusMarker` 状态图形、任务编号、阅读字号的标题和右对齐的短状态。编号与右栏一致，旧记录缺号按创建位置补。有未完成前置的待开始项显示「等待中」。已完成项标题退为次要色，只有取消项加删除线。
- 长标题单行省略，悬停显示全文，状态始终可见。有原因或依赖的行带箭头，单独展开后标题可换行，原因和前置任务与标题左对齐。
- 历史任务卡默认展开，单项详情默认收起。手动开合跨窗口化重挂载保留。旧记录缺少事件种类时显示中性「任务列表」。
- 右栏空卡画出它将要容纳的行的轮廓，尺寸与有内容时一致、横向铺满卡宽：任务是三个淡化的编号节点配标题条并用竖线相连，制品、输出与上下文是 28px 图标块配名称条，抓帧是一块 16:9 的画面占位；静止不动（不是加载骨架），下面一句阅读字号的次要色说明。
- 右栏每个分区是一张卡（Claude 会话侧栏）：任务卡是一条竖向进度轴，每步一个 28px 编号节点（待开始描边、进行中实心强调色带光晕、完成 / 受阻 / 失败为状态色浅底配同色数字、取消为虚线圈），节点之间细线相连，旁边是正文字号的单行标题和右对齐的短状态。只有取消项划掉，进行中的一项铺中性填充并加粗；资源行是 28px 图标块加阅读字号名称

任务预览只在外卡折叠时存在；外卡展开后从 DOM 卸载预览，正文位置只出现一份冻结 capsule 内容。

- 点阵仅在折叠态位于卡头分隔线下、渐隐任务文字后方，与状态、耗时、箭头所在列左右对齐；展开后卸载点阵，卡头保持普通工具的单行高度，正常为8列三行，按槽位宽度收为6/4列或隐藏，高度不足时两行；4px点径与4px间距不拉伸，原预览行高不变，点数不暗示进度比例。
- 子代理卡内只有一层框（卡片自己）：任务字段是左右两栏清单（字段名列宽 `--subagent-field-label`）；事实与引用、执行约束是清单里的折叠行（`WorkDisclosure` 的 `fold` 变体），展开后的子字段接在值列；工作过程、最终回复、实际发送内容是全宽分区行（`section` 变体，名称主文色），细线分隔；「复制诊断信息」是卡片右下角的动作。
- 步骤展开后只有诊断动作时，不画空容器，只留右对齐的复制按钮；子代理里的回执读取（`DelegationDiagnostics`）与共享复制按钮同样处理。
- 不可用记录显示说明而非空展开入口，hover 保持低对比且 focus-visible 保留圆角焦点轮廓。
- 任务原话字段在同一内容流按语义章节排版；任务与最终回复不另套正文气泡。
- 最终回复沿用 `MessageMarkdown` 的首尾及段落语义。
- 原始内容在所属分区内复用工具回执排版并按页面延伸。
- 工作过程不加正文壳，嵌入时仅由披露正文提供起始留白；主子工具行共用一棵语义 DOM 和工具卡骨架，紧凑样式只收紧卡内内边距，同层事件边框间距统一 --space-2，不去除普通工具的边框、卡头分隔线或正文归属。
- `background_wait` 仍是轻量事件。
- 共享工具列表仅约束直属步骤，不隐藏子执行时间线。
- 无叙述的 turn 不预留叙述间距；具备真实 toolCallId 的 Hook 诊断归入对应工具卡：正常完成仅在展开详情中显示，警告/错误在收起卡中提示并在详情保留；不改变工具自身执行状态。
- 无有效工具归属的生命周期诊断仍按原事件位置显示，旧记录不猜测归属。
- 子代理工作过程正文顶部为 --space-3、底部为 --space-4，不给末事件增加间距；不把诊断当作 commentary 或补造不可见 thinking。
- 默认工具摘要与输出完全相同时只展示一份，原始回执保持完整。

旧工作记录中缺少 `toolCallId` 的 Hook 完成输出仍位于真实事件位置，以紧凑的共享输出卡呈现：收起时只显示「钩子输出」，展开后显示原始文字。不能根据相邻位置推断它属于哪个工具。新记录中具有真实关联 ID 的 Hook 仍在所属工具详情内显示。

独立 钩子输出卡与前一工具的可见边框保持 `--space-2`（8px）间距，包含前一工具恰好是嵌套步骤末项的情况；下一 turn 继续使用共享 turn 间距。收起和展开均保持这一边界，窄屏不得因卡片间距产生横向溢出。

## 模态尺寸

计划预览使用 transcript 卡片容器与正文刻度，长正文限高且仅在溢出时对文本末端淡出；遮罩不覆盖状态与阅读动作，短内容自然收缩。审批门保留Composer壳，标题是阅读字号的问句；handoff 决策是与追问面板选项同款的整行（细边框、悬停加深、末尾箭头），长标签自然换行，不添加序号圆圈；意见使用共享Textarea/IconButton，底栏复用sm模型胶囊。不得按生成图放大控件、字号和行距。

知识中心与 Settings 居中。

- 知识中心外壳在 `88vw × 86vh`（硬顶 `120rem × 70rem`）内接最大 16:10。
- Settings 是紧凑窗口：宽 `min(64rem, 视口减两侧边距)`、高 `min(46rem, 视口减边距)`，与参考设置窗口同比例（约占 1440 宽屏幕的七成宽），内容铺满面板而不是在大窗口里留居中窄列。
- backdrop `padding: var(--modal-workbench-inset)`（`--space-4`，`≤640px` 为 0），底为 `--modal-backdrop`（`--token-bg-app` 40% 压暗）加 `--modal-backdrop-filter`（`blur(16px)`）；组件 CSS 只写 `var(--modal-backdrop-filter)`，禁止字面量 `blur()`。
- 960 堆叠导航，640 全屏去圆角。
- 禁止再写互相覆盖的多段 media query。
- 设置内容列与面板同宽，只靠 panel padding 留白，不再用居中 `--settings-content-max`。
- 内部表单分栏按 `.settings-center-panel` 容器宽度查询，不按视口猜测。

知识中心与 Settings 的内容使用实色分层、紧凑工具栏与清晰标题，避免嵌套装饰框和重复说明。

- Knowledge 保持空间 / 列表 / 详情三列（`grid-template-columns: 14rem minmax(17.5rem, 0.65fr) minmax(0, 1.35fr)`），左栏仅放视图与空间导航；类型与生命周期收进列表的筛选入口，以文字按钮表达多选；卡片信息默认折叠；960px 以下用空间 / 列表 / 详情切换且始终提供关闭入口。
- Settings 保持八项导航，分为个人偏好（常规、外观）、模型连接（Model services）、智能体配置（Agents、Skills、Tools、Hooks、Policy）。
- 左侧导航项 36px 高（`--control-height-lg`）、18px 图标、`--radius-lg` 圆角，行间 2px，搜索框同高；知识中心左栏用同一尺寸。左侧导航可搜索并跳转高亮；搜索结果用方向键移动、Enter 打开、Esc 清空，服务商也能按名字搜到并直接打开。
- 资源页的 User / Project 作用域使用等宽分段控件。
- 常规页不提供「资源与诊断」，只保留资源各自编辑页的只读「资源位置」。
- 960px 以下导航单行横向滚动，640px 以下内容全屏。
- 保存方式按内容分三类：偏好（昵称、头像、全局指令、主题、开关与分段选择）自动保存，停止输入约一秒或离开字段即保存，失败就地提示并保留草稿；文档类资源（技能、钩子、MCP、策略文档、Agent 之外的清单）在编辑对话框里显式保存，因为要经主进程校验；凭据与安全边界（服务商密钥、自定义权限规则）显式提交，不自动保存。
- 外观页只有一个主题编辑器，用浅色 / 深色预览选择要编辑的那一套，默认打开窗口当前显示的那套。
- 模型服务首页展示已配置服务，空配置直接进入添加目录。
- 批量能力检查从工具栏打开。
- 新建技能、钩子、MCP 等资源时标识留空，模板标识只作占位，保存时为空就地报错。
- Agent Shell 的占位路径按宿主平台给出。
- 资源空态共用 `EmptyState`，不添加装饰性文案；路径、模型名与元数据允许换行。
- 说明文案仅保留操作条件、作用域和必要风险，内部实现细节留在文档。每条说明一行左右（中文约 30 字内），一个区块的空态只有一句；不写「主进程」「route」「endpoint」这类实现词，也不夹英文模式名（写「自定义」「自动审查」，不写 Custom、Auto-review）。

## 任务子弹窗（TaskDialog）

模态层统一由 `ui/ModalLayer` 承担：portal、带进退场的遮罩、overlay stack 中的一层（Escape 与 Tab 陷阱只归最上层）、开启时移入焦点并在关闭时归还、按下遮罩本身才关闭（忙碌或不在最上层时不关闭）。`TaskDialog`、Settings、知识中心与命令面板都站在它上面，各自只拥有对话框内部的布局；子弹窗经 `after` 渲染为遮罩的兄弟节点。右栏抽屉 `WorkbenchPanelDrawer` 是保持挂载的树内抽屉，直接用同一组 `useOverlayLayer` / `useModalFocus`；用户菜单与 Composer 的模型/思考面板是锚定的非模态面板，不属于模态层。

导入、导出、资源编辑、连接配置、写入确认等「离开当前阅读面会丢上下文」的任务，一律用 `src/renderer/ui/TaskDialog.tsx`，叠在 Settings / Knowledge 之上，不替换背后的列表、筛选、选择或滚动位置。

- 结构固定 `title`（+可选 `description`）/ `body`（唯一滚动区）/ `footer`（右对齐动作，主要动作在最右）。尺寸档位 `sm 26rem` / `md 35rem` / `lg 47.5rem`，高度上限 `min(100dvh − 2 × --space-6, 60rem)`，`≤640px` 收紧内边距与高度上限。圆角 `--radius-sheet`，阴影 `--token-elevation-3`。
- 层级 `--z-overlay`，背景 `--token-bg-overlay`，阴影 `--token-shadow-modal`。焦点经 `lib/useModalFocus` 捕获；每个弹层在 `lib/overlayStack` 注册，Escape 与 Tab trap **只**作用栈顶层，关闭后焦点回到触发控件。阅读面板和图片查看器在首帧可见前注册，键盘可在入场期间使用。锚定弹出面（`Popover` / `Menu`、`Select`、`ContextMenu`、Composer 菜单、侧栏改名浮层、用户菜单）的外部按下与 Escape 只经 `lib/useDismissable`：在捕获阶段由栈顶层处理，不再各写一套 document 监听。
- `ConfirmationDialog` 是 TaskDialog 的 `alertdialog` 变体，承担删除等危险确认（`danger` 主按钮，默认焦点在取消）；`UnsavedChangesDialog` 承担手动保存表单的「继续编辑 / 放弃更改」。自动保存表单失败走自身重试语义，不套这个模板。
- 禁止 feature 内再造第二套 overlay / backdrop / 焦点栈。

## 轻量选择控件

- **多选**用 `CheckPill`（勾选 + 文字，`role="checkbox"`，`aria-checked`，`is-selected`）或列表里的 `Checkbox`。两者共用空心方框 + 字色勾（`--checkbox-*`）。禁止 accent 实心方砖，禁止为多选画大方框卡片。`Switch` 开态是反色轨道（`--switch-on-track`，主文色），不灌 accent。
- **单选**用 `ui/RadioGroup`（明确单选组，`role="radiogroup"` / `radio`）或 `Tabs` 的 `variant="segmented"`（`role="tablist"`），前者用于导出范围与配置单选，后者用于主题模式、字号、「用户 / 项目」等视角切换；连续数值范围使用 `ui/Slider`（外观缩放、Capture 事件滑杆）替换原生 `<input type="range">` 与 `<input type="radio">`。
  - 页面导航用默认 `underline`：细分隔线上一条主文色指示线（`--token-selection-indicator`）滑动。
  - 默认按内容宽度布局；同组需要统一铺满时显式使用 `fullWidth`。
  - Tab 可带图标与计数；下划线标签悬停只把文字提亮，不铺底色，指示条始终在最上层。
  - 空间不够时收起成图标：每个标签是等宽的一格，只显示图标，名称在悬停提示里，选中靠指示条表示，选中项不拉长；计数贴在图标右上角、格子之内，不被裁切。
- 动作按钮与选择控件不混同：普通执行 `ghost` / `secondary`，主要动作 `primary`，危险动作 `danger`。

## 颜色选择浮层

`ColorField` 是自绘 `Popover` 取色器：色域（饱和度 × 明度）+ 色相条 + HEX 输入 + 当前色样，指针位置与 HEX 双向同步。色域渐变是选择器本体的合法用途，不得外溢为页面背景。键盘必须可达：触发器 Enter/Space 打开，色域支持方向键步进（Shift 加速），HEX 可直接输入，Escape 关闭并回焦。主题预设仍由 `ThemePresetId` 提供，取色器不替代预设。

## 右键上下文菜单

全应用文本面使用自绘 `ContextMenu`（`src/renderer/ui/ContextMenu`），不走原生 `Menu.popup`，以保证 Browser / Desktop parity。

- 背景 `--token-bg-overlay`，边框 `--token-border-card`，阴影 `--token-shadow-popover`，hover `--token-interactive-hover`，灰项 `--token-text-disabled`，分隔线 `--token-border-muted`，层级 `--z-popover`。
- 可编辑区：撤销 / 重做 / 剪切 / 复制 / 粘贴 / 粘贴并清理格式 / 全选；只读区：复制 / 全选。快捷键按平台显示 `Ctrl` 或 `⌘`。
- 定位走 `useDynStyle`（CSP `style-src-attr 'none'`）；靠近视口右/下边缘翻转；约 390px 必须完整在 viewport 内。
- `role="menu"` + `role="menuitem"`；Arrow / Home / End / Enter / Escape；Escape 把焦点还给原元素；入场动画保持正常播放。
- 侧栏 Session/Project 自有菜单用 `data-owns-context-menu` 排除。

## 窗口骨架

- 窗口框架（标题栏、左栏、面板之间的缝）是一个表面 `--token-bg-app`，无分隔线。对话主区与右栏是浮在框架上的面板：`--token-bg-shell`、1px `--token-border-muted`、`--radius-lg`，与窗口边缘、底边和彼此之间留 `--space-2` 的缝；一侧栏收起或不存在时主区照样留缝，面板不贴窗口边。面板内的 `--token-bg-app` 指向面板自身，渐隐、吸顶头与凹槽因此与面板同色。
- 左栏分区标题（「项目」）与设置分组标签同一写法：正文字号、次要色、中等字重。
- 左栏两条文字边：分区标题与展开箭头一条；项目名、会话名、底部入口（知识中心、用户）的文字另一条。会话不画树线，靠缩进落到项目名那条边上。
- 选中只有一种写法：中性填充块 `--token-selection-bg` 加主文色，不画指示条（同 `ui/ListRow`），左栏会话、设置导航与设置列表共用。
- 标题栏按钮一个尺寸（`--control-height-md`）一种状态：静止次要色；对应面板或功能打开时主色；只有悬停与聚焦铺底。
- 用户气泡是平的中性填充（`--control-fill`，`--radius-bubble`，无阴影、无尖角）。
- 对话列：Working 步骤、回复、用户气泡与 Composer 共用同一条右边缘，Working 只在时间线那一侧缩进。顶部渐隐 24px（`--space-6`），不再留实色遮挡带。
- Composer 空态是两行正文高（`COMPOSER_PROMPT_MIN_HEIGHT` 56），随内容长到 180。
- Composer 聚焦边框取 Agent 色相的一半强度（与默认边框混合 55%）：输入框大部分时间处于聚焦，满强度的色环会是全屏最响的一条线；Send、Effort 与运行绕光保持满强度。
- 权限胶囊：日常模式（默认、自动审查）用中性字色，只有去掉审批门的「完全访问」带状态色。
- 回答正文是 reading 字号，标题不小于正文：二到六级标题都是 reading 字号 600，二级靠上方 `--space-6`、三四级靠 `--space-4` 区分；一级仍是 title 字号。
- 查找与列出没有结果时，卡片正文只写计数（「0 个文件」），工具自己的回执句只在展开的输出里。
- 两种表面：Transcript 卡是无边框的 `--surface-group`（主文色 4% 叠在面板上）；设置与知识中心里的分组和对象是细边框圆角容器（`--container-*`）。
- 设置弹窗是一个表面：导航与页面同为 `--token-bg-shell`（深色 `#141414`，浅色近白），中间一条 `--token-border-muted` 竖线；导航从搜索框开始，没有品牌块；页标题下不画分隔线，标题直接开启页面。知识中心同样是一个表面：标题栏与三栏共用 `--token-bg-shell`，栏间发丝线；标题栏的「导入知识」是这个面唯一的主操作，空列表里的同一动作用 secondary。
- 标题栏终端按钮的状态只用角上的状态点，不再给按钮加彩色边框。
- 上手引导的步骤是卡片表面；当前步骤由强调色序号与它唯一的实色按钮表示，不再加发光边框。

## 窄屏 Workbench

- `<=720px` 时桌面工作区最小宽度必须解除，主区与 Composer 以真实 viewport 收缩，不得用 `overflow: hidden` 掩盖被裁掉的桌面宽度。
- Composer Footer 始终单行、控件高 `--control-height-sm`（含发送按钮）。缩窄时禁止折成两行；Agent / Permission 收成 28 图标，合并的 model-effort 胶囊保留模型名 + 思考等级但设最长宽度，只有模型名溢出才用线性渐隐而不是省略号。
- Agent / Permission / model-effort / Usage 菜单在窄屏锚定到 Composer 上方并完整位于 viewport 内；同一时刻只开一个；running 与 selected 分列，约 8px 状态点使用 semantic status token，运行点保持状态动画。
- Browser 验收至少覆盖约 390px viewport、水平溢出、菜单 selected/running、键盘导航、Escape 焦点返回及持续播放。

## 组件清单

清单以 `src/renderer/ui/index.ts` 的公开导出与 [`designs/rdc-agent-design-system/consumers.md`](../../designs/rdc-agent-design-system/consumers.md) 为准；后者由 `node scripts/check-component-catalog.mjs --write` 生成，`check:appearance` 校验其与源码一致。

每个组件必须：全部交互态、CSS 变量 variant、共置 CSS ≤300 行、`ui/index.ts` 导出。禁止 feature 再造第二套弹层 / 空态 / 输入。


## 各面推荐 composition

| 产品面 | 组合 |
|--------|------|
| Settings 八 section | `SectionHeader` + `ListRow` + `Input` / `Select` / `Slider` / `Switch` + `Button` |
| 任务子弹窗（导入 / 导出 / 编辑 / 确认） | `TaskDialog`（`title` / `body` / `footer` + `size`），单选用 `RadioGroup`，危险确认用 `ConfirmationDialog`，未保存离开用 `UnsavedChangesDialog` |
| Settings / Composer / Sidebar 弹层 | `Popover` 或 `Menu`（锚定、viewport clamp、Escape 焦点返回） |
| Knowledge 三列 | `ListRow` + `SearchField` + `Pill` + `EmptyState` + `Tabs` |
| Composer 底栏 | `Pill` + `Popover` / `Menu`；控件高 `--control-height-sm`（28） |
| Right Rail 标签卡 / Sidebar | `SectionHeader` + `ListRow` + `EmptyState` |
| 表单校验 | `InlineError`，不用 toast 代替字段错误 |

## 图标

全应用只有 `ui/Icon` 一套图标：`src/renderer/ui/icons/` 下按域分组的路径表（`commonIcons`、`shellIcons`、`transcriptIcons`、`knowledgeIcons`、`investigationIcons`）合并成唯一注册表，键名 kebab-case 且不跨表重名（`Icon.test.ts`），统一 `viewBox 0 0 24 24`、线宽 1.6、`currentColor`、行内 16px；实心图形（停止方块）用 `filled`。

- 展开箭头只用 `ui/Chevron`（`direction` 决定静止方向，`open` 让同一个字形旋转，走 `--motion-disclosure`），其他代码不得直接引用 chevron 字形。
- 组件不得内联 SVG（例外只有注册表本身、Agent 身份字形 `ModeGlyph`、实心状态标记 `TaskStatusMarker`、空态插画、上下文用量圆环、`ui/charts/` 下的图表与素材区域标注），也不得用文字或符号充当图标（「SKL」「IMG」「✓」「⧉」「‹ ›」「↻」「⋯」「×」「ⓘ」）。
- `ModeGlyph` 是 Agent 身份字形，线宽与 `ui/Icon` 对齐。
- 同类动作用同一个图标，不同类必须可分辨：网页读取用地球，网页搜索用放大镜，读文件用文档。
- 门禁：`check:ui-contract`。

## 动效

- 原位展开共用 `ui/Reveal`。所属组件决定何时展示正文，控制会话记忆与请求失效。箭头立即响应，计划和委派任务保留已有预览直到首屏可读，读取失败显示错误与可用操作。普通正文退场后卸载，需要保留草稿或定位监听时用渲染函数接收可见状态。
- 内容保持自然宽度，外框按实际高度在 180–240ms 内开合。反向点击从当前高度接续，过渡中换行或异步排版改变目标时重新测量。离场层立即退出交互，减少动效时直接切换。原生 `Details` 保留键盘操作，通过 `::details-content` 展开。
- 验收时开启动效，检查标题纵坐标、正文是否短暂清空、快速反向、迟到响应与收起后的焦点。静态差分另验最终布局。

| 类别 | 时长 / 曲线 | 用法 |
|------|------|------|
| 微交互 | `--duration-fast` 120ms | hover、按压、复制变对勾、Tooltip 进出 |
| 展开与面板 | `--duration-base`–`--duration-slow` 180–240ms，`--ease-emphasized` | 披露、浮层、弹窗、Sheet、Toast 进出 |
| 循环氛围 | 1.5–2.9s | Active 扫光 1.6s、Composer 折射边缘 2.85s、子代理点阵 |

- 一条 transition 只写一条缓动曲线（`transition: opacity var(--duration-fast) var(--ease-standard), transform …`），把两条曲线写进同一条声明会让整条失效，门禁拒绝。
- **页栈**：`ui/PageStack` 推入新页时新页从右 24px 滑入并淡入、旧页向左退出，返回时反向，`--duration-slow` 与 `--ease-emphasized`；离场页在动画期间叠放在上层并设为 inert，结束后卸载；高度变化交给 `ReadingSheet` 的 `animateHeight`；减少动效时直接切换。
- 每个进场都有退场：TaskDialog、ReadingSheet、Settings、知识中心、Popover、Select、ContextMenu、Toast、Tooltip 共用 `design-motion.css` 的成对关键帧（`overlay-fade-*`、`surface-rise-*`、`popover-*`），关闭时元素带 `data-state="closing"` 播放退场，`ui/usePresence` 在它自己的 animationend 后卸载；没有退场动画或减少动效时立即卸载。
- **悬停定位**：Working 内可展开的卡头和子行统一用 `WorkRowTitle`，行根标记 `data-locate`。默认标题为次级色和正常字重，鼠标悬停或键盘聚焦时用主色和半粗字重，保留错误、警告色及运行扫光。嵌套时，鼠标只高亮最内层的可交互标题。隐藏的半粗标题副本预留宽高，长任务标题照常换行。箭头和正文表达开合。静态 Ask、审批和计划卡沿用各自样式。
- **三栏宽度**：工作台左右栏只在用户折叠或展开侧栏时以 `--duration-slow` 过渡；启动恢复、选择项目或会话、拖拽与窗口缩放都直接到位，不让正文和 Composer 逐帧位移。
- **跟随视窗**：Working 在「跟随最新」偏好下的限高容器，内容增长时用 200ms 缓动滚到底；用户上滚即暂停跟随。
- 系统 `prefers-reduced-motion: reduce` 时，`design-reduced-motion.css` 把时长 token 置零，并停掉每一个无限循环动画：spin、骨架屏、任务进行中弧线、启动进度条、Working 运行点、子代理点阵、流式光标、trace flash、agent 菜单运行点。
  - 这一层在组件 CSS 之前加载，所以每个选择器都加 `:root` 前缀，多一级特异性压过它要停的组件规则。
  - 只有两项保留资产不受系统偏好影响，因为它们的运动就是运行状态本身：Active Signal 扫光与 Composer 折射边缘（`composerEnergyOrbit`）。
  - Max 画布由 `EffortMaxField` 自己收束。
  - 程序触发的平滑滚动一律经 `lib/motion` 的 `motionScrollBehavior()`，减少动效时直接跳到目标；Working 跟随视窗同样直接跳到最新。
  - `check:ui-contract` 的 `reduced-motion` 与 `smooth-scroll` 拒绝漏掉的无限动画与字面量平滑滚动。

## 反馈原语

- **提示**：任何元素写 `data-tooltip` 即可获得悬停提示，`ui/TooltipHost`（挂在 `AppProviders`）统一呈现：悬停 450ms 后出现，刚关闭一个后下一个立即出现，键盘聚焦立即出现，Escape、按下指针与离开即消失，触屏不出现；提示文字与元素可访问名称不同时以 `aria-describedby` 关联。
  - 提示必须能用键盘到达：写在可聚焦元素上（控件、`tabIndex={0}` 的静态文字、交互 role），或写在控件内部的标签上；控件获得键盘焦点时，`TooltipHost` 显示它自己的提示，没有就显示内部第一个标签的提示，并用它描述这个控件。
  - `aria-hidden` 的纯指针副本（旁边有图例的用量条）与有 `aria-label` 的 `role="img"` 图标例外；门禁 `check:ui-contract` 的 `tooltip-target`。
  - 组件不写原生 `title`；截断文字用 `OverflowFade`，只在真正溢出时提供完整文字；提示文字与可见文字完全相同且没有截断时，`TooltipHost` 不显示它。
- **Toast**：`ui/Toast` + `NotificationToast` 是统一的操作结果反馈，居中放在标题栏下方。抽屉与模态对话框有更高的交互层级。每条含语气图标、一句标题、可选一句正文和关闭按钮。信息与成功 4s、警告 6s 自动消失，错误等待用户关闭，悬停或聚焦时暂停计时，最多同时 3 条。来源为 `notificationStore` 的 `notify.info/success/warning/error`。失败用 `notify.failure(error, t, 情境文案键)`，标题由 `humanizeError` 给出，技术细节只在关闭按钮旁的「复制详情」里。
- **错误**：`ui/InlineError` 是唯一的错误呈现：错误图标 + 一句人话（正文字号）+ 可选「重试」+ 有技术原因时一个「复制详情」图标按钮（经 `lib/clipboard` 的 `ClipboardContext`，由 `AppProviders` 注入）。原始报错经 `lib/errorDetail` 只进复制内容，门禁拒绝在组件里渲染 `String(error)` 或裸 `<p role="alert">`。
- **复制**：`ui/CopyButton` 是唯一的复制入口：复制图标，成功后 1.6s 内变成绿色对勾，提示同步切换为「已复制」。
- **图片**：`ui/ImageViewer` 是唯一的图片查看器：人话标题、缩放（按钮、滚轮、双击）、放大后拖动平移、上一张 / 下一张（方向键）与「打开原图」；Working 图片组、知识卡片图片与正文图片共用。面板贴合图片：取图片原尺寸，上限为视口的 90%（窄屏铺满），工具条附在面板顶部；遮罩铺满全屏，但不会出现一个巨大的空面板里浮着一张小图。
- **加载**：`ui/Skeleton`（`line` / `row` / `card` / `block`）按将要出现的内容形状占位，不与「加载中…」文字同时出现；减少动效时停止流光。

## 浅色主题

浅色不是深色的数值反转：它有自己的中性色阶与表面层级（`compileThemeChrome` 的 light 预设），两套主题的文字色阶与状态色达到 4.5:1、焦点环与控件边界达到 3:1，由主题编译器保证（见「颜色使用规则」）；装饰性分隔线与有底色区分的输入框边框不经编译器检查。

- 组件 CSS 不写任何字面颜色（含 `white`、`black`、`rgb(...)`、`rgba(...)`），旧的 `rgb(var(--color-*))` 写法已删除。
- 保留动效按主题校准：扫光在浅色上用略深的光带，折射边缘、Max 粒子与点阵分别校准亮度。
- 窗口背景色与启动画面跟随所选主题。

## 多语言与术语表

界面文字全部来自 `src/renderer/i18n` 目录，组件里没有字面文案；中英文同值的键只允许白名单内的专有名词，门禁：`check:i18n`。

- 排版规则：中文用全角标点；中文与英文、数字之间留一个空格，模板就这样写，插入的值与汉字相邻时由 `translate` 自动补上（「编辑钩子」「编辑 MCP」）；分隔符统一用「·」，方向与层级统一用 `ui/Chevron`，不在文案里写「›」「→」；日期、数字与大小用 `Intl` 按当前语言格式化。
- 按钮、标签、胶囊与表头按英文 +40% 长度验证，长文案渐隐。
- 走查脚本的伪本地化模式（Browser QA 地址加 `?pseudoLocale`，只在浏览器桥下生效）把每条英文文案加重音、拉长 40% 并包上方括号，用来找写死的文字与会溢出的布局；智能体描述等数据不受影响。
- 中英同值门禁的上限是 0，无人引用的键会被清掉，不留在语言包里。

| 中文 | English | 说明 |
|------|------|------|
| 任务 | Task | 右栏与 Working 的任务 |
| 智能体 | Agent | 名称本身保持英文，如 General、Verifier；中文界面里 Agent 不作普通名词出现（含报错与右栏空态） |
| 技能 | Skill | 同上，中文界面不写 Skill |
| 工作过程 | Working / Work process | 运行中叫「工作中」 |
| 复制诊断信息 | Copy diagnostics | 对象的「⋯」内提供有文字的菜单项；错误的「复制详情」紧邻错误原因 |
| 模型服务 | Model providers | 设置页 |
| 推理 | Reasoning | Effort 面板标题与档位 |
| 产物 | Artifacts | 调查记录 |
| 输出 | Outputs | 用户输出文件 |
| 事件 | Event | 代替 EID |
| 无进展 | No progress | RDC 操作多久没有报告进展；设置项「无进展等待」与 Working 行「已 N 秒无进展」 |
| 知识卡片 | Knowledge card | 知识中心条目 |

## 启动画面与窗口背景

主进程按所选主题（跟随系统时取系统外观）编译出应用背景色作为原生窗口背景（`src/main/window/appearanceChrome.ts`），主题或系统外观变化时同步重绘；入口 URL 带上 `theme`，渲染端在 React 渲染前设置 `data-resolved-theme`，浅色用户第一帧就是浅色。启动画面只有产品标记（240ms 上浮渐入）和一条细进度条，顶部是可拖拽条和与标题栏同一组件的窗口按钮（`WindowControls`），加载期间窗口可移动、可关闭；加载文案只作为读屏名称。

## 品牌标记

标题栏、启动闪屏、Settings 产品标记和运行中的任务栏图标使用 `resources/brand/rdc-agent-logo.png`。

- 饱和青绿像素换成当前主题的完整 accent RGB；主色精确匹配，阴影和高光仅与黑白混合，白字和近黑底保持原样。
- 安装包里的 `resources/icons` 是默认深色主题色 `#33d1ff` 的静态图，资源管理器中的 exe 图标不随运行中的主题变化。
- 标题栏旁仍显示「RDC-Agent」文字，窄屏单行省略避免挤压窗口控制。
- 三个 renderer 入口复用无 store/IPC 依赖的 `ui/ProductLogo`，canvas 在有限分辨率上重绘，不写内联 style。
- 主进程在窗口创建、Appearance 保存和系统主题变化时更新缓存图标；缺失/解码失败写诊断，不反向失败已成功保存的设置。
- `pnpm run brand:icons` 从唯一源图生成平滑缩放的多尺寸 Windows ICO 与既有 PNG/ICNS 资产。
- 所有入口沿源图圆环采用抗锯齿圆形轮廓，外部透明；缩放与原生位图按预乘 alpha 处理，避免黑边。

## Terminal 抽屉

Terminal 抽屉（`features/terminal`）的表面带渐变：抽屉底为 `--token-bg-app` 加顶部 ≤2% 的白色渐变，工具栏与活动区在 `--token-bg-shell` 上做渐隐。渐变只存在于抽屉内部，不外溢到其他面，也不承载状态含义。

## Agents 设置

「默认模型」「自动审查模型」「收尾复核模型」三项是用户级设置，放在 Settings → 模型服务的「模型分工」分组，位于已配置服务之下。

- 三项是一个容器里的三行（Antigravity 模型页的写法）：左边标签与一句说明，右边模型级联 Select 与推理档位 Select 并排，行间发丝线；警示句与错误在说明下方。窄面板里两个 Select 落到说明下面。
- 列表栏与默认三行用同一个容器样式。设置窗口是紧凑尺寸，智能体与资源页在内容宽 44rem 以上保持列表与详情并排。
- 三项默认模型不在智能体页，而在「模型服务」页的「模型分工」分组里（Antigravity 模型页的位置）：智能体页从顶部开始就是用户 / 项目切换与列表、详情，高度全部给智能体本身。
- 「收尾复核模型」跟随的不是默认模型而是调查自己的模型：空选项写「跟随调查所用模型」与「跟随调查所用档位」（设了模型后档位空选项为「模型默认」）；它每次收尾都会额外产生一次模型调用，说明下方用警示句写出。
- 每行的两个选择器以该行标签为组名；叶子控件 `AgentModelSelect`、`AgentReasoningSelect` 与单个 Agent 编辑区共用。
- 「用户 / 项目」是视角切换，用分段控件（`SettingsScopeBar`，`variant="segmented"`），技能、MCP、钩子同用。
- 列表栏头部一行：「智能体 · N」与「新建智能体」拆分按钮（箭头里是导入配置）；每行是单色图标、名称和一行说明（次级正文）。图标用次要色，选中、悬停与聚焦时主色；智能体自己的颜色只留在详情标题的图标块与 Composer，列表靠名字扫读。
- 桌面列表约占编辑区三分之一。
- 窄面板先选列表再进入详情，返回保留选中与焦点。
- 折叠行仅显示有助于选择的权限范围或交接目标；展开可在原位置编辑。
- 新建先在对话框里起名，确认后才写文件，生成的标识不在对话框里显示。
- 详情标题区是图标、名称与来源徽标（内置 / 用户 / 项目），下面一句描述；覆盖内置的 Agent 在描述下多一行「已修改（基于内置）· 恢复」：点「已修改」打开与内置的对比（TaskDialog + `DiffBlock`，对话框里同样可以恢复），点「恢复」先确认再移除覆盖；内置在覆盖之后又有更新时这一句写「已修改（内置有更新）」并用警示色。
- agent id、文件位置与内容指纹不显示，只经编辑区底部的「复制诊断信息」进剪贴板。
- 模型只用一个选择器，第一项是「跟随默认（{默认模型显示名}）」，下拉行只显示模型显示名，触发器第二段是服务名；推理档位用本地化名称，首项为「跟随默认（档位）」，默认没有档位时只写「跟随默认」。
- 配置状态只在出问题时出现一行（无模型、模型不可用、推理档位不受支持、没有工具）。
- 整页只有一个自动保存标记（转圈、淡出的对勾，失败时一句错误加重试）。
- 未改动的内置 Agent 不提供删除，只能用「启用」开关停用，General 是默认 Agent，开关禁用且主进程拒绝停用（`AGENT_DEFAULT_REQUIRED`）；自定义 Agent 才有「删除」。
- 问题列表里仍声明模型字段的覆盖只提供「删除覆盖…」，先预览再删除；不提供迁移。
- 另有「启用」「用户可选」「允许其他智能体调用」三个 Switch，都用正面说法；最后一个写入清单的 `disableModelInvocation` 时取反。

## 目标目录

见 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 「Renderer 架构」。CSS 与组件共置；`pages/`、`styles/tokens/*`、`styles/base/` 不得恢复。

## 视觉参考

`designs/rdc-agent-design-system/index.html` 是独立 Vite 开发入口（`pnpm run design:dev`），直接导入生产 React 组件、就近样式、`design-system.css` 与 `applyChromeTheme`。基础控件和 Composer / Transcript / Right Rail 领域组件共用真实实现；样例数据仅在页面内存，业务动作由样例回调接收，不连接配置、模型或 RDC。`design:build` 输出到开发缓存，不进入产品导航和发行包。旧手写 HTML 控件预览已退役，不恢复第二套组件或主题计算。

## 验证

```bash
pnpm run check:design-tokens
pnpm run check:renderer-structure
pnpm run check:appearance
pnpm run typecheck
```

### 规则 → 当前 gate

| 规则 | gate | 基线 |
|------|------|------|
| 语义 token / 禁 primitive、hex、px 与 em 字号、px 间距圆角、`!important`、字面量 blur；行高与字距走刻度；断点表外的 media 宽度；没有定义的 `var()` 引用 | `check:design-tokens` | 0 |
| 层依赖、feature 横向、组件直调 IPC、退役目录、global feature 选择器、`is-*` 状态类 | `check:renderer-structure` | 0 |
| Appearance 双体系、Select 实色、`ColorField`、组件消费者索引 | `check:appearance` | — |
| Composer energy orbit、Active Signal 参数 | `check:work-process`（对照 CSS 的起始角与整圈旋转、2.85s、固定遮罩；1.6s / 200% / 36%） | — |
| 右栏五标签单轨 | `check:right-rail` | — |
| i18n 双语 key 一致、中英同值仅限白名单专有名词（按加载后的语言包判断，单双引号的 key 都算）；renderer `.ts` / `.tsx` 不写中文字符串、JSX 文字、可读属性里的字面文案与英文句子（Error 消息、`throw`、`console`、与外部消息的比较，以及 `message` / `detail` / `error` / `reason` 诊断字段只进「复制详情」，不算文案） | `check:i18n` | 0 |
| 无效过渡（一条 transition 两条缓动）、图标只来自 `ui/Icon`、组件不内联 SVG 或文字图标、不把 `String(error)` / `error.message` 直接上屏、无 class 的 `role="alert"` 文字元素（role 写在任何位置都算）、组件 CSS 无字面颜色、保留资产回归；`:hover` 配键盘焦点、焦点与悬停可区分、无限动画有减少动效规则、平滑滚动经 `lib/motion`、提示可用键盘到达；选中不画指示条（`selection-bar`）、按钮不用强调色描边（`accent-outline-button`）、feature 不重画按钮面（`local-button-face`） | `check:ui-contract` | 0（另有其他改动持有的文件里的待修项，按文件计数，只降不升） |
| 默认画面无 `session://`、长哈希、原始标识、裸状态码、字节数、回执句与「诊断」折叠 | `qa-walkthrough.mjs` 可见文字扫描 | 0 |

`check:design-tokens` 豁免仅限 token 与动效定义层：`design-system.css`、`design-tokens.css`、`design-motion.css`、`design-base.css`、`design-reduced-motion.css`（与脚本的 `EXEMPT_PREFIXES` 一致）。新增豁免必须先改本文件再改脚本。


renderer 分层依赖与 UI 契约分别由 `pnpm run check:renderer-structure`、`pnpm run check:design-tokens` 与 `pnpm run check:ui-contract` 守护，文件与函数体量由 ESLint 与 `pnpm run check:function-budgets` 统一约束，不再另行维护文件白名单。

浏览器真实会话覆盖 Settings → Appearance、agent accent、Light/Dark、Compose Effort 染色边界（见 [`appearance-checklist.md`](appearance-checklist.md)）。验收前须重启最新 `start:agent-browser`，并删除该 QA project 下全部 session 后新建隔离 session。

Knowledge Case 详情是一篇写好的文档：对照图为主视觉，章节按「现象 → 证据 → 根因 → 修复 → 验证」排列并各有形态，多章案例使用可横向滚动的下划线 Tabs，每次只展示选中章节。

- 单章直接展示，空章省略。
- 卡片信息使用带 aria-expanded 的统一 Button 展开。
- JSON 章节只在阅读层转为人话事实与列表（键与枚举转成词，工程标识按行内代码，内部引用不显示），普通 Markdown 和无法解析的内容保持原文，禁止回写或改变知识事实。
- 细则见 `docs/ui/knowledge-center.md`。

Case 阅读层按内容安排主次：预期 / 实际使用并列对照，短属性使用紧凑网格与行内列表；禁止递归缩进线和宽标签列。证据摘要常驻，来源及参数由统一按钮按需展开，不将编号、参数置于摘要之前占据正文。窄屏对照改为纵向排列。

### Settings / Knowledge / Composer 组件所有权

- Settings 入口装配导航与弹层，`SettingsPageContent` 组合页面；`useSettingsNavigation` 统一未保存导航，各领域 controller 保留独立草稿、校验与保存语义。页面展示组件不直接调用 IPC。
- Knowledge 查询、选中详情、导入、候选队列、导出和写入各有明确 controller（候选队列是 `useKnowledgeCandidateInbox`）。`useKnowledgeSelection` 是详情选择的唯一来源；查询或会话切换、关闭及卸载使旧请求失效。失效只阻止迟到结果更新界面，不冒充取消已经提交的写操作。
- Composer 编辑／预览使用共享 segmented `Tabs`。Tabs 的 DOM ID 按实例生成；没有对应面板的选择控件不输出 `aria-controls`。编辑器内部焦点由 Composer 外壳呈现，不全局关闭焦点样式。
- 基础控件负责焦点、选中、禁用与内容尺寸；领域层通过语义变量配置布局。ListRow 是无边框的扁平行，悬停给底色，选中是中性填充块 `--token-selection-bg`（不画指示条）；可选 `description` 作为第二行。ListRow 不因父列表高度不足而压缩内容，列表自己滚动。单行长文本使用 `OverflowFade`：保留完整 DOM / `title`，根据真实 overflow、ResizeObserver、字体加载与文本变化决定是否渐隐，空值仍占一行。ColorField 的紧凑布局与隐藏标签由组件自身管理。
- Provider、Agents、Tools、Appearance 与 Knowledge 的样式按展示职责组织；响应式规则跟随所属组件。CSS 入口仅声明加载关系，不恢复已替代的集中覆盖文件。
- Settings 的 `AgentListItem` 在 feature 内组合 `ListRow` / `ModeGlyph` / `OverflowFade`，父级持有数据与选择状态。
  - 每行沿用 ListRow 的扁平行与选中填充块，行间 `--space-1`；图形为 18px，位于 28px（`--control-height-sm`）无底色、无边框的图标列，不再使用图标底座。
  - 名称单行使用正文角色与 `--font-semibold`，描述次级正文最多两行，间隔 `--space-0-5`。
  - 上下内边距 `--space-2`，行高随字体与两行内容自然增长，不固定高度裁切。
  - 布局经 ListRow 变量配置，不依赖全局 kit 与 feature CSS 的加载顺序。
  - 选中不改变条目尺寸。
  - 等高与渐隐的工程证据不能替代图标比例、条目分隔和深浅主题的真实视觉验收。
- 策略页的自定义权限规则分两组：文件访问（可读目录、可写目录）与命令（允许、拒绝的前缀）。策略页只放两行入口，写已保存的条数，有未保存改动时标「未保存」；点开是该组的二级页：「返回策略」、标题与一句说明、一行一条规则（类型下拉 + 文本 + 删除）、「添加规则」与一个保存。草稿随策略页保留，返回再进入不丢；保存后行里显示主进程确认（路径会被规范化）后的值，焦点回到打开它的那一行。存储仍是四个字符串列表。
- 交接预载技能与能力配置的候选来自真实解析，可搜索多选；缺失或目标不可用的已选 ID 明示且不丢失，读取失败不显示为「没有技能」。策略资源排在全局运行设置之前，MCP 紧凑空态不遮蔽本机工具。
- 技能、钩子、策略的列表行显示名称（技能取 frontmatter 的 `name`），不显示标识；钩子行第二行是用人话写的触发时机（「调用工具后」）。
  - MCP 列表每行只有「名称 · 状态点与一个词 · 启用开关」，开关直接保存这一项。
  - MCP 与钩子的详情标题是名称，正文只留人读得懂的事实（工具数、事件、命令行、超时、失败策略）与信任块；地址与命令是用户自己填写的配置，在编辑表单里照常显示；标识、传输方式、作用域、文件位置、配置指纹与内容指纹不显示，通过所选对象的「⋯ › 复制诊断信息」进剪贴板。
  - 信任块是标题、一句次级正文说明、状态、变化提醒与信任 / 撤销按钮。
  - 所有超时都以秒填写与显示，存储仍是毫秒。
  - 中文模板里插入的值与汉字相邻时自动补一个空格（「编辑钩子」「编辑 MCP」），模板本身不再为英文值预留空格。
- 已配置服务以品牌、名称、连接方式与状态呈现；管理进入连接面板，退出或断开在该服务的更多菜单。
  - 添加目录先列推荐服务，搜索覆盖完整目录，同品牌的账号、区域和 API 保持各自的连接入口。
  - 品牌标记通过共享 `src/renderer/patterns/ProviderMark.tsx` 从随应用分发的图形读取，缺少标记时使用连接类别图标（不再保留重复的 `settings/.../ProviderMark` 副本）。
  - 服务面板正文按凭据、模型与能力检查排列。
  - 连接状态以短文本放在底部检查和保存动作旁。
  - 对象诊断与账号授权诊断合入标题栏的更多菜单。
  - 模型的名称与上下文一起排版，状态、能力、启用开关与详情按钮各占独立位置；详情呈现偏好、上下文档位、价格与单模型能力检查。
  - 技术来源（证据、协议归属、激活方式、档位回执）不显示。
  - 「检查连接」同时完成测试与模型发现，没有单独的「刷新模型」。
  - 连接状态分为尚未测试、测试中、测试通过但尚未保存、已连接、连接失败、保存中；只有已保存且未改动的连接才显示「已连接」，已配置服务的主按钮是「保存」。
  - 能力未声明时不显示图标。
  - 未配置为中性色，只有真实失败才用 error。

### 工作台壳层接线与项目 Capture 面板

`app/App.tsx` 实际使用 `shell/AppShell` 组合 TitleBar / WorkbenchShell / overlays；壳层 CSS 必须从 `main.tsx` 的运行时 import 图可达，不能只保留组件文件。`check:renderer-structure` 检查这一接线。

侧栏 Knowledge / 用户入口共用 ghost Button、36px 行高、24px 图标轨与一致文本起点，使用实色 sidebar，不保留原生灰按钮、58px 用户卡或渐变装饰。项目 Capture 面板共用 SectionHeader / Button / EmptyState，与 Session rail 使用同一 panel 刻度；列表仅展示文件与大小，不伪装成可点击控件。DeviceSelector 仅保留工作台顶部入口，退役 sidebar variant。

Composer Send / Stop 共用 Button 的 primary / danger 状态，尺寸固定 28×28；圆角与 padding 通过 `--btn-*` 配置，避免全局 CSS 加载顺序覆盖。Send 是 agent accent 实色与向上箭头，Stop 为停止方块；按下 Stop 到主进程答复前，按钮留在 Stop 槽位并立即显示等待图标（`Spinner`，`aria-busy`），不退成空的禁用按钮；禁用、hover、按下使用共享 Button 行为，焦点环跟随 agent accent。不保留全局 chat-send-button 渐变与 icon-only / label 旧分支。

用户入口再次点击直接关闭菜单；外部点击处理须排除入口自身，避免 mousedown 关闭后 click 重开。

- 入口使用 aria-expanded / aria-controls，与弹层状态一致，保留 Escape 焦点返回。
- 菜单使用实色 overlay、无嵌套卡片的紧凑头像/名称头部，语言/主题/字号采用公共标签列和等宽 `Tabs fullWidth` 控件列；弹层以实测尺寸定位并限制在 viewport 内，窄屏自身滚动。
- 项目 Capture 面板的 SectionHeader actions 内有三个 28px IconButton（引用外部文件的链接、导入的加号、刷新），共用默认、hover、focus、disabled 状态和可访问名称，不保留独立文字按钮行；每个文件行右端有移除按钮（外部引用行为「解除引用」），外部引用行带「外部引用」标注。

Composer 宽度分配：左组及图标 menu wrapper 不参与压缩；右组允许收缩。

- model-effort 菜单独随生效模型名 + 思考等级 hug，用 `max-width` 封顶（默认 12rem），`min-width: 0` 可压；胶囊 `width: auto`，不预留固定槽、不贯通 `width: 100%`。
- 窄容器（`@container composer`，宽度 ≤560px / ≤420px）只收紧 `max-width`（8rem / 6rem），不用 `flex-basis` 预留槽。
- 窄宽规则具有足够 specificity，不受后加载 Pill / Effort 基础样式覆盖。
- 禁止 viewport 规则恢复右组 flex-shrink:0。
- <=720px 主内容轨道使用留白内全宽，不继续使用桌面 77% 上限；模型名只对实际溢出文本渐隐，完整名留在 `title`。

计划卡、回复中的计划卡与「这版答复未发布」卡共用 transcript 卡片容器（`--transcript-card-surface`、边框与圆角），卡头与其它卡同一网格（图标 · 类型 …… 状态），标题与正文从标题列开始；计划卡和阅读器只显示计划正文，执行引用留在原始计划中。Working 里一张：标题与摘要列表沿用展开态的排版，预览至多四行，并显示实际决策状态。回复中的计划卡（已批准）折叠时与之同形，展开后在原位变成全文：卡头左侧是类型、状态与开合箭头，右侧是导出、保存与复制；末尾居中一个 ghost「收起计划」；展开态不再有悬停描边和整卡指针。标题左对齐，正文为连续、有界 Markdown 预览，短内容自然收缩、长内容裁切，无分节折叠、内部 URI 或卡内滚动。整卡为唯一阅读入口，提供键盘操作与焦点环，不另设阅读按钮。Composer 计划门使用紧凑决策列表与常驻修改意见输入，执行所用的模型胶囊与停止按钮在标题行右侧，不重复标题/摘要，不以关闭或跳过隐式批准。

计划阅读器左右严格对齐当前可见Composer的border-box，主内容顶部至少留space-4，像Context Window一样锚定Composer上方并留`--space-2`间距；实色卡片自然收缩，长正文按可用高度滚动，不铺满工作区，不模糊背景。

- 几何由工作区上下文测量，经 `useDynStyle` 随布局、字体及视口变化更新，不使用固定 rem 宽高上限。
- 全窗口透明点击层负责外部关闭，面板采用实色 `--token-bg-overlay`。
- 标题、版本和操作栏固定，正文独立滚动，窄屏将标题与操作分行；保留 overlay stack、键盘焦点循环和关闭回焦。
- 卡片尺寸、文字淡出与背景呈现须观察实际界面，computed style不能替代视觉验收。

### 审阅取消与唯一动作入口

计划相关 result 不提供第二组 handoff 按钮，待审操作只位于原 Composer 壳内。取消使用中性语义 token 与紧凑历史行，不沿用红色错误卡；真实失败继续显示错误。Work Process 标题是请求停止的唯一常驻提示，不能再叠加同义徽标与系统正文。修改意见沿原交互时间线记录，普通新请求由实际用户消息自然隔开，不增加“Plan Mode”或装饰分隔条。


### Transcript 局部密度

计划卡整卡为阅读入口，无常驻阅读按钮；正文四行/24dvh限高、末尾可见文字2行仅在溢出时使用前缓后快的100%→透明文字遮罩（过渡不超过可见正文高度的一半），按Range定位，不能落在Markdown留白，背景/标题/状态不透明衰减。handoff与修改意见外框共用md圆角、边框和表面，32px最小高度；handoff不带末尾箭头，停止采用方块IconButton。修改意见外框使用32px刻度，16px图标、正文原刻度，内容自然增高；不通过扩大控件或全面缩字解决对齐。

图片工具使用双叠图轮廓，摘要最多四张80px（窄容器64px）contain缩略图、8px间距，技术路径与回执按需展开。图片预览使用共享弹层和焦点体系。

子代理装饰点阵4px点/4px间距，正常8×3，槽位宽≤20%/60px，窄处6/4列或隐藏、高度不足20px两行。点阵右缘与卡头状态/耗时/箭头元信息列右缘对齐，不居中悬置；利用原预览留白容纳三行，文字预览自然高度不变，不代表比例或步骤，保留原呼吸及减少动画行为。

同层可见工具/Tasks事件间距统一space-2，由列表一处提供；只有真实thinking/commentary段落入口为space-3。任务依赖等待使用中性pending标记，黄色只表达真实blocked，不增加常驻依赖小字。

Work Process 的进度、工具结果摘要与轨道语义归 [`workbench-and-transcript.md`](workbench-and-transcript.md)，本文不重复。

### 披露、浮层与容器契约

- `ui/Details` 是普通披露的唯一入口，inline 用于所属详情，panel 用于需要独立边界的内容。沿用原生 summary 的键盘语义；折叠隐藏内容但不卸载草稿，各项独立。Transcript 的受控工作轨道仍由 `WorkCardHeader` / `ScopedWorkDisclosure` 持有时间顺序与会话展开记忆。
- 表单标签、说明、错误与动作各承担一项职责。标签已经说明的内容不重复写提示；权限、费用、未保存和前置约束不能收进详情。SettingsField 是设置领域组合，不为单一消费者创建新的基础表单框架。
- Popover、Select、ContextMenu 共用 `lib/anchoredSurface`：安全边距、翻转和视口约束按实测尺寸计算。内容/锚点尺寸变化、窗口缩放、字体加载重新定位；菜单内部负责超高内容滚动。Escape 只消费顶层，关闭后恢复触发焦点。
- `ui/Popover` 默认是非模态对话框（`role="dialog"`）。它默认以触发器命名；触发器由别的元素命名时，借用那个元素；触发器的名称不能代表浮层时传 `label`。打开并定位后，焦点进入第一个控件，没有控件时进入浮层本身。浮层挂在 document 末尾，所以在触发器上按 Tab 进入浮层；在第一个控件上按 Shift+Tab 回到触发器；在最后一个控件上按 Tab 关闭浮层，并从触发器之后继续。`Menu` 用 `role="presentation"` 包住自己的 `role="menu"`，焦点由 Menu 自己管理。
- Command palette（Ctrl/Cmd+K）与窄屏工作台抽屉（`WorkbenchPanelDrawer`）是模态层：都经 `useOverlayLayer` 注册，用 `useModalFocus` 管理焦点进入、Tab 循环、Escape 与关闭后回焦；抽屉里打开的菜单或对话框在栈顶时先处理自己的按键。
- Settings 独立约束宽高，不以宽高比例决定高度。桌面列表与编辑器分配剩余空间；窄容器改为顺序布局时正文由页面滚动，不能再给同一编辑正文独立高度上限。TaskDialog 头部和操作区不收缩，正文负责滚动。
- 受保护动效包括 ActiveSignalText 左到右扫光、Composer `composerEnergyOrbit` 角度绕光/柔和外沿，以及 Max 档位的 `EffortMaxField` 粒子场、进入/退出与滑杆联动。它们只有一个生产实现；Max 的控制器、时间线和绘制仍归 Composer，基础组件不理解模型档位。活文档可复用效果组件，但不能以展示样例替代真实模型验证。

### 回放设备面板

设备选择使用共享 Popover、Button、IconButton 与 Details，宽度约 360px 并按 viewport 约束。

- 标题和刷新在一行；名称、序列号与唯一当前状态按列对齐。
- 当前目标的检查/安装/启动/连接/成功/失败来自 Session preparation，非目标展示 ADB 可见性，禁止已连接条目仍标 Available。
- 准备中使用真实活动标记；正常进度不用错误红。
- 所属说明保持紧凑，失败原因和重试常驻，版本/构建标识及原始输出按需展开。
- 连接成功仅显示“已连接”，断开为次要操作；当前目标空闲且正常时不再加一行「选择设备以连接」，ADB 查找失败只说明影响 Android 设备、本机回放不受影响；设备面板不提供 Capture 导航或打开动作，统一使用右侧 Capture 区域。
- 普通连接无修复确认弹窗；已有回放切换继续复用 ConfirmationDialog。


### Agent 配置诊断

Agent 设置的问题摘要使用共享 Button，详情使用大尺寸 TaskDialog；标题与底部操作固定，正文单独滚动、路径换行并允许原生文本框选。每条标注 Agent、作用域、完整来源与未生效状态，代码和原始原因复用 Details。复制反馈经可访问状态区域呈现，失败不关闭弹窗。Settings 仅在真实遮罩按下且自身为顶层时关闭，跨边界拖选释放不关闭；Escape 仅关闭顶层并返回焦点，未保存修改保护不变。


### Provider 批量能力探测

单项与批量结果都用一个词说结论（已验证 / 失败 / 无法确定），有已知原因时再写一句，不显示请求与实际档位的回执。订阅目录刷新错误在模型列表顶部用统一错误组件说明，原始原因可复制，缺席型号在所属行解释原因。

模型服务页工具栏与已配置服务的标题栏提供检查入口。打开时从本地有效目录列出待查模型、预计请求数和额度说明，用户点「开始验证」才向服务发请求。运行时显示进度并可取消。已完成的批次可复查逐项结果、重建清单或重试未通过项。全局工具栏保留收起后的进度摘要，关闭检查弹窗可继续工作。离开所属管理页面时取消其批次。展开单个模型时，默认验证和额度提示同排，其他支持的模式从同一按钮的菜单触发。
