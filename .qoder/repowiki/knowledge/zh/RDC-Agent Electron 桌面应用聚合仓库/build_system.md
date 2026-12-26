## 1. 采用的工具与架构

仓库是一个基于 **pnpm workspace** 的 Electron 桌面应用（`electron: ^42`, `node: >=22.13.0`, `packageManager: pnpm@11.7.0`），构建链路为：

| 阶段 | 工具 | 职责 |
|---|---|---|
| 依赖安装 | pnpm (锁定 11.7.0) | `pnpm install --frozen-lockfile`，通过 `overrides` 收敛 `fast-uri`、`postcss` 版本 |
| 主/预加载进程编译 | electron-vite v5 | 统一打包 main / preload / renderer 三个产物，分别输出到 `out/main/index.js`、`out/preload/index.js`、`out/renderer` |
| 渲染进程构建 | Vite v7 + `@vitejs/plugin-react` | 单独 `vite.renderer.config.ts`，根目录为 `src/renderer` |
| 单元测试/覆盖率 | Vitest v4 + `@vitest/coverage-v8` | 双 project (`node`/`renderer`)，V8 提供者 |
| 打包分发包 | electron-builder v26 | 产出 NSIS installer 与 zip，资源打入 ASAR（`hooks/**/*.mjs` 例外） |
| CI 编排 | GitHub Actions (`.github/workflows/ci.yml`) | Ubuntu/macOS/Windows 三平台矩阵，触发条件见下节 |

项目根入口由 scripts 驱动：`dev` 走 `scripts/launch-rdc-agent.mjs`（mode=`desktop-dev`），`start` 走同一 launcher 的 mode=`desktop`。渲染端独立 dev server 端口 `5173`，HMR 通过 `/platform/devStyles.ts` 桥接 CSP 限制。

## 2. 关键文件

- `package.json` — 全部 npm script、依赖、`main` 入口 (`out/main/index.js`)、当前版本 `0.6.0-rc.13`
- `electron.vite.config.ts` — 聚合 main/preload/renderer 三入口，注册 `externalizeDepsPlugin()` 和自定义 `providerCatalogVitePlugin`，定义 `@main`/`@shared` 别名
- `vite.renderer.config.ts` — 渲染侧 React/Vite 配置，注入 CSP HMR style replacement plugin
- `electron-builder.json` — 分发配置（ASAR、extraResources、NSIS、Win 签名、Fuse）
- `vitest.config.ts` — 测试工程、覆盖排除列表、全局 setup
- `.github/workflows/ci.yml` — 完整 CI 流水线
- `scripts/launch-rdc-agent.mjs` — 运行时模式选择入口
- `scripts/start-rdc-agent.sh` / `scripts/start-rdc-agent.cmd` / `scripts/run-rdc-launcher.*` — 平台安装辅助脚本
- `scripts/release/` — SBOM、checksum、包校验等发布后处理脚本
- `resources/agent-runtime/`、`resources/knowledge/seed/` — 打包进应用的静态资源

## 3. 构建流程与约定

### 3.1 源代码 → 产物

- electron-vite 同时编译三个 entry points：
  - `src/main/index.ts`（主进程）+ worker 两个 chunk：`grepRegexWorker.ts`、`turnPreparationWorker.ts`
  - `src/preload/index.ts`（preload）
  - `src/renderer/index.html`（渲染）
- 所有产物落盘在 `out/<target>/`，然后交给 electron-builder 打包。
- `files` 字段明确只打包 `out/**/*`、`resources/agent-runtime/**/*`、`resources/knowledge/**/*`；未列出的内容不会进入安装包。
- `asarUnpack` 对 `resources/agent-runtime/hooks/**/*.mjs` 进行解包，以便运行时动态执行。
- `extraResources` 将 hooks、品牌 logo 作为非 asar 资源复制到安装包相对路径（`agent-runtime/hooks`、`brand/rdc-agent-logo.png`）。

### 3.2 命名约定

- Electron app id: `com.rdc-agent.app`
- 可执行名 (win): `RdcAgent`
- artifact 模板: `${productName}-${version}-${arch}.${ext}`（NSIS: `${productName}-${version}-${arch}-setup.${ext}`）
- 输出目录固定为 `release/` (`directories.output`)，构建资源目录为 `resources/`。

### 3.3 Windows 平台特殊约束

- `electronFuses`: `runAsNode: true`、`enableCookieEncryption: true`、`onlyLoadAppFromAsar: true`、`enableEmbeddedAsarIntegrityValidation: true`，其余 Node 暴露开关默认关闭。
- Win target 仅 x64，使用 NSIS 与 zip 双格式，`signAndEditExecutable: true`（需要证书环境）。CI 中 `CSC_IDENTITY_AUTO_DISCOVERY=false` 强制在缺少签名的 job 上显式失败，防止带缺陷产物流出。

### 3.4 版本策略

- 版本号保存在 `package.json` 根 `version` 字段中；CI 通过 tag 匹配 `refs/tags/v*` 决定是否进入 release channel（`env.RDC_AGENT_RELEASE_CHANNEL`：`*-rc` 标签映射为 `prerelease`，正式 tag 映射为 `release`）。
- CI 中 `base` 比较基的优先级：workflow_dispatch 的 `base` 输入 > PR base.sha > push 的 `before` > merge-base 到 default branch；视觉回归仅在 `src/renderer src/shared src/preload scripts/visual-diff` 有差异时执行。

