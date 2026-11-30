## 1. 总体方案

RDC-Agent 是一个 Electron 桌面应用，其运行时配置体系由三层组成：

- **用户级持久化设置** (`config.json`)：通过 `SettingsService` / `SettingsStore` 管理，字段全部由 `zod` schema 严格校验；缺失文件等价于默认值，首次写入前不会主动落盘。
- **密钥存储** (`secrets/provider-secrets.json`, 权限 0o600)：通过 `SecretStorageService` 经 `electron.safeStorage` 加密保存，与用户设置分文件、分目录隔离。
- **进程/构建期环境变量**：Electron Fuse、构建目标、开发端口等通过 `process.env`、`electron-builder.json` 注入，不在应用内运行时修改。

不存在的约定：仓库未使用 `.env` 文件、`dotenv`、JSON/YAML/TOML 等通用配置中心；也不存在 feature flag 表或远程特性开关，仅在测试夹具及脚本中使用 `process.env.RDC_AGENT_HEADLESS`、`RDC_AGENT_USER_DATA`、`ELECTRON_RENDERER_URL`、`RDC_AGENT_RELEASE_CHANNEL` 等键。Agent manifest、provider catalog、skill 定义等“可组合元数据”放在 `resources/agent-runtime/**`，由 AgentManifestService / ProviderCatalogService 在运行时装载，不属于用户配置。

## 2. 关键文件与职责边界

| 路径 | 作用 |
|---|---|
| `src/main/settings/settings-core/SettingsService.ts` | 用户设置的唯一写入者；读取 → 内存冻结快照 → 变更 patch → 广播 `settings:changed { revision, sections }` |
| `src/main/settings/settings-core/settingsStore.ts` | 带 revision 的只读 `SettingsSnapshot { revision, user }` 缓存，按 section (appearance/layout/profile/tooling/agentRuntime/agentModels/providers) 追踪变更 |
| `src/main/settings/settings-core/settingsFileSchema.ts` | `config.json` 的 zod schema（strict），未知字段直接报错，无格式转换或修复 |
| `src/main/settings/settings-core/settingsDefaults.ts` | `createDefaultSettingsFile()` 返回一个空 `SettingsFile`，类型来自 `@shared/constants/appSettingsDefaults` |
| `src/main/settings/settings-core/SecretStorageService.ts` | 以 `StampedValue` + `fileStamp` 缓存 `provider-secrets.json`；损坏时返回错误而非降级为 {} |
| `src/main/runtime/AppPathService.ts` | 集中解析 `~/.rdc-agent` 及 `state/`、`logs/`、`secrets/`、项目级 `.rdc-agent/` 的所有路径 |
| `electron-builder.json` | Electron 构建配置与 Fuses，是唯一的“应用打包配置”入口 |
| `scripts/check-release-config.mjs` | CI 门禁脚本，强制校验 electron-builder Fuses、禁止硬编码签名密钥等 |
| `src/main/index.ts` | 进程启动入口，决定 userData 根路径并初始化 SettingsService |

## 3. 架构约定

### 3.1 用户设置 (`config.json`)

- 位置：`AppPathService.getUserDataRoot()` 返回的 `$HOME/.rdc-agent/config.json`（可通过 `RDC_AGENT_USER_DATA` 覆盖）。
- Schema 用 `zod` `strict()`，对 theme/language/agent model route/provider authMode/window layout 等全量约束；未知字段被视为不可恢复损坏。
- 默认值来自 `@shared/constants/appSettingsDefaults` 和组件常量（左侧栏、右侧面板尺寸等）。
- 写入策略：`SettingsStore.commit` 仅当序列化后发生变化才写盘，写入后调用 `deepFreeze` 冻结快照，并通过 listener 通知已变更 section。
- 外部变动检测：SettingsService 持有独立的 secrets / agent manifest / project trust 等 revision，`revalidateExternalInputs` 通过时间戳比对重新验证。

### 3.2 密钥 (`provider-secrets.json`)

- 独立目录 `state/secrets/` 下以文件 `provider-secrets.json` 存放，`mode` 设置为 `0o600`，再调用 `hardenSecretFile`。
- 读取时使用 `electron.safeStorage` 解密，仅把解密后的值按 ref 缓存在内存 map；被破坏的 secret 文件会抛出 `STORAGE_CORRUPT`，不会静默丢失凭据。
- 与 `SettingsFile.providers` 分离：后者只保留连接草稿与认证模式，真实 token/证书走 separate storage。

