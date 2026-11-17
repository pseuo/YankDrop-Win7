# 拽一下 · YankDrop 桌面客户端 UI 设计方案

> 玻璃拟态 · 全平台 · 设计交接稿
> 版本 1.0 · 2026-11-16 · 设计师：UI Designer（像素君）
> 状态：设计定稿，可用于开发交接

---

## 0. 一句话结论

**主推 Wails v3（Go 1.26 + React 前端）单二进制方案**：桌面端视觉直接复用 Web 设计系统 v1，玻璃效果由「CSS `backdrop-filter` + 各平台原生窗口材质」双层叠加实现；Windows 7 作为**特例目标**，用「静态玻璃」降级构建单独覆盖。一套设计语言，五种平台表现，一个可维护代码库。

---

## 1. 技术路线评估（含事实核验）

需求是「玻璃风格 + Win7/10/11 + macOS + Linux」。_gui 框架的选择直接决定玻璃能做到什么程度，方案前先核验了 2026-11 的真实支持状况：

| 框架 | Win7 | Win10/11 | macOS | Linux | 玻璃能力 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| **Wails v3**（Go+Webview） | ⚠️ 需 109 固定版运行时 | ✅ | ✅ 10.15+ | ✅ GTK4 | CSS blur + 原生 Mica/Acrylic/Liquid Glass | ✅ **主推** |
| Fyne v2.8 | ❌ 官方已放弃 | ✅ | ✅ | ✅ | 自绘，需手工模拟 | ❌ 出局 |
| Gio | ✅ | ✅ | ✅ | ✅ | 自绘 shader，成本高 | ⚠️ 备选 |
| Electron | ⚠️ 旧版 | ✅ | ✅ | ✅ | CSS blur 最强 | ❌ 体积/重复造轮子 |
| WebView2 109 原生封装 | ✅ | ✅ | ❌ | ❌ | 需自绘 | ❌ 不跨平台 |

关键事实（已核验）：
- **Fyne v2.8 起因最低 Go 1.22，官方明确不再支持 Windows 7/8 与 macOS 10.14 以下**；且 Win7 x64 存在 OpenGL 初始化"假成功、真透明窗"的已知坑。
- **WebView2 对 Win7/8 的支持止于 Runtime 109**（110.0.1519.0 起不再支持），这是 Win7 能否跑 Webview 方案的硬边界。
- **Wails v3.0.0 于 2026-10-26 发布稳定版**，最低要求 **Go 1.26**（与本项目 `go.mod` 的 `go 1.26.0` 精确吻合），已内建应用内更新、代码签名、窗口毛玻璃材质，macOS 26 原生 Liquid Glass。
- 项目现有 Go 客户端依赖（zeroconf / quic-go）为纯 Go 逻辑，可作为 Wails backend service 直接注册，无需重写传输层。

### 1.1 为什么是 Wails v3

1. **零重复设计**：Web 端已有完整设计系统 v1（令牌、组件、WCAG 校验）。Wails 前端可直接复用 React 19 + Tailwind v4 的 UI 代码，桌面端与网页端视觉 100% 一致。
2. **传输层零改动**：`internal/discovery`、`internal/transfer` 直接作为 Go service 暴露给前端 binding，进度通过 `app.Event.Emit` 推给 UI。
3. **体积与体验**：单二进制 ~10MB、无捆绑浏览器、内存显著低于 Electron，契合客户端"7~8MB 单文件、无运行时依赖"的定位。
4. **玻璃有原生加持**：Wails v3 提供窗口级材质 API（Windows Mica/Acrylic、macOS vibrancy），与 CSS `backdrop-filter` 叠加，玻璃层次远优于纯 CSS。

### 1.2 Win7 特例：静态玻璃降级

Win7 是唯一无法用标准 Webview2 现代路径覆盖的平台，Karatter 在于 **Runtime 只能锁 109，且 DWM 合成能力弱**。策略：

- 打包 WebView2 Runtime **109 固定版**（Evergreen 无法安装在 Win7）。
- 运行时探测 `backdrop-filter` 支持度与 DWM 合成状态，命中降级分支时切换到 **静态玻璃**：用预渲染的模糊背景图 + 半透明色层模拟通透感，保留高光描边与投影，只是失去"随窗口内容实时模糊"的能力。
- 视觉语言、配色、层级、交互完全一致，用户几乎无感差异。
- 若未来 Win7 占比归零，可整段移除降级分支。

> 备选路线 Gio：真正的纯 Go 自绘、可原生覆盖 Win7，但玻璃需用 shader 从零实现，且现有 Web 设计系统无法复用，开发成本与视觉上限都不划算。仅在"Win7 必须原生、且不接受 Webview"时启用。

---

## 2. 跨平台玻璃降级矩阵（核心设计策略）

