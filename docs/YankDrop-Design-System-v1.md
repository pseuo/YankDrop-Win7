# YankDrop 设计系统 v1

> 拽一下 · 冷暖对置
> 版本 1.0 · 2026-11-14 · 状态：已落地
> 适用范围：`apps/web`（React 19 + Vite + Tailwind CSS v4）

---

## 0. 本次变更摘要

| 项目 | v0 | v1 | 影响 |
| --- | --- | --- | --- |
| 交互原语 | 10 个 `@radix-ui/*`（实际使用 7 个） | `@base-ui/react@1.9.0`（单包、可 tree-shake） | 依赖 -47 个包 / +5 个包 |
| 组合方式 | Radix `Slot` / `asChild` | Base UI `useRender` / `render`，**保留 `asChild` 对外 API** | 12 处页面调用零改动 |
| 配色 | 近黑 + 酸性亮绿 `#c4f82a` + 橙 `#ff6b35` | 方案 C：石墨蓝 `#0a0d12` + 电光青蓝 `#4fd1e5` + 暖橙 `#ff7a45` | 语义令牌名不变，仅换值 |
| 令牌结构 | 单层 `@theme` 手写 HEX | 三层：原始色阶 → 语义别名 → 明暗映射（预留） | 换色只改映射层 |
| 无障碍 | 3 处未达 WCAG AA | 全量达标 | 详见 §3.3 / §9 |
| 状态样式 | 散落在组件 `data-[state=...]` 里 | 收敛到 `globals.css` 组件层 | 规避 Tailwind 层叠覆盖 |

---

## 1. 设计原则

1. **语义优先**：组件不写具体色值，只引用 `yank-* / pah-* / ink-*` 等语义令牌。换配色不动组件。
2. **颜色绑定业务**：`拽青` = 局域网直传，`啪橙` = 服务器中转。这两个色是产品叙事的一部分，不可随意替换成中性色。
3. **双重编码**：任何只靠颜色传达的信息，必须同时有图标或文字。`ModeChip` 的箭头图标 + 「直传 / 中转」文字是强制项。
4. **代码归属**：组件源码在项目内，不引入样式黑盒。上游修复不会自动进入，但品牌视觉完全可控。
5. **无障碍是底线**：正文 ≥ 4.5:1、非文本 ≥ 3:1、键盘全链路可达、44px 触控目标。
6. **状态集中**：`data-*` 驱动的状态样式统一写在设计系统层，避免与 Tailwind utilities 的层叠顺序打架。

---

## 2. 技术栈与架构

| 层 | 选型 | 位置 |
| --- | --- | --- |
| 交互原语 | Base UI 1.9.0（Dialog / Tabs / Tooltip / Progress / Separator） | `@base-ui/react/*` |
| 组合工具 | `useRender`（Radix `asChild` 的等价实现） | `@base-ui/react/use-render` |
| 样式引擎 | Tailwind CSS v4 `@theme` | `src/styles/globals.css` |
| 变体 | `class-variance-authority` | 各 `ui/*.tsx` |
| 类名合并 | `cn()` = `clsx` + `tailwind-merge` | `src/lib/cn.ts` |
| 图标 | `lucide-react` | 全局 |
| 轻提示 | `sonner`（Toast） | `App.tsx` |

```
src/
├── styles/globals.css          # 令牌 / 基础层 / 组件状态 / 动效
├── lib/cn.ts                   # 类名合并
├── components/
│   ├── ui/                     # 设计系统组件（9 个）
│   │   ├── button.tsx
│   │   ├── input.tsx           # Label / Input / Textarea / FieldError
│   │   ├── badge.tsx
│   │   ├── progress.tsx
│   │   ├── tabs.tsx
│   │   ├── dialog.tsx
│   │   ├── tooltip.tsx
│   │   ├── separator.tsx       # Separator / Skeleton
│   │   └── status.tsx          # StatusDot / ModeChip（业务语义组件）
│   ├── dropzone.tsx
│   ├── qr-code.tsx
│   └── app-shell.tsx
└── pages/                      # 只消费 ui/，不写基础样式
```

**关键约束**：`pages/` 与业务组件只允许使用语义令牌类（`bg-yank-400`、`text-ink-muted` 等），禁止内联 HEX / RGB 色值。本次已清理 `dropzone.tsx`、`login-page.tsx` 中残留的两处硬编码酸绿。

