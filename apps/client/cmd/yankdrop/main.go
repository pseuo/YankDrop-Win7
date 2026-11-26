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
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/diskfree"
	"github.com/yankdrop/client/internal/transfer"
	"github.com/yankdrop/client/internal/version"
)

// cliVersion 是 CLI 展示用的版本号。单一源在 internal/version（ldflags 注入），
// mDNS 广播的 appv 与 GUI 的 CurrentVersion 都指向它。
var cliVersion = version.Version

// interrupted 记录「进程是否收到过中断信号」。
// 退出码约定：用法/参数错误 = 2（flag 包的默认值），业务失败 = 1，
// 用户取消（Ctrl+C / kill）= 130——脚本可以据此区分「传输真的失败了」
// 和「用户自己按了中断」，不必去解析错误文案。
var interrupted atomic.Bool

func main() {
	// 主 goroutine 的 panic：先上报（若用户开了崩溃上报）再重新抛出，
	// 保持崩溃语义不变（退出码 / 崩溃日志一个不少）。见 internal/crash。
	defer crash.Recover("cli")

	// 与各命令的 signal.NotifyContext 并行注册一个监听：NotifyContext 负责
	// 把 ctx 取消，这里只负责在退出码上留痕。两个监听都会收到信号，互不干扰。
	sigCh := make(chan os.Signal, 1)
	// signal.NotifyContext 已经在各命令里把 ctx 接管了；这里再注册一路监听：
	// ① 标记「用户主动取消」（退出码 130，脚本可区分「传输失败」和「自己按的」）；
	// ② 第二次中断强制退出——signal.NotifyContext 只取消 ctx，卡在系统调用里
	//    的清理逻辑可能不响应，二次强退是命令行工具的底线。
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		count := 0
		for range sigCh {
			count++
			if count == 1 {
				interrupted.Store(true)
				fmt.Fprintln(os.Stderr, "\n\x1b[33m正在退出……再按一次 Ctrl+C 强制退出\x1b[0m")
				continue
			}
			os.Exit(130)
		}
	}()

	if err := run(); err != nil {
		if interrupted.Load() && errors.Is(err, context.Canceled) {
			// 用户取消不是故障：文案要说人话（裸的 "context canceled" 只会
			// 让人以为程序坏了），退出码 130 与 shell 约定一致。
			fmt.Fprintln(os.Stderr, "\x1b[33m已取消\x1b[0m（收到 Ctrl+C / 中断信号）")
			os.Exit(130)
		}
		// 发现新版本不是故障：退出码 10，脚本据此触发下载。
		// 这里不打「拽不动」——那不是错误。
		if errors.Is(err, errUpdateAvailable) {
			os.Exit(exitNewer)
		}
		fmt.Fprintf(os.Stderr, "\x1b[31m拽不动：\x1b[0m%s\n", err)
		os.Exit(1)
	}
}

