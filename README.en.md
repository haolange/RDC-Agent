<div align="center">

# RDC-Agent

**An AI desktop workbench for graphics developers**

Explore project code, analyze RenderDoc captures, and compare rendered frames in one workspace.

[**Download for Windows (prerelease)**](https://github.com/haolange/RDC-Agent/releases) · [Quick start](#quick-start) · [简体中文](./README.md) · [Report an issue](https://github.com/haolange/RDC-Agent/issues)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/workbench-dark.jpg">
  <img src="docs/media/workbench-light.jpg" width="100%" alt="RDC-Agent showing project sessions, a side-by-side visual report and the task list">
</picture>

<sub>Workbench preview with a sample session · [View the AI-generated character comparison](docs/media/hair-shading.jpg)</sub>

## From project code to a rendered frame

RDC-Agent is a desktop app for working with an AI agent on a graphics project. Open a folder to explore code, find shaders, and plan edits. Import a RenderDoc `.rdc` capture to trace how a pixel was drawn and compare the replay with your implementation in the same conversation.

### Keep the project context

Each project has its own sessions, captures, and knowledge base. Reopen a conversation to pick up the tasks, images, and reports you left there. Save a debugging routine as a Skill or add your team's rendering conventions to the project knowledge base for future investigations.

### Choose what the agent investigates

Use **General** for day-to-day development. Switch to **Debugger** to trace a visual defect, **Analyzer** to understand a rendering pipeline, or **Optimizer** to investigate GPU cost. Review the plan and select **Implement Plan** to have General carry it out in the current session.

Track tasks and inspect the active capture in the right sidebar. Expand a step in the conversation to see which files the agent read, the tools it called, and what they returned.

### Review the differences

Drag the divider to inspect the same region in two images, or switch to a side-by-side view to compare entire frames. Open the report to trace conclusions back to evidence, experiments, and unresolved questions. Export a technical report to discuss with your team.

## Quick start

1. **Install the app.** Get the Windows `*-setup.exe` from [Releases](https://github.com/haolange/RDC-Agent/releases), or extract the entire ZIP and run `RdcAgent.exe`. Packaged builds need neither Node.js nor pnpm.
2. **Connect a model and add a project.** Follow the home screen checklist to select a provider, model, and project folder. You can now use **General** to read code, search shaders, or plan edits. Select **?** in the title bar to reopen the checklist.
3. **Connect the replay tools.** Extract the [self-contained RDC-Tool package](https://github.com/haolange/RDC-Tool/releases). In **Settings → Tools**, detect the installation or select the `rdc-tool` root containing the CLI and bundled Python. Verify and apply. No separate Python installation is required.
4. **Import a capture.** Use the Capture panel or put the `.rdc` file in `<project-root>/.rdc-agent/inputs/`. Choose a compatible replay environment. For Android, check that the target device can replay this capture.

> [!IMPORTANT]
> The source tree is at **0.6.0-rc.13 (unsigned prerelease)**. Check Releases for available builds and verify the SHA-256 checksum. Windows may flag an unknown publisher or your organization may block the app. Keep security protections enabled.

## Development and documentation

<details>
<summary>Run from source · Windows / Linux x64</summary>

Use Node.js `>=22.13.0` and pnpm `11.7.0`. Saving provider keys on Linux requires an unlocked GNOME Keyring or KWallet. See [host platforms](./docs/architecture/host-platform.md).

```sh
pnpm install
pnpm run dev
```

Run `pnpm run start:agent-browser` for browser QA. To check and build the project, run the following commands.

```sh
pnpm run typecheck
pnpm test
pnpm run check:gates
pnpm run build
```

</details>

<details>
<summary>Replay setup and compatibility</summary>

RDC-Agent 0.6.x has been tested with RDC-Tool 1.1.2 and RenderDoc 1.45. Windows detection checks the configured location and `%LOCALAPPDATA%/Programs/rdc-tool`. On Linux, select the extracted directory manually. PATH setup and Code Interpreter are optional.

Replay compatibility depends on RenderDoc, the GPU, and the driver. See the [replay guide](./docs/architecture/rdc-runtime.md) for device setup.

</details>

[Docs](./docs/README.md) · [Product design](<docs/product/RenderDoc Agent 完整设计书.md>) · [Architecture](./ARCHITECTURE.md) · [Runtime and permissions](./docs/contracts/runtime-kernel.md) · [UI design](./DESIGN.md) · [License](./LICENSE)

When [reporting an issue](https://github.com/haolange/RDC-Agent/issues), include steps to reproduce, expected behavior, and actual results. Keep private captures, keys, user data, and sensitive paths out of public reports.
