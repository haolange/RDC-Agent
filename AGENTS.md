# AGENTS.md

## 范围

本文件约束在 `GPU Agent` 仓库内工作的编码 Agent：怎样交付、怎样改代码、怎样验证、怎样汇报，以及本仓库的专属硬约束。

本仓库是面向 RenderDoc `.rdc` capture 的 Electron 桌面应用，代码分布在 `src/main`、`src/preload`、`src/renderer`、`src/shared`。本文件与系统、平台安全规则或用户本轮明确指令冲突时，以更高优先级指令为准。仓库内部文档冲突时，产品边界、架构边界和验证门禁以 `ARCHITECTURE.md` 为准，再同步修正其他文档。

本仓库里有两种 Agent，不要混用规则。**编码 Agent**（本文件的读者）修改本库的代码和文档；**产品内 Agent** 由 `resources/agent-runtime/` 下的 Profile、Skill 和 prompt 定义，运行时注入模型，不读取本文件。这些文本是产品数据，既不是给编码 Agent 的指令，也不是本库源代码；修改它们按 `docs/product/scoped-runtime-resources.md` 的「内置方法文本的撰写规则」，第 2 节的代码纪律不适用于它们的措辞。

## 1. 目标对齐与完整交付

以代码事实与真实运行证据为依据，在授权范围内端到端完成用户需求。

- **锁定原始量级**。开始前识别任务目标、既有约束与验收条件，保持用户原始目标的工程量级。不降级为 Demo、局部草稿、伪代码框架或半成品。
- **按任务形态停手**。
  - 执行与改造类：完成"代码调查 → 根因定位 → 实现 → 真实构建与验证 → 旧路径清理"的闭环，不停留在建议。
  - 规划、研究、审计与报告类：直接交付结论鲜明的成果；未获指令前不修改业务代码，不执行发布。
- **自主推进**。已授权且在安全边界内的工作一路做完，不在中途询问"是否继续"。
- **阻塞隔离**。遇到真实外部阻塞（缺密钥、硬件不可用、权限受限）时，先把不依赖它的部分全部做完，最后一次性列出阻塞点与最小解阻条件。
- **收口**。用户要求收口时冻结范围，沿最短依赖链完成剩余项；只有明确的验收失败、可复现错误或实际权限漏洞才扩大修复。
- **计划与进度**。垂直调查的当前计划是 `docs/workflows/vertical-investigation-convergence.md`，进度写在它的状态表里。状态词以该文件为准；代码完成不等于通过，真实调查经用户确认才是"通过"。不另建计划、交接或总结文档。

## 2. 架构与代码工程铁律

修改前先理清当前模块的 data flow、ownership、lifetime 与调用链契约。

### 2.1 Boundary Contract + Happy Path + Fail-Fast

- **边界校验一次**。在系统入口、外部输入和跨模块边界做严格的契约校验（schema validation、type guard、assert）。本仓库的边界是：IPC handler、preload 暴露的 API、模型 tool 入参、GPU Tool CLI 返回、磁盘读回的持久记录、Provider 响应。解析出的 JSON 用 zod schema 校验（或 `@shared/utils/jsonValue` 的 `parseJsonValue`），不写 `JSON.parse(...) as T`；ESLint 在生产代码里拒绝这种 cast，只放行 `as unknown`。
- **内部信任契约**。边界之内的核心路径直接信任已校验的数据，不重复判空，不写推测性的防御分支。
- **异常就失败或重置**。错误路径用 fail-fast、transaction rollback、generation／lease 失效或外层状态重置处理。本仓库已有的原语优先复用：调查记录的事务提交、Task execution 的 generation、GPU lease 的 quarantine 与受控恢复、capture 入口位置恢复。
- **不写 silent fallback**。不为了"不报错"吞掉异常、返回空值或替换成默认值。数据无法解释时在返回里显式标注，不伪造。
- **失败按三类处理**（`docs/contracts/failure-model.md`）：Security 类 fail-closed；Integrity 类保留可验证的子集并明示缺口；Availability 类按该契约的表重试或恢复。表里没有的重试和兜底不加。
- **一处修正优先于逐项加判断**。准备给多种情形分别加分支时，先找到负责该行为的那一处，让这些情形自然正确。只有需求、契约或已复现的问题要求区别对待时才单设分支。

### 2.2 Evidence-Only

- 每项修改直接服务于用户目标，或解决有明确证据的问题。不做顺手重构、过度抽象和防御性扩展。
- 优先沿用仓库里已证明有效的原语与约定。新能力只服务一个具体步骤、而现有机制已能表达时，复用现有机制。
- **病灶已暴露就动刀**。结构性问题已经有证据时，直接给修改方案或动手修；不建议"先建立一套全维度的 profiling、监控矩阵或分类框架"。

### 2.3 全链路收敛，不留兼容层

