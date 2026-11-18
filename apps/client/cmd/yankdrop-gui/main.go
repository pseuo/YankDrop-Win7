// Command yankdrop-gui 是「拽一下」的 Wails v3 桌面客户端入口。
//
// 与纯 CLI 版（cmd/yankdrop）并存：两者共用 internal/discovery 与
// internal/transfer，本入口只负责把内核包装成玻璃风格 GUI。
//
// 跨平台玻璃策略见 apps/client/design/Go客户端-设计方案.md：
//   - Windows 11/10：WebView2 + CSS backdrop-filter（窗口材质实验性开启）
//   - macOS 26+：原生 Liquid Glass / vibrancy 材质
//   - Linux：GTK4 合成器模糊，无合成器时静态降级
//
// Win7 不在这个入口的覆盖范围里，也覆盖不了：Wails v3 要求 Go 1.26，
// 而 Go 1.21 起 PE 子系统版本就是 10.0，Win7 加载器直接拒绝启动。
// Win7 用户走 build-win7.sh 那条 Go 1.20 的 CLI 构建线。
package main

import (
	"embed"
	"log"
	"os"
	"runtime"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/desktop"
)

//go:embed all:dist
var assets embed.FS

/**
 * extractSendPaths 解析 `--send <路径...>` 启动参数。
 *
 * 这是「资源管理器右键 → 用 YankDrop 发送」的落点：装一个右键菜单项，
 * 命令行传 `yankdrop-gui.exe --send "%1"`。单实例锁会把参数转发给
 * 已在运行的实例，于是窗口被叫到前台、待传清单里已经躺好那些文件。
 */
func extractSendPaths(args []string) []string {
	for i, a := range args {
		if a == "--send" {
			if i+1 < len(args) {
				return args[i+1:]
			}
			return nil
		}
		if strings.HasPrefix(a, "--send=") {
			rest := strings.TrimPrefix(a, "--send=")
			out := []string{rest}
			out = append(out, args[i+1:]...)
			return out
		}
	}
	return nil
}