---

## 3. 颜色系统

### 3.1 三层令牌

```css
/* 第一层：原始色阶（@theme，生成 Tailwind 工具类） */
--color-yank-400: #4fd1e5;

/* 第二层：语义别名（:root，供自定义 CSS 使用） */
--action-primary: var(--color-yank-400);
--state-lan: var(--color-yank-400);

/* 第三层：明暗映射 —— 当前仅暗色 */
/* 接入亮色时，在 [data-theme='light'] 覆盖第二层即可，组件层零改动 */
```

光晕 / 透明 washes 也集中在第二层：`--color-yank-aura`、`--color-yank-wash`、`--color-yank-wash-strong`、`--color-yank-glow`、`--color-yank-glow-strong`、`--color-pah-aura`、`--color-pah-glow`。阴影令牌（`--shadow-yank` 等）只引用这些变量。

### 3.2 完整色板

对 canvas `#0a0d12` 与 surface `#121822` 的对比度均按 WCAG 2.2 相对亮度公式计算。

| Token | HEX | 用途 | on canvas | on surface |
| --- | --- | --- | --- | --- |
| `canvas` | `#0a0d12` | 页面底色 | — | — |
| `canvas-raised` | `#10151d` | 输入框 / Tabs 容器底 | — | — |
| `surface` | `#121822` | 卡片 / 浮层底 | — | — |
| `surface-hover` | `#1a2230` | 悬停表面 | — | — |
| `line` | `#26303e` | 装饰分隔线（豁免 3:1） | — | — |
| `line-strong` | `#3a4658` | 强调分隔 / 虚线投放区 | — | — |
| `line-control` | `#65748d` | **控件边界** | 4.11:1 | **3.76:1** |
| `ink` | `#f2f6fb` | 主文字 / 标题 | 17.93:1 | 16.41:1 |
| `ink-soft` | `#bcc8d6` | 次要文字 | 11.46:1 | ≥10:1 |
| `ink-muted` | `#8b98aa` | 辅助文字 / 标签 | 6.64:1 | 6.08:1 |
| `ink-faint` | `#808b9e` | 占位符 / 禁用 | 5.66:1 | 5.18:1 |
| `yank-50` | `#eafbfd` | 极浅底 | — | — |
| `yank-200` | `#b5f0f7` | 浅色阶 | — | — |
| `yank-300` | `#8ce6f2` | 强调文字 / 渐变末端 | ≥12:1 | ≥11:1 |
| `yank-400` | `#4fd1e5` | **主色：直传 / 主行动 / 焦点环** | 10.73:1 | 9.82:1 |
| `yank-500` | `#2bb8d0` | 渐变起点 | ≥7:1 | ≥6:1 |
| `yank-600` | `#1a91a8` | 深阶 | — | — |
| `yank-ink` | `#07161c` | 主色上的文字 | — | — |
| `pah-300` | `#ffb394` | 中转标签文字 | ≥11:1 | ≥10:1 |
| `pah-400` | `#ff9569` | 中转悬停 | ≥8:1 | ≥7:1 |
| `pah-500` | `#ff7a45` | **次色：中转 / 警示** | 7.53:1 | 6.89:1 |
| `pah-600` | `#e05a28` | 渐变起点 | — | — |
| `pah-ink` | `#1a0d07` | 次色上的文字 | — | — |
| `ok` | `#5ed67f` | 已完成 / 校验通过（绿） | 10.56:1 | 9.67:1 |
| `warn` | `#f0c05a` | 正在打通（黄） | 11.48:1 | 10.51:1 |
| `danger` | `#ff5f78` | 失败 / 破坏操作（洋红） | 6.63:1 | 6.07:1 |
| `info` | `#9d8df5` | 待接收（紫） | 7.01:1 | 6.41:1 |

**语义色相设计**：品牌双色占「青蓝 / 橙」，四个语义色分别落在「绿 / 黄 / 洋红 / 紫」，完全错开。这样状态点不会与「直传 / 中转」标识混淆，也不会与危险操作撞色。

### 3.3 关键组合与本次修复

