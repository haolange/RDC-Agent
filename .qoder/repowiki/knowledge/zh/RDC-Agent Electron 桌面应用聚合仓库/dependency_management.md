## 1. 采用的系统

仓库统一使用 **pnpm**（`packageManager: "pnpm@11.7.0"`，要求 `node >= 22.13.0`）作为包管理与安装器，依赖声明集中在根目录 `package.json` 中，并配套提交完整的 `pnpm-lock.yaml` 锁文件以实现可复现构建。

没有为子应用或模块创建独立的 workspace 包：`pnpm-workspace.yaml` 仅定义 store 与全局 override，因此本仓库是“单 package”模式，workspace 协议在此未实际拆分多个 npm 包。

第三方代码不使用 vendor / copy-in 策略（除了一个被显式打补丁的子依赖），所有依赖通过 pnpm 在共享 store 解析、链接。

## 2. 关键文件

- `package.json` — 依赖清单、脚本入口、`overrides` 强制定位。
- `pnpm-lock.yaml` — 完整依赖树锁定文件（由工具生成，未展开阅读）。
- `pnpm-workspace.yaml` — pnpm store 路径、全局 overrides、build 许可、补丁映射及 release age 排除列表。
- `patches/style-mod@4.1.3.patch` — 使用 pnpm patch-package 风格补丁修改 style-mod CSP 判断逻辑。
- `.gitignore` 应忽略 `node_modules/`、`dist/` 等，确保锁文件驱动安装。

## 3. 架构与约定

### 依赖分类
- `dependencies`：主进程、渲染进程与 agent 运行时共同使用的运行时库，包括 AI SDK（`ai`、`@ai-sdk/provider`）、AWS/GitLab/SAP Provider、PDF 处理（`pdfjs-dist`）、校验（`ajv`、`zod`）、YAML 等。
- `devDependencies`：Electron/electron-builder/electron-vite、Vite、ESLint/Prettier、TypeScript、Vitest/Coverage、React 生态等构建与测试工具。运行时与开发依赖严格分离。

### 版本语义与锁定
- 运行期依赖大多使用**精确版本**（无 `^`/~ 前缀），如 `ajv@8.20.0`、`electron@^42.11.18`（构建时除外），配合 `pnpm-lock.yaml` 保证 CI 与本地行为一致。
- `engines.node >= 22.13.0` + `packageManager pnpm@11.7.0` 在 `package.json` 中强制安装环境（Corepack 可识别）。

### 冲突解决三件套
1. `package.json.overrides`：把 `fast-uri` 硬到 `3.1.2`、`postcss` 硬到 `8.5.15`，覆盖整个依赖树的任意传递引用。
2. `pnpm-workspace.yaml.overrides`：同位置定义的全局 override，追加 `yauzl@3.3.1`（修复 electron@42 install.js → extract-zip → yauzl 在 Node ≥24.16 挂死问题）、将 `style-mod` 固定到带补丁的版本 `4.1.3`、并通过 `gitlab-ai-provider>zod` 把其子依赖升级到 `zod@^4.6.7`；同时 pin `katex`、`cross-spawn`、`ws`、`tar` 以修复 pnpm audit 报出的高危传递漏洞。
3. `pnpm-workspace.yaml.patches.style-mod@4.1.3`：对样式注入分支做修正（去掉对 `root.head` 的空检查以适配桌面端 CSP），用于满足 Electron 内容安全策略。

### build 白名单
`allowBuilds` 显式允许 `@swc/core`、`electron-winstaller`、`esbuild` 执行原生构建；其他可能触发编译的依赖默认被拒绝，形成“需审批才装 C++ 插件”的安全基线。

### Release Age 保护
`minimumReleaseAgeExclude` 列出的包（`@ai-sdk/gateway@3.0.150`、`@ai-sdk/provider-utils@4.0.39`、`ai@6.0.226`、`tar@8.1.5`）可以绕过最小发布年龄限制提前上线，其余包默认受 age gate 约束——这是一个仓库内的主动更新节奏约定。

## 4. 约定与约束（观察到的规则）

- **依赖集中声明于根 `package.json`**，未发现子 package 的独立依赖表（该仓库非多包 workspace）。
- **pnpm 是唯一安装器**；`scripts/launch-rdc-agent.mjs`、`check-bundle-deps.mjs` 等脚本以 pnpm 安装后的布局运行，CI 也必须使用 `pnpm`。
- **变更传播由 pnpm-lock.yaml 控制**；添加/升级依赖需要重新生成并提交锁文件（仓库已跟踪它）。
- **不直接修改 node_modules**：所有上游三方代码变更都走 `pnpm-workspace.yaml.patchedDependencies` + `patches/*` 目录的 patch-package 风格机制，避免 `yarn/node_modules hack` 式手动 patch。
- **禁止新依赖裸接入 build script**：新增会触发原生编译的包需显式写入 `allowBuilds`，否则 pnpm 安装阶段会报错拒绝（这是 pnpm 的实际 enforcing 行为，见 `allowBuilds` 数组）。
- **Node 版本锁定**：`engines.node` 要求 `>=22.13.0`，而 `pnpm.lock` 与 CI 管线基于该版本验证过（参见 workspace comment 中对 Node ≥24.16 的已知兼容问题及 fix）。
- **私有注册表/鉴权**：仓库中未发现 `.npmrc`、`.pnpmrc`、`registryUrl`、`npmAuthToken` 等配置片段；依赖全部从公共 registry 拉取，不含 private registry 或 vendored 业务包。
- **store 位置隔离**：`pnpm-workspace.yaml.storeDir: ~/.cache/rdc-agent/pnpm-store` 与 `preferOffline: true` 使依赖缓存与离线安装行为限定在本用户目录。