### 3.3 路径与服务发现

- 应用层路径统一由 `AppPathService.initializeRuntime()` 生成，并在构造时确保所有目录存在：agents/skills/mcp/hooks/policies/knowledge/memory、appState(root)/projects/sessions/traces/logs/capture-previews 等。
- 内置资源定位遵循候选顺序：包内 `resources/agent-runtime` → 源码 `process.cwd()/resources/agent-runtime` → `process.resourcesPath` → 回退到 app path。

### 3.4 构建与环境变量

- `electron-builder.json` 显式设置 Fuses，其中 `enableNodeOptionsEnvironmentVariable: false`、`enableNodeCliInspectArguments: false`、`onlyLoadAppFromAsar: true` 禁止打包产物通过 Node options/environment 注入行为。
- `scripts/check-release-config.mjs` 作为发布门控，断言：
  - `appId`、`files`、`win` target 必填，禁止 mac/linux target；
  - 必须包含 zip 与 nsis 两个 target；
  - `WIN_CSC_LINK` 等签名凭据不得明文提交（仅允许 `${env.xxx}` 引用）。
- 进程模式由以下 env 控制：`RDC_AGENT_HEADLESS=1`、`RDC_AGENT_USER_DATA`、`ELECTRON_RENDERER_URL`、`RDC_AGENT_RELEASE_CHANNEL`、`GITHUB_REF`。

## 4. 明确规则（来源即约束）

1. **`config.json` 不允许未知字段或错误类型**：`settingsFileSchema.ts` 中每个 zod object 都使用 `.strict()`，注释明确 “a wrong type makes the whole file unusable; nothing is converted or repaired.”
2. **secret 文件不可读/损坏不能静默降级为空对象**：`SecretStorageService.readSecretMap` 文档声明 “A damaged secret map is STORAGE_CORRECT on every read”，测试覆盖该分支。
3. **生产构建必须启用安全 Fuses**：`check-release-config.mjs` 逐一对 `electronFuses.runAsNode/enableCookieEncryption/enableNodeOptionsEnvironmentVariable/...` 做相等性断言。
4. **发布制品不得内嵌明文签名凭据**：`check-release-config.mjs` 的正则扫描 `BEGIN PRIVATE KEY`、`certificatePassword`、`cscKeyPassword`、`APPLE_APP_SPECIFIC_PASSWORD`、`sk-[a-zA-Z0-9]{10,}` 等模式。
5. **mac/linux 构建 target 被禁止**：构建器校验 `builder.mac || builder.linux` 抛错，`APPID` 限定为 Windows 平台。
6. **默认 settings 只有在用户真正修改后才落盘**：`SettingsService.initialize` 注释 “A missing file means defaults until the user changes something”，`SettingsStore.commit` 只在序列化差异非空时写文件。
7. **Provider 凭据不与用户设置混存**：`SecretStorageService` 与 `SettingsService` 分别维护独立 revision；`SettingsService` 只持有 provider connection drafts 与认证模式，实际 credential 通过 `ProviderConnectionSchema` / `ProviderRuntimeCredentialService` 解析后从 secret store 取。
8. **userData 目录可由 `RDC_AGENT_USER_DATA` 指定，浏览器 QA 可通过 `RDC_AGENT_USE_CANONICAL_USERDATA` 隔离**：`index.ts` 在第 231–239 行处理。

## 5. 不涉及的范围

- 不存在多环境 `.env` 文件加载（如 dev/staging/prod）。
- 不存在运行时动态切换的 Feature Flag 配置表（除 `RDC_AGENT_HEADLESS` 这类进程模式开关外）。
- Agent runtime 的 agents/prompts/skills/hook 等元数据作为静态资源通过 `AppPathService.getBuiltinAgentsPath` 等路径消费，不是运行时可编辑的 configuration。
- 渲染进程侧没有独立的配置加载逻辑，所有 UI 偏好 (appearance/layout) 最终仍映射回 `SettingsFile.appearance` 与 `SettingsFile.layout`。