func main() {
	// 主 goroutine 的 panic：先上报（若用户开了崩溃上报）再重新抛出，
	// 保持崩溃语义不变。GUI 的界面回调 panic 由 Wails 自行处理，
	// 这里兜的是应用生命周期层面的崩溃。见 internal/crash。
	defer crash.Recover("gui")

	// 升级重启：必须等旧进程退出（单实例锁释放）后再去拿锁，
	// 否则新进程会把启动参数转发给旧实例然后自杀，最终零个实例在跑。
	// 详见 upgrade_wait.go。必须在 application.New（单实例锁在这里获取）之前。
	waitForUpgradeParent()

	svc := desktop.NewService()
	// 系统通知 service：到件弹窗 + 点击「打开所在目录」。
	notifier := notifications.New()

	// 首帧背景色与原生标题栏配色都跟随已保存的主题：
	//  - 浅色模式下别先闪一块黑再等前端接管；
	//  - 标题栏硬编码 Dark 时，浅色桌面上会出现一条纯黑标题栏压在白界面上。
	// auto 交给系统，跟系统一致。
	saved := svc.GetSettings()
	canvas := application.NewRGB(10, 13, 18) // 石墨蓝画布
	winTheme := application.SystemDefault
	switch saved.Theme {
	case "dark":
		winTheme = application.Dark
	case "light":
		winTheme = application.Light
		canvas = application.NewRGB(238, 242, 247) // #eef2f7
	default: // auto
		canvas = application.NewRGB(238, 242, 247)
	}

	app := application.New(application.Options{
		Name:        "拽一下 YankDrop",
		Description: "局域网文件直传 · 不经服务器",
		Services: []application.Service{
			application.NewService(svc),
			application.NewService(notifier),
		},
		Assets: application.AssetOptions{
			Handler: application.BundledAssetFileServer(assets),
		},
		/**
		 * 单实例：第二个进程把参数转给已在运行的那个然后自己退出。
		 *
		 * 不加的话，双击两次会得到两个托盘图标、两条 mDNS 广播
		 * （实例名含端口所以不报错，看起来只是「多了一个自己」），
		 * 而关窗/退出只关掉其中一个，用户会以为程序没退干净。
		 */
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: "com.yankdrop.desktop",
			ExitCode: 0,
			OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
				if paths := extractSendPaths(data.Args); len(paths) > 0 {
					if _, err := svc.QueueFiles(paths); err != nil {
						log.Printf("转发待传文件失败：%v", err)
					}
				}
				svc.ShowMainWindow()
			},
		},
		Mac: application.MacOptions{
			// 关窗不退出：由托盘常驻接管（Service 里的 WindowClosing hook 决定
			// 隐藏还是真退出）。ApplicationShouldTerminate... 必须为 false。
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		Windows: application.WindowsOptions{
			DisableQuitOnLastWindowClosed: true,
		},
		Linux: application.LinuxOptions{
			DisableQuitOnLastWindowClosed: true,
		},
	})

	// 注入 app / 通知 service：Service 需要它们发事件、弹对话框、弹通知。
	svc.SetApp(app)
	svc.SetNotifier(notifier)

	// 启动参数里的待传文件（右键菜单 / 命令行）。
	if paths := extractSendPaths(os.Args); len(paths) > 0 {
		if _, err := svc.QueueFiles(paths); err != nil {
			log.Printf("读取启动参数里的文件失败：%v", err)
		}
	}

	// 自定义标题栏：Windows / Linux 去掉原生标题栏，改由前端 .titlebar 绘制；
	// macOS 保留原生红绿灯（MacTitleBarHiddenInset），不套这一套窗口按钮。
	// 注意别用 WS_POPUP 那种裸 frameless：Wails 的 Windows 实现会保留
	// DWM 动画、贴靠与四边缩放边框，只裁掉标题栏——正好是我们要的。
	frameless := runtime.GOOS != "darwin"

	mainWindow := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            desktop.WindowTitle(saved.Language),
		Name:             "main",
		Frameless:        frameless,
		Width:            1180,
		Height:           760,
		MinWidth:         900,
		MinHeight:        600,
		InitialPosition:  application.WindowCentered,
		BackgroundColour: canvas,
		URL:              "/",
		// 生产默认关掉 DevTools。要在现场调试就设 YANKDROP_DEVTOOLS=1，
		// 而不是让每个用户都能 F12 打开控制台改页面状态。
		DevToolsEnabled: os.Getenv("YANKDROP_DEVTOOLS") == "1",
		/**
		 * 原生文件拖放必须显式打开，并且目标元素要带 data-file-drop-target。
		 *
		 * WebView2 里 HTML5 drop 事件的 File 对象**没有 path**（那是 Electron 加的），
		 * 只靠 `e.dataTransfer.files` 只能拿到文件名，后端 os.Open 必然失败。
		 * 打开这个开关后，Wails 会走系统级拖放、把绝对路径通过
		 * common:WindowFilesDropped 事件交给前端。
		 */
		EnableFileDrop: true,

		// 窗口材质：Win11 走 Mica/Acrylic 与前端 CSS 玻璃叠加；Win10 纯色
		//（半透明会让 DWM 画坏原生标题栏；现在 Win10 也走无边框，但材质策略保留，
		// 见 bgtype_windows.go）。更早的系统跑不了这个二进制，不必再分档。
		BackgroundType: windowBackgroundType(),
		Windows: application.WindowsWindow{
			BackdropType: application.Auto,
			Theme:        winTheme,
			// 让 WebView2 原生接管 app-region:drag 的命中测试：
			// 没有它，自定义标题栏能拖动但贴靠/双击最大化会失灵。
			NonClientRegionSupport: frameless,
		},

		// macOS 原生玻璃材质：Liquid Glass（macOS 15+，旧版自动回退到半透明）
		// 与前端 CSS 玻璃叠加出 vibrancy。
		Mac: application.MacWindow{
			Backdrop:                application.MacBackdropLiquidGlass,
			TitleBar:                application.MacTitleBarHiddenInset,
			InvisibleTitleBarHeight: 52,
		},
	})
	svc.AttachWindow(mainWindow)

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