- `main / preload / renderer / shared` 联动：角色、阶段、IPC、共享类型的改动须同时核对 runtime 与 UI，并覆盖调用方、数据结构、序列化与配置、状态释放和配套测试。
- 新路径替代旧路径时，同步处理入口、配置、类型、UI、测试和文档，旧路径**当场删除**。不保留 legacy／deprecated alias、兼容 shim、双写双读、平行实现或 feature flag。
- 确实无法当场替换旧路径时，说明具体约束并按用户明确决定执行，不自行留下双轨。
- **持久化格式不带版本号**：应用写下的文件（设置、trust、目录缓存、会话与 run 记录、Task、调查、知识索引与状态等）不写 `schemaVersion` 一类格式标记。格式变更即 fail-fast：严格 schema 拒绝旧文件或旧目录布局，错误点名该文件或目录（`STORAGE_CORRUPT` / `STORAGE_SCHEMA`），原件保留。不做运行时迁移、兼容读取或自动重建，也不写转换工具；用户编写的资源（`.agent.md` 等）同样如此，不符合当前格式的文件判无效并点名，由用户自行修改或删除。设置文件在启动时最先读取，失败提示要求删除整个数据目录与设置文件后重启；数据目录外的知识库文件由用户按报错的文件名清理。跨程序的公开协议（GPU Tool 信封与目录的 `schema_version`）和外部名称（第三方包、外部 API、模型 ID）保留各自的版本号。`check:legacy-residue` 拒绝 `src/` 里的格式版本字段、带版本号的标识符、自有 id 与文件名，白名单只收外部名称。

### 2.4 版本控制与环境红线

- 默认在当前分支工作。**未经用户在当前指令中明确要求，且不处于已确认的 Git Worktree 模式时，不创建、切换或删除分支。**
- 提交、推送和发布按用户授权执行；修改授权不自动扩大为发布授权。用户要求"提交""上传""推送"时，以对应 Git 操作成功为完成点；云端 CI 是异步检查，报告链接与当时状态即可，用户要求守候时才持续监控。
- 保护用户数据、未提交的无关修改和非本任务资源。开始前核对当前改动，不覆盖他人工作。
- 多 Agent 协作时，各自的交付与验证边界明确且不重叠；不交叉探索、不重复检查、不空等。

## 3. 事实、证据与判断

- **实锤支撑**。架构判断、性能归因和 bug 定位须有源码行、日志、测试输出、真实运行记录或文档直接支撑。不编造 API，不捏造执行结果。
- **冲突查真相**。代码行为、文档、测试结果或用户描述互相冲突时，去查源码与运行态，以当前实际运行的代码为第一基准，再修正错误的一方。不凭名称或设计意图推断行为。
- **直接决断**。做代码审查、架构评估或方案对比时，给出明确的优劣判断、问题排序和具体改法。
- **汇报时用标签标注证据属性，不写免责段落**。在关键结论旁用一个短标签说明它的依据，正文不再重复限定（这是编码 Agent 的汇报标签，产品内 Agent 用设计书 7.3 的验证等级）：

  | 标签 | 含义 |
  |---|---|
  | `[源码]` | 读过当前源码得出 |
  | `[静态检查通过]` | typecheck、lint 或门禁通过 |
  | `[单元测试通过]` | 受影响的测试通过 |
  | `[真实模型验证]` | 经真实 Provider 请求验证 |
  | `[实机验证]` | 在真实 capture、回放或设备上验证 |
  | `[需实机验证]` | 改动合理但尚未在真实环境确认 |
  | `[账本 MM-DD]` | 依据验收账本中该日期的记录 |

  不写"我未在当前对话重新编译""这不代表""不能据此推断"这类预防性陈述。一条结论一个标签就够。

## 4. 歧义与授权

- **低风险直接做**。低风险、可局部验证、易回滚的工程选择，直接选最干净的方案落地，不在回复里解释假设和回滚步骤；关键取舍在最终交付里一句话带过。
- **高危先停手确认**。涉及以下任一情况且授权不明确时，暂停该操作并精准提问：
  1. 可能的数据丢失、破坏性写入或外部状态污染；
  2. 破坏公共 API、序列化格式或跨模块契约的不兼容变更；
  3. 大范围不可逆重构、删除核心资产或无法安全回滚的用户可感知变化；
  4. 触及安全、权限、计费或合规边界。
- 影响数据、接口、权限或不可逆行为的未决歧义，尽早集中问清；已有决定不重问。
- 已获授权不重复询问；历史任务的授权不延续到新任务；用户未回复不视为同意。遇到权限或沙箱限制时说明原因，在授权范围内找替代验证方式，不绕过安全机制。

## 5. 验证与完成标准

验证直击真实执行路径。

