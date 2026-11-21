package desktop

// 桌面常驻运行时：把「关窗缩托盘 + 开机自启 + 到件通知 + 一键打开目录」
// 集中管理，让客户端从「打开→扫描→发送→关闭」的工具变成 AirDrop 式的基础设施。
//
// Wails v3 相关 API 均在本机 v3.0.0 源码核实过：
//   - app.SystemTray.New() / SetMenu / AttachWindow
//   - app.Autostart.Enable / Disable / IsEnabled
//   - notifications.New() + SendNotificationWithActions + OnNotificationResponse
//   - window.RegisterHook(events.Common.WindowClosing, ...) + event.Cancel()

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/yankdrop/client/internal/crash"
)

const incomingCategory = "yankdrop-incoming"
const openFolderAction = "open-folder"

// desktopRuntime 持有托盘/通知实例与设置快照。所有对 Wails UI 对象的访问
// 都在 Setup 之后（app.Run 阶段），设置快照用 mu 保护避免数据竞争。
type desktopRuntime struct {
	mu       sync.Mutex
	settings SettingsDTO

	app      *application.App
	window   application.Window
	notifier *notifications.NotificationService
	tray     *application.SystemTray

	autostartItem *application.MenuItem
	notifyItem    *application.MenuItem
	receiveItem   *application.MenuItem
	trayItem      *application.MenuItem
	// 语言切换时要改标签的菜单项：托盘菜单是原生对象，前端翻译不到它。
	openItem *application.MenuItem
	destItem *application.MenuItem
	quitItem *application.MenuItem

	// menu 是托盘主菜单；recentMenu 是「最近收到」子菜单。
	// 子菜单条目随收件变化重建，重建后要重新 SetMenu 才会在系统里刷新。
	menu         *application.Menu
	recentMenu   *application.Menu
	lanShareItem *application.MenuItem
	// trayUnread 记住托盘图标当前是不是「未读态」，避免无变化的 SetIcon。
	trayUnread bool
	// trayIconKind 是托盘图标当前态（normal/unread/dnd）：SetIcon 走原生调用，
	// 按 kind 去重，状态没变就不换图（syncTrayIcon）。
	trayIconKind string
	// driveItem 是托盘里的「网盘共享」勾选项。
	driveItem *application.MenuItem
	// hotkeys 记录已注册的全局热键（动作 → 加速键），便于设置变更时先注销。
	hotkeys map[string]string
}

func newDesktopRuntime(s SettingsDTO) *desktopRuntime {
	return &desktopRuntime{settings: s}
}

// SetNotifier 注入通知 service（由 main 创建并注册到 application.Services）。
//
//wails:ignore
func (s *Service) SetNotifier(n *notifications.NotificationService) {
	s.runtime.mu.Lock()
	s.runtime.notifier = n
	s.runtime.mu.Unlock()
}

// AttachWindow 注入主窗口，供托盘「打开主窗口」与关窗拦截使用。
//
//wails:ignore
func (s *Service) AttachWindow(w application.Window) {
	s.runtime.mu.Lock()
	s.runtime.window = w
	s.runtime.mu.Unlock()
}

