// Command yankdrop 是「拽一下」的原生客户端。
//
// 它解决的是浏览器版本做不好的两件事：
//  1. **零输入发现对端**：同一片局域网里自动看到对方，不用扫码、不用发链接
//  2. **大文件跑满带宽**：QUIC 在丢包链路上比 TCP 稳得多，也不占浏览器内存
//
// 但它**不替代**浏览器版本，两者分工明确：
//   - 浏览器版：零安装、有账号与审计、任何网络下都能用
//   - 客户端版：同网时走 QUIC 直连（文件一个字节都不过服务器）
//
// 跨网场景以前只有一条路：明确报错，让人改用网页版。
// 现在多了一条**由用户显式选择**的路：`yankdrop push` 用个人访问令牌
// 走服务器中转。两条路的区别必须由用户自己决定，而不是由客户端猜——
// 用户选择 `send`，图的就是「文件不出局域网」；选 `push`，就是明说要走服务器。
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/transfer"
)

// version 与 discovery.mDNS 广播的 appv 同源，改一处即可。
const version = discovery.AppVersion

func main() {
	// 主 goroutine 的 panic：先上报（若用户开了崩溃上报）再重新抛出，
	// 保持崩溃语义不变（退出码 / 崩溃日志一个不少）。见 internal/crash。
	defer crash.Recover("cli")
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "\x1b[31m拽不动：\x1b[0m%s\n", err)
		os.Exit(1)
	}
}

func run() error {
	// 子命令：send / recv / list / version
	if len(os.Args) < 2 {
		usage()
		return nil
	}

	switch os.Args[1] {
	case "send":
		return cmdSend(os.Args[2:])
	case "recv":
		return cmdRecv(os.Args[2:])
	case "list":
		return cmdList(os.Args[2:])
	case "login":
		return cmdLogin(os.Args[2:])
	case "logout":
		return cmdLogout(os.Args[2:])
	case "whoami":
		return cmdWhoami(os.Args[2:])
	case "push":
		return cmdPush(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Printf("yankdrop %s\n", version)
		return nil
	case "help", "-h", "--help":
		usage()
		return nil
	default:
		usage()
		return fmt.Errorf("未知命令「%s」", os.Args[1])
	}
}

func usage() {
	out := os.Stdout
	fmt.Fprint(out, `拽一下 YankDrop 原生客户端 `+version+`

用法：
  同网直连（文件不经过服务器）：
    yankdrop send <文件...>      把文件拽给同一片局域网里的另一台设备
    yankdrop recv [目录]         等着接收（默认存到当前目录）
    yankdrop list                看看局域网里有哪些设备在等

  跨网中转（走服务器，需要访问令牌）：
    yankdrop login               保存访问令牌（在网页版「设置 → 访问令牌」建）
    yankdrop push <文件...>      上传到服务器，对方打开链接就能取
    yankdrop whoami              看看当前令牌是谁、有什么权限
    yankdrop logout              清除本机保存的令牌

  yankdrop version             版本号

两条通道的区别：
  send 只在同一片局域网内工作，文件一个字节都不过服务器；
  push 走服务器中转，任何网络下都能用，但文件会落在服务器上（到期销毁）。

  客户端不会替你选。想「不经过服务器」就用 send，想「跨网也能传」就用 push。

环境变量：
  YANKDROP_TOKEN   访问令牌（优先级高于本机保存的那把）
  YANKDROP_SERVER  服务器地址（优先级低于 --server）

`)
}

/* ─────────────── recv ─────────────── */

func cmdRecv(args []string) error {
	fs := flag.NewFlagSet("recv", flag.ExitOnError)
	port := fs.Int("port", 0, "QUIC 监听端口（0 = 自动分配）")
	name := fs.String("name", defaultDeviceName(), "局域网里显示的设备名")
	dest := fs.String("dest", ".", "文件保存目录")
	quiet := fs.Bool("quiet", false, "不打印进度")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		*dest = fs.Arg(0)
	}

	absDest, err := filepath.Abs(*dest)
	if err != nil {
		return fmt.Errorf("解析目标目录失败：%w", err)
	}
	if err := os.MkdirAll(absDest, 0o755); err != nil {
		return fmt.Errorf("创建目标目录失败：%w", err)
	}

	server, err := transfer.Listen(fmt.Sprintf(":%d", *port))
	if err != nil {
		return err
	}
	defer func() { _ = server.Close() }()

	// 从实际监听地址里取端口（传 0 时由系统分配）
	actualPort := portFromAddr(server.Addr())

	instance := fmt.Sprintf("%s-%d", sanitizeInstance(*name), actualPort)
	// 带上证书指纹：对端据此校验身份，GUI 也能显示「这台设备可信」。
	adv, err := discovery.Advertise(instance, *name, actualPort, transfer.CertificateFingerprint())
	if err != nil {
		return fmt.Errorf("无法在局域网广播自己：%w\n（检查防火墙是否放行 mDNS/5353 与端口 %d）", err, actualPort)
	}
	defer adv.Stop()

	fmt.Printf("\x1b[36m等着拽过来\x1b[0m  %s\n", *name)
	fmt.Printf("  保存在  %s\n", absDest)
	fmt.Printf("  已广播  %s:%d（局域网内其他设备能看见你）\n", discovery.ServiceType, actualPort)
	fmt.Printf("  身份码  %s\n", transfer.ShortFingerprint(transfer.CertificateFingerprint()))
	fmt.Print("  按 Ctrl+C 退出\n\n")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	for {
		res, err := server.Receive(ctx, absDest, progressPrinter(*quiet))
		if err != nil {
			if errors.Is(err, context.Canceled) {
				fmt.Print("\n已停止等待\n")
				return nil
			}
			fmt.Fprintf(os.Stderr, "\x1b[33m这次没收成：\x1b[0m%s\n", err)
			// 单次失败不该退出：接收端应当能连续收多个发送方的文件
			continue
		}

		fmt.Printf("\n\x1b[32m收完了\x1b[0m  %d 个文件 · %s · %s\n",
			res.FileCount, humanBytes(res.TotalBytes), res.Duration.Round(time.Millisecond))
		switch {
		case res.Verified:
			fmt.Println("  sha256 已与发送方核对一致")
		default:
			fmt.Println("  \x1b[33m本次未完成校验\x1b[0m（对端可能提前退出）")
		}
		// 文本条目（对方发的是「一段话」）：CLI 不碰系统剪贴板，直接打印出来。
		for _, text := range res.Texts {
			fmt.Printf("\n  收到文本：\n  %s\n", strings.ReplaceAll(strings.TrimRight(text, "\n"), "\n", "\n  "))
		}
		fmt.Println()
	}
}