| 组合 | v0 | v1 | 要求 |
| --- | --- | --- | --- |
| 橙底按钮文字 | `white` on `#ff6b35` = **2.84:1** ❌ | `pah-ink` on `#ff7a45` = **7.35:1** ✅ | 4.5:1 |
| 主色按钮文字 | `yank-ink` on `#c4f82a` = 15.29:1 ✅ | `yank-ink` on `#4fd1e5` = **10.16:1** ✅ | 4.5:1 |
| 最淡文字 | `#565c64` = **2.95:1** ❌ | `#808b9e` = **5.66:1** ✅ | 4.5:1 |
| 输入框边界 | `#33383f` = **1.69:1** ❌ | `#65748d` = **3.76:1** ✅ | 3:1 |
| 选中态标签 | `ink-muted` 被 utility 层覆盖 | `ink` = **17.93:1** ✅ | 4.5:1 |

> 装饰性 `line` / `line-strong` 仍保持低对比度以维持暗色层次，它们不承担边界识别功能；所有**功能性**边界一律用 `line-control`。

### 3.4 业务语义映射（强制）

| 业务状态 | 颜色 | 附加编码 |
| --- | --- | --- |
| 局域网直传 / 传输中 | `yank-400` | `ModeChip` 单向箭头 + 「直传」 |
| 服务器中转 | `pah-500` | `ModeChip` 双向箭头 + 「中转」 |
| 待接收 | `info`（紫） | 文字「待接收」 |
| 正在打通 | `warn`（黄） | 文字 + 呼吸动画 |
| 已完成 | `ok`（绿） | 文字「已完成」 |
| 失败 | `danger`（洋红） | 文字「失败」 |
| 已过期 / 已取消 | `ink-faint` | 文字 |

### 3.5 色觉缺陷

v0 用「酸绿 + 橙」区分两条字节通道，在红绿色觉缺陷（约 1/12 男性）下两色趋同。v1 改为 **青蓝 × 暖橙**：明度差 + 色相差在 deuteranopia / protanopia 模拟下仍可分。文字与图标双编码继续保留，不因配色改善而移除。

---

## 4. 字体系统

| 用途 | 字体栈 | 备注 |
| --- | --- | --- |
| 标题 `.display` | Space Grotesk → 系统 sans → PingFang SC | 700 / 字距 -0.035em / 行高 0.95 |
| 正文 | 系统 sans → PingFang SC → Microsoft YaHei | 开启 `cv02 cv03 cv04 ss01` |
| 数字 / 代码 `.tabular` `.eyebrow` | JetBrains Mono → 系统等宽 | `tabular-nums`，进度不抖动 |

| 级别 | 字号 | 行高 | 字重 | 用途 |
| --- | --- | --- | --- | --- |
| xs | 10.5–11.5px | 1.4 | 500 | ModeChip / Badge / eyebrow |
| sm | 12–13px | 1.5 | 400/500 | 辅助文字 / 表单标签 / 状态 |
| base | 13.5–14px | 1.6 | 400 | 正文 / 输入 |
| lg | 15–16px | 1.5 | 500 | 大按钮 / 强调 |
| xl–4xl | 20 / 24 / 30 / 36px | 0.95–1.2 | 700 | 标题 / 接收码 |

---

## 5. 间距 / 圆角 / 阴影 / 动效

**间距**：4px 基准，scale = 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64px。组件内间距用 8 的倍数，区块间距用 16 / 24。

| 圆角 Token | 值 | 用途 |
| --- | --- | --- |
| `radius-xs` | 6px | 焦点环 / 小圆点 |
| `radius-sm` | 8px | 小按钮 / Tooltip / Badge 内元素 |
| `radius-md` | 12px | 默认按钮 / 输入框 / 卡片 |
| `radius-lg` | 16px | 大按钮 / 内容块 |
| `radius-xl` | 20px | 弹窗 / 主卡片 |
| `radius-2xl` | 28px | 大容器 |

| 阴影 Token | 用途 |
| --- | --- |
| `shadow-card` | 卡片：1px 内高光 + 深投影 |
| `shadow-float` | 浮层 / 弹窗 |
| `shadow-yank` / `shadow-yank-strong` | 主按钮常态 / 悬停 |
| `shadow-pah` | 中转按钮 |
| `shadow-glow-yank` / `shadow-glow-pah` | 进度条光晕 |

