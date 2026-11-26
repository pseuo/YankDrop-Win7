package main

// 「ui」子命令：Win7 版图形界面。
//
// 它把聊天、网盘、传输装进一个只绑定 127.0.0.1 的本地页面，浏览器打开
// 即用。Go 1.20 是 Win7 上的构建工具链，界面通过系统浏览器呈现。
// 协议由共享的 internal 包实现，浏览器页面通过本机 HTTP / SSE 与服务通信。
//
// 与 recv 的分工：recv 是给脚本 / 服务器用的无界面接收端；ui 是 Win7 的
// 常驻交互形态，接收默认开启，浏览器页面显示进度、聊天并管理网盘。
//
// 三种启动形态（--minimized / --silent 供开机自启用，见 internal/autostart）：
//   - 默认：起界面并打开浏览器；
//   - --minimized：起界面但不主动弹浏览器（开机自启的默认形态）；
//   - --silent：只开接收与聊天，不开浏览器、不打启动横幅。

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/yankdrop/client/internal/autostart"
	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/instance"
	"github.com/yankdrop/client/internal/logging"
	"github.com/yankdrop/client/internal/webui"
)

func cmdUI(args []string) error {
	fs := flag.NewFlagSet("ui", flag.ExitOnError)
	cfg := webui.LoadConfig()
	addr := fs.String("addr", fmt.Sprintf("127.0.0.1:%d", webui.DefaultUIPort),
		"本地界面监听地址（只对本机开放）")
	name := fs.String("name", "", "局域网里显示的设备名（默认沿用已保存设置或主机名）")
	dest := fs.String("dest", "", "文件保存目录（默认沿用已保存设置或 Downloads）")
	port := fs.Int("port", 0, "QUIC 传输监听端口（0 = 自动分配）")
	noOpen := fs.Bool("no-open", false, "启动后不自动打开浏览器")
	minimized := fs.Bool("minimized", false, "启动界面但不自动打开浏览器（开机自启的默认形态）")
	silent := fs.Bool("silent", false, "只开接收与聊天：不打开浏览器，也不打印启动信息")
	autostartFlag := fs.String("autostart", "",
		"设置开机自启：on / off（on 时按 --minimized/--silent 的形态写入启动项）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*name) != "" {
		cfg.DeviceName = strings.TrimSpace(*name)
	}
	if strings.TrimSpace(*dest) != "" {
		cfg.DestDir = *dest
	}
	if *port > 0 {
		cfg.ListenPort = *port
	}
	if !strings.HasPrefix(*addr, "127.0.0.1") && !strings.HasPrefix(*addr, "localhost") {
		return errors.New("ui 只允许绑定本机回环地址（127.0.0.1 / localhost）——" +
			"这套管理页面不应对局域网开放")
	}
	if _, _, err := net.SplitHostPort(*addr); err != nil {
		return fmt.Errorf("--addr 需要是 host:port 形式：%w", err)
	}
	// --silent 蕴含不打开浏览器、不打横幅；两个开关并存时 silent 说了算。
	headless := *silent
	openBrowser := !*noOpen && !*minimized && !headless

	// 日志设施：轮转文件落在配置目录 logs/ 下，同时写 stderr。
	// 打不开文件也只是退化为 stderr，不影响启动。
	if closeLog := logging.Init(); closeLog != nil {
		defer closeLog()
	}

	// --autostart on/off：改完就退出，不启动界面。
	if v := strings.ToLower(strings.TrimSpace(*autostartFlag)); v != "" {
		return applyAutostart(v, *minimized, headless)
	}

	logging.Info("ui 启动", "addr", *addr, "version", cliVersion)

	cfgDir, err := config.Dir()
	if err != nil {
		return fmt.Errorf("无法确定配置目录：%w", err)
	}

	// 单实例：同一份配置目录只允许一个 ui。第二个实例不抢端口，
	// 而是把浏览器指向已有实例——双击第二次的人看到的是同一个界面，
	// 而不是「端口被占用」。
	lock, fresh, err := instance.Acquire(cfgDir)
	if err != nil {
		return fmt.Errorf("单实例锁不可用：%w", err)
	}
	if !fresh {
		// 已有实例：尽力把浏览器指过去。地址文件可能还没写完（对方刚
		// 启动），短暂等一下；拿不到就只说一句，不阻塞。
		if prev := waitForURL(cfgDir, 3*time.Second); prev != "" {
			fmt.Printf("拽一下已经在运行：%s\n", prev)
			if openBrowser {
				if err := webui.OpenInBrowser(prev); err != nil {
					fmt.Printf("打开浏览器失败，请手动访问上面的地址\n")
				}
			}
		} else {
			fmt.Println("拽一下已经在运行（未能读到界面地址；请检查任务栏或托盘）")
		}
		return nil
	}
	defer lock.Release()
	// 先清地址再放锁：defer 是后进先出，ClearURL 注册在 Release 之后，
	// 所以它先执行——否则新实例刚写好地址就被旧实例删掉。
	defer instance.ClearURL(cfgDir)

	svc := webui.New(cfg)
	url, err := svc.Start(*addr)
	if err != nil {
		return err
	}
	defer svc.Stop()

	// 地址文件写在拿到锁之后：只有持锁的实例会写，后来者读到的
	// 必然是本实例的。
	if err := instance.WriteURL(cfgDir, url); err != nil {
		logging.Warn("界面地址落盘失败", "err", err.Error())
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if !headless {
		fmt.Printf("\x1b[36m拽一下 · 图形界面（浏览器版）\x1b[0m  v%s\n", cliVersion)
		fmt.Printf("  界面      %s\n", url)
		fmt.Printf("  设备名    %s\n", cfg.DeviceName)
		fmt.Printf("  身份码    %s\n", webui.ShortFingerprint(svc.Fingerprint()))
		fmt.Printf("  保存到    %s\n", cfg.DestDir)
		fmt.Printf("  聊天      与局域网里的其他 Win7 客户端互通\n")
		fmt.Printf("  网盘      在页面「网盘」页开启后出二维码\n")
		fmt.Println()
		fmt.Println("  浏览器页面保持开着即可；按 Ctrl+C 退出。")
	}

	if openBrowser && runtime.GOOS == "windows" {
		if err := webui.OpenInBrowser(url); err != nil && !headless {
			fmt.Printf("  \x1b[33m自动打开浏览器失败，请手动访问上面的地址\x1b[0m\n")
		}
	}

	<-ctx.Done()
	if !headless {
		fmt.Println("\n已退出")
	}
	return nil
}

// waitForURL 等已有实例的地址文件出现，最多等 timeout。
// 双击两次的间隔通常远小于 3 秒，而卡住第二个进程 3 秒对用户
// 没有感知成本；超过就只提示一句，不阻塞。
func waitForURL(dir string, timeout time.Duration) string {
	deadline := time.Now().Add(timeout)
	for {
		if u := instance.ReadURL(dir); u != "" {
			return u
		}
		if !time.Now().Before(deadline) {
			return ""
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// applyAutostart 处理 --autostart on/off。
func applyAutostart(v string, minimized, silent bool) error {
	switch v {
	case "on", "enable", "1", "true":
		exe, err := os.Executable()
		if err != nil {
			return fmt.Errorf("无法确定可执行文件路径：%w", err)
		}
		// 没指定形态时用默认的 minimized：开机时把界面起起来，但
		// 不跟用户抢焦点。
		mode := autostart.ModeMinimized
		if silent {
			mode = autostart.ModeSilent
		} else if minimized {
			mode = autostart.ModeMinimized
		}
		if err := autostart.Enable(exe, mode); err != nil {
			return fmt.Errorf("写入开机启动项失败：%w", err)
		}
		fmt.Printf("已开启开机自启（形态：%s）\n", mode)
		return nil
	case "off", "disable", "0", "false":
		if err := autostart.Disable(); err != nil {
			return fmt.Errorf("移除开机启动项失败：%w", err)
		}
		fmt.Println("已关闭开机自启")
		return nil
	default:
		return fmt.Errorf("--autostart 只接受 on / off，收到「%s」", v)
	}
}