/* ─────────────── send ─────────────── */

func cmdSend(args []string) error {
	fs := flag.NewFlagSet("send", flag.ExitOnError)
	to := fs.String("to", "", "目标设备名（留空则自动选第一个发现的）")
	wait := fs.Duration("wait", 30*time.Second, "等待对端出现的最长时间")
	quiet := fs.Bool("quiet", false, "不打印进度")
	// flag 包在第一个非 flag 参数处停止，所以用它解析完再拿文件列表
	if err := fs.Parse(args); err != nil {
		return err
	}

	paths := fs.Args()
	if len(paths) == 0 {
		return errors.New("要给点什么才能拽：yankdrop send <文件...>")
	}

	entries, err := collectFiles(paths)
	if err != nil {
		return err
	}

	var total int64
	for _, e := range entries {
		total += e.Size
	}

	fmt.Printf("准备拽 %d 个文件 · %s\n", len(entries), humanBytes(total))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	browser, err := discovery.Browse(ctx)
	if err != nil {
		return fmt.Errorf("无法搜索局域网：%w\n（检查防火墙是否放行 mDNS/5353）", err)
	}
	defer browser.Close()

	fmt.Printf("正在局域网里找设备（最多等 %s）……\n", *wait)
	peer, err := findPeer(ctx, browser, *to, *wait)
	if err != nil {
		return err
	}
	if peer == nil {
		return discovery.ErrNoPeer
	}
	if !peer.Compatible() {
		return fmt.Errorf("对方「%s」协议版本是 %q，本机是 %q，无法互通", peer.Name, peer.Version, discovery.ProtocolVersion)
	}

	fmt.Printf("找到 \x1b[36m%s\x1b[0m  %s\n\n", peer.Name, peer.Addr())

	// 带上 mDNS 广播的指纹：对端如果不是「刚才广播的那台」，握手就会失败。
	// 老客户端不广播 fp，此时为空串，行为退化为不校验（与 0.4 一致）。
	from, _ := os.Hostname()
	res, err := transfer.SendWithOptions(ctx, peer.Addr(), entries, transfer.SendOptions{
		ExpectedFingerprint: peer.Fingerprint,
		FromName:            from,
	}, progressPrinter(*quiet))
	if err != nil {
		return err
	}

	fmt.Printf("\n\x1b[32m拽过去了\x1b[0m  %d 个文件 · %s · %s\n",
		res.FileCount, humanBytes(res.TotalBytes), res.Duration.Round(time.Millisecond))
	if res.Verified {
		fmt.Println("  sha256 已与对方核对一致")
	} else if len(res.Mismatches) > 0 {
		fmt.Printf("  \x1b[31m内容不一致：\x1b[0m")
		for i, idx := range res.Mismatches {
			if i > 0 {
				fmt.Print("、")
			}
			fmt.Print(entries[idx].Name)
		}
		fmt.Println()
		return errors.New("校验没通过，建议重传")
	} else {
		fmt.Println("  \x1b[33m本次未完成校验\x1b[0m（对方没回摘要）")
	}
	return nil
}