玻璃效果在不同平台的可用能力不同，统一设计语言、分层实现：

| 层级 | Windows 11 | Windows 10 | Windows 7 | macOS 26 / 14+ | Linux (GTK4) |
| --- | --- | --- | --- | --- | --- |
| **原生窗口材质** | Mica（标题栏+背景随壁纸） | Acrylic（半透明模糊） | 无 → 纯色打底 | vibrancy / Liquid Glass | 合成器模糊（视 WM） |
| **面板玻璃** | `backdrop-filter: blur(24px) saturate(1.6)` | 同左 | **静态玻璃**（预渲染模糊贴图） | 同左 + 原生材质穿透 | 同左；无合成器时静态降级 |
| **光晕** | 青/橙径向渐变 | 同左 | 同左（CSS 渐变，不依赖 GPU） | 同左 | 同左 |
| **描边/投影** | 1px 内高光 + 柔影 | 同左 | 同左 | 同左 | 同左 |
| **观感一致性** | 100% | 95% | ~85%（无实时采样） | 100% | 90% |

设计原则：**上层 CSS 令牌统一，只有底层"模糊来源"按平台切换**。组件代码写一次，`@supports (backdrop-filter)` 与平台 class 决定渲染分支。

---

## 3. 玻璃设计令牌（在 v1 基础上扩展）

延续 Web 设计系统 v1 的三层结构（原始色阶 → 语义别名 → 明暗映射），新增玻璃层令牌：

```css
:root {
  /* ── 玻璃填充：透明度分级 ── */
  --glass-fill-subtle:   rgb(18 24 34 / 0.55);   /* 侧栏 / 大容器 */
  --glass-fill-base:     rgb(18 24 34 / 0.72);   /* 卡片 / 面板 */
  --glass-fill-strong:   rgb(10 13 18 / 0.88);   /* 浮层 / 弹窗 */

  /* ── 玻璃描边：1px 内高光，制造"玻璃边缘" ── */
  --glass-edge:          rgb(255 255 255 / 0.09);
  --glass-edge-strong:   rgb(255 255 255 / 0.16);
  --glass-top-light:     rgb(255 255 255 / 0.14); /* inset 顶部高光 */

  /* ── 模糊与 saturate ── */
  --glass-blur:          24px;
  --glass-saturate:      1.6;
  --glass-shadow:        0 24px 64px -24px rgb(0 0 0 / 0.95),
                         0 1px 0 0 rgb(255 255 255 / 0.06) inset;

  /* ── 静态玻璃降级（Win7 / 无合成器 Linux）── */
  --glass-fallback-bg:   linear-gradient(150deg, rgb(26 34 48 / 0.94), rgb(10 13 18 / 0.97));
}

/* 平台覆盖：只换模糊来源，不动组件 */
[data-glass="static"] .glass {
  background: var(--glass-fallback-bg);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
```

三层玻璃的用法（**克制使用，避免毛玻璃滥用**）：

| 层 | 令牌 | 用在哪 | 不用在哪 |
| --- | --- | --- | --- |
| subtle | `--glass-fill-subtle` | 侧边栏、顶部工具栏 | 正文区域 |
| base | `--glass-fill-base` | 设备卡片、传输卡片、投放区 | 表格式密集数据 |
| strong | `--glass-fill-strong` | 弹窗、下拉、Toast、右键菜单 | — |

---

## 4. 信息架构与核心界面

沿用 Web 端的四段式导航，桌面端增加"设备"概念（mDNS 发现是客户端独有）：

```
┌─────────────┬────────────────────────────────────────────┐
│  标题栏      │  ● ● ●   拽一下 / YankDrop         — □ ×    │  ← 原生窗口材质(Mica/vibrancy)
├─────────────┼────────────────────────────────────────────┤
│             │                                            │
│  ◈ 发送      │   局域网里的设备                            │
│  ⇩ 收件      │   ─────────────────                        │
│  ▤ 记录      │   ┌──────────┐ ┌──────────┐               │
│  ⚙ 设置      │   │🖥 我的Mac │ │🖥 前台PC  │  ← 设备卡片(玻璃)│
│             │   │ 直传·就绪 │ │ 直传·传输 │               │
│  ──────      │   └──────────┘ └──────────┘               │
│  本机状态     │                                            │
│  ● 在线      │   ┌──────────────────────────────────┐     │
│  yankdrop-7f │   │   ⇧  把文件拽进来                  │     │
│             │   │   直传到同网设备，不经服务器         │     │
│             │   └──────────────────────────────────┘     │
└─────────────┴────────────────────────────────────────────┘
```

四个主界面：

