## 1. 采用的体系与方法

RDC-Agent 渲染进程采用 **纯 CSS 自定义属性（Custom Properties）+ TypeScript Theme Compiler** 的设计系统，没有引入 Tailwind、Styled-Components、Emotion 等 UI 框架或原子化引擎。核心思路是：

- `src/renderer/styles/design-tokens.css` 集中声明所有原始设计值（颜色阶梯、间距、字号/行高角色、圆角、阴影、z-index、动效时长、字体栈等），注释明确说明 *“Values here are the only literal scale in the renderer.”*。
- `src/shared/theme/compiler.ts` 暴露 `compileThemeChrome(chrome, variant)`，根据用户在设置中选择的 accent/surface/ink 以及明暗模式 `ResolvedTheme`，动态计算满足 WCAG AA 对比度的主题变量并注入到 `:root` 的内联 style 中。
- 组件样式统一通过 `@import '../ui/kit.css'` 聚合，`src/renderer/ui/` 下每个组件持有同名的 `<Component>.css`（如 Button.css、Input.css、Menu.css），以「组件 TSX + 同名 CSS 文件」的模块式组织；顶层不维护跨组件共享的 SCSS mixin。
- 无响应式预处理器依赖——Vite 直接处理 `.css`，媒体查询宽度被强制限制为 `styles/global/breakpoints.css` 中的固定断点表（1280 / 1100 / 960 / 920 / 720 / 640 / 480 px），由质量门禁脚本校验。
- 字体与图标使用运行时内嵌的 `@fontsource-variable/inter` 与 `@fontsource-variable/jetbrains-mono`；中文字体回落到系统的 PingFang SC / Microsoft YaHei UI。

## 2. 关键文件与包

| 类别 | 关键路径 | 职责 |
|---|---|---|
| 设计令牌 | `src/renderer/styles/design-tokens.css` | 唯一声明原始 `--color-*`、`--space-*`、`--type-*-size`、`--radius-*` 等原语 |
| 令牌层入口 | `src/renderer/styles/design-system.css` | 组合基础、motion、reduced-motion、token 层，并被 gate 设为 token 定义豁免目录 |
| 全局入口 | `src/renderer/styles/global.css` | `@import` design-system.css + ui/kit.css + base/app-shell/responsive/breakpoints/pointer-cursors.css |
| Theme Compiler | `src/shared/theme/compiler.ts` | 生成 `CompiledChromeCssVars` 并序列化 `compiledChromeToInlineStyle` 写入 `:root` |
| 主题模型 | `src/shared/theme/color.ts` / `presets.ts` / `composeAccent.ts` / `rdcTheme.ts` | 色板缩放、WCAG readableOn、默认 presets、解析用户 Appearance chrome |
| 运行时偏好桥 | `src/shared/theme/uiPreferences.ts` | 读取 `appearance.theme` / `appearance.accentColor` / `appearance.surfaceColor` / `appearance.contrast` 并编译为 CSS vars |
| 视觉质量门禁 | `scripts/check-design-tokens.mjs` | CI 级别规则，禁止硬编码颜色/px 间距/em rem 字号/非语义变体/var 引用未定义的 custom property 等 |
| 组件库 | `src/renderer/ui/**/*.css` | 每个组件一个 CSS，经由 `src/renderer/ui/kit.css` 一次性导出 |
| 设计系统预览站 | `designs/rdc-agent-design-system/` | Vite + React 文档站点，消费生产 UI 组件进行可视契约展示 |

## 3. 架构约定

### 3.1 Token 层次结构
`
css
src/renderer/styles/
├── global.css             // 应用级 @import 总入口
├── design-system.css      // 组合 token/base/motion
├── design-tokens.css      // 原始设计原语 (唯一允许的 Literal Scale)
├── design-base.css        // reset、滚动条、选中态
├── design-motion.css      // --duration-*、--transition-*、动画 keyframes
├── design-reduced-motion.css // @media prefers-reduced-motion 覆盖
└── global/
    ├── app-shell.css      // 三栏 Shell：左侧导航、主内容、右侧 Rail
    ├── app-shell-columns.css
    ├── base.css
    ├── responsive.css
    └── breakpoints.css    // 仅允许在此扩展断点表
`

任何消费层（`src/renderer/features/*`、`src/renderer/ui/*`、`src/renderer/shell/*`）**只可引用语义变量**（`--token-*`、`--control-*`、组件自身 `--*` 变量），不得触碰原始 `--color-*` 命名空间。

