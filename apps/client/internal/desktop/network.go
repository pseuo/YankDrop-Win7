package desktop

// 局域网 IP 选择：解决「复制连接信息」给出 Docker/WSL/VPN 虚拟网卡 IP、
// 对方根本连不上的问题。
//
// 旧实现 lanIP() 只取 InterfaceAddrs() 的第一个非回环 IPv4 —— 在装了
// Docker / WSL / Hyper-V / VPN 的机器上，这个顺序完全由系统决定，虚拟网卡
// 经常排在物理网卡前面，给出的地址对方连不上，用户只会觉得「功能坏了」。
//
// 新实现的优先级（selectLANIP）：
//   1. 用户在设置里显式指定的网卡 —— 最高优先，用户比任何启发式都清楚；
//   2. 默认路由出口 IP —— 内核路由表选出的「真正用来上网/出局域网」的网卡，
//      用一次 UDP connect 探测，不会真的发出任何数据包；
//   3. 遍历所有「非虚拟」网卡，挑第一块有私网 IPv4 的；
//   4. 只有虚拟网卡时仍给出一个非回环地址（并让 UI 依据 Virtual 标记提醒），
//      绝不退回 127.0.0.1 —— 那是对方 100% 连不上的死地址。

import (
	"net"
	"sort"
	"strings"
)

// InterfaceDTO 是设置页「网卡选择」下拉的一项。
type InterfaceDTO struct {
	Name string `json:"name"`
	IP   string `json:"ip"`
	// Virtual 是启发式判断：true 表示看起来像 Docker/WSL/VPN 等虚拟网卡。
	Virtual bool `json:"virtual"`
}

// ifaceAddr 是一块物理/虚拟网卡上的一个候选 IPv4。
type ifaceAddr struct {
	Name string
	IP   net.IP
}

// 虚拟网卡的常见名字片段（小写匹配）。刻意不包含裸的 "ethernet" —— Windows
// 物理网卡就叫 Ethernet；用 "vethernet" 精确命中 Hyper-V/WSL/Docker 的
// 「vEthernet (…)」虚拟交换机。
var virtualNICKeywords = []string{
	"docker", "veth", "virbr", "br-", // Docker / Linux bridge
	"wsl", "vethernet", "hyper-v", "default switch", // WSL / Hyper-V
	"vmware", "virtualbox", "vboxnet", "virtual", // 虚拟机网卡
	"vpn", "tun", "tap", "ppp", "wireguard", "openvpn", "ipsec", // VPN
	"l2tp", "tailscale", "zerotier", "cisco", "forticlient", // 更多 VPN 客户端
	"loopback", "pseudo", "bluetooth", "蓝牙", // 伪设备 / 蓝牙
}

func isVirtualNIC(name string) bool {
	n := strings.ToLower(name)
	for _, kw := range virtualNICKeywords {
		if strings.Contains(n, kw) {
			return true
		}
	}
	return false
}

// isPrivateIPv4 判断是否为 RFC1918 私网地址（含 169.254 链路本地）。
func isPrivateIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	return ip4[0] == 10 ||
		(ip4[0] == 172 && ip4[1] >= 16 && ip4[1] <= 31) ||
		(ip4[0] == 192 && ip4[1] == 168) ||
		(ip4[0] == 169 && ip4[1] == 254)
}

// collectCandidates 收集所有「已启用」网卡上的非回环 IPv4。
func collectCandidates() []ifaceAddr {
	var out []ifaceAddr
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsUnspecified() {
				continue
			}
			out = append(out, ifaceAddr{Name: iface.Name, IP: ip4})
		}
	}
	return out
}

// defaultRouteIP 用一次 UDP connect 探测内核默认路由的出口 IP。
// 目标用 TEST-NET-3 文档保留地址：不产生任何真实流量，只让内核按路由表选出源地址。
func defaultRouteIP() net.IP {
	conn, err := net.Dial("udp", "203.0.113.1:9")
	if err != nil {
		return nil
	}
	defer func() { _ = conn.Close() }()
	addr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok {
		return nil
	}
	return addr.IP.To4()
}

// selectLANIP 按优先级选出对外可直连的局域网 IP，并返回所选网卡名。
// preferred 是用户在设置里指定的网卡名；为空则自动选择。
func selectLANIP(preferred string) (ip string, ifaceName string) {
	candidates := collectCandidates()
	if len(candidates) == 0 {
		return "127.0.0.1", ""
	}

	// 1) 用户显式指定的网卡。
	if name := strings.TrimSpace(preferred); name != "" {
		for _, c := range candidates {
			if strings.EqualFold(c.Name, name) {
				return c.IP.String(), c.Name
			}
		}
		// 指定的网卡当前无可用 IPv4：静默回退到自动逻辑，UI 会依据
		// ReceiveStateDTO.InterfaceName 显示实际使用的网卡，用户可自行纠正。
	}

	// 2) 默认路由出口；只有它落在非虚拟网卡上时才采信。
	//    若 VPN 全局接管了默认路由（route IP 命中虚拟网卡），跳到下一步挑物理网卡。
	if routeIP := defaultRouteIP(); routeIP != nil {
		for _, c := range candidates {
			if c.IP.Equal(routeIP) && !isVirtualNIC(c.Name) {
				return c.IP.String(), c.Name
			}
		}
	}

	// 3) 非虚拟网卡里的第一个私网 IPv4。
	for _, c := range candidates {
		if isVirtualNIC(c.Name) {
			continue
		}
		if isPrivateIPv4(c.IP) {
			return c.IP.String(), c.Name
		}
	}

	// 4) 非虚拟网卡里的第一个（可能是公网 IP，但仍是真实网卡）。
	for _, c := range candidates {
		if isVirtualNIC(c.Name) {
			continue
		}
		return c.IP.String(), c.Name
	}

	// 5) 只剩虚拟网卡时也给一个非回环地址，并让 UI 通过 Virtual 标记提醒，
	//    绝不用 127.0.0.1 —— 那是对方 100% 连不上的死地址。
	return candidates[0].IP.String(), candidates[0].Name
}

// ListInterfaces 返回可供设置的网卡列表，真实网卡排在虚拟网卡前面。
func (s *Service) ListInterfaces() []InterfaceDTO {
	candidates := collectCandidates()
	out := make([]InterfaceDTO, 0, len(candidates))
	seen := make(map[string]bool, len(candidates))
	for _, c := range candidates {
		if seen[c.Name] {
			continue
		}
		seen[c.Name] = true
		out = append(out, InterfaceDTO{
			Name:    c.Name,
			IP:      c.IP.String(),
			Virtual: isVirtualNIC(c.Name),
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Virtual != out[j].Virtual {
			return !out[i].Virtual
		}
		return out[i].Name < out[j].Name
	})
	return out
}