## 4. CI 流水线（GitHub Actions, `.github/workflows/ci.yml`）

触达事件：push 至 `main` 与任意 `v*` tag、任何 pull_request、手动 `workflow_dispatch`（可选 `base` 输入）。

| Job | Runner | 核心任务 |
|---|---|---|
| `build` | ubuntu-latest (30min) | install → audit → typecheck → lint → test:coverage → check:coverage-ratchet → renderer test:coverage:renderer → gates → eval-investigation → request-cache-profile → git-diff → build → bundle-deps entry-chunk 预算 |
| `macos-shell` | macos-latest | 安装 + typecheck + 单文件并发安全的 Electron runtime 测试（`--no-file-parallelism` 避免 Electron framework 争用） |
| `windows-unit` | windows-latest | 先用 `scripts/start-rdc-agent.cmd --prepare-only` 恢复 Electron 运行时，再运行 `pnpm test --project node`（TEMP/TMP 指向 short-path 规避 8.3 路径问题） |
| `linux-smoke` | ubuntu-latest + xvfb | 禁用 user namespace 限制（`kernel.apparmor_restrict_unprivileged_userns=0`），启动浏览器 QA smoke |
| `visual-diff` | ubuntu-latest | 仅在渲染/共享/预设改动时触发，用 head 的 Electron 同时渲染 base 与 head 的 out/，对比视觉差异（需 `Visual-Diff-Allow:` trailer 豁免） |
| `launcher-fresh-checkout` | ubuntu/windows matrix | 验证 `--prepare-only` 幂等性与 pnpm store 位于 `$HOME/.cache/rdc-agent/pnpm-store` |
| `browser-smoke` | windows-latest | 遍历 `RDC_AGENT_BROWSER_QA_FULL_ACCESS` 两种模式跑浏览器 QA |
| `desktop-smoke` | windows-latest | `pack` → `smoke:desktop` → `check:release-config` → `check:release-package` → `release:sbom` → `release:checksums` |
| `release` | windows-latest | 无 `-rc` 的正式 tag 触发，要求签名密钥（`CSC_*` 缺失即失败） |
| `prerelease` | windows-latest | `v*-rc*` 触发，`electron-builder --win --publish never` 产生 unsigned 产物并通过 `gh release create` 上传 installer、zip、SHA256SUMS、sbom.cdx.json |

每个 job 均 pin action revision（如 `actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0`），Node 统一为 22.13.0，pnpm 为 11.7.0。`concurrency.cancel-in-progress` 只对 PR 启用，保证 main/tag 全量完成。

## 5. 测试/质量门禁体系

- 测试命令集中在 `package.json` 的 `check:*`、`smoke:*`、`start:*` script；`check:gates` 串联数十个独立的检查脚本。
- 大量“检查”实为 Node 脚本（`scripts/check-*.mjs`），而非 eslint 规则，负责语义级门禁（architecture、import-cycles、function-budgets、bundle-deps、identity、secrets、document references、UI contract 等）。
- 覆盖率基线位于 `scripts/fidelity/coverage-ratchet.json` 与 `coverage-ratchet-renderer.json`，由 `scripts/check-coverage-ratchet.mjs` 校验增量不下降；同时维护 `instruction-budgets.json` 与 `rdc-tool-guide-catalog.json` 等保真度约束。
- 视觉回归通过 `scripts/visual-diff/` 下的 harness + scenarios，配合 GH Actions visual-diff job 比对截图，失败时上传 diff artifact。
- `patches/style-mod@4.1.3.patch` 通过 pnpm patches 机制修正第三方依赖。

## 6. 可执行约束（来自实现或文档）

- **必须使用 pinned 的工具链**: CI 中 Node 被固定为 `22.13.0`、pnpm 为 `11.7.0`，与根 `engines.node`、`packageManager` 字段一致。
- **依赖冻结**: CI 全部使用 `pnpm install --frozen-lockfile`，不允许锁文件漂移。
- **入口单一**: 所有启动类操作经 `scripts/launch-rdc-agent.mjs` 的模式参数驱动（`desktop` / `desktop-dev` / `browser` / `browser-dev` / `prepare-only`），无直接调用 Electron 的路径。
- **产物位置约定**: `out/` 为唯一构建产物目录，`release/` 为最终分发物目录，由 electron-builder `directories` 强制。
- **asPack 白名单**: 只有 `resources/agent-runtime/hooks/**/*.mjs` 被显式 unpack，其他资源按 `files`/`extraResources` 精确复制。
- **安全 Fuse**: `onlyLoadAppFromAsar: true` 使除已配置外资源外的外部模块不可加载。
- **prepare-only 幂等性**: `scripts/start-rdc-agent.sh/cmd` 在二次执行时跳过依赖安装与构建（`Dependencies are current; skipping pnpm install`、`Build outputs are current; skipping build`），且 pnpm store 固定到 `$HOME/.cache/rdc-agent/pnpm-store`，由 `launcher-fresh-checkout` job 断言。
- **release 产物校验**: `check:release-config` 要求正式 tag 具备签名能力（无则故意失败），`check:release-package` 与 `release:checksums`、`release:sbom` 在 pack 之后串行运行，生成 `release/SHA256SUMS.txt` 与 `release/sbom.cdx.json`。
- **分支比较基传播**: 所有依赖 `git-diff` 的检查均接收 `RDC_DIFF_BASE` 环境变量，由 CI 统一解析并注入。