- **测行为与契约**。测试验证业务行为、数据契约和失败恢复，不读源码或仓库文档去匹配措辞（ESLint 拒绝测试里 `readFileSync` 源码与文档路径；fixture、`resources/` 内置资源和测试自己写出的文件不受限）。每个新增或改变的行为一条测试；触发条件不同而机制与预期相同的情形选一个代表。不为假设中的情形补用例，不重复实现细节。
- **工具参数**。修改工具定义时，对照模型实际收到的定义、`tool_search` 返回的参数和本地准入结果。用同一组合法与非法入参验证嵌套字段和动态键的边界。区分参数校验失败与执行合同未满足。
- **验收同一对象的全部入口**。变更默认动作时，从创建、浏览、发送后与历史重开分别核对实际入口。遇到作用相同的浮层，追到已有组件和它的焦点、层级、内容边界。有展开层的组件逐层打开检查，包括 `<details>` 和子代理里的嵌套步骤，运行中与结束后各看一次。
- **验收交互过程**。涉及保存、刷新或动效时，核对点击前、等待中、完成后的位置、焦点和滚动。加入一次迟到响应或失败的代表场景，确认最新意图及回退行为。
- **Zero Fake-Pass**。不用 mock、硬编码打桩、跳过编译、注释报错代码或旧缓存结果冒充当前代码路径通过。受控 fixture、真实模型请求、真实 GPU 回放是三种不同的证据，互不替代。改动使原有验证失效后重新跑通。门禁以退出码判定，批量运行时逐条记录，不凭输出末尾推断通过。
- **失败先判对错**。测试失败时对照权威合同判断代码、测试或环境哪一方有误。不为通过测试恢复已撤回的行为，不删除仍有效的负向约束。
- **格式**。Prettier 拥有代码与样式的排版（`.prettierrc.json`：120 列、单引号、分号、两空格缩进、尾逗号、LF）：
  - `pnpm run lint` 在 ESLint 之后执行 `check:format`（`prettier --check`），`check:gates` 也串联它，CI `build` 的 lint 与门禁步骤因此都校验格式；改完代码运行 `pnpm run format`，不手工对齐，也不为排版写 ESLint 规则。
  - `.prettierignore` 排除字节即契约的内容：`resources/`（内置 agent 与 hook 按原始字节算信任 hash）、`__fixtures__/` 与 `patches/`（逐字回放或应用），以及 JSON、Markdown、YAML、HTML 等数据与文档。
  - 只改格式的提交单独提交，并把 SHA 追加进 `.git-blame-ignore-revs`；本地 `git config blame.ignoreRevsFile .git-blame-ignore-revs` 后 blame 跳过它们。
- **文档引用**。`check:gates` 含 `check-doc-references`：
  - 文档里反引号中的仓库路径、相对链接与 IPC 通道名都必须仍然存在；改名、删文件或改通道时同步改文档。
  - 代码位置写文件与符号名，不写行号：`文件.ts:行号` 会随编辑和格式化漂移，门禁直接拒绝。
  - 含否定措辞（禁止、不存在、已删除、已移除、不再等）的行可以点名已退役的路径。
  - 两份 README 写的源码版本由 `check:readme-version`（在 `check:gates` 内）对照 `package.json`。
- **覆盖率底线**。`check:coverage-ratchet` 是固定底线，设在实际覆盖率下方几个百分点，只在大幅回退（删掉测试、大块代码无测试）时失败。
  - 基线有两份：`scripts/fidelity/coverage-ratchet.json`（main / shared / preload）与 `scripts/fidelity/coverage-ratchet-renderer.json`（renderer），CI `build` 分别对照。
  - 覆盖率配置只在 `vitest.config.ts` 根级生效（Vitest 不读项目内的 coverage）；`test:coverage` / `test:coverage:renderer` 用 `--coverage.include` 指定各自的源码集，没有测试导入的文件也计入分母。
  - 不为它补测试，也不把底线上调去追当前数字。它失败说明出了大问题：查原因并报告，不靠补测试过关。
- **只减不增的清单**。以下门禁的清单或预算只允许收紧：
  - `check:indexed-access`：生产代码按目录收紧 `noUncheckedIndexedAccess`，清单外的目录必须零错误。清单只减不增，已清零或已不存在的目录留在清单里会让门禁失败，所以清零的目录在同一次改动里移出。
  - `check:function-budgets`：生产函数（口径同 `check:module-graph`）的行数（不计空行与注释）、圈复杂度与参数个数不超过 `scripts/function-budgets.json` 的 `budget`（150 / 40 / 6；renderer 组件 `.tsx` 与 hook `use*.ts` 放宽至 300 行），由 ESLint `max-lines-per-function` / `complexity` / `max-params` 执行。超出预算的文件列在 `exceptions`，各按文件内实测最大值封顶，函数不能再长；门禁在条目已不存在、已回到预算内或宽于实测时失败，所以缩小函数的同一次改动下调或删除条目。新代码不进清单：拆函数，而不是上调条目。
  - `check:lint-ratchets`：`eslint.config.mjs` 里三份 ESLint 暂免名单共用一个门禁（`scripts/check-lint-ratchets.mjs`）。每份名单的条目都写原因；条目已不再违规、文件不存在或不在规则范围内时门禁失败。
    - `SYNC_STORAGE_CALLERS`：列出仍在主线程同步写存储的生产文件，每项写它必须在下一步之前落盘的原因；名单外的文件用同步原子写、同步改名重试、同步目录 fsync 或 `StorageIo` 的 `write*Atomic` 时 lint 报错（规则见 `docs/contracts/failure-model.md`「同步写名单」）。缓存改用 `writeFileAtomicLatest`，其余写用 `writeFileAtomic`，而不是进清单。
    - `IMPORT_CYCLE_PENDING`：生产代码由 ESLint `import/no-cycle` 拒绝文件级 import 环（只计值 import，`import type` 不构成运行时边；相对路径与 `@main` / `@renderer` / `@shared` 别名经 `scripts/lib/eslint-import-resolver.cjs` 解析）。列出仍在环上的文件。新环不进清单：把共享的常量或类型移到双方的下层，或把回调传下去，而不是互相 import。
    - `UNNECESSARY_CONDITION_PENDING`：列出暂免 `no-unnecessary-condition` 的生产文件。类型被运行时证伪的地方（`JSON.stringify` 可返回 `undefined`、`Object.entries` 丢掉可选字段的 `undefined`、读回的存储记录只按对象校验）用如实的类型写出，await 或回调之后的重读放进小函数，不靠豁免清单。