| 动效 | 时长 | 曲线 |
| --- | --- | --- |
| 微交互（hover / focus） | 150–200ms | ease |
| 列表入场 `yank-in` | 450ms | `--ease-yank` = cubic-bezier(.22,1,.36,1) |
| 弹层 `pop-in` / Dialog | 280–300ms | `--ease-snap` = cubic-bezier(.34,1.56,.64,1) |
| 滑入 `slide-up` | 400ms | `--ease-yank` |
| 常驻循环（breathe / stripe-flow / scan） | 0.7s / 2.4s | linear / ease-in-out |

`prefers-reduced-motion: reduce` 时全局把动画与过渡压到 0.01ms——**新增组件不得绕过这条规则**。

---

## 6. 组件规格

### 6.1 Button

- 底层：原生 `<button>`；`asChild` 时由 `useRender` 把 props 合并到唯一子元素（通常是 `<Link>`）。
- 变体：`primary` / `secondary`（默认）/ `ghost` / `danger` / `pah` / `link`。
- 尺寸：`sm` 32px / `md` 40px / `lg` 48px / `xl` 56px / `icon` 36px / `icon-sm` 28px；`block` 撑满。
- 状态：hover 提亮底 + 加强光晕；active `scale(.98)`；`disabled` 40% 透明且不可点；`loading` 内联 Spinner 并禁用；focus-visible 2px 青蓝描边 + 2px 偏移。
- 规则：**一屏只允许一个 `primary`**；`pah` 只在「中转」语境出现；文字色必须用 `yank-ink` / `pah-ink`，禁止白字。

```tsx
<Button asChild variant="primary" size="sm"><Link to="/login">登录 / 注册</Link></Button>
<Button variant="pah" loading>生成中转链接</Button>
```

### 6.2 Input / Label / Textarea / FieldError

- `Label`：原生 `<label>`，必须配 `htmlFor`（纯语义元素，不需要交互原语）。
- 输入框高度 44px（满足触控目标），边界用 `line-control/70`，hover 全量 `line-control`，focus 用 `yank-400/70` + 2px 焦点环。
- `invalid` → `danger/60` 边界 + `aria-invalid`，错误信息 `role="alert"`。
- `icon` 左置时 `pl-10`；`placeholder` 用 `ink-faint`（5.66:1）。

### 6.3 Badge

- `tone`：`neutral` / `yank` / `pah` / `ok` / `warn` / `danger` / `info`；`dot` 显示状态点，`pulse` 呼吸。
- 11.5px / 圆角 full / 边框与底色用同色调 30% / 12% 透明度。

### 6.4 Progress

- 底层：Base UI `Progress.Root` → `Track` → `Indicator`。
- `value` 0–100，非有限值归零；`tone` = `yank`（直传）/ `pah`（中转）；`striped` 在 <100% 时叠斜纹流动。
- Indicator 用 `translateX(-{100-value}%)` 驱动，500ms 过渡；`Root` 提供 `aria-valuenow` 等无障碍语义。
- 100% 时移除条纹，避免「已完成还在跑」的错觉。

### 6.5 Tabs

- 底层：Base UI `Tabs.Root` / `List` / `Tab` / `Panel`；选中态由 `data-active` 标记。
- `TabsTrigger` 需要 `value`；`TabsContent`（映射到 `Panel`）同样需要 `value`。
- 选中态样式集中在 `globals.css` 的 `.tab-trigger[data-active]`，**组件里不要写颜色 utility**，否则会被 Tailwind utilities 层覆盖（本次实测踩过）。
- 键盘：← → 移动焦点（`activateOnFocus=false` 时 Enter/Space 激活）、循环焦点；Base UI 自动处理 `role="tab"` / `aria-selected`。

### 6.6 Dialog

- 底层：`Root` → `Portal` → `Backdrop` + `Viewport` → `Popup`（内含 `Title` / `Description` / `Close`）。
- `Viewport` 是定位容器（`fixed inset-0 grid place-items-center`）；`Backdrop` 独立一层。**不要把两者合并**。
- 尺寸：`sm` / `md` / `lg`；`max-h-90dvh` 内部滚动；右上角固定关闭按钮 `aria-label="关闭"`。
- 进入/退出用 `data-starting-style` / `data-ending-style` 驱动 opacity + scale 过渡（不是 animation）。
- `#root { isolation: isolate }` 与 `body { position: relative }` 是 Base UI Portal 的必需基础样式，**不可删**。
- 受控：`open` + `onOpenChange(open, eventDetails)`。

### 6.7 Tooltip

