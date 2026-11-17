package desktop

import (
	"net"
	"testing"
)

func TestIsVirtualNIC(t *testing.T) {
	virtual := []string{
		"docker0", "veth1234", "br-abcdef", "virbr0",
		"vEthernet (WSL)", "vEthernet (Default Switch)", "vEthernet (DockerNAT)",
		"VMware Network Adapter VMnet1", "VirtualBox Host-Only Ethernet Adapter",
		"TAP-Windows Adapter V9", "OpenVPN Wintun", "WireGuard Tunnel",
		"Tailscale", "utun3", "ppp0", "蓝牙网络连接",
	}
	for _, name := range virtual {
		if !isVirtualNIC(name) {
			t.Errorf("isVirtualNIC(%q) = false, want true", name)
		}
	}
	real := []string{
		"Wi-Fi", "WLAN", "Ethernet", "以太网", "en0", "en1",
		"wlp3s0", "eth0", "Intel(R) Wi-Fi 6 AX200",
	}
	for _, name := range real {
		if isVirtualNIC(name) {
			t.Errorf("isVirtualNIC(%q) = true, want false（物理网卡被误判）", name)
		}
	}
}

func TestIsPrivateIPv4(t *testing.T) {
	priv := []string{"10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.23", "169.254.1.1"}
	for _, s := range priv {
		ip := net.ParseIP(s)
		if !isPrivateIPv4(ip) {
			t.Errorf("isPrivateIPv4(%s) = false, want true", s)
		}
	}
	pub := []string{"8.8.8.8", "172.15.0.1", "172.32.0.1", "11.0.0.1"}
	for _, s := range pub {
		ip := net.ParseIP(s)
		if isPrivateIPv4(ip) {
			t.Errorf("isPrivateIPv4(%s) = true, want false", s)
		}
	}
}

func TestSelectLANIPNeverLoopback(t *testing.T) {
	// 无论本机网卡如何，都不应返回回环地址 —— 那是对方 100% 连不上的死地址。
	ip, _ := selectLANIP("")
	if ip == "127.0.0.1" && len(collectCandidates()) > 0 {
		t.Fatalf("存在非回环候选时不应回落到 127.0.0.1")
	}
}