- **模块图**。`check:module-graph`（在 `check:gates` 内）要求 `src/` 下每个生产模块都能从发布入口（electron-vite 的 main、workers、preload、renderer 入口）或直接读源码的构建、`scripts/`、`designs/` 经 import 到达：只被测试引用的模块移到 `testing/` 或 `fixtures/` 目录，没人引用的删除。它同时拒绝转发层：公开方法多数只把参数原样转给某个成员的类，以及每个导出函数都只把参数原样转给某个 import 的模块；调用方直接依赖所有者。
- **停止扩查**。适用的验证通过后停止；只有新的直接失败才补充修复与验证。

### 验证命令

依赖唯一 `pnpm@11.7.0`。按改动范围运行：

| 改动范围 | 运行 |
|---|---|
| 仅文档 | `node scripts/check-doc-references.mjs`、受影响的领域门禁、`git diff --check` |
| 局部 | 受影响单测、`pnpm run typecheck`、`pnpm run lint`、对应 `check:*` |
| 会话投影 | 另加 `pnpm run check:session-projection` |
| 判空、可选链与分支（main / shared / preload / renderer 生产代码） | `pnpm run lint` 执行 `no-unnecessary-condition`；豁免清单另加 `pnpm run check:lint-ratchets`（在 `check:gates` 内） |
| 右栏 | 另加 `pnpm run check:right-rail` |
| 跨层（main / preload / renderer / shared） | 另加 `pnpm test`、`pnpm run check:contracts`、`pnpm run test:coverage`、`pnpm run check:coverage-ratchet`、`pnpm run check:gates`、`pnpm run build` |
| 提交前 | `git diff --check` 检查未暂存改动，`git diff --cached --check` 检查待提交内容 |
| 提交后、推送前 | 设 `GPU_DIFF_BASE` 为本轮起点提交，运行 `pnpm run check:git-diff` 和 `pnpm run check:secrets` |
| 发布配置 | 只有改动发布配置时才执行 `pnpm run pack` |
| 宿主相关行为（`src/main/platform`） | 另加 `pnpm run check:host-platform`；Linux 单元测试由 CI `build` 运行，Windows 由 CI `windows-unit` 运行 |
| 渲染结果（renderer 样式、组件、布局） | 另加差分渲染，见下文「差分渲染」 |
| 内置方法文本（`resources/agent-runtime`） | 另加 `src/main/testing/investigationSystemContract.test.ts`、`src/main/testing/InstructionCost.offline.test.ts`、`pnpm run check:investigation-system` |

**测试窗口**：默认后台运行测试，不反复弹出 EXE 窗口、抢焦点或遮挡用户桌面。视觉差分用隐藏窗口，交互审查优先用内置 Browser Use。只有原生窗口行为、前台焦点或隐藏渲染无法验证的场景确实需要时，才显示必要的窗口，提前说明原因、限制数量，验完关闭本轮实例。

