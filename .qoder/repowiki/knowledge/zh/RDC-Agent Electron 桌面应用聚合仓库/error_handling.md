## 总览
RDC-Agent 采用**“单一注册表 ErrorCode + 统一 `AppError` 类”**的跨进程错误模型，所有主进程抛出的错误都必须是已注册的 `AppError`；IPC 层统一捕获并转为结构化负载 (`IpcErrorPayload`) 传给渲染进程，再由 `RendererIpcError` 在渲染侧恢复。错误代码、参数模式与 UI 文案三处通过构建期校验强绑定。

## 核心文件
- `src/shared/errors/appError.ts` — `AppError`、`RendererIpcError`、`toIpcErrorPayload`、`errorCodeOf` 以及 IPC 跨边界数据结构 `IpcErrorPayload` / `IpcErrorResult`
- `src/shared/errors/errorCodes.ts` — `ERROR_REGISTRY` 闭元表，按 `security | integrity | availability` 三类组织全部 ErrorCode，每个条目附带 zod strict schema
- `src/main/ipc/invokeRegistry.ts` — 全局重写 `ipcMain.handle`，将所有 handler 异常统一收口为 `{ [IPC_ERROR_KEY]: payload }`
- `src/renderer/i18n/humanizeError.ts` — 渲染侧基于 code + params 选择 i18n 文案
- 各类域内扩展子类：`ToolValidationError`、`SettingsFileError`、`ProviderHttpError`、`InvestigationError`、`StoredFileError` 等（均 `extends AppError`），见 `main/**/*Error*.ts` 列表

## 架构与约定

### 1. ErrorCode 必须先在 registry 注册
`errorCodes.ts` 中的 `ERROR_REGISTRY` 是唯一错误出口。`isErrorCode(code)` 判定合法性，`errorCategory(code)` / `errorParamsSchema(code)` 返回分类与参数字段 schema；未注册的错误最终被 `toIpcErrorPayload` 降级为 `INTERNAL_ERROR`。

### 2. `AppError` 是跨边界的唯一载体
```ts
class AppError extends Error {
  constructor(readonly code: ErrorCode, detail?: string, options = { params?, cause? })
}
```
message 固定为 `CODE: detail` 或仅 `CODE`；可选的 `params: Record<string, string|number>` 会被 zod strict schema 校验。

### 3. 参数校验仅在开发/测试运行开启
```ts
const checksParams = typeof process !== 'undefined' && (process.env.VITEST === 'true' || process.env.NODE_ENV === 'development');
```
生产 sandboxed renderer 没有 `process`，因此跳过参数校验，保证性能。CI 中通过 `check-i18n` + zod schema 确保每个 code 都有对应的 i18n copy。

### 4. IPC 层统一转换：主→渲染
`invokeRegistry.ts` 覆盖 `ipcMain.handle`，每个 `dispatch` try/catch 内调用 `toIpcErrorPayload(error, redactCredentialLikeText)`，将非 `AppError` 的原生错误 message 用正则 `/^([A-Z][A-Z0-9_]{2,})(?::|$)/` 尝试提取 ErrorCode（兼容遗留字符串抛出）；无代码的错误统一归入 `INTERNAL_ERROR`。高影响通道还会走 audit-log，先记 `requested`，失败时再追加 `error` outcome。

### 5. 渲染侧还原为 `RendererIpcError`
渲染端收到对象后判断 `isIpcErrorResult`，若是则构造 `RendererIpcError(channel, payload)`，暴露 `code` / `params` / `category` / `technical`（经过敏感信息脱敏的原始技术文本）。UI 不再比较 message 字符串，而是 switch on `code`，并通过 `humanizeError` 查 i18n 模板。`ErrorCode` 的 `category` 字段由注册表决定：`security` → 关闭路径、`integrity` → 安全降级、`availability` → 可重试，以此决定上层行为。

### 6. 类型安全的扩展模式
各子模块导出继承 `AppError` 的具体错误类型，如 `ProviderHttpError`、`StorageSchemaError`、`AdbServerUnreachableError`，这些子类不改变跨边界形态，只为 TypeScript 分支收窄和领域语义服务。

## 约定与约束（经验观察 + 强制点）
- **注册即契约**：新增一个错误分支就必须先在 `ERROR_REGISTRY` 中注册 code、category 和 params schema —— `AppError` 构造函数在 dev/test 下会跑 `errorParamsSchema(code).parse(this.params)`，非法参数直接抛出。
- **禁止裸 throw 字符串**：IPC 层依赖正则从 message 中提取 code；未使用 `AppError` 抛出的错误会被降级为 `INTERNAL_ERROR`，主进程同时写 stderr `[ipc] ... failed` 日志，提示需要显式处理。
- **UI 不解析消息文本**：消费方应通过 `errorCodeOf(error) ?? 'INTERNAL_ERROR'` 和 `RendererIpcError.code` 分支，而非 `instanceof TypeError` 之类的运行时类名比较（注释中明确：“callers branch on `code`, never on the message text”）。
- **技术细节不可直接展示给终端用户**：`technical` 字段在 IPC 传输前经过 `redactCredentialLikeText`，渲染端的普通 message 取 `payload.code` 或 `payload.technical`。
- **分类驱动策略**：错误分为 `security`（安全）、`integrity`（完整性）、`availability`（可用性）三类，类别由注册表决定，用于上层策略开关（如权限拒绝一律关闭）。
- **IPC 协议键稳定**：`IPC_ERROR_KEY = '__rdcIpcError'` 作为成功返回值与失败负载的唯一区分标记，`isIpcErrorResult` 据此判别。
- **遗留兼容**：`errorCodeOf` 对 string/Error.message 做正则回溯匹配，允许旧代码以 `ERR_SOMETHING: details` 形式的裸字符串继续工作，但新业务应使用 `AppError`。

## 适用范围
该错误体系集中位于 `src/shared/errors`，并在 `src/main/ipc` 的 IPC 网关处强制执行；渲染侧通过 `humanizeError` 消费。agent-runtime、rdc、conversation、investigation、knowledge、runtime、settings 等主进程领域目录大量依赖 `AppError` 及其子类。