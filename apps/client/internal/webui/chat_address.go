package webui

import (
	"fmt"
	"net"
	"sort"
	"strconv"
)

func canonicalChatAddr(addr string) (string, error) {
	host, portText, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil {
		return "", fmt.Errorf("聊天地址必须是 IP:端口（IPv6 请使用 [地址]:端口）")
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return "", fmt.Errorf("聊天端口必须在 1 到 65535 之间")
	}
	return net.JoinHostPort(net.ParseIP(host).String(), strconv.Itoa(port)), nil
}

// localChatAddresses 展示已启用网卡上的 IPv4 聊天地址，供对方手动添加。
// 排除回环地址；多网卡保留全部地址，由用户选择双方网络可达的那个。
func localChatAddresses(port int) []string {
	out := make([]string, 0)
	if port < 1 || port > 65535 {
		return out
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	seen := make(map[string]bool)
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			n, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip := n.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() {
				continue
			}
			hostPort := net.JoinHostPort(ip.String(), strconv.Itoa(port))
			if !seen[hostPort] {
				seen[hostPort] = true
				out = append(out, hostPort)
			}
		}
	}
	sort.Strings(out)
	return out
}