### 3.2 主题编译流程
1. 用户在 Settings → Appearance 面板中选择 `accentColor` / `surfaceColor` / `contrast` / `theme` (`dark` | `light`) 和自定义字体系列。
2. `uiPreferences.ts` 将配置序列化为 `ThemeChromeConfig`。
3. `compiler.ts` 的 `compileThemeChrome` 用 `readableOn` / `applyContrastPair` 逐阶梯调整 surface ink accent text status 值，确保正文 / 状态词 ≥ 4.5:1，focus ring 与控制边界 ≥ 3:1（WCAG AA）。
4. 结果通过 `document.documentElement.style.setProperty` 以 `var(--xxx): rgb(r g b)` 形式注入到 `:root`，CSS 侧继续从 `rgb(var(--color-bg-N))` 取值，从而保证运行时可重刷。

### 3.3 组件样式组织
`src/renderer/ui/` 下的每个公共组件是一个“TSX + 同名 .css”单元（例如 `Button.tsx` + `Button.css`），并通过 `index.ts` 聚合后在 `kit.css` 中被一次性导出。业务页面（`features/`、`shell/`、`patterns/`）通过 `styled-components` 或 inline style 引用 `useDynStyle()` / 主题 hooks，但本身不使用新的 CSS 变量方案——这是迁移阶段的混合区。

### 3.4 无障碍与可见性约束
- 焦点环通过单独的 `focus-ring-offset` 与 `focus-ring-offset-inset` 分别处理自由控件与被 clip 的行项。
- Checkbox 等仅靠 outline 的可识别控件，其轮廓强度固定在 3:1（见编译器注释 “recognisable only by it”）。
- 支持 `prefers-reduced-motion`：`design-reduced-motion.css` 提供过渡覆盖层。

## 4. 约定与约束

以下是在代码库中被明确实现并由构建/测试阶段强制执行的设计约束：

1. **禁止硬编码颜色与间距**：`scripts/check-design-tokens.mjs` 对除 `styles/design-{system,tokens,motion,reduced-motion,base}.css` 外的全部 renderer CSS 执行正则检查，命中 `#[0-9a-fA-F]{3,8}` 或带 `px` 的 spacing/border-radius 属性即失败。来源：`scripts/check-design-tokens.mjs` RULES 定义。
2. **字号必须走 typography role**：字体大小只能取 `var(--type-title-size | reading-size | body-size | meta-size | [component]-font-size) | inherit | 100%`，禁止 em/rem/px 字面量。来源：同上脚本中 `font-size-role` / `raw-type-scale` 规则。
3. **Line-height / letter-spacing 必须走刻度**：仅允许 `0`、`normal`、`inherit` 复位，其他值必须是 `var(--type-*-line)` / `var(--leading-*)` / `var(--tracking-*)`。来源：`SCALED_PROPERTIES` 表。
4. **媒体查询断点锁定**：`.media queries` 中出现的 min/max-width 必须以 `px` 为单位且数值属于 `{1280, 1100, 960, 920, 720, 640, 480}`。来源：BREAKPOINTS Set 校验。
5. **禁用 `!important`**：组件 CSS 中出现 `!important` 即报告 `primitive-color-var` 管线错误。来源：RULES.
6. **backdrop-filter 仅限单一变体**：仅允许 `backdrop-filter: var(--modal-backdrop-filter)`，literal `blur()` 必须下沉至 token 层。来源：BACKDROP_FILTER_DECL 规则。
7. **所有 var() 引用必须“已定义”**：脚本收集所有 renderer CSS 中以 `--xxx:` 或以 string/模板字面量传参的方式声明的自定义属性（含 renderer & shared/theme TS 源码中出现字符串形式的 `--xxx`），任何未被发现的 `var(--name)` 引用都会报错。来源：`definedCustomProperties` 函数与后续校验。
8. **主题对比度 WCAG AA 门槛**：compiler 常量 `TEXT_CONTRAST = 4.5`、`BOUNDARY_CONTRAST = 3`，status、text 层级与 focus ring 必须满足各自阈值，由 `check-appearance` / `check-design-tokens` 共同保障。来源：`src/shared/theme/compiler.ts`。
9. **Design Tokens 是 renderer 唯一字面量尺度**：`design-tokens.css` 顶注写明 *“only literal scale in the renderer”*，并由 gate 显式放行该目录与其他四份 design-*.css；其余位置若出现原始颜色/尺寸均会失败。

### 适用性与置信度
本仓库是 Electron + React 前端应用，存在完整的设计令牌系统、Theme Compiler、CI 风格门禁与组件库 CSS，因此 `frontend_style` 完全适用。

`applicable`: true
`confidence`: high