**差分渲染**：先 `pnpm run build`，再依次运行 `node scripts/visual-diff/run.mjs capture <head>`、对本轮起点构建运行 `capture <base> --build <base 检出>`、`compare <base> <head>`。逐项核对差异，只在提交 trailer 中声明已确认的预期变化（`Visual-Diff-Allow: <场景 id,…>`，可按变体或 `:l1`、`:l2`、`:l3` 收窄）。录制场景未覆盖的入口与状态在应用内另验。推送功能分支不触发 CI，差分渲染到 PR 才运行。开 PR 前设 `VISUAL_DIFF_RANGE=<base>..HEAD` 再跑一次 `compare`，确认 trailer 覆盖整个区间。
  - 每个场景按深/浅 × 1440/720 四个变体渲染（场景可用 `variants` 收窄），变体的主题覆盖录制响应里的外观主题。三层比对：L1 DOM 与样式指纹、L2 位图、L3 交互过程——每个动作步骤逐帧采样焦点、浮层栈、`aria-expanded`、各 `data-testid` 元素的 rect 与滚动位置，比对步骤结束时的稳定状态和"闪回"（值回到已离开的旧值，只在屏上停留一帧的中间态不算）。
  - 场景可以注入迟到响应（`respond`：`delayMs`、`hold` 配合 `release` 步骤，按 `call` 释放可模拟乱序）与失败响应（`error`，或用 `result` 替换某次回答，模拟失败写入后的状态），`patch` 按 JSON pointer 改写录制回答里的个别值（例如把一块视觉报告换成不可读）；host 不转发主进程事件，需要时用 `emit` 步骤推送一个事件，载荷里的 id 绑定最近的应答或调用参数（见 `scripts/visual-diff/host/main.mjs` 的 `resolveEmit`）。产品自身的时序竞争只能用带 `reason` 的 `focus` 步骤或 `l3Ignore` 固定，原因写明竞争点。
  - IPC 契约变化或新增场景时用 `run.mjs record <id…>` 录制（启动一次性 Browser QA 实例，从真实后端取响应；设 `VISUAL_DIFF_ELECTRON` 时直接用该 Electron 运行当前构建）。定义在 `scripts/visual-diff/scenarios.json`，可复用的准备步骤放在 `presets`；用到 Ollama 的场景需要先运行 `node scripts/qa-ollama-stub.mjs`。
  - `capture` 默认并行 3 个 host（`VISUAL_DIFF_JOBS` 可调），渲染失败时把当时的画面存为 `<id>@<变体>.failed.png`。
  - 回放 host 使用 Electron 离屏渲染（`offscreen: true`、`show: false`），关闭后台节流并为每个页面模拟独立焦点。修改采集方式时用同一构建核对 DOM、位图和逐步焦点。

**脚本清单**：`package.json` 的全部脚本按用途分组如下，增删脚本时同步本表。

| 用途 | 脚本 |
|---|---|
| 运行（经共享 launcher） | `dev`、`start`、`start:human`、`start:human:dev`、`start:agent-browser`、`start:agent-browser:dev`、`start:prepare` |
| 开发辅助 | `dev:renderer`、`design:dev`、`design:build`、`brand:icons` |
| 构建与打包 | `build`、`pack`、`dist` |
| 测试 | `test`、`test:watch`、`test:coverage`、`test:coverage:renderer` |
| 类型、lint 与格式 | `typecheck`、`lint`（含 `check:format`）、`check:format`、`format` |
| 门禁总线 | `check:gates` |
| `check:gates` 串联的仓库与架构门禁 | `check:readme-version`、`check:format`、`check:bundle-deps`、`check:indexed-access`、`check:lint-ratchets`、`check:module-graph`、`check:function-budgets`、`check:repository-hygiene`、`check:architecture`、`check:qa-ids`、`check:legacy-residue`、`check:acceptance-ledger`、`check:release-config`、`check:identity`、`check:secrets` |
| `check:gates` 串联的领域与 UI 门禁 | `check:work-process-tool-coverage`、`check:agent-runtime`、`check:tool-system`、`check:session-projection`、`check:right-rail`、`check:knowledge-system`、`check:investigation-system`、`check:provider-system`、`check:design-tokens`、`check:ui-contract`、`check:renderer-structure`、`check:gpu-tool-guides`、`check:session-profile`、`check:datasets` |
| 行为门禁（`behaviorChecks.test.ts` 的子集） | `check:work-process`、`check:conversation-branch`、`check:reasoning-delivery`、`check:browser-capability`、`check:settings-agents`、`check:i18n`、`check:appearance`、`check:host-platform` |
| 聚焦 vitest（随 `test` / `test:coverage` 运行） | `check:contracts`、`check:scoped-resources`、`check:project-instructions`、`check:prompt-plan-snapshot`、`check:skills`、`check:hooks`、`check:memory-policy`、`check:provider-catalog` |
| CI `build` 单独运行 | `check:coverage-ratchet`、`check:git-diff`、`check:request-cache-profile`、`check:agent-tool-capability` |
| 发布 | `release:checksums`、`release:sbom`、`check:release-package`（CI `desktop-smoke` 与 `prerelease` 在打包后运行） |
| Smoke | `smoke:agent-browser`、`smoke:desktop` |

`check:gates` 的精确组成以 `package.json` 为准：

- 它运行整个 `src/main/testing/gates/behaviorChecks.test.ts`，所以行为门禁的各子集都在其中。
- 它另含没有脚本别名的 `check-doc-references` 与 `check-preload-imports`。后者沿 `src/preload/index.ts` 的值 import（`import type` 不计）检查：sandbox 中的 preload 只能加载 `electron`，所以依赖图只能落在 `src/preload` 与 `src/shared` 内，任何 npm 包或 Node builtin 都让 preload 脚本整个加载失败。preload 引用的 shared 模块因此不能经值 import 牵出带依赖的模块（例如以 zod 定义 params schema 的错误登记表）。
- `check:renderer-structure` 的两半（`renderer-source-analysis` 的 `node --test` 与 `check-renderer-structure.mjs`）都在 `check:gates` 里。