// Setup 在 ServiceStartup 阶段对接 Wails 生命周期：托盘菜单、通知回调、关窗拦截。
//
//wails:ignore
func (s *Service) SetupDesktop() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	app := r.app
	if app == nil {
		// 兜底：即便调用方漏了 SetApp 的运行时同步，也从 Service 上取一次。
		app = s.app
		r.app = app
	}
	window := r.window
	notifier := r.notifier
	settings := r.settings
	r.mu.Unlock()

	if app == nil {
		return
	}

	// 窗口关闭：常驻开启时隐藏到托盘而非退出（退出统一走托盘菜单）。
	if window != nil {
		window.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
			r.mu.Lock()
			minimize := r.settings.MinimizeToTray
			r.mu.Unlock()
			if minimize {
				// 常驻：关窗只隐藏到托盘，接收/发现循环继续在后台跑。
				e.Cancel()
				window.Hide()
			} else {
				// 非常驻：窗口关闭即退出整个进程（否则 DisableQuitOnLastWindowClosed
				// 会让进程空转在后台，用户以为卡死）。
				app.Quit()
			}
		})
	}

	// 通知 service：注册「打开目录」动作分类 + 点击回调。
	if notifier != nil {
		s.registerNotificationCategory(notifier, settings.Language)
		notifier.OnNotificationResponse(func(result notifications.NotificationResult) {
			if result.Error != nil || result.Response.ActionIdentifier == "" {
				return
			}
			// 点击通知/动作 → 打开收件目录（路径放在 Data 里，会回填到 UserInfo）。
			if p, ok := result.Response.UserInfo["path"].(string); ok && p != "" {
				openInFileManager(p)
			}
			/**
			 * 公告通知：把窗口拉到前台，并让前端把这条公告重新展示出来。
			 *
			 * 为什么不能只靠「显示窗口」：公告可能已经被用户关掉（本地已读），
			 * 点通知的意图是「我要看这条」——所以额外发一个带着 id 的事件，
			 * 前端据此无视已读状态把它再摆出来。
			 */
			if noticeID, ok := result.Response.UserInfo["noticeId"].(string); ok && noticeID != "" {
				r.mu.Lock()
				w := r.window
				r.mu.Unlock()
				if w != nil {
					w.Show().Focus()
				}
				s.emit(EventNoticeOpen, noticeID)
			}
			if result.Response.ActionIdentifier == openFolderAction ||
				result.Response.ActionIdentifier == notifications.DefaultActionIdentifier {
				r.mu.Lock()
				w := r.window
				r.mu.Unlock()
				if w != nil {
					w.Show().Focus()
				}
			}
		})
	}

	// 系统托盘。
	// 图标必须显式设置：不给图标时 Windows 会退回 Wails 的占位图（或者干脆
	// 是个空白格子），用户看到的就是「说有托盘，怎么没有」。
	r.mu.Lock()
	already := r.tray != nil
	r.mu.Unlock()
	if already {
		return // 重复调用时别叠出第二个图标
	}

	tray := app.SystemTray.New()
	tray.SetIcon(trayIconPNG)
	tray.SetTooltip(msg(normalizeLanguage(settings.Language), "拽一下 · YankDrop · 局域网直传（后台常驻）", "YankDrop · direct LAN transfer (running in background)"))

	showWindow := func() {
		r.mu.Lock()
		w := r.window
		r.mu.Unlock()
		if w != nil {
			w.Show().Focus()
		}
	}

	menu := s.buildTrayMenu(tray, normalizeLanguage(settings.Language))
	tray.SetMenu(menu)

	// 左键点图标 = 把主窗口叫回来；右键 = 菜单。
	// 不挂 AttachWindow：主窗口是常规大窗，挂到托盘后点一下会贴着任务栏弹出，
	// 用起来别扭，反而像个坏掉的小面板。
	tray.OnClick(showWindow)
	tray.OnDoubleClick(showWindow)
	tray.OnRightClick(func() { tray.OpenMenu() })

	r.mu.Lock()
	r.tray = tray
	r.app = app
	r.mu.Unlock()

	// 用启动时的设置同步一次自启状态（勾选态 + 系统注册）。
	s.applyRuntimeSettings(settings)
	// 全局热键：按设置注册（主开关 + 各动作加速键）。
	s.syncHotkeys(settings)
}

/**
 * buildTrayMenu 重建整个托盘菜单。
 *
 * 为什么整建而不是「只更新子菜单」：多数平台不会因为子菜单对象被改动就刷新
 * 原生菜单，只改对象的话用户看到的是上一次的列表（点了会打开错误的文件）。
 * 整菜单重建 + SetMenu 是唯一在所有平台都可靠的做法；托盘菜单本来就轻，
 * 重建成本可以忽略。
 *
 * 同时它也是语言切换的落点：所有标签都在这里按 lang 取值，
 * 不必再维护一堆 `xxxItem.SetLabel`（那样每加一项都要记得补一行）。
 */
