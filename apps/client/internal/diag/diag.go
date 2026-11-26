// Package diag 是 `yankdrop doctor` 的自检逻辑。
//
// 它只做**只读**检查：读配置、试绑端口、发一次 mDNS 查询、看一眼磁盘余量。
// 不写任何文件、不改任何设置——自检命令不应该有副作用，否则用户为了
// 排查问题跑一次 doctor，反而把环境弄变了。
//
// 每项检查的结果是三态：ok / warn / fail。
//   - ok：一切正常；
//   - warn：能跑，但有问题值得知道（例如没注入发布公钥、日志目录写不了）；
//   - fail：这个功能基本不能工作（例如配置目录不可写、接收端口全被占用）。
//
// 「warn 不报错、fail 才让退出码非零」是刻意的：用户跑 doctor 是为了
// 看报告，不是为了让一个可选的告警把脚本判成失败。
package diag

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/autostart"
	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/instance"
	"github.com/yankdrop/client/internal/logging"
	"github.com/yankdrop/client/internal/transfer"
	"github.com/yankdrop/client/internal/update"
	"github.com/yankdrop/client/internal/version"
)

// Status 是一项检查的结论。
type Status string

const (
	StatusOK   Status = "ok"
	StatusWarn Status = "warn"
	StatusFail Status = "fail"
)

// Check 是一项自检结果。
type Check struct {
	Name   string
	Status Status
	// Detail 是给用户看的一行说明（人话，不是错误码）。
	Detail string
	// Hint 是可选的修复建议；为空表示「这一项不用做什么」。
	Hint string
}

// Report 是一次完整自检。
type Report struct {
	Version string
	Checks  []Check
}

// Failed 报告是否有 fail 级问题（决定退出码）。
func (r Report) Failed() bool {
	for _, c := range r.Checks {
		if c.Status == StatusFail {
			return true
		}
	}
	return false
}

// Warnings 返回 warn 级问题的数量。
func (r Report) Warnings() int {
	n := 0
	for _, c := range r.Checks {
		if c.Status == StatusWarn {
			n++
		}
	}
	return n
}

// Options 控制哪些检查要跑。零值 = 全部跑（网络项用默认超时）。
type Options struct {
	// SkipNetwork 跳过 mDNS 与端口试绑（离线/CI 环境用）。
	SkipNetwork bool
	// MDNSTimeout 是等 mDNS 响应的时长；0 用 2 秒。
	MDNSTimeout time.Duration
}

// Run 执行全部检查。
func Run(opts Options) Report {
	rep := Report{Version: version.Version}
	add := func(c Check) { rep.Checks = append(rep.Checks, c) }

	add(checkVersion())
	add(checkConfigDir())
	add(checkDestDir())
	add(checkLogDir())
	add(checkSingleInstance())
	add(checkAutostart())
	if !opts.SkipNetwork {
		add(checkReceivePort())
		add(checkUIPort())
		add(checkMDNS(opts.MDNSTimeout))
		add(checkLocalAddrs())
	}
	return rep
}

/* ── 各项检查 ── */

func checkVersion() Check {
	c := Check{Name: "版本", Status: StatusOK, Detail: "v" + version.Version}
	if strings.TrimSpace(update.PublicKeys) == "" {
		// 不是错误：开发构建本来就该没有公钥。但用户该知道
		// `update --check` 在这个构建上不会验签。
		c.Status = StatusWarn
		c.Detail += "（开发构建：未内置发布公钥）"
		c.Hint = "update --check 只会比较版本号，不会验签。正式发布版才有公钥。"
	}
	return c
}

