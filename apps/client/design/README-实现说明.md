# YankDrop 桌面客户端 · 实现说明

> 玻璃风格 GUI，Wails v3 + Go 1.26，与纯 CLI 版并存。
> 设计稿见本目录 `Go客户端-设计方案.md`，原型见 `prototype.html`。

---

## 目录

```
apps/client/
├── cmd/yankdrop/          # 原纯 CLI（保持不动）
├── cmd/yankdrop-gui/      # ★ Wails v3 入口 main.go + dist/(embed 前端产物)
├── internal/desktop/      # ★ Service：把 discovery/transfer 封装给前端
├── internal/{discovery,transfer,api}/  # 原有内核，零改动
├── frontend/              # ★ 前端（原生 HTML/CSS/JS + vite）
│   ├── index.html
│   ├── src/{main.js,wails.js,styles.css}
│   ├── src/bindings/      # wails3 生成，勿手改
│   └── dist/              # vite 产物 → 同步到 cmd/yankdrop-gui/dist
├── go.mod / go.sum        # 已加入 github.com/wailsapp/wails/v3 v3.0.0
└── design/                # 设计交付（本目录）
```

## 一键命令（项目根目录执行）

```bash
npm run client:ui:build    # 构建前端并自动同步到 embed 目录
npm run client:gui:bindings# 需要时重新生成 Go→JS bindings
npm run client:gui:build   # 编译 GUI 二进制 apps/client/yankdrop-gui.exe
npm run client:gui:dev     # 前端热更新（vite :5173）
```

> Go 未进 PATH 的机器：先把 `C:\Program Files\Go\bin` 加入 PATH。
> 国内网络：设 `GOPROXY=https://goproxy.cn,direct`。

## 关键实现点

- **玻璃分层**：Windows 11/10 用 `BackgroundTypeTranslucent` + 系统亚克力；macOS 用 `MacBackdropLiquidGlass`（旧版自动回退）；前端 CSS `backdrop-filter` 叠加；Win7 通过 `data-glass="static"` 切静态玻璃。
- **前后端通信**：前端 `wails.js` 优先调用 `wails3` 生成的 bindings（ByID），缺失时回退 `Call.ByName`；进度/设备/接收状态走 `app.Event.Emit` → `Events.On`。
- **传输层零改动**：`desktop.Service` 直接调用现有 `transfer.Send/Listen` 与 `discovery.Browse/Advertise`，语义与 CLI 一致（只走局域网直传，不突然降级中转）。
- **浏览器预览**：无 Wails runtime 时 `wails.js` 自动切 mock 数据，可直接 `npm run client:gui:dev` 用浏览器看 UI。

## 已知边界 / 待办

1. **Win7 出包**：需打包 WebView2 Runtime **109 固定版**（110+ 不支持 Win7），前端自动静态玻璃降级。
2. **窗口最小化/最大化/关闭**：macOS 隐藏自绘控件用系统 traffic light；Windows/Linux 走 `Runtime.Window.*`。
3. **安装包/签名**：NSIS 安装包在 release CI 中自动产出（tag 触发，见 `.github/workflows/client-release.yml`）；MSIX 需签名证书，当前交付便携 zip + 未签名 NSIS。

> 历史备注（均已解决，留作时间线）：设置持久化（settings.json 原子落盘）、
> CLI 编译（`cmd/yankdrop` 已实现 send/recv/list/login/logout/whoami/push 全套，
> `push` 支持 `--resume` 断点续传）曾列于此，现全部落地。

## 版本单一源

版本号收敛到 `internal/version`（`var Version`，ldflags 可覆盖）：

- mDNS 广播 appv、CLI `version` 子命令、GUI 更新检查、诊断报告全部引用它；
- release CI 按 tag 注入：`-X github.com/yankdrop/client/internal/version.Version=$tag`；
- Windows 资源 `info.json` 由 `go run ./tools/syncversion` 同步（CI 用 `-check` 校验一致性）；
- 此前「mdns.go 0.6.0 / README 0.6.2 / info.json 0.1.0 / 产物 v0.3.0」四处打架的问题由此终结。

## 日志

`internal/logging`：slog + 轮转文件（单文件 5 MB、保留 7 份），落盘
`%AppData%/yankdrop/logs/`。设置页有「打开日志文件夹」入口。只记事件与错误，
不记文件名与对端设备名——排障需要的是「哪一步失败、为什么」。

---

## 打包（2026-11-16 已产出 Windows 包）

**Windows（本机已验证产出）**：
```powershell
powershell -ExecutionPolicy Bypass -File apps/client/build-package.ps1
```
产物：`apps/client/release/YankDrop-Windows-x64-v0.3.0.zip`（7.47MB），内含：
- `YankDrop.exe`（15MB，带品牌图标 + 版本号 0.3.0 + Win7/8/10/11 兼容清单）
- `MicrosoftEdgeWebView2Setup.exe`（1.7MB，Win7/未装运行时机器先跑这个）
- `README.txt`（使用说明）、`VERSION`

已实测：包内 exe 双击启动正常、窗口存活、内存 ~28MB。

**macOS / Linux（需在对应平台运行，本机无法交叉产出系统 WebView）**：
```bash
cd apps/client
bash build-package.sh mac          # macOS → .app / .dmg
bash build-package.sh linux        # Linux → 二进制 / AppImage / deb
```
前置：Go 1.26+ / wails3 CLI / Xcode CLT(mac) 或 GTK4+WebKitGTK(Linux)。
完整构建骨架（Taskfile、图标、NSIS、DMG、nfpm 配置）已就位于 `cmd/yankdrop-gui/build/`。

**Win7 说明**：WebView2 110+ 不再支持 Win7，引导器会自动选择合适的固定版（109）；前端检测到无 `backdrop-filter` 时切静态玻璃，功能一致。

**验证状态**：go vet / go build / 实机启动 / wails3 doctor / bindings 生成 / vite build / 浏览器 UI / Windows 打包 + 包内 exe 实机启动 —— 全部通过（2026-11-16）。