func (s *Service) buildTrayMenu(tray *application.SystemTray, lang string) *application.Menu {
	r := s.runtime
	menu := application.NewMenu()

	showWindow := func() {
		r.mu.Lock()
		w := r.window
		r.mu.Unlock()
		if w != nil {
			w.Show().Focus()
		}
	}

	r.mu.Lock()
	settings := r.settings
	r.mu.Unlock()

	openItem := menu.Add(msg(lang, "打开主窗口", "Open window")).OnClick(func(_ *application.Context) { showWindow() })
	/**
	 * 「跳到未读会话」：人不在窗口前时，托盘是唯一能看到「有人找我」的地方。
	 *
	 * 只在真的有未读时出现（菜单顺序在「打开主窗口」之上——这是此刻
	 * 最紧急的动作），点名未读最多的那个会话，点一下 = 窗口到前台 +
	 * 直接打开那个会话（openChatFromTray → chat:open 事件）。
	 */
	if u := s.ChatUnreadState(); u.Total > 0 {
		top := u.Items[0]
		who := top.Name
		if who == "" {
			who = shortKey(top.ID)
		}
		label := fmt.Sprintf(msg(lang, "未读 %d 条：%s", "%d unread: %s"), u.Total, truncateLabel(who, 20))
		menu.Add(label).OnClick(func(_ *application.Context) { s.openChatFromTray(top.ID) })
	}
	/**
	 * 「正在传输」：与未读项同一个设计模式——条件出现，回答此刻最该知道的事。
	 *
	 * 传输通常意味着「再等一下再走」，人不在窗口前时托盘是唯一能瞥到的地方。
	 * 禁用项：它是状态展示不是动作。最多点名 3 笔，其余报总数；进度由
	 * trayTaskProgress 按 1 秒节流触发整建（tray_transfer.go），不会逐帧刷菜单。
	 */
	if tasks := s.trayTaskSnapshot(); len(tasks) > 0 {
		for i, t := range tasks {
			if i == 3 && len(tasks) > 3 {
				menu.Add(fmt.Sprintf(msg(lang, "… 还有 %d 个传输", "… and %d more"), len(tasks)-3)).SetEnabled(false)
				break
			}
			menu.Add(trayTransferLabel(lang, t)).SetEnabled(false)
		}
	}
	// 「新版本可用」：与未读项同级的条件项。数据来自最近一次检查的缓存
	// （release.go cacheUpdateInfo）——菜单整建可能在任意 goroutine 里触发，
	// 这里绝不现场发网络请求。点击 = 后台下载校验替换重启（installUpdateFromTray）。
	if info, ok := s.cachedUpdateInfo(); ok && info.HasUpdate {
		menu.Add(fmt.Sprintf(msg(lang, "新版本 v%s 可用（点击安装）", "Update v%s available (click to install)"), info.LatestVersion)).OnClick(func(_ *application.Context) {
			s.installUpdateFromTray()
		})
	}
	destItem := menu.Add(msg(lang, "打开收件目录", "Open inbox")).OnClick(func(_ *application.Context) {
		r.mu.Lock()
		dest := r.settings.DestDir
		r.mu.Unlock()
		openInFileManager(dest)
	})

	// 「最近收到」：AirDrop 之后最常见的动作是「刚才那个文件在哪」。
	recent := menu.AddSubmenu(msg(lang, "最近收到", "Recently received"))
	shown := 0
	all := loadHistory()
	for i := len(all) - 1; i >= 0 && shown < 8; i-- {
		rec := all[i]
		if rec.Direction != "recv" || !rec.OK || len(rec.Paths) == 0 {
			continue
		}
		p := rec.Paths[0]
		recent.Add(truncateLabel(rec.FileName, 42)).OnClick(func(_ *application.Context) {
			_ = revealInFileManager(p)
		})
		shown++
	}
	if shown == 0 {
		recent.Add(msg(lang, "暂无", "Nothing yet")).SetEnabled(false)
	}

	// 「最近发送」：与「最近收到」对称的另一半。「刚才发给谁了什么」和
	// 「刚才收到什么」是同一个频度的动作，记录里本来就写着方向，只是
	// 托盘此前只露了接收一半。点击 = 在文件管理器里定位源文件（再发一次
	// 的起点），没有源路径（文本等临时条目）就只展示不可点。
	recentSent := menu.AddSubmenu(msg(lang, "最近发送", "Recently sent"))
	sentShown := 0
	for i := len(all) - 1; i >= 0 && sentShown < 8; i-- {
		rec := all[i]
		if rec.Direction != "send" || !rec.OK {
			continue
		}
		label := truncateLabel(rec.FileName, 30)
		if rec.Peer != "" {
			label = fmt.Sprintf("%s → %s", label, truncateLabel(rec.Peer, 16))
		}
		if len(rec.Paths) == 0 || rec.Paths[0] == "" {
			recentSent.Add(label).SetEnabled(false)
		} else {
			p := rec.Paths[0]
			recentSent.Add(label).OnClick(func(_ *application.Context) {
				_ = revealInFileManager(p)
			})
		}
		sentShown++
	}
	if sentShown == 0 {
		recentSent.Add(msg(lang, "暂无", "Nothing yet")).SetEnabled(false)
	}

	/**
	 * 「把剪贴板发给 X」：全局热键的菜单版本。
	 *
	 * 热键解决的是「手不离键盘」，这一项解决的是「记得有这功能」——
	 * 一个只有快捷键、菜单里找不到入口的能力，用户永远不会发现。
	 * 标签里带上设备名，顺便回答了「上次发给了谁」。
	 */
	lastPeer := s.lastPeerLabel()
	clipLabel := msg(lang, "把剪贴板发给上次那台设备", "Send clipboard to the last device")
	if lastPeer != "" {
		clipLabel = fmt.Sprintf(msg(lang, "把剪贴板发给 %s", "Send clipboard to %s"), truncateLabel(lastPeer, 22))
	}
	clipItem := menu.Add(clipLabel).OnClick(func(_ *application.Context) {
		if err := s.SendClipboardToLastPeer(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "发送失败：", "Couldn't send: ")+err.Error())
		}
	})
	clipItem.SetEnabled(lastPeer != "")

	/**
	 * 「发送剪贴板到…」：把「发给上次那台」泛化成 N 台。
	 *
	 * 上面的单项只记住最后一次的目标，换人对就是「先开窗口选一遍」。
	 * 这里把在线设备列出来，点一下 = 剪贴板直发——热键的高频场景
	 * （复制就发）之外，补上「偶尔换人发」的低频路径。
	 * 设备列表来自 mDNS 快照（ListDevices，已按名字排序）；一个人都没有时
	 * 给禁用项说明原因，而不是一个点不开的空子菜单。
	 */
	sendSub := menu.AddSubmenu(msg(lang, "发送剪贴板到…", "Send clipboard to…"))
	devices := s.ListDevices()
	sentTo := 0
	for _, p := range devices {
		addr := p.Addr
		if addr == "" {
			addr = p.ID
		}
		if addr == "" {
			continue
		}
		name := p.DisplayName
		if name == "" {
			name = p.Name
		}
		if name == "" {
			name = addr
		}
		sendSub.Add(truncateLabel(name, 26)).OnClick(func(_ *application.Context) {
			if err := s.sendClipboardTo(addr); err != nil {
				s.emit(EventToast, msg(s.currentLang(), "发送失败：", "Couldn't send: ")+err.Error())
			}
		})
		sentTo++
	}
	if sentTo == 0 {
		sendSub.Add(msg(lang, "没有在线设备", "No devices nearby")).SetEnabled(false)
	}

	menu.AddSeparator()
	notifyItem := menu.AddCheckbox(msg(lang, "到件通知", "Notify on receive"), settings.NotifyOnReceive).OnClick(func(_ *application.Context) {
		s.toggleSetting(func(cur SettingsDTO) SettingsDTO {
			cur.NotifyOnReceive = !cur.NotifyOnReceive
			return cur
		})
	})
	// 暂停接收：托盘里直接能停，不用把主窗口叫回来找那个按钮。
	// 排查「为什么没网也能被投递」「开会时不想被打断」都靠它。
	receiveItem := menu.AddCheckbox(msg(lang, "接收文件", "Receive files"), s.isReceiving()).OnClick(func(_ *application.Context) {
		if s.isReceiving() {
			s.StopReceive()
		} else if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "开启接收失败：", "Couldn't start receiving: ")+err.Error())
		}
	})
	/**
	 * 接收三态：在线 / 勿扰 / 隐身。
	 *
	 * 「接下来一小时谁都别发我」是会议与演示前的临时意图，托盘是唯一
	 * 不用切回主窗口就能满足它的地方。勾选态由整菜单重建时按当前设置
	 * 生成，SetReceiveMode 内部会再触发一次重建，两下合起来菜单永远是
	 * 真实状态。
	 */
	receiveMode := s.currentReceiveMode()
	modeSub := menu.AddSubmenu(msg(lang, "接收状态", "Receive mode"))
	modeSub.AddCheckbox(msg(lang, "在线", "Online"), receiveMode == ReceiveModeOnline).OnClick(func(_ *application.Context) {
		_ = s.SetReceiveMode(ReceiveModeOnline)
	})
	modeSub.AddCheckbox(msg(lang, "勿扰（自动拒收投递）", "Do not disturb (decline drops)"), receiveMode == ReceiveModeDND).OnClick(func(_ *application.Context) {
		_ = s.SetReceiveMode(ReceiveModeDND)
	})
	modeSub.AddCheckbox(msg(lang, "隐身（不广播，仍可发送）", "Invisible (stop advertising, sending works)"), receiveMode == ReceiveModeInvisible).OnClick(func(_ *application.Context) {
		_ = s.SetReceiveMode(ReceiveModeInvisible)
	})
	// 定时勿扰的托盘指示：时段配置了就露出来——「为什么刚才拒收了」需要
	// 一个当场就能看到的答案。生效中加标记，未生效只报时段。
	if settings.QuietHours.Enabled {
		quietLabel := msg(lang, "定时勿扰 ", "Scheduled do-not-disturb ") +
			settings.QuietHours.Start + "–" + settings.QuietHours.End
		if quietActive(settings.QuietHours, time.Now()) {
			quietLabel += msg(lang, "（生效中）", " (active)")
		}
		modeSub.Add(quietLabel).SetEnabled(false)
	}
	/**
	 * 「勿扰 1 小时」：三态给了开关，定时勿扰给了节奏，这一项补上
	 * 「接下来一小时谁都别发我」——会议/演示前临时意图的一键版本。
	 * 布防期间显示恢复点，另给「立即恢复在线」撤防；用户中途手动切走
	 * （隐身/在线）时计时器到点不再拉扯（dnd_snooze.go）。
	 */
	if armed, until := s.dndSnoozeState(); armed {
		modeSub.Add(fmt.Sprintf(msg(lang, "勿扰中，%s 自动恢复在线", "Do not disturb — back online at %s"), until.Format("15:04"))).SetEnabled(false)
		modeSub.Add(msg(lang, "立即恢复在线", "Back online now")).OnClick(func(_ *application.Context) {
			_ = s.SetReceiveMode(ReceiveModeOnline)
		})
	} else {
		modeSub.Add(msg(lang, "勿扰 1 小时（到点自动恢复）", "Do not disturb for 1 hour (auto-restore)")).OnClick(func(_ *application.Context) {
			s.armDndSnooze(DndSnoozeDuration)
		})
	}
	autostartItem := menu.AddCheckbox(msg(lang, "开机自启", "Launch at login"), settings.Autostart).OnClick(func(_ *application.Context) {
		s.toggleSetting(func(cur SettingsDTO) SettingsDTO {
			cur.Autostart = !cur.Autostart
			return cur
		})
	})
	// 暂停/恢复手机互传，省得为了一次会议把主窗口翻出来。
	receiveOn := s.GetLanShare().Active
	lanShareItem := menu.AddCheckbox(msg(lang, "手机互传页面", "Phone transfer page"), receiveOn).OnClick(func(_ *application.Context) {
		if s.GetLanShare().Active {
			_ = s.StopLanShare()
		} else if _, err := s.StartLanShare(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "手机互传开启失败：", "Couldn't start the phone page: ")+err.Error())
		}
		_ = tray
		s.refreshTrayRecent()
	})
	// 「复制手机互传地址」：手机侧最大的摩擦是把 http://192.168.x.x:port
	// 一字不差输进去。页面开着就给一条一键复制——点完直接去手机粘贴。
	share := s.GetLanShare()
	if share.Active && share.URL != "" {
		menu.Add(msg(lang, "复制手机互传地址", "Copy phone page link")).OnClick(func(_ *application.Context) {
			s.copyTrayText(share.URL)
		})
	}
	// 网盘共享：与互传同级的常驻开关。没选共享目录时开启会报
	// drive-no-dir，toast 里引导去主窗口选目录。
	driveOn := s.GetDrive().Active
	driveItem := menu.AddCheckbox(msg(lang, "网盘共享", "Drive sharing"), driveOn).OnClick(func(_ *application.Context) {
		if s.GetDrive().Active {
			_ = s.StopDrive()
		} else if _, err := s.StartDrive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "网盘开启失败（先在「网盘」页选个文件夹）：", "Couldn't start the drive (pick a folder on the Drive page first): ")+err.Error())
		}
		_ = tray
		s.refreshTrayRecent()
	})
	// 「复制网盘链接」：与互传地址同一套动作；链接里带访问令牌，
	// 复制即是拿走入口——所以只在共享开启时出现。
	drive := s.GetDrive()
	if drive.Active && drive.URL != "" {
		menu.Add(msg(lang, "复制网盘链接", "Copy drive link")).OnClick(func(_ *application.Context) {
			s.copyTrayText(drive.URL)
		})
	}

	menu.AddSeparator()
	// 「检查更新」：后台检查 + toast 回声（checkUpdateFromTray），完成后
	// 菜单里会出现/移除上面的「新版本可用」条件项。
	menu.Add(msg(lang, "检查更新", "Check for updates")).OnClick(func(_ *application.Context) {
		s.checkUpdateFromTray()
	})
	// 「导出诊断信息」：报障的人恰恰最不想翻窗口找入口。导出成功顺手
	// 在文件管理器里定位报告——出口一步到位，剩下的只是把文件发出去。
	menu.Add(msg(lang, "导出诊断信息", "Export diagnostics")).OnClick(func(_ *application.Context) {
		crash.Guard("diag-export-tray", func() {
			if p, err := s.ExportDiagnostics(); err == nil && p != "" {
				_ = revealInFileManager(p)
			}
		})
	})
	// 语言：托盘菜单是原生对象，前端 i18n 翻译不到它——这里给一个与
	// 设置页等效的切换点。SetSettings 落盘后 applyLanguageChrome 会按
	// 新语言整建菜单、换提示与窗口标题。
	langSub := menu.AddSubmenu(msg(lang, "语言 / Language", "Language / 语言"))
	langSub.AddRadio(msg(lang, "中文", "中文"), lang == LangZH).OnClick(func(_ *application.Context) {
		s.switchLanguage(LangZH)
	})
	langSub.AddRadio(msg(lang, "English", "English"), lang == LangEN).OnClick(func(_ *application.Context) {
		s.switchLanguage(LangEN)
	})

	menu.AddSeparator()
	quitItem := menu.Add(msg(lang, "退出", "Quit")).OnClick(func(_ *application.Context) {
		s.quitFromTray()
	})

	// 菜单对象的登记必须在锁内：applyRuntimeSettings / syncTrayReceive 会并发
	// 读这些字段（SetChecked），而 buildTrayMenu 由 refreshTrayRecent 在任意
	// goroutine 里触发。无锁写 + 有锁读是数据竞争（-race 必报），
	// 还可能让别的 goroutine 拿到一个「建了一半」的菜单对象去操作。
	r.mu.Lock()
	r.openItem = openItem
	r.destItem = destItem
	r.recentMenu = recent
	r.notifyItem = notifyItem
	r.receiveItem = receiveItem
	r.autostartItem = autostartItem
	r.lanShareItem = lanShareItem
	r.driveItem = driveItem
	r.quitItem = quitItem
	r.menu = menu
	r.mu.Unlock()
	return menu
}