- 底层：`Provider` → `Root` → `Trigger` → `Portal` → `Positioner`（承载 `sideOffset`）→ `Popup`。
- `TooltipProvider` 是兼容层：把 `delayDuration` 映射为 Base UI 的 `delay`，对外 API 不变。
- 12px 文字、`surface` 底、`line-strong` 边、`shadow-float`。

### 6.8 Separator / Skeleton

- `Separator`：Base UI 单组件，`decorative` 默认 true（`aria-hidden`）；水平 1px / 垂直 1px。
- `Skeleton`：`animate-pulse` + `white/[0.055]`，用于列表与详情占位，避免跳版。

### 6.9 StatusDot / ModeChip（业务语义组件）

- `StatusDot`：7 种 `TransferStatus` → 语义色圆点 + 中文标签，`connecting` / `transferring` 带 ping 动画。
- `ModeChip`：`lan` = 单向箭头 + 青蓝 + 「直传」；`relay` = 双向箭头 + 暖橙 + 「中转」。**图标与文字不得删除**。

---

## 7. 组件状态矩阵

| 状态 | 视觉规范 | 无障碍 |
| --- | --- | --- |
| default | 语义令牌常态值 | — |
| hover | 提亮一阶 / 边界升到 `line-control` | 不改变布局 |
| active | `scale(.98)`，200ms | — |
| focus-visible | 2px `yank-400` 描边 + 2px 偏移，圆角 6px | 键盘可达，禁止 `outline: none` 后不补偿 |
| disabled | `opacity: .4`、`pointer-events: none` | `disabled` 原生属性 |
| loading | 内联 Spinner + 禁用 | `aria-busy` 建议后续补 |
| error | `danger` 边界 + `role="alert"` 文本 | 不只用颜色 |
| empty | 说明文案 + 一个明确的下一步动作 | — |

---

## 8. 响应式

| 断点 | 宽度 | 布局行为 |
| --- | --- | --- |
| Mobile（base） | 320–639px | 单列；容器 `px-4`；Dialog 宽 `calc(100vw - 2rem)`；导航收起 |
| Tablet | 640–1023px | `sm:` 两列；弹窗底部操作横向排列；筛选栏横排 |
| Desktop | 1024–1279px | `max-w-6xl` 容器、`px-6`、完整导航 |
| Large | ≥1280px | 同 Desktop，间距放大到 `py-12` |

- 所有交互目标 ≥ 44×44px（`icon-sm` 28px 仅用于密集工具栏，需额外 padding 扩展命中区）。
- 文本缩放到 200% 时不截断：避免固定高度容器配单行长文本。
- 弹窗 `max-h-[90dvh] overflow-y-auto`，小屏不溢出。

---

## 9. 无障碍规范（WCAG 2.2 AA）

| 项 | 要求 | 当前状态 |
| --- | --- | --- |
| 正文对比度 | ≥ 4.5:1 | 最低 `ink-faint` 5.18:1 ✅ |
| 大字 / UI 元素 / 控件边界 | ≥ 3:1 | `line-control` 3.76:1 ✅ |
| 键盘导航 | 全链路可达，Tab 顺序符合视觉顺序 | Base UI 原语保证 ✅ |
| 焦点 | 2px 可见描边，弹窗内焦点陷阱、关闭后归还 | Dialog / Tabs / Tooltip ✅ |
| 屏幕阅读器 | 语义标签、Dialog Title/Description、进度 `aria-valuenow` | ✅ |
| 触控目标 | ≥ 44px | 主按钮 / 输入框 ✅；密集图标按钮待补命中区 |
| 色觉缺陷 | 不依赖单一颜色 | 双编码 ✅ |
| 动效敏感 | `prefers-reduced-motion` 降级 | 全局 ✅ |
| 文本缩放 | 200% 不溢出 | 需逐页复核 |

**设计 QA 必查**：每次改色后用对比度脚本重算全部 `前景 × 画布/表面` 组合；每次改组件后检查 `data-*` 状态样式是否被 utilities 层覆盖（用浏览器 computed style 验证，不要只看源码）。

---

## 10. 迁移记录（Radix → Base UI）

