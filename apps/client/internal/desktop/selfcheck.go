package desktop

// 网络自检：把「传不动」这件事从「猜」变成「看」。
//
// 局域网工具的支持成本几乎全在这一类问题上：对方看不见你、看得见却连不上、
// 连上了但速度只有 200 KB/s。用户无法区分是「组播被禁」「防火墙挡了 UDP」
// 「选错网卡」还是「对方根本没开接收」——于是只能来问。这一页就是把
// 这几种可能逐条量出来，能自己修的（防火墙规则）直接给按钮。

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
)

// SelfCheck 跑一遍本机网络环境检查，返回逐项结果（同步全量版）。
//
// 整体耗时控制在 3 秒内：其中 mDNS 探测占 2.5 秒（要真的等一次广播周期）。
// GUI 走 SelfCheckAsync 流式逐项推送——用户看到的是「逐项亮灯」，
// 而不是一个 2.5 秒的黑盒转圈；这个同步版保留给测试与一次性拉取。
func (s *Service) SelfCheck() []CheckDTO {
	var out []CheckDTO
	s.selfCheckEach(func(c CheckDTO) {
		out = append(out, c)
	})
	return out
}

// SelfCheckAsync 异步跑一遍检查，每出一项就推一条 app:selfcheck 事件，
// 全部完成后推 app:selfcheck-done（快照）。立即返回，不阻塞绑定调用。
func (s *Service) SelfCheckAsync() {
	crash.Guard("selfcheck", func() {
		var snapshot []CheckDTO
		s.selfCheckEach(func(c CheckDTO) {
			snapshot = append(snapshot, c)
			s.emit(EventSelfCheck, c)
		})
		s.emit(EventSelfCheckDone, snapshot)
	})
}

// selfCheckEach 逐项执行检查并回调。两项之间没有人工延迟：
// 慢的只有 mDNS 探测那一步，流式推送自然会把它的耗时暴露给界面。
func (s *Service) selfCheckEach(emit func(CheckDTO)) {
	lang := s.currentLang()

	// ① 接收端是否在跑
	st := s.GetReceiveState()
	if st.Active {
		emit(CheckDTO{
			ID: "listen", Status: "ok",
			Detail: fmt.Sprintf(msg(lang, "正在 %s:%d 上等待投递", "Listening on %s:%d"), st.IP, st.Port),
		})
	} else {
		emit(CheckDTO{
			ID: "listen", Status: "fail",
			Detail: msg(lang, "接收已关闭，别人发不进来", "Receiving is off — nobody can send to you"),
		})
	}

	// ② mDNS 组播：能听到几台设备
	heard, mdnsErr := probeMDNS(2500 * time.Millisecond)
	// 探测只等 2.5 秒，而设备是错峰广播的（有的 60s 一次，有的只在收到查询时答）。
	// 只用探测结果会误报「没听到其他设备」——而列表里明明躺着三台。
	// 两份数据取并集上限，并在文案里把两个数字都说清楚。
	s.mu.Lock()
	known := len(s.peers)
	s.mu.Unlock()
	total := heard
	if known > total {
		total = known
	}
	switch {
	case mdnsErr != nil:
		emit(CheckDTO{
			ID: "mdns", Status: "fail",
			Detail: fmt.Sprintf(msg(lang, "组播探测失败：%v（常见于企业网/容器禁用组播）", "Multicast probe failed: %v (common on locked-down networks)"), mdnsErr),
		})
	case total == 0:
		emit(CheckDTO{
			ID: "mdns", Status: "warn",
			Detail: msg(lang, "没听到其他设备。可能网里只有你一台，也可能组播被禁——此时请用手动直连",
				"No other device heard. Either you're alone or multicast is blocked — use a manual address"),
		})
	case known > heard:
		emit(CheckDTO{
			ID: "mdns", Status: "ok",
			Detail: fmt.Sprintf(msg(lang, "已知 %d 台设备（本次探测听到 %d 台）", "%d device(s) known (%d heard in this probe)"), known, heard),
		})
	default:
		emit(CheckDTO{
			ID: "mdns", Status: "ok",
			Detail: fmt.Sprintf(msg(lang, "听到 %d 台设备在广播", "Heard %d device(s) announcing"), heard),
		})
	}

	// ③ 网卡：多块物理网卡时选错就会「看得见连不上」
	ifaces := s.ListInterfaces()
	physical := 0
	names := make([]string, 0, len(ifaces))
	for _, it := range ifaces {
		if !it.Virtual {
			physical++
			names = append(names, it.Name)
		}
	}
	switch {
	case physical == 0:
		emit(CheckDTO{
			ID: "iface", Status: "fail",
			Detail: msg(lang, "没找到可用的物理网卡", "No physical network interface found"),
		})
	case physical > 1:
		emit(CheckDTO{
			ID: "iface", Status: "warn",
			Detail: fmt.Sprintf(msg(lang, "有 %d 块网卡（%s），对方连不上时先在设置里换一块试试",
				"%d interfaces (%s) — if peers can't connect, try another one in settings"),
				physical, strings.Join(names, " / ")),
		})
	default:
		emit(CheckDTO{
			ID: "iface", Status: "ok", Detail: names[0],
		})
	}

	// ④ 收件目录：存在、可写、空间够
	s.mu.Lock()
	dest := s.settings.DestDir
	s.mu.Unlock()
	if err := os.MkdirAll(dest, 0o755); err != nil {
		emit(CheckDTO{
			ID: "disk", Status: "fail",
			Detail: fmt.Sprintf(msg(lang, "收件目录不可用：%v", "Inbox folder unusable: %v"), err),
		})
	} else if free := freeSpace(dest); free > 0 && free < 512<<20 {
		emit(CheckDTO{
			ID: "disk", Status: "warn",
			Detail: fmt.Sprintf(msg(lang, "收件盘只剩 %s", "Only %s left on the inbox drive"), humanMB(free)),
		})
	} else if free <= 0 {
		// 读不到可用空间（某些网络盘/容器卷），不该显示「可用空间 —」还标绿。
		emit(CheckDTO{
			ID: "disk", Status: "ok",
			Detail: msg(lang, "收件目录可写（读不到剩余空间）", "Inbox is writable (free space unknown)"),
		})
	} else {
		emit(CheckDTO{
			ID: "disk", Status: "ok",
			Detail: fmt.Sprintf(msg(lang, "可用空间 %s", "%s free"), humanMB(free)),
		})
	}

	// ⑤ 防火墙：Windows 上第一次运行时系统会弹一次询问，点「取消」就再也连不上
	if runtime.GOOS == "windows" {
		if firewallRuleExists() {
			emit(CheckDTO{
				ID: "firewall", Status: "ok",
				Detail: msg(lang, "已存在 YankDrop 的防火墙规则", "A YankDrop firewall rule exists"),
			})
		} else {
			emit(CheckDTO{
				ID: "firewall", Status: "warn", Action: "firewall",
				Detail: msg(lang, "没找到 YankDrop 的防火墙规则。第一次运行时若点过「取消」，UDP 入站会被挡住",
					"No YankDrop firewall rule found. If you dismissed the first prompt, inbound UDP is blocked"),
			})
		}
	}
}