// refreshTrayRecent 在收件 / 设置变化后刷新托盘菜单。
func (s *Service) refreshTrayRecent() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	tray := r.tray
	lang := normalizeLanguage(r.settings.Language)
	r.mu.Unlock()
	if tray == nil {
		return
	}
	// 图标与菜单一起同步：勿扰/未读的图标变化都在这条路径上收口，
	// 不必给 SetReceiveMode、勿扰哨兵、聊天未读各自补一行换图调用。
	s.syncTrayIcon()
	tray.SetMenu(s.buildTrayMenu(tray, lang))
}

/**
 * syncTrayIcon 按当前状态选托盘图标：未读 > 勿扰 > 常态。
 *
 * 未读是「有人找我」（最紧急，红点）；勿扰是「我现在会拒收」——手动勿扰
 * 与定时勿扰生效中一并算进来，因为对「为什么别人发不过来」的回答不该
 * 区分这两种来源。kind 在 runtime 里去重：SetIcon 走一次原生调用，
 * 状态没变不为它买单。
 */
func (s *Service) syncTrayIcon() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	unread := r.trayUnread
	r.mu.Unlock()

	kind := "normal"
	if unread {
		kind = "unread"
	} else if mode := s.currentReceiveMode(); mode == ReceiveModeDND || (mode == ReceiveModeOnline && s.quietActiveNow()) {
		kind = "dnd"
	}

	r.mu.Lock()
	changed := r.trayIconKind != kind
	r.trayIconKind = kind
	tray := r.tray
	r.mu.Unlock()
	if tray == nil || !changed {
		return
	}
	switch kind {
	case "unread":
		tray.SetIcon(trayUnreadPNG)
	case "dnd":
		tray.SetIcon(trayDNDPNG)
	default:
		tray.SetIcon(trayIconPNG)
	}
}