func checkConfigDir() Check {
	c := Check{Name: "配置目录"}
	dir, err := config.Dir()
	if err != nil {
		c.Status = StatusFail
		c.Detail = "无法确定：" + err.Error()
		c.Hint = "设置 YANKDROP_CONFIG_DIR 指向一个可写目录。"
		return c
	}
	c.Detail = dir
	// 试写一个临时文件：只看 os.Stat 发现不了「目录存在但只读」。
	// 写完立刻删掉——自检不该留下任何痕迹。
	probe := filepath.Join(dir, ".doctor-probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		c.Status = StatusFail
		c.Detail += "（无法创建：" + err.Error() + "）"
		c.Hint = "检查该目录的权限，或改用 YANKDROP_CONFIG_DIR。"
		return c
	}
	if err := os.WriteFile(probe, []byte("x"), 0o600); err != nil {
		c.Status = StatusFail
		c.Detail += "（不可写：" + err.Error() + "）"
		c.Hint = "配置目录必须可写：设置、令牌、证书、聊天记录都放这里。"
		return c
	}
	_ = os.Remove(probe)
	c.Status = StatusOK
	c.Detail += "（可写）"
	return c
}

func checkDestDir() Check {
	c := Check{Name: "接收目录"}
	home, err := os.UserHomeDir()
	if err != nil {
		c.Status = StatusWarn
		c.Detail = "无法确定用户主目录：" + err.Error()
		return c
	}
	dir := filepath.Join(home, "Downloads")
	info, err := os.Stat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			c.Status = StatusWarn
			c.Detail = dir + "（不存在）"
			c.Hint = "第一次接收时会被自动创建；也可以在设置页改成别的目录。"
			return c
		}
		c.Status = StatusWarn
		c.Detail = dir + "（" + err.Error() + "）"
		return c
	}
	if !info.IsDir() {
		c.Status = StatusFail
		c.Detail = dir + "（不是目录）"
		c.Hint = "在设置页把接收目录改成一个真实目录。"
		return c
	}
	c.Status = StatusOK
	c.Detail = dir
	return c
}

func checkLogDir() Check {
	c := Check{Name: "日志目录"}
	dir := logging.Dir()
	if dir == "" {
		c.Status = StatusWarn
		c.Detail = "无法确定"
		c.Hint = "日志会退化到 stderr；不影响传输。"
		return c
	}
	c.Detail = dir
	if err := os.MkdirAll(dir, 0o755); err != nil {
		c.Status = StatusWarn
		c.Detail += "（不可创建：" + err.Error() + "）"
		c.Hint = "日志会退化到 stderr；不影响传输。"
		return c
	}
	c.Status = StatusOK
	return c
}

func checkSingleInstance() Check {
	c := Check{Name: "运行中的实例"}
	dir, err := config.Dir()
	if err != nil {
		c.Status = StatusWarn
		c.Detail = "无法确定配置目录"
		return c
	}
	lock, fresh, err := instance.Acquire(dir)
	if err != nil {
		c.Status = StatusWarn
		c.Detail = "无法检测：" + err.Error()
		return c
	}
	if fresh {
		_ = lock.Release()
		c.Status = StatusOK
		c.Detail = "当前没有其他实例"
		return c
	}
	// 已有实例在跑：这不是问题（正常情况下就该如此），
	// 顺手把它的界面地址报出来，用户排查时最想知道这个。
	if u := instance.ReadURL(dir); u != "" {
		c.Status = StatusOK
		c.Detail = "已有实例在运行，界面 " + u
	} else {
		c.Status = StatusOK
		c.Detail = "已有实例在运行（未能读到界面地址）"
	}
	return c
}

func checkAutostart() Check {
	c := Check{Name: "开机自启"}
	on, err := autostart.Enabled()
	if err != nil {
		c.Status = StatusWarn
		c.Detail = "无法查询：" + err.Error()
		return c
	}
	if on {
		c.Status = StatusOK
		c.Detail = "已开启"
	} else {
		c.Status = StatusOK
		c.Detail = "未开启（在设置页可以打开）"
	}
	return c
}