func run() error {
	// 子命令：send / recv / list / version
	if len(os.Args) < 2 {
		// 双击 Windows 版：独占新控制台时启动浏览器界面；从 shell 无参数运行
		// 或管道重定向仍显示用法，脚本行为保持不变。

		if launchedByDoubleClick() {
			return cmdUI(nil)
		}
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
	case "pull":
		return cmdPull(os.Args[2:])
	case "login":
		return cmdLogin(os.Args[2:])
	case "logout":
		return cmdLogout(os.Args[2:])
	case "whoami":
		return cmdWhoami(os.Args[2:])
	case "push":
		return cmdPush(os.Args[2:])
	case "ui":
		return cmdUI(os.Args[2:])
	case "update":
		return cmdUpdate(os.Args[2:])
	case "doctor":
		return cmdDoctor(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Printf("yankdrop %s\n", cliVersion)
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
	fmt.Fprint(out, `拽一下 YankDrop 原生客户端 `+cliVersion+`

用法：
  同网直连（文件不经过服务器）：
    yankdrop send <文件...>      把文件拽给同一片局域网里的另一台设备
    yankdrop recv [目录]         等着接收（默认存到当前目录）
    yankdrop list                看看局域网里有哪些设备在等
    yankdrop pull <设备|地址> <远端路径...>
                                 主动从对方那里取文件（对方需开着 recv --share <目录>）

  跨网中转（走服务器，需要访问令牌）：
    yankdrop login               保存访问令牌（在网页版「设置 → 访问令牌」建）
    yankdrop push <文件...>      上传到服务器，对方打开链接就能取
                                 中断后加 --resume <接收码> 重跑，已传分片自动跳过
    yankdrop whoami              看看当前令牌是谁、有什么权限
    yankdrop logout              清除本机保存的令牌

  yankdrop version             版本号
	  yankdrop ui                  浏览器图形界面（聊天 / 网盘 / 传输）
	  yankdrop ui --autostart on   开启开机自启（默认最小化形态；加 --silent 只开接收）
	  yankdrop ui --autostart off  关闭开机自启
	  yankdrop update --check      检查有没有新版本（会验签，默认不联网就不检查）
	  yankdrop doctor              自检：配置目录、监听端口、设备发现


常见参数：
  send --to <地址>            直接连 ip:端口（绕过 mDNS 自动发现）
  send --limit <MB/s>         发送限速（共享 Wi-Fi 时别把链路占满）
  send --note <一句话>        给对方留一句话（对方在接收弹层里能看到）
  send --json                 结果折成 JSON 到 stdout（给 CI / 脚本用）
  recv --max-mb <MB>          单批接收上限（超过直接拒收，0 = 不限）
  recv --conflict <策略>      同名文件：rename（默认，改名保底）/ overwrite / skip
  recv --share <目录>         允许别人用 pull 从这个目录里取文件
  list --json                 输出机器可读的 JSON（给脚本用）

脚本化（详见 README「脚本化」一节）：
  yankdrop list --json | jq '.peers[].addr'
  yankdrop send --json --quiet 文件.zip || echo "发送失败"
  退出码：0 成功 · 1 业务失败 · 2 参数错误 · 130 用户中断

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
	conflict := fs.String("conflict", "rename",
		"同名文件的处理策略：rename（改名保底，默认）/ overwrite（覆盖）/ skip（跳过）")
	share := fs.String("share", "", "允许别人用 pull 从这个目录里取文件（留空 = 不开放）")
	// --max-mb 与 GUI 的 MaxReceiveMB 同一语义：单批上限，超出直接拒收。
	// 防的是脚本循环里误传一个目录把接收盘写满——GUI 有这道闸，脚本化接收不该裸奔。
	maxMB := fs.Int("max-mb", 0, "单批接收上限（MB，0 = 不限）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	// 参数级校验放在监听启动**之前**：监听挂出去之后再报参数错误，
	// 用户看到的是「等了一会儿才说不行」，脚本还会白白占一个端口。
	// 注意 0 是「不限」而不是「限 0」。
	if *maxMB < 0 {
		return errors.New("--max-mb 不能是负数（0 = 不限）")
	}
	if fs.NArg() > 1 {
		return errors.New("recv 最多接受一个目标目录：yankdrop recv [--dest <目录>]")
	}
	if fs.NArg() == 1 {
		*dest = fs.Arg(0)
	}

	policy, err := parseConflictPolicy(*conflict)
	if err != nil {
		return err
	}

	absDest, err := filepath.Abs(*dest)
	if err != nil {
		return fmt.Errorf("解析目标目录失败：%w", err)
	}
	if err := os.MkdirAll(absDest, 0o755); err != nil {
		return fmt.Errorf("创建目标目录失败：%w", err)
	}

	shareRoot := ""
	if strings.TrimSpace(*share) != "" {
		shareRoot, err = filepath.Abs(*share)
		if err != nil {
			return fmt.Errorf("解析共享目录失败：%w", err)
		}
		if err := os.MkdirAll(shareRoot, 0o755); err != nil {
			return fmt.Errorf("创建共享目录失败：%w", err)
		}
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
	fmt.Printf("  同名处理  %s\n", conflictLabel(policy))
	if *maxMB > 0 {
		fmt.Printf("  单批上限  %d MB\n", *maxMB)
	}
	if shareRoot != "" {
		fmt.Printf("  开放取件  %s\n", shareRoot)
	}
	fmt.Printf("  已广播  %s:%d（局域网内其他设备能看见你）\n", discovery.ServiceType, actualPort)
	fmt.Printf("  身份码  %s\n", transfer.ShortFingerprint(transfer.CertificateFingerprint()))
	fmt.Print("  按 Ctrl+C 退出\n\n")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	opts := transfer.ReceiveOptions{
		ConflictPolicy: policy,
		// 收之前先看盘：写满之后用户拿到的是一堆 .ydpart 和一句「磁盘已满」。
		FreeSpace: func() int64 { return diskfree.Free(absDest) },
		ShareRoot: shareRoot,
	}
	// 单批上限：与 GUI 的 MaxReceiveMB 同源（协议层的 MaxBytes）。
	if *maxMB > 0 {
		opts.MaxBytes = int64(*maxMB) * 1024 * 1024
	}

	for {
		res, err := server.ReceiveWithOptions(ctx, absDest, opts, progressPrinter(*quiet))
		if err != nil {
			if errors.Is(err, context.Canceled) {
				fmt.Print("\n已停止等待\n")
				return nil
			}
			fmt.Fprintf(os.Stderr, "\x1b[33m这次没收成：\x1b[0m%s\n", err)
			// 单次失败不该退出：接收端应当能连续收多个发送方的文件。
			// 但**持久性**错误（磁盘满、目录失效、监听异常）在这里会变成
			// 满速刷屏的死循环——给它 1 秒退避；ctx 取消时立即退出。
			select {
			case <-ctx.Done():
				fmt.Print("\n已停止等待\n")
				return nil
			case <-time.After(time.Second):
			}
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
	to := fs.String("to", "", "目标设备名，或直接写 ip:端口（绕过 mDNS 自动发现）")
	wait := fs.Duration("wait", 30*time.Second, "等待对端出现的最长时间")
	quiet := fs.Bool("quiet", false, "不打印进度")
	limit := fs.Float64("limit", 0, "发送限速（MB/s，0 = 不限）")
	note := fs.String("note", "", "给对方留一句话（对方在接收弹层里能看到）")
	// --json 把结果折成一段 JSON 到 stdout（给 CI / 脚本判断成败与取校验值）。
	// JSON 模式下进度与人话提示一律静默：stdout 里只能是可解析的 JSON，
	// 其余输出（错误详情）走 stderr——两路各归各，管道才可靠。
	asJSON := fs.Bool("json", false, "输出机器可读的 JSON 结果（给脚本用）")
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

	// 限速换算成字节/秒。0.5 MB/s 以下按字节算，避免整数截断成 0（= 不限速）。
	bytesPerSecond := int64(0)
	if *limit > 0 {
		bytesPerSecond = int64(*limit * 1024 * 1024)
		if bytesPerSecond < 1 {
			bytesPerSecond = 1
		}
	}

	// JSON 模式下 stdout 只准有最终那段 JSON：人话横幅与进度全部让位
	//（进度走 progressPrinter，传 quiet 就不给回调）。
	if !*asJSON {
		fmt.Printf("准备拽 %d 个文件 · %s\n", len(entries), humanBytes(total))
		if *note != "" {
			fmt.Printf("留言：%s\n", *note)
		}
		if bytesPerSecond > 0 {
			fmt.Printf("限速：%.1f MB/s\n", *limit)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	/**
	 * 手动地址：--to 里写的是 ip:端口 时直接连，不走 mDNS。
	 *
	 * 为什么需要它：组播被禁（有些企业网与安全软件会拦）、跨网段、
	 * 或者对方不在广播范围内时，自动发现永远找不到人；而用户手上
	 * 通常就有对方「复制连接信息」里的那串地址。
	 */
	addr := ""
	fingerprint := ""
	peerName := ""
	if manual := parseAddr(*to); manual != "" {
		addr = manual
		peerName = manual
		if !*asJSON {
			fmt.Printf("手动直连 %s（没有指纹可校验）\n\n", manual)
		}
	} else {
		browser, err := discovery.Browse(ctx)
		if err != nil {
			return fmt.Errorf("无法搜索局域网：%w\n（检查防火墙是否放行 mDNS/5353）", err)
		}
		defer browser.Close()

		if !*asJSON {
			fmt.Printf("正在局域网里找设备（最多等 %s）……\n", *wait)
		}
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
		addr = peer.Addr()
		fingerprint = peer.Fingerprint
		peerName = peer.Name
		if !*asJSON {
			fmt.Printf("找到 \x1b[36m%s\x1b[0m  %s\n\n", peer.Name, peer.Addr())
		}
	}

	// 带上 mDNS 广播的指纹：对端如果不是「刚才广播的那台」，握手就会失败。
	// 老客户端不广播 fp，此时为空串，行为退化为不校验（与 0.4 一致）。
	from, _ := os.Hostname()
	res, err := transfer.SendWithOptions(ctx, addr, entries, transfer.SendOptions{
		ExpectedFingerprint: fingerprint,
		FromName:            from,
		BytesPerSecond:      bytesPerSecond,
		Note:                *note,
	}, progressPrinter(*quiet || *asJSON))
	if err != nil {
		// 失败也要给脚本一份可解析的结论：JSON 走 stdout，错误详情照常
		// 走 stderr（main 会打印并置退出码 1）。两路都有，jq 和人都好办。
		if *asJSON {
			_ = encodeSendJSON(sendJSONResult{
				OK:    false,
				Error: err.Error(),
				Peer:  sendPeerJSON{Name: peerName, Addr: addr, Fingerprint: fingerprint},
			})
		}
		return err
	}

	if *asJSON {
		out := sendJSONResult{
			OK:         true,
			Peer:       sendPeerJSON{Name: peerName, Addr: addr, Fingerprint: fingerprint},
			FileCount:  res.FileCount,
			TotalBytes: res.TotalBytes,
			DurationMS: res.Duration.Milliseconds(),
			Verified:   res.Verified,
		}
		// 内容不一致的文件名清单：脚本可以据此直接决定重传哪个。
		for _, idx := range res.Mismatches {
			if idx >= 0 && idx < len(entries) {
				out.Mismatches = append(out.Mismatches, entries[idx].Name)
			}
		}
		// 逐文件 sha256：发送时为校验算过（SendDigests），带出来省得
		// 脚本再对整批文件重算一遍哈希。
		for i := range entries {
			if sum, ok := res.SendDigests[i]; ok {
				out.Digests = append(out.Digests, sendDigestJSON{Name: entries[i].Name, Sha256: sum})
			}
		}
		return encodeSendJSON(out)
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
	_ = peerName
	return nil
}

// sendJSONResult 是 send --json 的输出形状。
// 字段与 GUI 的 ResultDTO 子集对齐；ok=false 时只有 peer 与 error（已知的都给）。
type sendJSONResult struct {
	OK         bool             `json:"ok"`
	Peer       sendPeerJSON     `json:"peer"`
	FileCount  int              `json:"fileCount,omitempty"`
	TotalBytes int64            `json:"totalBytes,omitempty"`
	DurationMS int64            `json:"durationMs,omitempty"`
	Verified   bool             `json:"verified"`
	Mismatches []string         `json:"mismatches,omitempty"`
	Digests    []sendDigestJSON `json:"digests,omitempty"`
	Error      string           `json:"error,omitempty"`
}

type sendPeerJSON struct {
	Name        string `json:"name,omitempty"`
	Addr        string `json:"addr,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

type sendDigestJSON struct {
	Name   string `json:"name"`
	Sha256 string `json:"sha256"`
}

// encodeSendJSON 把结果折成一段缩进 JSON 写到 stdout（单行结束，方便日志截取）。
func encodeSendJSON(v sendJSONResult) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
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
	asJSON := fs.Bool("json", false, "输出 JSON（给脚本用）")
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

	if !*asJSON {
		fmt.Printf("扫描局域网 %s ……\n", *wait)
	}
	time.Sleep(*wait)

	peers := browser.Set()

	/**
	 * JSON 输出：给脚本用（"这台设备在不在"是运维最常问的问题）。
	 *
	 * 字段与 GUI 的 PeerDTO 对齐的子集：名字、地址、协议版本、app 版本、
	 * 指纹短码、是否兼容，另带 os 与 lastSeen——探测机型的脚本与
	 * 「设备多久没上线了」的巡检都问这两件事。管道出去直接 jq 就能用。
	 */
	if *asJSON {
		type peerJSON struct {
			Name        string `json:"name"`
			Addr        string `json:"addr"`
			Version     string `json:"version"`
			AppVersion  string `json:"appVersion,omitempty"`
			Fingerprint string `json:"fingerprint,omitempty"`
			Compatible  bool   `json:"compatible"`
			OS          string `json:"os,omitempty"`
			LastSeen    int64  `json:"lastSeen"`
		}
		out := struct {
			Count int        `json:"count"`
			Peers []peerJSON `json:"peers"`
		}{Peers: []peerJSON{}}
		for _, p := range peers {
			seen := p.LastSeen.Unix()
			if p.LastSeen.IsZero() {
				seen = time.Now().Unix()
			}
			out.Peers = append(out.Peers, peerJSON{
				Name:        p.Name,
				Addr:        p.Addr(),
				Version:     p.Version,
				AppVersion:  p.AppVersion,
				Fingerprint: p.Fingerprint,
				Compatible:  p.Compatible(),
				OS:          p.OS,
				LastSeen:    seen,
			})
		}
		out.Count = len(out.Peers)
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(out); err != nil {
			return err
		}
		return nil
	}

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

/* ─────────────── pull ─────────────── */

/**
 * cmdPull 主动从对方那里取文件。
 *
 * 与 send 方向相反：常规传输永远是「我推给你」，但真实场景里有一类请求
 * 是反过来的——「我需要你机器上那个文件」。没有 pull 时唯一的办法是让对方
 * 打开客户端、找到文件、拖给你。
 *
 * 对方需要开着 `yankdrop recv --share <目录>`（或 GUI 的取件目录）才开放。
 */
func cmdPull(args []string) error {
	fs := flag.NewFlagSet("pull", flag.ExitOnError)
	to := fs.String("to", "", "目标设备名，或直接写 ip:端口")
	wait := fs.Duration("wait", 30*time.Second, "等待对端出现的最长时间")
	dest := fs.String("dest", ".", "文件保存目录")
	quiet := fs.Bool("quiet", false, "不打印进度")
	limit := fs.Float64("limit", 0, "取件限速（MB/s，0 = 不限）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if fs.NArg() < 1 {
		return errors.New("要取什么得说清楚：yankdrop pull --to <设备|地址> <远端路径...>")
	}
	remotePaths := fs.Args()
	if *to == "" {
		return errors.New("得指定从哪台设备取：--to <设备名|ip:端口>")
	}

	absDest, err := filepath.Abs(*dest)
	if err != nil {
		return fmt.Errorf("解析目标目录失败：%w", err)
	}
	if err := os.MkdirAll(absDest, 0o755); err != nil {
		return fmt.Errorf("创建目标目录失败：%w", err)
	}

	bytesPerSecond := int64(0)
	if *limit > 0 {
		bytesPerSecond = int64(*limit * 1024 * 1024)
		if bytesPerSecond < 1 {
			bytesPerSecond = 1
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	addr := ""
	fingerprint := ""
	if manual := parseAddr(*to); manual != "" {
		addr = manual
		fmt.Printf("手动直连 %s（没有指纹可校验）\n", manual)
	} else {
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
		addr = peer.Addr()
		fingerprint = peer.Fingerprint
		fmt.Printf("找到 \x1b[36m%s\x1b[0m  %s\n", peer.Name, peer.Addr())
	}

	fmt.Printf("准备取 %d 项 · 存到 %s\n", len(remotePaths), absDest)
	from, _ := os.Hostname()
	res, err := transfer.Pull(ctx, addr, remotePaths, transfer.PullOptions{
		ExpectedFingerprint: fingerprint,
		FromName:            from,
		DestDir:             absDest,
		BytesPerSecond:      bytesPerSecond,
		OnProgress:          progressPrinter(*quiet),
	})
	if err != nil {
		return err
	}

	fmt.Printf("\n\x1b[32m取回来了\x1b[0m  %d 个文件 · %s · %s\n",
		res.FileCount, humanBytes(res.TotalBytes), res.Duration.Round(time.Millisecond))
	if res.Verified {
		fmt.Println("  sha256 已与对方核对一致")
	} else {
		fmt.Println("  \x1b[33m本次未完成校验\x1b[0m（对方没回摘要）")
	}
	for _, p := range res.SavedPaths {
		fmt.Printf("  %s\n", p)
	}
	return nil
}

/* ─────────────── 辅助 ─────────────── */

/**
 * parseConflictPolicy 解析同名文件策略。
 *
 * 认不出来就报错，不静默退回默认值：用户明确写了「overwrite」却被当成
 * 「rename」，那是**安全语义**被悄悄改掉——比命令直接失败危险得多。
 */
func parseConflictPolicy(s string) (transfer.ConflictPolicy, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "rename":
		return transfer.ConflictRename, nil
	case "overwrite":
		return transfer.ConflictOverwrite, nil
	case "skip":
		return transfer.ConflictSkip, nil
	default:
		return "", fmt.Errorf("同名文件策略「%s」看不懂，只能是 rename / overwrite / skip", s)
	}
}

// conflictLabel 把策略翻成人话（启动横幅用）。
func conflictLabel(p transfer.ConflictPolicy) string {
	switch p {
	case transfer.ConflictOverwrite:
		return "overwrite（同名直接覆盖）"
	case transfer.ConflictSkip:
		return "skip（同名跳过不保存）"
	default:
		return "rename（同名自动改名，不覆盖）"
	}
}

/**
 * parseAddr 从任意文本里捞出第一个合法的 host:port；认不出返回空串。
 *
 * 用户几乎不会只粘「172.16.16.95:49657」——对方点「复制连接信息」拿到的是三行，
 * 整段粘进来后按整串校验必然判「格式不对」。所以这里是「提取」而不是「校验」。
 * 规则与前端的 util.js parseAddr 对齐。
 */
func parseAddr(raw string) string {
	s := normalizeRaw(raw)
	if s == "" {
		return ""
	}
	// 从右往左找：IPv6 的地址里自带冒号（[fe80::1]:9000），
	// 从左往找会先撞上地址内部的冒号，把 "fe80::1" 拆成 "fe80:" + 端口 1。
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] != ':' {
			continue
		}
		// 端口：冒号后允许有空格，然后 1~5 位数字
		j := i + 1
		for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
			j++
		}
		k := j
		for k < len(s) && s[k] >= '0' && s[k] <= '9' {
			k++
		}
		if k == j || k-j > 5 {
			continue
		}
		// 端口后面不能紧跟数字（那说明这个端口还没写完）
		if k < len(s) && s[k] >= '0' && s[k] <= '9' {
			continue
		}
		port, err := strconv.Atoi(s[j:k])
		if err != nil || port < 1 || port > 65535 {
			continue
		}
		// host：先跳过冒号前的空格，再往前吃非分隔符
		h := i
		for h > 0 && (s[h-1] == ' ' || s[h-1] == '\t') {
			h--
		}
		var host string
		if h > 0 && s[h-1] == ']' {
			// 括号形式 [IPv6]:port —— 取方括号里的内容
			b := strings.LastIndexByte(s[:h-1], '[')
			if b < 0 {
				continue
			}
			host = s[b+1 : h-1]
			h = b
		} else {
			for h > 0 && !isAddrSeparator(s[h-1]) {
				h--
			}
			host = strings.TrimSpace(s[h:i])
		}
		if host == "" || !isValidHost(host) {
			continue
		}
		return net.JoinHostPort(host, strconv.Itoa(port))
	}
	return ""
}

// normalizeRaw 把全角标点规整成半角，顺手去掉零宽字符。
//
// 用户从微信/记事本复制地址时，经常带上全角冒号；不规整就永远解析不出来。
func normalizeRaw(raw string) string {
	s := strings.Map(func(r rune) rune {
		switch {
		case r == '：' || r == '﹕':
			return ':'
		case r == '．' || r == '。':
			return '.'
		case r == '［' || r == '【' || r == '〔':
			return '['
		case r == '］' || r == '】' || r == '〕':
			return ']'
		case r == 0x200B || r == 0x200C || r == 0x200D || r == 0xFEFF:
			return -1
		}
		return r
	}, raw)
	return strings.TrimSpace(s)
}

// isAddrSeparator 判断字符能否作为 host 与地址其余部分的分界。
func isAddrSeparator(c byte) bool {
	switch c {
	case ' ', '\t', '\r', '\n', ',', ';', '(', ')', '[', ']', '<', '>', '"', '\'':
		return true
	}
	return false
}

// isValidHost 判断主机部分是否像样：IPv4 或域名。
func isValidHost(h string) bool {
	if strings.Contains(h, ":") {
		// IPv6：只要求是十六进制与冒号的组合
		for _, r := range h {
			if !strings.ContainsRune("0123456789abcdefABCDEF:", r) {
				return false
			}
		}
		return true
	}
	// 全是数字与点的，当作 IPv4：必须是四段、每段 ≤255。
	// 不做这个区分的话 "1.2.3" 会被当成域名放过去——
	// 那是笔误，不是合法地址。
	if looksNumeric(h) {
		if strings.Count(h, ".") != 3 {
			return false
		}
		for _, seg := range strings.Split(h, ".") {
			if seg == "" || len(seg) > 3 {
				return false
			}
			n, err := strconv.Atoi(seg)
			if err != nil || n < 0 || n > 255 {
				return false
			}
		}
		return true
	}
	// 域名：字母数字与点、横线
	for _, r := range h {
		if !strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-", r) {
			return false
		}
	}
	return h != ""
}

// looksNumeric 判断字符串是否只由数字与点组成。
func looksNumeric(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !strings.ContainsRune("0123456789.", r) {
			return false
		}
	}
	return true
}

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
					// 单个子项读不了（权限/被占用）不该让整批失败：
					// 与 expandPaths 同一口径——逐个汇报，能传的照传。
					fmt.Fprintf(os.Stderr, "\x1b[33m跳过\x1b[0m %s：%v\n", path, walkErr)
					return nil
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
		// 中文名按字节截会把一个汉字劈成两半，终端上就是乱码；按 rune 截。
		if utf8.RuneCountInString(name) > 28 {
			name = "…" + truncateTailRunes(name, 27)
		}
		fmt.Printf("\r  %5.1f%%  %-28s %s / %s  %s/s   ",
			pct, name, humanBytes(p.BytesDone), humanBytes(p.BytesTotal), humanBytes(int64(rate)))
	}
}

// truncateTailRunes 取字符串末尾 n 个 rune（进度行只展示文件名尾部时用）。
func truncateTailRunes(s string, n int) string {
	rs := []rune(s)
	if len(rs) <= n {
		return s
	}
	return string(rs[len(rs)-n:])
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