/**
 * quitFromTray 托盘「退出」：有在途传输时先问一句。
 *
 * 传输进行中被杀掉，对端看到的是一笔「连接断了」的失败记录；而托盘
 * 退出恰恰最容易在人没看窗口时点到。没有在途传输时静默退出——
 * 常驻工具的退出不该多一次无意义的确认。
 */
func (s *Service) quitFromTray() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	app := r.app
	r.mu.Unlock()
	if app == nil {
		return
	}
	if n := s.activeTransferCount(); n > 0 {
		lang := s.currentLang()
		dlg := app.Dialog.Question().
			SetTitle(msg(lang, "仍有传输在进行", "Transfers still in progress")).
			SetMessage(fmt.Sprintf(msg(lang,
				"有 %d 个传输还没完成。现在退出会让对方收到一条失败记录，确定要退出吗？",
				"%d transfer(s) haven't finished. Quitting now will fail them on the other side. Quit anyway?"), n))
		quitBtn := dlg.AddButton(msg(lang, "退出", "Quit")).OnClick(func() { app.Quit() })
		quitBtn.SetAsDefault()
		dlg.AddButton(msg(lang, "取消", "Cancel")).SetAsCancel()
		dlg.Show()
		return
	}
	app.Quit()
}

// activeTransferCount 返回在途传输笔数（收发合计，含发文本）。
// s.active 由 addActive/dropActive 维护，生命周期与传输完全一致。
func (s *Service) activeTransferCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.active)
}