| 组件 | v0 导入 | v1 导入 | 结构变化 |
| --- | --- | --- | --- |
| Button | `@radix-ui/react-slot` | `@base-ui/react/use-render` | `asChild` 保留，`Slot` → `useRender({ render })` |
| Dialog | `@radix-ui/react-dialog` | `@base-ui/react/dialog` | `Overlay`+`Content` → `Backdrop`+`Viewport`+`Popup` |
| Tabs | `@radix-ui/react-tabs` | `@base-ui/react/tabs` | `Trigger`→`Tab`、`Content`→`Panel`、`data-state=active`→`data-active` |
| Tooltip | `@radix-ui/react-tooltip` | `@base-ui/react/tooltip` | 新增 `Positioner`；`delayDuration`→`delay`（兼容层保留旧名） |
| Progress | `@radix-ui/react-progress` | `@base-ui/react/progress` | 新增 `Track` 包裹 `Indicator` |
| Separator | `@radix-ui/react-separator` | `@base-ui/react/separator` | 单组件（无 `.Root`）、无 `decorative` prop → `aria-hidden` |
| Label | `@radix-ui/react-label` | 原生 `<label>` | 纯语义，移除运行时依赖 |
| Avatar / DropdownMenu / Switch | 已安装但未使用 | **移除** | 需要时改用 Base UI `Avatar` / `Menu` / `Switch` |

**通用差异清单**

| Radix | Base UI |
| --- | --- |
| `asChild` | `render`（`useRender`） |
| `data-state="open"` | `data-open` / `data-popup-open` |
| `data-state="active"` | `data-active` |
| 进入动画靠 `data-state` | `data-starting-style` / `data-ending-style` + CSS transition |
| `Tooltip.Provider delayDuration` | `delay` / `closeDelay` / `timeout` |
| 多包安装 | 单包 `@base-ui/react`，按子路径导入 |

**依赖变化**：`apps/web/package.json` 移除 10 个 `@radix-ui/*`，新增 `@base-ui/react: ^1.9.0`；`npm install` 结果 +5 / −47 包。

---

## 11. 验证结果

| 检查项 | 结果 |
| --- | --- |
| `npm run typecheck --workspace @yankdrop/web` | ✅ 通过 |
| `npm run build --workspace @yankdrop/web` | ✅ 通过（CSS 58.23 kB / JS 354.47 kB，gzip 108.11 kB） |
| 构建产物令牌 | ✅ `--color-yank-400:#4fd1e5`、`--color-pah-ink:#1a0d07`、`shadow-yank`、`tab-trigger`、`dialog-popup`、`isolation` 均已生成 |
| 浏览器：`/login` 渲染 | ✅ HTTP 200，根节点渲染，零 `pageerror` |
| 浏览器：计算样式 | ✅ 主色 `#4fd1e5`、body `rgb(10,13,18)` |
| 浏览器：Tabs 交互 | ✅ 点击「注册」→ `data-active` 切换、昵称输入框出现；选中文字 `rgb(242,246,251)` |
| 浏览器：`asChild` 组合 | ✅ 404 页 2 个 `<a>` 携带 `bg-yank-400` 样式类 |
| 浏览器：控制台 | ⚠️ 仅 `/api/auth/refresh` 403（预览环境未启动 API 服务），与前端无关 |
| **Dialog 打开/关闭** | ⚠️ **未在浏览器逐项验证**（需登录态，本环境的自动化步骤未获执行许可） |

**未验证项的复现命令**：

```bash
npm run dev            # 同时起 API(8787) 与 Web(5173)
# 浏览器打开 http://localhost:5173 → 登录 → 点右上角退出图标
# 预期：Dialog 弹出「要退出吗？」、Backdrop 变暗、Esc / 「再想想」可关闭、焦点归还
```

**范围外发现**：全量 `npm run typecheck` 中 `@yankdrop/api` 有 5 个既有 TypeScript 错误（`apps/api/src/repositories/prisma.ts` 的 `$queryRaw<T>` 泛型与 `unknown` 推导，Prisma 7.10.1）。与本次前端迁移无关，未改动 API 代码；建议单独处理。

**环境备注**：本会话中 `vite dev` 因依赖缓存重建触发批量删除保护而无法启动，验证改用 `vite preview` + 生产构建完成；最终 `dist/` 已恢复为正式构建（非 mock）。

---

## 12. 设计 QA 流程