/**
 * probeMDNS 监听一段时间的 mDNS 广播，返回听到的设备数。
 *
 * 不是死等满 wait：听到第一台就已经能下结论「组播是通的」，再等下去只是让
 * 计数更准，而用户正盯着「检查中…」的转圈。折中成「听到之后再收 800ms」——
 * 这 800ms 用来把同时广播的其它设备一起收进来，然后提前返回。
 * 一台都没听到时必须等满（那才是真的有问题，不能提前下结论）。
 */
func probeMDNS(wait time.Duration) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	browser, err := discovery.Browse(ctx)
	if err != nil {
		return 0, err
	}
	defer browser.Close()

	var settleAt time.Time
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return len(browser.Set()), nil
		case <-tick.C:
		}
		n := len(browser.Set())
		if n > 0 {
			if settleAt.IsZero() {
				settleAt = time.Now().Add(800 * time.Millisecond)
			}
			if time.Now().After(settleAt) {
				return n, nil
			}
		}
	}
}

// humanMB 把字节数说成人话（自检里只需要粗粒度）。
func humanMB(n int64) string {
	if n <= 0 {
		return "—"
	}
	gb := float64(n) / (1024 * 1024 * 1024)
	if gb >= 1 {
		return fmt.Sprintf("%.1f GB", gb)
	}
	return fmt.Sprintf("%.0f MB", float64(n)/(1024*1024))
}

// firewallRuleExists 检查是否存在名为 YankDrop 的入站规则。
//
// 用只读的 netsh 查询：不需要管理员权限，也不会改动系统状态。
//
// 判断依据是**规则名本身**而不是「没有匹配」的提示语：netsh 在规则不存在时
// 也返回 0，唯一的区别是正文——旧版靠匹配「没有与指定条件相匹配的规则」
// / "no rules match" 这两句**本地化文案**判断，中文/英文以外的系统上
// 两句都对不上，于是「规则不存在」被误判成「规则存在」，自检永远假绿，
// 真正被防火墙挡住的用户以为一切正常。
// 规则存在时，netsh 的输出必含规则名原值（YankDrop）——那是用户数据，
// 不随界面语言变。规则不存在时，输出只有一句本地化的提示，不含规则名。
func firewallRuleExists() bool {
	out, err := exec.Command("netsh", "advfirewall", "firewall", "show", "rule", "name=YankDrop").CombinedOutput()
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(out)), "yankdrop")
}

// AddFirewallRule 尝试为本程序加一条 UDP 入站放行规则。
//
// 需要管理员权限：失败是常态（用户没以管理员启动），所以返回的错误要
// 明确告诉用户「右键以管理员身份运行」而不是丢一个 access denied。
func (s *Service) AddFirewallRule() error {
	if runtime.GOOS != "windows" {
		return errCodeDetail(ErrCodeNotReady, "firewall: unsupported platform")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command("netsh", "advfirewall", "firewall", "add", "rule",
		"name=YankDrop", "dir=in", "action=allow",
		"program="+exe, "protocol=UDP", "profile=private,domain", "enable=yes")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	s.emit(EventToast, msg(s.currentLang(), "已添加防火墙规则（UDP 入站）", "Firewall rule added (inbound UDP)"))
	return nil
}