// copyTrayText 把一段文本写进系统剪贴板并回一句 toast。
// 托盘「复制地址」两条目的共用落点：点了要有「成了」的回声——
// 否则手机那边粘贴不出来时，人只会以为刚才没点上。
func (s *Service) copyTrayText(text string) {
	if s.app == nil {
		return
	}
	lang := s.currentLang()
	if !s.app.Clipboard.SetText(text) {
		s.emit(EventToast, msg(lang, "复制失败", "Couldn't copy to the clipboard"))
		return
	}
	s.emit(EventToast, msg(lang, "已复制，到手机上粘贴即可", "Copied — paste it on your phone"))
}

// switchLanguage 托盘语言子菜单的落点：走统一的 SetSettings 落盘 + 生效
// 路径（applyRuntimeSettings 检测到语言变化会整建菜单、换提示与窗口标题）。
// 选中当前语言 = 无操作，不白白落盘一次。
func (s *Service) switchLanguage(lang string) {
	s.toggleSetting(func(cur SettingsDTO) SettingsDTO {
		if normalizeLanguage(cur.Language) == lang {
			return cur
		}
		cur.Language = lang
		return cur
	})
}

// truncateLabel 按「字符数」截断菜单标签（中文按字节截会切出乱码）。
func truncateLabel(s string, n int) string {
	if s == "" {
		return "—"
	}
	rs := []rune(s)
	if len(rs) <= n {
		return s
	}
	return string(rs[:n]) + "…"
}

/**
 * syncHotkeys 按设置注册/注销全局热键。
 *
 * 主开关 HotkeyEnabled 管三个动作：
 *   - 剪贴板（默认 Ctrl+Shift+V）：把剪贴板发给上次那台设备——局域网传文件
 *     最高频的一次动作（复制一段配置、一个链接、一个验证码）；
 *   - 呼出主窗口（默认 Ctrl+Shift+Y）；
 *   - 截图（默认 Ctrl+Shift+A）：呼出窗口并进入聊天截图的框选流程——
 *     截图的前半段（框选）在前端画布上，热键只能把它拉起来。
 *
 * 每个动作的加速键可在设置里改（空 = 不注册该动作）。注册失败
 * （常见于被其他程序占用）只发 toast，绝不阻断启动。
 */
