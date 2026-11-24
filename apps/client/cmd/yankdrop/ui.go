package main

// 「ui」子命令：Win7 版图形界面。
//
// 它把聊天、网盘、传输装进一个只绑定 127.0.0.1 的本地页面，浏览器打开
// 即用。Go 1.20 是 Win7 上的构建工具链，界面通过系统浏览器呈现。
// 协议由共享的 internal 包实现，浏览器页面通过本机 HTTP / SSE 与服务通信。
//
// 与 recv 的分工：recv 是给脚本 / 服务器用的无界面接收端；ui 是 Win7 的
// 常驻交互形态，接收默认开启，浏览器页面显示进度、聊天并管理网盘。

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

	svc := webui.New(cfg)
	url, err := svc.Start(*addr)
	if err != nil {
		return err
	}
	defer svc.Stop()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Printf("\x1b[36m拽一下 · 图形界面（浏览器版）\x1b[0m  v%s\n", cliVersion)
	fmt.Printf("  界面      %s\n", url)
	fmt.Printf("  设备名    %s\n", cfg.DeviceName)
	fmt.Printf("  身份码    %s\n", webui.ShortFingerprint(svc.Fingerprint()))
	fmt.Printf("  保存到    %s\n", cfg.DestDir)
	fmt.Printf("  聊天      与局域网里的其他 Win7 客户端互通\n")
	fmt.Printf("  网盘      在页面「网盘」页开启后出二维码\n")
	fmt.Println()
	fmt.Println("  浏览器页面保持开着即可；按 Ctrl+C 退出。")

	if !*noOpen && runtime.GOOS == "windows" {
		if err := webui.OpenInBrowser(url); err != nil {
			fmt.Printf("  \x1b[33m自动打开浏览器失败，请手动访问上面的地址\x1b[0m\n")
		}
	}

	<-ctx.Done()
	fmt.Println("\n已退出")
	return nil
}