// findPeer 按名字找对端；名字为空时取第一个。
func findPeer(ctx context.Context, b *discovery.Browser, want string, timeout time.Duration) (*discovery.Peer, error) {
	deadline := time.After(timeout)
	// 先看已发现的集合，可能对端早就上线了
	for _, p := range b.Set() {
		if want == "" || strings.EqualFold(p.Name, want) {
			peer := p
			return &peer, nil
		}
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline:
			return nil, nil
		case err := <-b.Errors():
			return nil, fmt.Errorf("mDNS 搜索出错：%w", err)
		case p := <-b.Events():
			if want == "" || strings.EqualFold(p.Name, want) {
				peer := p
				return &peer, nil
			}
		}
	}
}

/* ─────────────── list ─────────────── */

func cmdList(args []string) error {
	fs := flag.NewFlagSet("list", flag.ExitOnError)
	wait := fs.Duration("wait", 3*time.Second, "扫描时长")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	browser, err := discovery.Browse(ctx)
	if err != nil {
		return err
	}
	defer browser.Close()

	fmt.Printf("扫描局域网 %s ……\n", *wait)
	time.Sleep(*wait)

	peers := browser.Set()
	if len(peers) == 0 {
		fmt.Println("没发现其他设备。")
		fmt.Println("  确认对方已运行 yankdrop recv，且两台设备在同一片局域网里。")
		return nil
	}

	fmt.Printf("\n找到 %d 台：\n", len(peers))
	for _, p := range peers {
		compat := ""
		if !p.Compatible() {
			compat = fmt.Sprintf("  \x1b[33m(协议 %q，不兼容)\x1b[0m", p.Version)
		}
		fmt.Printf("  %-20s %-22s%s\n", p.Name, p.Addr(), compat)
	}
	return nil
}

/* ─────────────── 辅助 ─────────────── */

// collectFiles 展开路径（支持目录递归）并校验可读性。
func collectFiles(paths []string) ([]transfer.FileEntry, error) {
	var out []transfer.FileEntry
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			return nil, fmt.Errorf("找不到「%s」：%w", p, err)
		}
		if info.IsDir() {
			// 目录：递归收集文件，名字保留相对路径以便接收端还原结构
			err := filepath.Walk(p, func(path string, fi os.FileInfo, walkErr error) error {
				if walkErr != nil {
					return walkErr
				}
				if fi.IsDir() {
					return nil
				}
				rel, err := filepath.Rel(filepath.Dir(p), path)
				if err != nil {
					rel = fi.Name()
				}
				out = append(out, transfer.FileEntry{
					Name: filepath.ToSlash(rel),
					Path: path,
					Size: fi.Size(),
				})
				return nil
			})
			if err != nil {
				return nil, fmt.Errorf("遍历目录「%s」失败：%w", p, err)
			}
			continue
		}
		out = append(out, transfer.FileEntry{
			Name: info.Name(),
			Path: p,
			Size: info.Size(),
		})
	}
	if len(out) == 0 {
		return nil, errors.New("没有可发送的文件")
	}
	return out, nil
}

// progressPrinter 返回一个进度回调。用 \r 原地刷新，避免刷屏。
func progressPrinter(quiet bool) func(transfer.Progress) {
	if quiet {
		return nil
	}
	last := time.Now()
	var lastBytes int64
	return func(p transfer.Progress) {
		now := time.Now()
		// 120ms 节流：更频繁只会让终端卡
		if now.Sub(last) < 120*time.Millisecond && p.BytesDone != p.BytesTotal {
			return
		}
		rate := 0.0
		if dt := now.Sub(last).Seconds(); dt > 0 {
			rate = float64(p.BytesDone-lastBytes) / dt
		}
		last = now
		lastBytes = p.BytesDone

		pct := 0.0
		if p.BytesTotal > 0 {
			pct = float64(p.BytesDone) / float64(p.BytesTotal) * 100
		}
		name := p.FileName
		if len(name) > 28 {
			name = "…" + name[len(name)-27:]
		}
		fmt.Printf("\r  %5.1f%%  %-28s %s / %s  %s/s   ",
			pct, name, humanBytes(p.BytesDone), humanBytes(p.BytesTotal), humanBytes(int64(rate)))
	}
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit; v /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGTPE"[exp])
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err != nil || host == "" {
		return "yankdrop"
	}
	return host
}

func sanitizeInstance(s string) string {
	s = strings.ReplaceAll(s, " ", "-")
	s = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, s)
	if s == "" {
		return "yankdrop"
	}
	if len(s) > 40 {
		s = s[:40]
	}
	return s
}

// portFromAddr 从 "ip:port" 里取端口。
func portFromAddr(addr string) int {
	idx := strings.LastIndex(addr, ":")
	if idx < 0 {
		return 0
	}
	var p int
	if _, err := fmt.Sscanf(addr[idx+1:], "%d", &p); err != nil {
		return 0
	}
	return p
}