func (s *Service) syncHotkeys(v SettingsDTO) {
	r := s.runtime
	if r == nil || r.app == nil || r.app.GlobalShortcut == nil {
		return
	}

	type binding struct {
		accel string
		fn    func()
	}
	bindings := map[string]binding{}
	if v.HotkeyEnabled {
		bindings["clipboard"] = binding{accel: "CmdOrCtrl+Shift+V", fn: func() { s.SendClipboardToLastPeer() }}
		if v.HotkeyShow != "" {
			bindings["show"] = binding{accel: v.HotkeyShow, fn: func() { s.ShowMainWindow() }}
		}
		if v.HotkeyShot != "" {
			bindings["shot"] = binding{accel: v.HotkeyShot, fn: func() {
				s.ShowMainWindow()
				s.emit(EventShotHotkey, true)
			}}
		}
	}

	r.mu.Lock()
	registered := r.hotkeys
	r.mu.Unlock()

	// 先注销不再需要的：设置变化 = 全量重注册（加速键可能改了）。
	for action, accel := range registered {
		want, keep := bindings[action]
		if keep && want.accel == accel {
			continue
		}
		_ = r.app.GlobalShortcut.Unregister(accel)
		delete(registered, action)
	}
	if registered == nil {
		registered = map[string]string{}
	}
	for action, b := range bindings {
		if _, already := registered[action]; already {
			continue // 未变化的已在上面跳过注销
		}
		if err := r.app.GlobalShortcut.Register(b.accel, b.fn); err != nil {
			// 被别的程序占用是常见情况，不该阻断启动。
			s.emit(EventToast, msg(s.currentLang(), "全局热键注册失败（可能被其他程序占用）：",
				"Couldn't register the global shortcut (maybe taken): ")+err.Error())
			continue
		}
		registered[action] = b.accel
	}
	r.mu.Lock()
	r.hotkeys = registered
	r.mu.Unlock()
}

// validAccel 校验一个全局热键加速键（Wails GlobalShortcut 的格式）。
// 允许空串（= 未设置）；非空时必须形如 修饰键(+修饰键)*+单键，
// 单键是一位字母或数字——覆盖本功能的全部合法输入，拒绝随手乱填。
func validAccel(a string) bool {
	if a == "" {
		return true
	}
	parts := strings.Split(a, "+")
	if len(parts) < 2 || len(parts) > 5 {
		return false
	}
	last := parts[len(parts)-1]
	if len(last) != 1 || !isAccelKey(last[0]) {
		return false
	}
	for _, p := range parts[:len(parts)-1] {
		switch p {
		case "CmdOrCtrl", "Ctrl", "Alt", "Shift", "Super":
		default:
			return false
		}
	}
	return true
}