**依赖方向与宿主**：行数、分层与依赖方向由 ESLint `max-lines` / `no-restricted-imports` / `main-domains/direction` 执行（规则见 `ARCHITECTURE.md`「进程间与主进程依赖方向」）。宿主判断只在 `src/main/platform`，由 ESLint 宿主平台门禁（自检 `pnpm run check:host-platform`）执行，见 `docs/architecture/host-platform.md`。

**基线**。`check:git-diff` 在基线有效时检查从该提交到 HEAD 的净差异。`check:secrets` 还扫描工作树、暂存差异和区间内逐次提交的消息与补丁。本地没有可解析基线时，有父提交则两者的历史范围都回退到最近一次提交。

**Windows 临时目录**。系统 TEMP 出现 rename 权限错误时，将 `TEMP`、`TMP`、`TMPDIR` 指向本轮独占、可写且位于所有 Git 工作树之外的临时目录。仓库内的临时目录会让非仓库场景（如 `src/main/runtime/toolFailure.test.ts`）误读上级仓库。并发测试批次分开目录，不放宽产品路径检查。

**Browser QA**。默认用一次性 `pnpm run start:agent-browser` 实例。只消费一次 `/qa?qaBootstrap=...`，进入同源 `/app`。不直开 Vite，不把 token 留在 URL。

- 复用本机数据时，先核对 userData、用户资源根和实际项目路径。默认用副本验证写入，确认副本中的项目引用没有指回原件。显式设置 `GPU_AGENT_USER_DATA` 即使指向副本，也会跳过用户资源隔离，仍可能写入 `~/.gpu-agent`。实例锁只保护同一个 userData，活 owner 不回收。结束前停掉本轮启动的 QA 与 Electron 实例。
- `GPU_AGENT_BROWSER_QA_FULL_ACCESS=1` 开放 high-impact 通道，desktop-only 通道仍不可用。按[通道矩阵](docs/architecture/browser-qa-surface.md)区分可验证的界面和桌面能力。没有设备的 Remote／Android 验证记为阻塞。
- `scripts/qa-walkthrough.mjs` 使用受控的 Ollama 响应验证界面。真实模型验收另核对实际 Provider 请求与结果。

### 交付时的状态

最终交付用一句话说明成果所处阶段，例如 `[静态检查通过]`、`[单元测试通过]`、`[实机验证]`。某一步因环境限制没有执行时，直接写"未执行 X（原因：缺少 Y）"。不把局部通过说成全量验收完成。

## 6. 沟通与交付

默认使用简体中文；技术、架构、硬件与工程术语保留英文原词。

- **结论先行**。第一句给出完成状态、核心根因或最终决断。简单任务几句话说清；复杂任务用清晰的层级和紧凑表格呈现改动与验证结果。
- **说具体行为**。汇报聚焦于改了哪里的什么契约、解决了什么根因、验证结果如何。不只报 Task 编号或术语，不倾倒搜索过程和终端输出。
- **验收账本**。现场证据只写入 `docs/product/acceptance-ledger.md`，每次真实运行（一次调查或一次实机验证）一条，不超过 10 行：做了什么、结果、证据位置、人工介入。不写清理流水账、字节数和进程号。
  - 每条记录以 `## YYYY-MM-DD：标题` 开头，带 `- 提交：` 加反引号中的提交 SHA（须在当前历史中），以及 `- 证据：` 行：CI 运行链接、反引号中的产物路径（`.json` / `.png` / `.log` / `.txt` / `.md` / `.zip`），或 `本地：` 加反引号中实际执行的命令。`check:acceptance-ledger` 校验这三项。
  - 本地结果不写成 CI 通过。
  - 账本只保留当前有效的记录，被后续运行取代的记录直接删除，历史从 Git 查阅。

## 7. 仓库结构与权威

| 目录 | 职责 |
|---|---|
| `src/main` | 窗口、菜单、IPC、工作流编排和外部能力接入 |
| `src/preload` | 受控暴露给渲染层的 API |
| `src/renderer` | 界面、交互、状态展示和用户入口 |
| `src/shared` | 跨层共享的常量、类型与工具函数 |
| `docs/` | 稳定的设计与流程文档，按 `contracts/`、`product/`、`architecture/`、`workflows/`、`ui/` 归类 |
| `resources/` | 随应用分发或运行时依赖的资源 |
| `scripts/` | 可复用的开发脚本 |

按任务读取权威：

| 主题 | 权威 |
|---|---|
| 产品、工程架构、跨层契约、feature 拆分、验证策略 | `ARCHITECTURE.md` 的 Architecture Principles 与 Authority Map，再读相关 `docs/contracts/*`、`docs/architecture/*` |
| 运行时、权限、失败模型、投影 | `ARCHITECTURE.md` 与 `docs/contracts/` |
| RenderDoc 领域目标与三种 Mission 的设计 | `docs/product/GPU Agent 完整设计书.md`（第 0 章为产品裁决） |
| Agent、Skill、Hook、Memory；内置方法文本的撰写规则 | `docs/product/scoped-runtime-resources.md` |
| GPU 操作契约、lease、回放身份、Android 回执 | `docs/architecture/gpu-runtime.md` 与 `ARCHITECTURE.md` 的 Session Capture 节 |
| UI/UX | `DESIGN.md`（原则），`docs/ui/design-system.md`（token 与组件） |
| 右栏投影 | `ARCHITECTURE.md`「Right Rail Authority」与 `docs/contracts/session-projection.md` |

