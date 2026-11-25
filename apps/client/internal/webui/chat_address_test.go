package webui

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/chat"
)

func TestManualChatAddressKeepsSavedIdentity(t *testing.T) {
	s, h := newTestService(t)
	if err := s.startChat(); err != nil {
		t.Fatal(err)
	}
	defer s.stopChat()
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(s.chatPort))
	oldFP := strings.Repeat("0", 64)
	if oldFP == s.fp {
		oldFP = strings.Repeat("1", 64)
	}
	chat.UpsertContact(oldFP, "原好友", false)
	chat.SetContactChatAddr(oldFP, addr)
	if rec := postJSON(t, h, "/api/chat/contact", map[string]string{"action": "add", "addr": addr}); rec.Code != http.StatusBadRequest {
		t.Fatalf("地址仍在但证书变化时必须拒绝：%d %s", rec.Code, rec.Body.String())
	}
	if _, ok := chat.FindContact(s.fp); ok {
		t.Fatal("身份变化不能静默创建新好友")
	}
	if old, ok := chat.FindContact(oldFP); !ok || old.ChatAddr != addr || old.Name != "原好友" {
		t.Fatalf("失败不能覆盖原好友：%+v", old)
	}
}

func TestManualChatFailedProbeDoesNotSave(t *testing.T) {
	s, h := newTestService(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s.ctx = ctx
	before := len(chat.ListContacts())
	if rec := postJSON(t, h, "/api/chat/contact", map[string]string{"action": "add", "addr": "127.0.0.1:54321"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("连接失败应拒绝添加：%d %s", rec.Code, rec.Body.String())
	}
	if after := len(chat.ListContacts()); after != before {
		t.Fatalf("连接失败仍写入好友：%d -> %d", before, after)
	}
}

func TestChatAddressDTOUsesChatPort(t *testing.T) {
	s, h := newTestService(t)
	if err := s.startChat(); err != nil {
		t.Fatal(err)
	}
	defer s.stopChat()
	var st StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.ChatReady || st.ChatPort != s.chatPort || st.ChatPort == 0 {
		t.Fatalf("没有暴露实际聊天端口：%+v", st)
	}
	for _, addr := range st.ChatAddresses {
		host, port, err := net.SplitHostPort(addr)
		if err != nil || net.ParseIP(host) == nil || net.ParseIP(host).IsLoopback() || port != strconv.Itoa(st.ChatPort) {
			t.Fatalf("不可分享的本机聊天地址：%q", addr)
		}
	}
	fp := strings.Repeat("c", 64)
	chat.UpsertContact(fp, "有地址的好友", false)
	chat.SetContactChatAddr(fp, "192.168.4.20:50100")
	s.mu.Lock()
	s.peers["192.168.4.20:50200"] = PeerInfo{Addr: "192.168.4.20:50200", Fingerprint: fp, ChatPort: 50300, Compatible: true}
	s.mu.Unlock()
	read := func() ChatContactDTO {
		var out struct {
			Contacts []ChatContactDTO `json:"contacts"`
		}
		rec := postJSON(t, h, "/api/chat/contacts", nil)
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		for _, c := range out.Contacts {
			if c.FP == fp {
				return c
			}
		}
		t.Fatal("好友不在DTO中")
		return ChatContactDTO{}
	}
	c := read()
	if c.ChatAddr != "192.168.4.20:50300" || c.Addr != "192.168.4.20:50200" {
		t.Fatalf("聊天地址误用了文件传输口：%+v", c)
	}
	s.mu.Lock()
	delete(s.peers, "192.168.4.20:50200")
	s.mu.Unlock()
	c = read()
	if c.ChatAddr != "192.168.4.20:50100" {
		t.Fatalf("离线后没有回退保存的聊天地址：%+v", c)
	}
}