func isAccelKey(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

/**
 * applyLanguageChrome 把语言变化同步到 Go 侧创建的原生 UI。
 *
 * 覆盖三处：托盘菜单（整菜单重建）、托盘提示、窗口标题、通知动作标题。
 * 前端文案由 i18n.js 负责，这里只管前端翻译不到的原生对象。
 *
 * 托盘菜单改成「整建」而不是逐项 SetLabel：逐项更新时每加一个菜单项都要
 * 记得在这里补一行，漏一次就是「主界面英文、托盘中文」的半截状态。
 */
func (s *Service) applyLanguageChrome(v SettingsDTO) {
	r := s.runtime
	if r == nil {
		return
	}
	lang := normalizeLanguage(v.Language)

	r.mu.Lock()
	tray := r.tray
	window := r.window
	notifier := r.notifier
	r.mu.Unlock()

	if tray != nil {
		tray.SetTooltip(msg(lang, "拽一下 · YankDrop · 局域网直传（后台常驻）", "YankDrop · direct LAN transfer (running in background)"))
		tray.SetMenu(s.buildTrayMenu(tray, lang))
	}
	if window != nil {
		window.SetTitle(msg(lang, "拽一下 YankDrop", "YankDrop"))
	}
	if notifier != nil {
		s.registerNotificationCategory(notifier, lang)
	}
}

// registerNotificationCategory 注册（或按新语言重建）到件通知的动作分类。
func (s *Service) registerNotificationCategory(n *notifications.NotificationService, lang string) {
	_ = n.RegisterNotificationCategory(notifications.NotificationCategory{
		ID: incomingCategory,
		Actions: []notifications.NotificationAction{
			{ID: openFolderAction, Title: msg(lang, "打开所在目录", "Open folder")},
		},
	})
}

// toggleSetting 从当前设置派生新值并走统一的 SetSettings 落盘 + 生效路径。
func (s *Service) toggleSetting(mutate func(SettingsDTO) SettingsDTO) {
	s.mu.Lock()
	next := mutate(s.settings)
	s.mu.Unlock()
	if err := s.SetSettings(next); err != nil {
		s.emit(EventToast, msg(s.currentLang(), "设置保存失败：", "Couldn't save settings: ")+err.Error())
	}
}

// applyRuntimeSettings 把设置里的常驻项同步到系统：自启注册、托盘勾选态。
// 由 SetSettings 在保存后调用；任何平台失败都不阻断设置本身。
func (s *Service) applyRuntimeSettings(v SettingsDTO) {
	r := s.runtime
	if r == nil {
		return // 单测里直接构造 Service 时没有运行时
	}
	r.mu.Lock()
	prevLang := normalizeLanguage(r.settings.Language)
	r.settings = v
	app := r.app
	autoItem := r.autostartItem
	notifyItem := r.notifyItem
	r.mu.Unlock()

	// 语言变了就把原生 UI（托盘菜单、提示、窗口标题、通知动作）一起换掉。
	// 不换的话会出现「主界面英文、托盘中文」，看起来像只切了一半。
	if prevLang != normalizeLanguage(v.Language) {
		s.applyLanguageChrome(v)
	}

	if autoItem != nil {
		autoItem.SetChecked(v.Autostart)
	}
	if notifyItem != nil {
		notifyItem.SetChecked(v.NotifyOnReceive)
	}

	if app == nil || app.Autostart == nil {
		return
	}
	enabled, err := app.Autostart.IsEnabled()
	if err == nil && enabled == v.Autostart {
		return
	}
	if v.Autostart {
		err = app.Autostart.Enable()
	} else {
		err = app.Autostart.Disable()
	}
	if err != nil {
		s.emit(EventToast, msg(s.currentLang(), "开机自启设置未生效：", "Launch-at-login didn't apply: ")+err.Error())
	}
}

// notifyIncoming 收到文件后弹系统通知，Data.path 供点击时打开目录。
func (s *Service) notifyIncoming(fileCount int, firstFile, dest, peerName string, textOnly bool, texts []string) {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	enabled := r.settings.NotifyOnReceive
	notifier := r.notifier
	r.mu.Unlock()
	if !enabled || notifier == nil {
		return
	}

	lang := s.currentLang()
	from := ""
	if peerName != "" {
		from = msg(lang, "（来自 "+peerName+"）", " (from "+peerName+")")
	}
	body := msg(lang,
		fmt.Sprintf("收到 %d 个文件%s，已存到收件目录", fileCount, from),
		fmt.Sprintf("Received %d file(s)%s — saved to your inbox", fileCount, from))
	switch {
	case textOnly && len(texts) > 0:
		// 文本已经在剪贴板里了，通知只需要告诉用户「是这段话」。
		preview := strings.TrimSpace(texts[0])
		if r := []rune(preview); len(r) > 60 {
			preview = string(r[:60]) + "…"
		}
		body = msg(lang, "已放进剪贴板：", "Copied to clipboard: ") + preview
	case fileCount == 1 && firstFile != "":
		body = firstFile + from + msg(lang, "\n已存到 ", "\nSaved to ") + dest
	}

	err := notifier.SendNotificationWithActions(notifications.NotificationOptions{
		ID:         fmt.Sprintf("incoming-%d", time.Now().UnixNano()),
		Title:      msg(lang, "拽一下 · 收到文件", "YankDrop · files received"),
		Body:       body,
		CategoryID: incomingCategory,
		Data:       map[string]interface{}{"path": dest},
	})
	if err != nil {
		s.emit(EventToast, msg(lang, "通知发送失败：", "Couldn't send notification: ")+err.Error())
	}
}

func (s *Service) isReceiving() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.receiving
}

// syncTrayReceive 把「接收文件」勾选态与真实状态对齐。
func (s *Service) syncTrayReceive(active bool) {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	item := r.receiveItem
	r.mu.Unlock()
	if item != nil {
		item.SetChecked(active)
	}
}

// openInFileManager 用系统文件管理器打开目录（跨平台）。
func openInFileManager(path string) {
	if path == "" {
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer", path)
	case "darwin":
		cmd = exec.Command("open", path)
	default:
		cmd = exec.Command("xdg-open", path)
	}
	_ = cmd.Start()
}

/**
 * revealInFileManager 在文件管理器里「定位」一个路径。
 *
 * 与 openInFileManager 的区别：传入的是文件时，要选中它而不是打开所在目录。
 * Windows 的 explorer 语义很怪——`/select,` 与路径必须是**同一个参数**，
 * 分开传会变成「打开我的文档」，所以这里拼成一个字符串。
 */
func revealInFileManager(path string) error {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		// 文件不存在（被清理/移走）时退化为打开父目录，至少给个可用的落点。
		openInFileManager(path)
		return nil
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer", "/select,"+path)
	case "darwin":
		cmd = exec.Command("open", "-R", path)
	default:
		cmd = exec.Command("xdg-open", filepath.Dir(path))
	}
	return cmd.Start()
}