文档约定：

- 根目录只放入口和长期跨层约定；领域规则归稳定的主题文档。临时禁令、机器路径、PID、某轮进度不写成永久规则。
- 路径相对本库。文档中文为主，保留必要技术术语。上游仓库概念只作标记明确的对照，不成为运行前提。
- 标准 Electron 布局，不恢复顶层 Config／Saved／Intermediate／Binaries。

### 动手前记住的关键边界

完整清单以 `ARCHITECTURE.md` 的核心 Invariant 为准，下面是最常碰到的几条：

- IPC 入参经 `parseIpcArgs` 校验；组件不直调 `window.electronAPI`。
- 跨边界的失败抛 `AppError`（码登记在 `src/shared/errors/errorCodes.ts`）；界面文案经 `humanizeError`，技术文本只进「复制详情」。
- 审批 token 单次使用；凭据经 safeStorage，不可用时 fail-closed。
- Provider 与模型事实只在 JSON manifest 里，不写进代码或文档。
- 实验的五份签名回执（baseline、intervention、variant、rollback、restored）缺一不成立。
- GPU 现场没有全局镜像，只经 owning session 的 lease 访问；规划期的 Mission 与获批执行期的 General 只编排，live 回放查询与操作只由它们以委派 lease 派出的 Executor 执行；切换 capture、回到入口与受控恢复只归 General。
- Mission 只规划，不执行；没有自动回 Mission 的路径。Mission 计划门冻结后，用户点声明按钮进入 General，General 就地终答，用户自行切回 Mission。`handoffs` 只驱动建议行和计划门；不存在 `agent_handoff` 工具。
- Prompt 调用经 PromptPlan。
- CSP 不放行 inline style。
- 文件行数上限由 ESLint `max-lines` 执行。

### Right Rail single-track gate

Session 右栏是 Tasks / Artifacts / Outputs / Context / Capture / Interject 单轨，投影契约见 `ARCHITECTURE.md`「Right Rail Authority」与 `docs/contracts/session-projection.md`。改动右栏后运行 `pnpm run check:right-rail`。

## 8. 设计系统约束（写 CSS 必读）

权威链：`ARCHITECTURE.md` → `DESIGN.md`（原则）→ [`docs/ui/design-system.md`](docs/ui/design-system.md)（token、尺度、组件）→ `docs/ui/` 下的专题文档。本节只列写代码时最常碰到的规则。

- **Appearance**：规则见 `docs/ui/design-system.md` 的「双体系」，验收见 `docs/ui/appearance-checklist.md`；禁止恢复 translucent / semi-transparent sidebar。
- **Token**：引用语义 token（`--token-*`），不直接用 primitive token，不写字面颜色；字号只用四个排版角色 `var(--type-title|reading|body|meta-size)`，间距、圆角、控件高度分别用 `var(--space-*)`、`var(--radius-*)`、`var(--control-height-*)`。门禁：`pnpm run check:design-tokens`。
- **信息克制**：默认画面只放动词加对象的标题、状态、耗时与主要动作。
  - ID、哈希、`session://`、协议、状态码、字节数与原始枚举不上任何界面，只经「⋯ › 复制诊断信息」或错误旁的「复制详情」进剪贴板（`patterns/CopyDiagnostics`），不做「诊断」折叠块。
  - 新增说明、计数或折叠区前，先指出它改变哪项判断或操作。删除只解释内部流程、预告下一步刷新或复述控件作用的内容，不转移到悬停提示或「更多」。保留风险、估算口径、失败与恢复动作。悬停提示（`data-tooltip`，`ui/TooltipHost`）用于辨认操作或补全截断内容，不用原生 `title`。
  - 同一组件核对主回复、子回复、独立阅读及历史重开等实际入口。检查空闲、进行中和结束后是否重复提示。修改只涉及展示时保留原始产物、计算和回执契约，同步清理中英文文案及无用样式。
  - 视觉原则见 `DESIGN.md`，审美契约见 `docs/ui/design-system.md`。
