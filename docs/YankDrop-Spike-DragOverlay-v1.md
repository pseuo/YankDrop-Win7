# Spike：屏幕边缘「吸入区」/ 拖拽悬浮层

状态：**技术验证完成（源码级），待真机原型确认** · 结论：可行，不需要改 Wails 源码、不需要写扩展
验证基线：`wailsapp/wails/v3 v3.0.0`（go.mod 锁定版本，逐条字段与实现均在本机模块缓存源码里核对过）

## 1. 产品目标

「拽一下」最契合品牌的标志性交互：屏幕边缘常驻一个小的「吸入区」（约 64×96
的圆角条，或可拖动位置的悬浮球），任何时候把文件从资源管理器**拖到它上面**
就完成「选目标 → 发送」的流程。本质上是把现有主窗口的拖放区放大成
「永远在手边」。

## 2. 技术验证（Wails v3.0.0 源码证据）

### 2.1 悬浮窗本体：第二个 WebviewWindow，全部用现成选项

`pkg/application/webview_window_options.go`：

| 需求 | 现成选项 | 证据 |
| --- | --- | --- |
| 无边框 | `WebviewWindowOptions.Frameless` | 同文件 L103 |
| 永远置顶 | `WebviewWindowOptions.AlwaysOnTop` | L93-94 |
| 不可缩放 | `DisableResize` | L100 |
| 透明背景 | `BackgroundType: BackgroundTypeTransparent` | L289（枚举） |
| 异形悬浮球 | `WindowsWindow.WindowMask`（PNG alpha 定形）+ `WindowMaskDraggable` | L374-383 |
| 不占任务栏 | `WindowsWindow.HiddenOnTaskbar` | L437 附近 |
| Win11 质感 | `WindowsWindow.BackdropType`（需 22621+，可选） | L357 |

即：`app.NewWebviewWindowWithOptions(...)` 起第二个窗口，加载
`index.html?view=overlay`（或独立 overlay.html），全部选项开箱即用。

### 2.2 系统级拖放：事件链已经通到前端

Windows 上 WebView2 的 HWND 自带 OLE drop target；Wails 把它翻译成
`events.Common.WindowFilesDropped`，载荷含文件路径数组与
`DropTargetDetails`（落点坐标）：

- 处理入口：`pkg/application/webview_window.go:1629 handleDragAndDropMessage`
  （`ctx.setDroppedFiles(filenames)` + `DropTargetDetails`）；
- Go 侧订阅：`window.OnWindowEvent(events.Common.WindowFilesDropped, ...)`；
- 前端订阅：`@wailsio/runtime` 的 file-drop 已在用——`frontend/src/wails.js`
  的 `onFileDrop`（注释：「系统级拖放事件，拿到的是绝对路径数组」），
  主窗口现在就是这么收拖进来的文件的。

关键点：drop target 挂在**窗口 HWND** 上，悬浮窗是真实窗口，所以从
Explorer / 浏览器 / 邮件客户端拖过来都能接住，与来源应用无关。

### 2.3 单实例与发送链路：全部复用

拖入悬浮窗 → 等价于 `--send <路径>` 的启动意图：现有 `launchIntent{paths}`
→ 单实例转发 → `EventOpenFiles` 前端渲染清单的链路原样可用；
群发走 `SendFilesMany`，一气呵成。

## 3. 风险与边界（逐条核过）

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 拖放命中悬浮窗时会激活窗口、抢走源应用焦点 | 拖拽体验突兀 | Wails 未暴露 `WS_EX_NOACTIVATE`；原型里试 `WindowDidMoveDebounceMS` 与焦点事件观察，若确实难受则评估给 Wails 提一个小 PR（加一个 Windows 选项） |
| 独占全屏（游戏/演示放映）时悬浮窗不可见 | 该场景下功能自然缺席 | 可接受：托盘与热键仍是兜底 |
| UAC 提权窗口（任务管理器等）→ 普通进程窗口间拖放被 UIPI 拦截 | 从提权窗口拖不出来 | 系统级限制，无解，文档说明即可 |
| Wayland 下置顶与全局定位不可靠 | Linux 端不可用 | v1 明确「Windows/macOS only」，Linux 继续用右键菜单 |
| 多显示器 / 混合 DPI 下吸附位置漂移 | 吸入区跑到错误的屏幕边缘 | 用 `screen_windows.go` 的每屏 DPI 接口取目标屏工作区；原型必须含双屏用例 |
| 第二个 WebView 窗口的内存 | 同一进程内多窗口不额外起浏览器进程，增量可控（约 30-60 MB） | 上线前用任务管理器实测 |
| 全屏自绘窗口（PowerPoint 放映）置顶层级竞争 | 偶发盖不上 | 接受；`AlwaysOnTop` 在常规桌面场景足够 |

## 4. 原型验证清单（半天，真机 Windows 一次）

1. 第二窗口 + Frameless + AlwaysOnTop + Transparent + WindowMask 圆角条，
   确认 Win10/Win11 渲染正常（透明不糊边）。
2. 从 Explorer 拖 1 个文件到悬浮窗 → `WindowFilesDropped` 收到路径数组。
3. 拖拽过程中悬浮窗是否抢焦点（决定要不要给 Wails 提 NOACTIVATE 选项）。
4. 悬浮窗设置「隐藏」后 `Hide()`，从托盘菜单唤回。
5. 双显示器：吸附左缘副屏时坐标换算是否正确（DPI 150% 主屏 + 100% 副屏）。
6. 任务管理器看内存增量。

全过 → 排正式工（预估 Go 侧 ~100 行 + 前端 overlay 页 ~200 行 + 设置项）；
第 2 条不过 → 立即止损，放弃该特性（替代方案没有更便宜的：Wails 的
`SystemTray` 没有任何文件拖放事件，「拖到托盘图标」在 v3.0.0 源码里确认不可行）。

## 5. 结论

- **可行**：能力全部在 Wails v3.0.0 的公开选项与事件里，无需 fork。
- **先原型后排工**：唯一必须真机确认的是「拖放命中 + 焦点行为」，
  源码层面无法推演手感。
- 工作量级：原型半天；正式实现 2-3 天（含设置项、吸附动画、i18n、双屏 DPI）。