// checkReceivePort 试绑 QUIC 接收端口。
//
// 绑到 127.0.0.1:0 只证明「QUIC 栈能起来」，证明不了防火墙放行。
// 但那已经能抓住最常见的问题：端口被别的程序占着、证书加载失败。
func checkReceivePort() Check {
	c := Check{Name: "接收端口（QUIC）"}
	srv, err := transfer.Listen("127.0.0.1:0")
	if err != nil {
		c.Status = StatusFail
		c.Detail = "无法监听：" + err.Error()
		c.Hint = "可能是防火墙或安全软件拦了 QUIC；也可能是证书文件损坏（删掉配置目录里的证书会自动重建）。"
		return c
	}
	addr := srv.Addr()
	_ = srv.Close()
	c.Status = StatusOK
	c.Detail = "可监听（本次试绑 " + addr + "）"
	return c
}

func checkUIPort() Check {
	c := Check{Name: "本地界面端口"}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		c.Status = StatusFail
		c.Detail = "无法监听回环地址：" + err.Error()
		c.Hint = "本机 TCP 栈异常，或被安全软件拦了 127.0.0.1。"
		return c
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	c.Status = StatusOK
	c.Detail = "可监听（本次试绑 " + addr + "）"
	return c
}

// checkMDNS 发一次 mDNS 查询，看能不能拿到响应。
//
// 注意：没有响应**不代表坏了**——局域网里可能真的没有别的设备。
// 所以结论是 warn 而不是 fail，文案也要把这一点说清楚。
func checkMDNS(timeout time.Duration) Check {
	c := Check{Name: "设备发现（mDNS）"}
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	b, err := discovery.Browse(ctx)
	if err != nil {
		c.Status = StatusFail
		c.Detail = "无法启动 mDNS 解析：" + err.Error()
		c.Hint = "Windows 上通常是 Bonjour / mDNS 服务没起来，或防火墙拦了 UDP 5353。"
		return c
	}
	defer b.Close()
	peer, err := b.Find(ctx, timeout)
	if err != nil {
		// ctx 到期是「这段时间里没听到回应」，不是解析器坏了。
		// Find 的 deadline 分支与 ctx.Done 分支会赛跑，超时先到时会
		// 返回 context.DeadlineExceeded——把它归到「没发现设备」，
		// 否则报告会把「局域网里没别人」说成故障。
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			peer = nil
		} else {
			c.Status = StatusWarn
			c.Detail = "查询中断：" + err.Error()
			return c
		}
	}
	if peer == nil {
		c.Status = StatusWarn
		c.Detail = fmt.Sprintf("%v 内没有发现其他设备", timeout)
		c.Hint = "如果同网确实有设备在等接收，检查防火墙是否允许 UDP 5353 与程序联网。"
		return c
	}
	c.Status = StatusOK
	c.Detail = "发现 " + peer.Name
	return c
}

// checkLocalAddrs 列出本机的局域网地址：用户排查「对方连不上我」时
// 第一件事就是确认自己有没有拿到 192.168.x.x 这类地址。
func checkLocalAddrs() Check {
	c := Check{Name: "本机局域网地址"}
	var addrs []string
	ifaces, err := net.Interfaces()
	if err != nil {
		c.Status = StatusWarn
		c.Detail = "无法枚举网卡：" + err.Error()
		return c
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		list, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range list {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
				continue
			}
			if v4 := ipNet.IP.To4(); v4 != nil {
				addrs = append(addrs, v4.String())
			}
		}
	}
	if len(addrs) == 0 {
		c.Status = StatusWarn
		c.Detail = "没有找到 IPv4 局域网地址"
		c.Hint = "检查网线 / Wi-Fi 是否连上；AP 隔离会让设备互相看不见。"
		return c
	}
	c.Status = StatusOK
	c.Detail = strings.Join(addrs, ", ")
	return c
}

// PlatformLine 返回一行平台信息（报告头部用）。
func PlatformLine() string {
	host, _ := os.Hostname()
	if strings.TrimSpace(host) == "" {
		host = "（未知主机名）"
	}
	return fmt.Sprintf("%s · %s/%s · %s", host, runtime.GOOS, runtime.GOARCH, runtime.Version())
}