1. **发送（默认首页）**：局域网设备卡片网格（每台设备 = 可投放目标）+ 中央大投放区。选中设备后高亮该卡；拖入文件 → 显示待传清单 → 点「拽过去」开始。
2. **收件**：等待接收状态卡 + 本机接收名/IP/端口，可一键复制。"正在打通"用 warn 黄呼吸动画。
3. **记录**：传输历史列表，每条含 `ModeChip`（直传/中转）+ 状态徽章 + 进度/结果 + 时效提示。延续 Web 端"谁投给了谁，走了哪条路"。
4. **设置**：设备名、下载目录、主题（暗/浅/跟随系统）、玻璃强度（完整/节能）、开机自启。

> 客户端刻意**不做中转**：跨网时在界面明确报错并引导用网页版，与 CLI 的产品承诺一致。

---

## 5. 组件与状态（沿用 v1，桌面端增补）

- **窗口控件**：三平台自适应——macOS 红黄绿灯居左，Windows 最小化/最大化/关闭居右，Linux 跟随 WM。用原生标题栏拖拽，不用 CSS 模拟。
- **设备卡片**：default / hover（高光增强 + 上浮 2px）/ selected（拽青描边 + 光晕）/ busy（传输中进度环）/ offline（灰化 + "离线"）。
- **ModeChip**：`lan` = 单向箭头 + 拽青 + 「直传」；`relay` = 双向箭头 + 啪橙 + 「中转」。图标文字不可删。
- **进度条**：沿用 Base UI Progress 规格，`tone=yank`，100% 时移除斜纹。
- **状态**：default / hover / active(.98) / focus-visible(2px 拽青+2px 偏移) / disabled(.4) / loading / error / empty 八态齐全。

---

## 6. 无障碍（WCAG 2.2 AA）

| 项 | 要求 | 方案 |
| --- | --- | --- |
| 正文对比度 | ≥ 4.5:1 | 玻璃之上仍用 v1 文字令牌，最低 `ink-faint` 5.66:1 |
| 控件边界 | ≥ 3:1 | `line-control` 3.76:1；玻璃描边仅装饰不承重 |
| 键盘 | 全链路可达 | Webview 内 Tab 顺序 = 视觉顺序；全局快捷键尊重键盘布局 |
| 焦点 | 2px 可见描边 | 禁止 `outline:none` 无补偿 |
| 屏幕阅读器 | 语义 + ARIA | 进度 `aria-valuenow`、状态 `role=status`、Dialog 焦点陷阱 |
| 触控目标 | ≥ 44px | 主按钮/卡片命中区；密集图标补透明 padding |
| 动效敏感 | 降级 | `prefers-reduced-motion` 动画压至 0.01ms |
| 玻璃可关闭 | 节能/低配 | 设置里「玻璃强度：节能」→ 静态玻璃 + 关闭光晕动画 |

---

## 7. 交付与落地建议

- **原型**：`apps/client/design/prototype.html`（单文件、可直接在浏览器打开，含浅深主题切换与玻璃降级开关，用于评审与走查）。
- **交接路径**：Wails v3 前端直接复用 Web 端组件与设计令牌；`internal/*` 注册为 Go service；进度走事件通道。
- **QA**：令牌变更重跑对比度脚本；每平台实测四种玻璃分支；键盘与 reduced-motion 全量走查。
- **风险**：Win7 需锁定 WebView2 109 固定版运行时并单独出包；macOS 26 Liquid Glass 需真机验证。

---

## 14. 落地实现与验证状态（2026-11-16 更新）

设计已落地为可运行工程，代码位置见 `apps/client/design/README-实现说明.md`。验证结论：

| 项 | 结果 |
| --- | --- |
| Go 环境 | go1.27.4（满足 Wails v3 的 1.26+） |
| `go mod tidy` | ✅ 通过（GOPROXY=goproxy.cn） |
| `wails3 doctor` | ✅ No issues found · system ready（WebView2 157） |
| `wails3 generate bindings` | ✅ 1 Service / 11 Methods / 19 Models |
| `go vet ./cmd/yankdrop-gui ./internal/desktop` | ✅ 通过 |
| `go build` GUI 二进制 | ✅ 15MB（strip 后）、实机启动窗口存活、内存 ~28MB |
| 前端 `vite build` | ✅ 0 报错，CSS 21.6KB / JS 43.9KB（含 bindings） |
| 浏览器实跑 UI | ✅ 设备列表 / 选中 / 主题 / 收件页切换均正常 |

**修复记录**：初次 `go vet` 发现 `Centered` 不是 WebviewWindowOptions 的字段，已改为 `InitialPosition: application.WindowCentered`。其余 Wails v3 API 写法均经官方源码核准后一次通过。

---

**UI Designer** · 桌面客户端设计方案 v1 · 2026-11-16
**状态**：设计定稿 · 工程已落地并编译验证通过