- **图标与动效**：图标只来自 `ui/Icon`（展开箭头用 `ui/Chevron`），不内联 SVG、不用文字当图标；受控的原位展开用 `ui/Reveal`，不另写高度过渡；一条 transition 只写一条缓动，进场必有退场。门禁：`pnpm run check:ui-contract`。
- **按钮**：动作按钮用 `<Button>`（`.button` + variant）；外观属于领域的行、导航项与窗口按钮用 `ui/PlainButton`，`src/renderer/ui/` 之外不写原生 `<button>`（`check:ui-contract` 的 `bare-button`）。
- **状态类**：一律 `is-*` 并配对应 `aria-*`。
- **焦点**：`:hover` 配 `:focus-visible`；去掉 outline 时提供等效焦点样式。
- **新组件**：覆盖所有交互状态，variant 经 CSS 变量控制，不用内联 style。
- **渲染层分层**由 `pnpm run check:renderer-structure` 与 ESLint `no-restricted-imports` 强制：`ui → lib`；`patterns → ui / lib / stores / hooks / services / i18n`（可读 store，不写 store、不直调 IPC）；`features` 不横向 import 其他 feature，也不 import `app` / `shell`；`stores` / `services` / `hooks` 不 import `features` / `ui` / `patterns`；组件（`.tsx`）不直调 `window.electronAPI` / `getElectronApi`。
- 视觉参考：`designs/gpu-agent-design-system/index.html`。

## 9. 产物、依赖与命名

- 构建与测试输出、日志、缓存、workspace 数据和临时文件不入库；根文件受 `check:repository-hygiene` 允许名单约束。仓库 wiki `.qoder/` 有意入库，其他 IDE 生成的 wiki（`.codex/`、`.claude/` 等）不入库。
- 依赖唯一 `pnpm@11.7.0`，保留 `pnpm-lock.yaml`；`pnpm-workspace.yaml` 固定 store。禁止 npm／Yarn fallback、根盘 store、第二 launcher。`node_modules`、`out`、`release`、下载缓存和 prepare state 仅本机；发布包不带包管理器、lockfile、源码 launcher 或开发缓存。
- `dependencies` 只放 main / preload 在运行时 `require` 的包（electron-vite 把它们外置，electron-builder 随包发出）；只被 renderer 使用的包由 Vite 打进 bundle，放 `devDependencies`，不重复进安装包。
  - 同一个包在锁文件里只留一个版本；传递依赖的分叉与已知漏洞用 `pnpm-workspace.yaml` 的 `overrides` 收敛，并写明原因。
  - `check:bundle-deps`（在 `check:gates` 内）按实际 import 校验这条归属（运行时依赖的必需 peer 算作被使用）；CI `build` 另以 `--entry-chunk` 校验 renderer 入口 chunk 预算。
- 禁止恢复独立 `cli/`、Playwright `e2e/`、顶层 `test/`、`docs/handover/`（`check:repository-hygiene` 拒绝）。`designs` 只保留 `gpu-agent-design-system`。
- 目录、文件、标识符与自有 id 按稳定职责命名，不用 v1/v2、new/old、final 等迭代标签建立并行路径；版本号只出现在外部名称与跨程序公开协议里（见 §2.3「持久化格式不带版本号」）。不提交乱码。
- 用户资源根固定 `~/.gpu-agent`，项目资源根固定 `<project-root>/.gpu-agent`；不加可配置根、旧目录 fallback、双写或静默迁移。Project Scope 覆盖 agents／skills／MCP／hooks／policies／knowledge／memory；`plans/<sessionId>/` 只在用户点击「保存到项目」时写入。CLI executable、参数前缀、工作目录、环境、超时（GPU 为无进展等待 `noProgressTimeoutMs`）和 secret 是本机边界，project 不得覆盖。

## 10. 本地整洁

工作区只保留有当前用途的资产。

- **谁创建，谁收口**。本轮的临时目录、测试副本、诊断脚本、日志和 QA 缓存用完即清，包括仓库隐藏目录和系统临时目录；测试和脚本在成功、失败、取消路径都释放自有资源。重复出现的残留，修生成或清理逻辑，不只删现场文件。
- **少落盘**。分析和临时计算优先用内存或 stdout。不无故复制大型 .rdc、重复安装依赖、生成整套发行包、录像或大量截图。
- **删除看边界和所有权**。递归删除前核对绝对路径、Git 跟踪状态、进程占用和链接边界；不沿 junction／symlink 删除其他目录，不回收活进程的锁。真实会话、授权、原始 capture、当前依赖、用户工具配置和尚需恢复的备份不是垃圾。非本轮资产或用途不明的内容，列出依据后按已有授权处理。
- **证据留最小充分集**。默认保留能复查结论与失败边界的必要来源。用户要求清理全部测试产物时，一并清理本轮截图、录屏和差分渲染目录。验收记录引用可复跑的命令，不引用已删除的文件。
- **汇报一行**。清理结果只说删了什么、保留了什么及原因。

## 11. GPU 与 Capture 纪律

- GPU 查询、测量和缩略图沿用冻结的 capture／replay／context 身份。
- 临时回放位置必须恢复，并由主进程核验；恢复失败则隔离 lease。
- 能力声明不替代身份检查、实际结果验证和签名回执。
- 归属 daemon 先释放 context 再 `daemon stop`，以进程回执为准；context clear 不等于 daemon／worker 已退出。
- Skill 只提供方法，不授予权限。
- 空项目保持原空态。`unsupported` 不标成设备已呈现。
- 不自动修改 Unity／Unreal 工程或原始 capture。
