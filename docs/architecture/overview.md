# Architecture Overview

RDC-Agent is an Electron desktop workbench for RenderDoc `.rdc` captures. The application is split into four code layers:

- `src/main`: Electron shell, IPC handlers, workflow orchestration, settings, workspace storage, reports, evidence, trace, and external capability invocation.
- `src/preload`: the controlled `window.electronAPI` bridge exposed to renderer code.
- `src/renderer`: React UI, interaction state, browser-session bridge, and workbench presentation.
- `src/shared`: cross-layer types, constants, and pure helpers.

## Main Data Flow

```mermaid
flowchart LR
  Renderer["Renderer UI"] --> Preload["Preload API"]
  Preload --> IPC["IPC handlers"]
  IPC --> Runtime["Agent / session services"]
  Runtime --> Trace["Agentic Trace"]
  Runtime --> Settings["SettingsService"]
  Runtime --> Actions["rdc / Capture 生命周期"]
  Actions --> Shell["ShellInvocationService"]
  Shell --> CLI["System-installed RDC-Tool CLI"]
  Trace --> Renderer
```

RDC-Tool is independently distributed. Settings accepts its root directory; main derives bundled Python, the sole CLI entry argument and working directory. Environment and the RDC no-progress patience (`noProgressTimeoutMs`) remain local settings. The configured CLI supplies the complete catalog; there is no catalog-path setting or lifecycle command template.

## Public Boundaries

- Renderer/preload can read catalog and runtime status through IPC.
- Renderer/preload do not expose arbitrary tool execution.
- 主进程以所属会话的 lease 管理回放。模型仅通过 `rdc` 使用本回合获准的能力。Mission 与获批执行期 General 将现场查询和操作委派给 Executor，只有 full General 可控制 Capture 生命周期。
- Agentic Trace exposes projection APIs under `trace:*`.
- Debugger workflow actions remain under `workflow:*`.

## Verification

Use `pnpm run typecheck` for static validation. For renderer or IPC changes, also run `pnpm run check:architecture` and `pnpm run check:qa-ids`. For shell/window/local invocation boundaries, build first and then run the relevant smoke test.

源码开发、打包与 smoke 的构建约束见根目录 `AGENTS.md` §9。
