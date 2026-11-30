## 1. 使用的方案

本项目没有引入外部日志框架（pino / winston / bunyan 等均未被依赖），主进程日志采用自实现的 `RuntimeLogService`：以内存为后端的结构化事件收集器，并通过 Electron `ipc` 广播到渲染进程。

## 2. 核心文件

- `src/main/runtime/RuntimeLogService.ts` — 日志服务实现，集中维护应用级与按 sessionId 分桶的日志缓冲，负责字段截断、凭据脱敏、序列化和多窗口广播。
- `src/shared/types/runtimeLog.ts` — 定义 `RuntimeLogScope`、`RuntimeLogNamespace`、`RuntimeLogSeverity` 与 `RuntimeLogEntry` 共享类型。
- `src/main/index.ts` — 启动流程中通过 `runtimeLogService.log(...)` 注册生命周期、配置、IPC 初始化等关键事件的落点；并通过 `webContents.on('console-message')` 将渲染进程的 console 转发到主进程控制台。
- `src/shared/renderer-api/events.ts`、`src/shared/renderer-api/eventPayloads.ts`、`src/shared/renderer-api/channels.ts` — 定义渲染端订阅的事件名 `runtime:logAppended`，用于接收推送的结构化日志条目。
- 调用方散布在多处业务模块中：conversation、rdc、ipc、investigation、agent-runtime 等均有 `runtimeLogService.log({ ... })` 插入运行态日志。

## 3. 架构与约定

**数据结构**（见 `RuntimeLogEntry` 类型）每条日志是纯 JSON 结构体，包含：
- `id`：通过 `generateEventId('rlog')` 生成的唯一标识。
- `timestamp`：毫秒时间戳，由 `nowMs()` 提供。
- `scope`：仅容许 `'app' | 'session'` 两个取值，其中 `session` 作用域会写入 `sessionId`。
- `namespace`：限定的子系统类别 `system | agent | tool | device | capture | context | llm`，作为结构化分类维度。
- `severity`：`info | success | warning | error`；若未传入默认 `info`。
- `title` / `summary` / `detail` / `raw`：四层摘要粒度；`sessionId` / `projectId` / `runId` 作为关联维度。

**生命周期与存储策略**：
- 内存数组保存应用全局日志，最多保留 1000 条（`APP_LOG_LIMIT`），溢出时从队首删除。
- 每个活跃 `sessionId` 独立一个列表，上限 500 条（`SESSION_LOG_LIMIT`）。
- `list(scope, sessionId?)` 接口暴露当前内存中的快照，供 UI 或诊断面板消费。

**安全边界**：在写入之前统一走 `clampEntryFields`：
- 对 `title` / `summary` / `detail` 调用 `redactCredentialLikeText`（引用同一目录下的 secretRedaction 逻辑）；`raw` 字段再经 `redactSecretsDeep(raw, 'raw')` 深度脱敏。
- 按 UTF-8 字节数对 `title`（4 KiB）、`summary`（8 KiB）、`detail`（16 KiB）做截断。
- 整体条目硬上限 `MAX_ENTRY_BYTES = 64 KiB`：先预留标题/摘要/详情的固定配额后计算 `raw` 预算，若原始 JSON 超预算则以 `{ truncated: true, preview: … }` 替代；极端情况下进一步回退标题到 512 B、移除 detail 并标记 raw 被截断。

**渲染层通道**：新日志生成后 `broadcast` 同时做两件事——`rendererEventHub.emit('runtime:logAppended', entry)` 以及遍历所有 BrowserWindow 通过 `webContents.send('runtime:logAppended', entry)` 投递。渲染端应通过 `shared/renderer-api` 暴露的 channels / events 订阅该事件，而不是直接 import 主进程模块。

**Console 透传**：主进程在 index.ts 中监听渲染进程的 `console-message` IPC，再以主进程的 `console.log('[RendererConsole]', details)` 形式输出，因此生产环境的浏览器调试输出仍落到终端 stdout/stderr。

## 4. 约定与约束

- **结构化字段不可自由扩展**：新增 log 调用必须保持 `RuntimeLogEntry` 契约（`scope`、`namespace`、`severity`、`title`、`summary`、可选 `detail/raw/session/project/run id`）。`scope` 只有 `app` / `session` 两个合法值，`namespace` 只能从 `system | agent | tool | device | capture | context | llm` 七选其一，`severity` 必须是 `info | success | warning | error` —— 违反这些字面量会被 TypeScript 编译期拒绝。
- **禁止在未脱敏的情况下记录凭据**：所有字段写入路径均经过 `redactCredentialLikeText` / `redactSecretsDeep`，任何绕过该入口写日志的尝试都会缺失脱敏逻辑。
- **强制容量保护**：单条完整条目（title+summary+detail+raw）JSON 序列化后的 UTF-8 字节数严格不超过 64 KiB（`MAX_ENTRY_BYTES`），超出自动裁剪字段并置 `truncated` 标志。
- **日志级别无 I/O 过滤语义**：`RuntimeLogService.log` 不会根据 `severity` 丢弃条目，过滤责任由上层消费方承担；因此它更接近“带分类/脱敏的内存事件总线”而非传统 logger sink。
- **渲染端不直连主进程 logger**：渲染侧只能通过 shared renderer-api（`channels.ts` / `events.ts` / `eventPayloads.ts`）定义的 channel/event 获取日志，确保主/渲染解耦。
- **进程崩溃等异常不在普通 RuntimeLog 流**：`processFaultHandlers.ts` 单独处理进程级故障，避免依赖尚未就绪的运行日志管线。

### 已发现的零散 console.* 用法（不属于 RuntimeLog）

除 `RuntimeLogService` 以外，`src/main/index.ts` 及其他位置仍有裸 `console.log` / `console.error` / `console.warn` 调用，主要出现在 CLI/Bootstrap 启动阶段和少数桥接代码中；它们直接写到宿主进程的 stdout/stderr，不被 `RuntimeLogService` 收集，也不具备结构化字段与脱敏。这些调用与“运行时结构化日志”属于两套并列的输出渠道。