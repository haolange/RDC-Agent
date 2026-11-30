# 发布、签名与 SBOM

<cite>
**本文引用的文件**
- [package.json](file://package.json)
- [electron-builder.json](file://electron-builder.json)
- [.github/workflows/ci.yml](file://.github/workflows/ci.yml)
- [scripts/release/generate-checksums.mjs](file://scripts/release/generate-checksums.mjs)
- [scripts/release/generate-sbom.mjs](file://scripts/release/generate-sbom.mjs)
- [scripts/release/verify-package.mjs](file://scripts/release/verify-package.mjs)
- [scripts/check-release-config.mjs](file://scripts/check-release-config.mjs)
</cite>

## 目录

1. [引言](#引言)
2. [目标发布面与产物名称](#目标发布面与产物名称)
3. [打包配置总览](#打包配置总览)
4. [发布脚本职责](#发布脚本职责)
5. [签名门控与预发行渠道](#签名门控与预发行渠道)
6. [本地预发步骤](#本地预发步骤)
7. [已知限制](#已知限制)
8. [常见问题排查](#常见问题排查)
9. [结论](#结论)

## 引言

RDC-Agent 的正式发布面由构建系统与发布脚本共同约定，而不是通过通用开发命令直接发布。核心目标是：

- 产出 Windows 平台安装包与可解压 zip 包；
- 通过 electron-builder.json 控制 asar 完整性校验、Cookie 加密、hook 解包、Windows 代码签名行为；
- 通过 `scripts/release` 下的脚本生成 SHA-256 校验摘要和软件物料清单；
- 使用 `check-release-config.mjs` 在打包前拒绝危险或不完整的配置；
- 将“正常 release”与“prerelease channel”的签名要求、工件名称和行为明确分开。

本文件面向需要执行或维护该发布流程的发布者，不假设读者熟悉所有 Electron 内部实现细节。

## 目标发布面与产物名称

当前工程的官方 Windows 发布产物有两类：

| 类型 | electron-builder target | 工件名称规则 | 说明 |
|---|---:|---|---|
| NSIS 安装程序 | `nsis`，仅 `x64` | `RDC-Agent-${version}-${arch}-setup.${ext}` | 用户安装的桌面应用包；默认允许更改安装目录 |
| ZIP 压缩包 | `zip`，仅 `x64` | `RDC-Agent-${version}-${arch}.${ext}` | 开发者或集成方使用的解压后运行时树 |

这些目标由 `win.target` 声明，且 artifactName 模板区分了普通 zip 与带 `-setup` 后缀的安装器。

`check-release-config.mjs` 会强制 Windows 发布同时包含 `nsis` 与 `zip` 两个目标，并禁止只有安装器带有 `-setup` 名称。也就是说，发布者不能只保留安装器，也不能把 `-setup` 错误放到 zip 产物上。

**本节来源**
- [electron-builder.json:30-48](file://electron-builder.json#L30-L48)
- [electron-builder.json:50-62](file://electron-builder.json#L50-L62)
- [scripts/check-release-config.mjs:86-97](file://scripts/check-release-config.mjs#L86-L97)

## 打包配置总览

electron-builder.json 是 RDC-Agent 发布的核心配置入口，主要职责如下：

### 基本信息与资源范围

| 字段 | 作用 |
|---|---|
| `appId` | Electron Builder 应用标识 |
| `productName` | 文件名、NSIS 标题和输出产品名中的产品名称 |
| `directories.output` | 打包产物目录为 `release` |
| `directories.buildResources` | 构建期图标和资源目录为 `resources` |
| `files` | 白名单模式，主要打包 `out/**/*` |
| `extraResources` | 额外资源复制到运行时目录，如 hook mjs 和品牌图标 |

这说明生产构建结果应位于 `out/`，并通过 `pnpm run build` 由 `electron-vite build` 生成。若开发者跳过构建直接运行打包命令，可能导致 asar 内容不完整。

### ASAR、Fuses 与安全开关

electronFuses 启用了以下关键安全开关：

| Fuses 项 | 值 | 含义 |
|---:|---|---|
| `runAsNode` | `true` | 内置 hooks 通过环境变量以 Node 子进程方式执行 |
| `enableCookieEncryption` | `true` | 启用 Cookie 存储加密 |
| `enableNodeOptionsEnvironmentVariable` | `false` | 禁止通过环境变量注入 Node 选项 |
| `enableNodeCliInspectArguments` | `false` | 禁止通过 CLI inspect 参数调试生产应用 |
| `enableEmbeddedAsarIntegrityValidation` | `true` | 启用 asar 嵌入完整性校验 |
| `onlyLoadAppFromAsar` | `true` | 只从 asar 加载应用代码 |

`check-release-config.mjs` 会逐项验证这些 fuse 必须严格匹配预期值，任何偏差都会让发布流程失败。这防止了为临时调试而放宽 asar 完整性或环境注入能力。

### Hook 解包策略

工程对 `resources/agent-runtime/hooks/**/*.mjs` 采用双重处理：

1. 使用 `asarUnpack` 将这些 hook 从 asar 中排除；
2. 同时通过 `extraResources` 将 hook 目录复制到运行时 `agent-runtime/hooks`。

`verify-package.mjs` 会检查每个受管理的 resource 是否在 asar 中与源码一致，并额外验证作为可执行 hook 输出的 `.mjs` 是否与源文件一致。因此，如果 hooks 没有正确解包，校验脚本会失败。

```mermaid
flowchart TD
    Start["开始解析 electron-builder.json"] --> FilesCheck["验证 files 白名单"]
    FilesCheck --> FusesCheck["验证 electronFuses 安全开关"]
    FusesCheck --> PlatformCheck["确认只支持 Windows"]
    PlatformCheck --> TargetsCheck["确认包含 nsis 与 zip 目标"]
    TargetsCheck --> SetupNameCheck["验证 -setup 只能出现在 NSIS 产物"]
    SetupNameCheck --> SecretsCheck["扫描是否提交明文证书密码等机密"]
    SecretsCheck --> SignGate["判断是否需要 Windows 签名"]
    SignGate --> End["通过或退出码非零"]
```

**图表来源**
- [scripts/check-release-config.mjs:45-125](file://scripts/check-release-config.mjs#L45-L125)
- [electron-builder.json:5-28](file://electron-builder.json#L5-L28)

**本节来源**
- [electron-builder.json:5-28](file://electron-builder.json#L5-L28)
- [electron-builder.json:29-56](file://electron-builder.json#L29-L56)
- [scripts/check-release-config.mjs:58-97](file://scripts/check-release-config.mjs#L58-L97)

## 发布脚本职责

### generate-checksums.mjs

该脚本遍历 `release/` 目录，为公开打包工件生成 GNU coreutils 风格的 `SHA256SUMS.txt`。其要点包括：

- 如果 `release/` 不存在，则以成功状态退出，不做任何断言；
- 已存在 exe、zip、dmg、AppImage、deb、rpm、msi、pkg 等分发文件时，会跳过以 `-unpacked` 或平台目录命名的本地展开树；
- 如果是 `--dir` 打包产物，则只计算主可执行文件的摘要，而不记录整个未打包目录；
- 忽略 `SHA256SUMS.txt`、`.sha256`、`sbom.cdx.json` 和 `builder-debug.yml`；
- 至少有一个有效工件时才写入校验文件，否则返回失败状态码。

需要注意：**“release 目录中没有公共工件”不等于“打包失败”**。例如仅生成了本地 `win-unpacked` 树时，该脚本可能报告没有要哈希的文件。此时应按本地预发步骤先生成实际安装包或 zip。

```mermaid
flowchart TD
    Enter["进入 generate-checksums.mjs"] --> HasRelease{"release/ 是否存在？"}
    HasRelease -->|否| ExitOk["打印无分发目录并成功退出"]
    HasRelease -->|是| List["列出 release 中文件与目录"]
    List --> SkipDirs{"是否为本地 unpacked 目录？"}
    SkipDirs -->|是且有公共工件| Skip["跳过 unpacked 目录"]
    SkipDirs -->|是且无公共工件| HashExec["计算主可执行文件摘要"]
    SkipDirs -->|否| Walk["递归列出工件文件"]
    Walk --> Filter["过滤出受支持的扩展名"]
    Filter --> Write["写入 SHA256SUMS.txt"]
    ExitOk --> End["结束"]
    HashExec --> Write
    Write --> Count{"是否有条目？"}
    Count -->|否| ExitFail["输出错误并失败退出"]
    Count -->|是| Success["输出统计行数并成功退出"]
```

**图表来源**
- [scripts/release/generate-checksums.mjs:1-86](file://scripts/release/generate-checksums.mjs#L1-L86)

**本节来源**
- [scripts/release/generate-checksums.mjs:1-86](file://scripts/release/generate-checksums.mjs#L1-L86)

### generate-sbom.mjs

该脚本基于 `pnpm-lock.yaml` 中完整依赖图生成 CycloneDX 1.5 SBOM，输出 `release/sbom.cdx.json` 及同名 `.sha256` 文件。关键行为：

- 缺少 `pnpm-lock.yaml` 直接失败；
- 解析 lockfile 的 `packages:` 段，去重提取组件；
- 每个组件生成 purl 与 bom-ref，并按名称、版本排序；
- 元数据中包含时间、应用组件信息、工具名称，以及 `rdc:gitSha`、`rdc:lockfile`、`rdc:lockfileSha256`、`rdc:platform=win32` 等属性；
- 如果解析到的组件数量少于 50，认为依赖图不完整，直接报错；
- git SHA 优先取本地 `git rev-parse HEAD`，失败时回退到 CI 提供的 `GITHUB_SHA`，再失败为 `unknown`。

这个 SBOM 并不是通过 IDE 或语言运行时真实解析应用最终依赖树的产物，而是锁定文件中的 npm 包快照。因此它适合用作供应链审计输入，但不能代替全部真实依赖图谱分析。

**本节来源**
- [scripts/release/generate-sbom.mjs:1-117](file://scripts/release/generate-sbom.mjs#L1-L117)

### verify-package.mjs

该脚本用于在不启动或修改应用的前提下验证打包产物。它接受一个可选参数，默认指向 `release/win-unpacked`，然后做以下检查：

1. 通过 `@electron/asar` 读取 `resources/app.asar`；
2. 校验包内 `package.json` 的版本与仓库 `package.json` 一致；
3. 校验主入口必须是 `out/main/index.js`；
4. 校验桌面可执行文件 `RdcAgent.exe` 存在于 unpacked 目录；
5. 校验 asar 中存在 `out/main/index.js`、`out/preload/index.js`、`out/renderer/index.html`；
6. 禁止出现 `src/`、`scripts/`、`.git/`、`.check-tmp/`、`coverage/` 等开发痕迹；
7. 禁止混入 `pnpm-lock.yaml`、`pnpm-workspace.yaml` 等配置；
8. 禁止打包包管理器自身目录；
9. 逐文件比较 `resources/agent-runtime` 下每个资源与 asar 内对应内容的 SHA-256；
10. 特别验证 `resources/agent-runtime/hooks` 下的 `.mjs` hook 既在 asar 外可执行，又与源文件一致；
11. 验证品牌图片仅有一份 renderer asset，并与源码资源一致。

```mermaid
sequenceDiagram
    participant Caller as "发布者"
    participant Verify as "verify-package.mjs"
    participant Asar as "@electron/asar"
    participant FS as "文件系统"
    participant App as "打包后的 win-unpacked"

    Caller->>Verify: 指定 unpacked 路径
    Verify->>Asar: 列举 asar 包内容
    Verify->>FS: 读取 package.json
    Verify->>Asar: 读取 app.asar 中的 package.json
    Asar-->>Verify: 包内元数据
    Verify->>FS: 检查 RdcAgent.exe、brand 图标
    FS-->>Verify: 文件或差异
    Verify->>Asar: 遍历 resources 内容
    Asar-->>Verify: 包内二进制
    Verify->>FS: 比较源码与包内容
    FS-->>Verify: 一致或失败
    Verify-->>Caller: PASS 或抛出断言异常
```

**图表来源**
- [scripts/release/verify-package.mjs:1-75](file://scripts/release/verify-package.mjs#L1-L75)

**本节来源**
- [scripts/release/verify-package.mjs:1-75](file://scripts/release/verify-package.mjs#L1-L75)

## 签名门控与预发行渠道

`check-release-config.mjs` 根据以下环境变量决定是否需要 Windows 代码签名：

| 环境条件 | 是否要求签名 | 工件可用性 |
|---|---:|---|
| `RDC_AGENT_RELEASE_CHANNEL=release` | 必需 | 应发布为正式 release |
| 触发分支 tag 不为显式 unsigned prerelease | 必需 | 应发布为正式 release 或受管 tag |
| `RDC_AGENT_RELEASE_CHANNEL=prerelease` 且版本符合预发行格式 | 不要求签名 | 可作为已披露的 GitHub pre-release 产物 |
| 其他本地或 CI pack 调用 | 不要求签名 | 通常用于本地测试或常规流水线 |

其中 “unsigned prerelease” 的判定条件是：

- 环境变量为 `prerelease`；
- `package/version` 符合预发行版本语义；
- 如果设置了 GitHub tag，tag 必须精确匹配当前版本号。

当需要签名时，`check-release-config.mjs` 会检查以下环境变量（二者任选）：

- `WIN_CSC_LINK` / `CSC_LINK`
- `WIN_CSC_KEY_PASSWORD` / `CSC_KEY_PASSWORD`

这是典型的“gate 检查”，而不是真正的证书提供者。真正签名由 electron-builder 完成，但发布者必须先提供凭据，否则 gate 先失败。

```mermaid
flowchart TD
    Start["check-release-config.mjs 开始"] --> ReadEnv["读取 RDC_AGENT_RELEASE_CHANNEL 与 GITHUB_REF"]
    ReadEnv --> Precheck{"是否为有效的 unsigned prerelease？"}
    Precheck -->|是| NoSign["不强制签名<br/>只能作为已披露的 pre-release"]
    Precheck -->|否| RequireSign{"channel 是 release 或受管 tag？"}
    RequireSign -->|是| CheckSecrets["检查 WIN_CSC_LINK 与密码"]
    CheckSecrets --> Valid{"凭据存在？"}
    Valid -->|是| AllowPublish["允许签名并发布"]
    Valid -->|否| FailSecrets["失败：缺少证书链接或密码"]
    RequireSign -->|否| LocalPack["允许本地或普通 pack 不签名"]
```

**图表来源**
- [scripts/check-release-config.mjs:120-177](file://scripts/check-release-config.mjs#L120-L177)

CI 顶层也定义了 `RDC_AGENT_RELEASE_CHANNEL`，仅当标签形如 `refs/tags/v*...rc*` 时设为 `prerelease`，其余情况为空。这意味着 CI 不会自动把所有 rc 标签当作发布渠道；发布发布者仍需明确设置环境变量来控制 gate。

**本节来源**
- [scripts/check-release-config.mjs:120-177](file://scripts/check-release-config.mjs#L120-L177)
- [.github/workflows/ci.yml:3-4](file://.github/workflows/ci.yml#L3-L4)

## 本地预发步骤

建议在发布前按以下步骤执行，以避免常见遗漏。

| 步骤 | 命令或操作 | 目的 |
|---|---|---|
| 1. 确认版本 | 查看 `package.json.version`，并更新 `release-notes` 或其他发布相关文档 | 确保版本与发布说明一致 |
| 2. 清理旧产物 | 删除或清空 `dist/`、`out/`、`release/` | 避免历史产物影响后续校验 |
| 3. 安装依赖 | `pnpm install --frozen-lockfile` | 使用锁定的依赖树生成稳定 SBOM |
| 4. 构建应用 | `pnpm run build` | 生成 Electron 编译产物到 `out/` |
| 5. 运行发布配置检查 | `pnpm run check:release-config` | 验证 electron-builder.json 与 gate 配置 |
| 6. 生成安装包与 zip | `pnpm run dist` | 调用 electron-builder 打包 NSIS 与 zip |
| 7. 校验本地 unpacked 产物 | `pnpm run check:release-package` | 验证 asar、入口、资源、hook 一致性 |
| 8. 生成校验摘要 | `pnpm run release:checksums` | 为发布工件生成 `release/SHA256SUMS.txt` |
| 9. 生成 SBOM | `pnpm run release:sbom` | 生成 `release/sbom.cdx.json` 及其 sha256 |
| 10. 上传工件 | 上传安装器、zip、SHA256SUMS、SBOM 及 .sha256 | 供下游核验完整性 |
| 11. 校验下载工件 | 重新计算下载文件的 SHA-256 并比对 | 确认传输未被篡改 |

对于需要签名发布的本地场景，还应设置 `WIN_CSC_LINK` 与 `WIN_CSC_KEY_PASSWORD`，并将 `RDC_AGENT_RELEASE_CHANNEL=release`，这样 `check-release-config.mjs` 才会认为这是一个需要签名的发布。

对于仅做本地测试的预发，不要设置 release 通道，也不要提交证书密码；此时 `check-release-config.mjs` 会认为可以保持未签名包。

**本节来源**
- [package.json:27-45](file://package.json#L27-L45)
- [package.json:84-97](file://package.json#L84-L97)
- [scripts/release/generate-checksums.mjs:1-86](file://scripts/release/generate-checksums.mjs#L1-L86)
- [scripts/release/generate-sbom.mjs:1-117](file://scripts/release/generate-sbom.mjs#L1-L117)
- [scripts/release/verify-package.mjs:1-75](file://scripts/release/verify-package.mjs#L1-L75)
- [scripts/check-release-config.mjs:120-177](file://scripts/check-release-config.mjs#L120-L177)

## 已知限制

### CI 环境缺失签名证书

CI 当前没有在标准 job 中自动配置 Windows 签名证书。这属于设计上的约束：

- 生产发布需要签发者提供 `WIN_CSC_LINK` 和相应密码；
- 普通 CI 推送、PR 或本地 `pnpm run pack` 可以不签名；
- 只有在正式发布通道或受管 tag 条件下才强制要求签名；
- 未经批准的凭据不得提交到仓库。

如果发布者误以为 CI 会始终完成 Windows 签名，需要调整期望值或为发布 workflow 注入签名环境变量。

### 非目标平台被拒绝

`check-release-config.mjs` 显式禁止 `mac/linux` target，因为 RDC-Agent 当前发布面是 Windows-only。如果 electron-builder.json 中残留 macOS 或 Linux 配置，发布 gate 会立即失败。这不是提示性错误，而是阻断性错误。

### SBOM 依赖树不完整

SBOM 并非来自真实的依赖解析引擎，而是解析 `pnpm-lock.yaml` 中的 transitive packages 段。它的优点是确定性强，缺点是：

- 如果 lockfile 不包含完整的 dependency graph，组件数量可能低于 50，脚本会报错；
- 生成的 SBOM 不代表 IDE、Electron 宿主模块或 native 绑定等的动态依赖全貌；
- `rdc:platform` 固定为 `win32`，不一定反映所有平台产物；
- 它是供应链审计资产，不是替代品级的漏洞映射。

### checksum 与实际包不一致

`SHA256SUMS.txt` 只对脚本识别到的工件生效。常见不一致原因包括：

1. 上传工件时遗漏了 `SHA256SUMS.txt` 或其 sha256 附件；
2. 手动编辑了 `release/` 后忘记重新运行 `release:checksums`；
3. CI 或本地只在 `--dir` 模式下构建了本地 unpacked 树，但未生成安装包或 zip；
4. 上传过程中网络分片导致部分 zip/exe 损坏；
5. 发布者混淆了打包前与打包后的目录。

### 版本与产物不匹配

`verify-package.mjs` 会断言 asar 内的 `package.json.version` 等于仓库 `package.json.version`，同时也断言 main 入口为 `out/main/index.js`。若跳过构建、使用过时的 `out/`、或者变更了入口文件后没有更新打包配置，会立即失败。

### 配置文件或机密泄露风险

`check-release-config.mjs` 会扫描 `electron-builder.json` 文本，禁止提交明文密钥、证书密码、Apple 专用密码、sk- 开头密钥或证书块。此外还拒绝硬编码的 `certificatePassword`、`cscKeyPassword`、`publisherName`，除非它们引用环境变量。发布者不应把这些敏感字段直接写进配置文件。

**本节来源**
- [scripts/check-release-config.mjs:28-56](file://scripts/check-release-config.mjs#L28-L56)
- [scripts/check-release-config.mjs:86-119](file://scripts/check-release-config.mjs#L86-L119)
- [scripts/release/generate-sbom.mjs:22-95](file://scripts/release/generate-sbom.mjs#L22-L95)
- [scripts/release/generate-checksums.mjs:12-86](file://scripts/release/generate-checksums.mjs#L12-L86)
- [scripts/release/verify-package.mjs:19-75](file://scripts/release/verify-package.mjs#L19-L75)

## 常见问题排查

### 问题：release 配置检查失败

**排查建议：**

1. 确认 `electron-builder.json` 存在且是合法 JSON；
2. 确认 `appId` 是非空字符串；
3. 确认 `files` 数组非空且包含 `out/**/*`；
4. 确认存在 `win` 平台配置；
5. 确认没有 `mac` 或 `linux` 配置；
6. 检查 electronFuses 六项是否完全匹配预期值；
7. 检查 Windows target 是否同时包含 `nsis` 与 `zip`；
8. 检查 `artifactName` 和 `nsis.artifactName` 是否符合命名规则。

参考：[check-release-config.mjs:38-97](file://scripts/check-release-config.mjs#L38-L97)。

### 问题：checksum 步骤失败，说找不到工件

**排查建议：**

1. 确认已运行 `pnpm run build`；
2. 确认已运行 `pnpm run dist`，而不仅仅是 `pnpm run pack`；
3. 检查 `release/` 中是否存在 exe、zip、dmg、AppImage、deb、rpm、msi、pkg 之一；
4. 如果使用 `--dir`，确认是否真的需要 public checksum；本地 unpacked 不被算作公开工件；
5. 检查是否手动删除或重命名了产物；
6. 再次运行 `node scripts/release/generate-checksums.mjs` 观察原始行输出。

参考：[generate-checksums.mjs:12-86](file://scripts/release/generate-checksums.mjs#L12-L86)。

### 问题：SBOM 组件太少

**排查建议：**

1. 使用 `pnpm install --frozen-lockfile` 还原锁文件；
2. 不要提交人为精简的 lockfile；
3. 检查 `pnpm-lock.yaml` 是否包含 `packages:` 段；
4. 注意该脚本目前要求至少 50 个组件，否则直接失败；
5. 不要把 SBOM 当成绝对真实依赖图，尤其不要忽略 Electron、native 模块与业务 runtime 的差异。

参考：[generate-sbom.mjs:10-95](file://scripts/release/generate-sbom.mjs#L10-L95)。

### 问题：发布时缺少签名凭据

**排查建议：**

1. 确认当前是否需要签名：release 通道或受管 tag 通常需要签名；
2. 设置 `WIN_CSC_LINK` 或 `CSC_LINK`；
3. 设置 `WIN_CSC_KEY_PASSWORD` 或 `CSC_KEY_PASSWORD`；
4. 不要让这些变量成为硬编码常量；
5. 如果是 local pack，请不要设置 release 通道；
6. 如果是 prerelease，确认 version 符合预发行语义，必要时配合匹配的 tag。

参考：[check-release-config.mjs:120-171](file://scripts/check-release-config.mjs#L120-L171)。

### 问题：版本号或入口不一致

**排查建议：**

1. 同步 `package.json.version` 与 release notes；
2. 重新运行构建，使 `out/` 与源码保持一致；
3. 不要混合不同构建产物的 `out/`；
4. 检查 asar 中的 `package.json.main` 是否仍为 `out/main/index.js`；
5. 使用 `pnpm run check:release-package` 定位具体断言。

参考：[verify-package.mjs:19-41](file://scripts/release/verify-package.mjs#L19-L41)。

### 问题：制品中混入开发 artifacts

**排查建议：**

1. 检查 asar 中是否出现 `src/`、`scripts/`、`.git/`、`.check-tmp/`、`coverage/`；
2. 检查是否误包 `pnpm-lock.yaml` 或 `pnpm-workspace.yaml`；
3. 检查是否误包 node_modules 中包管理器本身；
4. 重新执行 clean、build、dist 流程；
5. 关注 `check:gates` 中的仓库卫生与 bundle deps 检查。

参考：[verify-package.mjs:42-60](file://scripts/release/verify-package.mjs#L42-L60)。

### 问题：资源文件与源码不一致

**排查建议：**

1. 对比 `resources/agent-runtime` 下的资源与 asar；
2. 重点检查 `resources/agent-runtime/hooks/*.mjs`，这些 hook 需同时存在于 asar 外层并可执行；
3. 检查品牌图标是否唯一且一致；
4. 不要手工修改 `release/win-unpacked` 后继续校验；
5. 如有外部 hook 构建步骤，确认它在 dist 之前完成并产出稳定二进制。

参考：[verify-package.mjs:61-75](file://scripts/release/verify-package.mjs#L61-L75)。

**本节来源**
- [scripts/check-release-config.mjs:38-171](file://scripts/check-release-config.mjs#L38-L171)
- [scripts/release/generate-checksums.mjs:12-86](file://scripts/release/generate-checksums.mjs#L12-L86)
- [scripts/release/generate-sbom.mjs:10-95](file://scripts/release/generate-sbom.mjs#L10-L95)
- [scripts/release/verify-package.mjs:19-75](file://scripts/release/verify-package.mjs#L19-L75)

## 结论

RDC-Agent 的发布流程围绕三个核心点展开：

1. **明确的发布面**：仅 Windows，仅 `nsis` 与 `zip`，均为 `x64`。
2. **严格的安全基线**：asar 完整性校验、Cookie 加密、禁止 Node 选项与环境变量注入、只从 asar 加载应用。
3. **可复现的发布工件**：通过 generate-checksums、generate-sbom 与 verify-package，形成“构建 → 校验摘要 → 物料清单 → 产物完整性验证”的检查链。

发布者在本地预发时，应优先关注版本号、clean dist、完整构建、签名通道选择与三步发布脚本。签名环节应与 release 通道绑定；预发行通道仅在满足预发行版本规则时可以绕过签名，但不降低资源一致性与 SBOM 生成要求。已知限制主要来自 CI 缺证书、SBOM 是基于锁文件快照、checksum 与工件集合容易错配，因此每次发布都应以上传后再校验的方式闭环。