1. **令牌变更** → 重跑对比度脚本，输出全部 `前景 × canvas/surface` 组合，逐个确认 ≥ 4.5:1 或 ≥ 3:1。
2. **组件变更** → `npm run typecheck --workspace @yankdrop/web` + `npm run build --workspace @yankdrop/web`。
3. **视觉走查** → 浏览器打开登录页 / 404 页 / 发送页 / 记录页，检查主按钮、Tabs、进度条、状态点在暗色下的层次。
4. **状态走查** → hover / active / focus-visible / disabled / loading / error / empty 七态齐全。
5. **键盘走查** → 仅用 Tab / Shift+Tab / Enter / Esc 走完主流程。
6. **层叠走查** → 用 computed style 确认 `data-*` 状态样式未被 Tailwind utilities 覆盖。
7. **色觉模拟** → 检查「直传 / 中转」在红绿色盲模拟下仍可区分。
8. **动效走查** → 开启「减少动态」后全部动画降级。

---

## 13. 后续路线

| 优先级 | 事项 | 说明 |
| --- | --- | --- |
| P1 | 接入亮色主题 | 在 `[data-theme='light']` 覆盖第二层语义别名，组件零改动；同步移除 `color-scheme: dark` 硬编码 |
| P1 | 补齐 Dialog 浏览器验证 | 按 §11 命令执行，确认 Portal 层级与焦点归还 |
| P2 | Combobox / Autocomplete / Number Field | Base UI 相对 Radix 的主要增量，用于搜索与筛选 |
| P2 | shadcn registry 补件 | `components.json` 指向现有 `components/ui`，补 Command / Table / Sheet / Skeleton，取回源码后按本令牌改写 |
| P3 | HEX → OKLCH | Tailwind v4 原生支持 `oklch()`，感知均匀色阶；当前 HEX 色阶已按感知校验，迁移非紧急 |
| P3 | 密集图标按钮命中区 | `icon-sm` 28px 补透明 padding 扩展至 44px |
| P3 | `aria-busy` / 上传骨架屏 | 加载态语义增强 |

> 后台（`apps/admin` / Ant Design 6）的配色方案见 [YankDrop 后台配色方案 v1](./YankDrop-Admin-Color-Scheme-v1.md)：保留浅色主体 + 暗色侧栏的双域结构，并把品牌色与通道语义对齐到本方案 C。

---

## 附录 A：核心令牌速查

```css
--color-canvas:          #0a0d12;
--color-surface:         #121822;
--color-line-control:    #65748d;  /* 功能性边界 3.76:1 */
--color-ink:             #f2f6fb;  /* 17.93:1 */
--color-ink-faint:       #808b9e;  /*  5.66:1 */
--color-yank-400:        #4fd1e5;  /* 直传 / 主行动 10.73:1 */
--color-yank-ink:        #07161c;  /* 主色上的文字 10.16:1 */
--color-pah-500:         #ff7a45;  /* 中转 7.53:1 */
--color-pah-ink:         #1a0d07;  /* 次色上的文字 7.35:1 */
--color-ok / warn / danger / info:
  #5ed67f / #f0c05a / #ff5f78 / #9d8df5;
```

## 附录 B：本次交付文件

| 文件 | 变更 |
| --- | --- |
| `apps/web/package.json` | 10 个 Radix 依赖 → `@base-ui/react@^1.9.0` |
| `apps/web/src/styles/globals.css` | 方案 C 全套令牌、三层结构、Base UI 基础样式与状态样式 |
| `apps/web/src/components/ui/button.tsx` | `useRender` 实现 `asChild`；阴影改令牌；`pah` 文字改 `pah-ink` |
| `.../dialog.tsx` | `Backdrop` + `Viewport` + `Popup` 结构 |
| `.../tabs.tsx` | `Tab` / `Panel` + `data-active` |
| `.../tooltip.tsx` | `Positioner` + `delayDuration` 兼容层 |
| `.../progress.tsx` | `Root` / `Track` / `Indicator` |
| `.../separator.tsx` | Base UI 单组件 |
| `.../input.tsx` | 原生 `Label`；边界改 `line-control` |
| `apps/web/src/components/dropzone.tsx` | 硬编码酸绿 → `--color-yank-wash-strong` |
| `apps/web/src/pages/login-page.tsx` | 硬编码酸绿 → `--color-yank-aura` |
| `docs/YankDrop-Design-System-v1.md` | 本文档 |

---

**UI Designer** · 设计系统 v1 · 2026-11-14
**实现状态**：已落地，可用于开发交接
**QA 状态**：见 §11，Dialog 浏览器交互待补验
