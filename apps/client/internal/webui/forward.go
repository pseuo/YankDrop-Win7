package webui

// 转寄 / 转发在 ui 模式的落点。
//
// 记录页可把本机已有文件直传给第三台设备；聊天页可把消息转发给好友或群组。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/transfer"
)

// handleForward 把本机已有的一批文件直传给第三台设备。
// 与 GUI 的 history「转寄」同语义：走发送闸（同一时刻一笔），结果进
// 任务列表与历史；「点完就走」——请求在任务启动后立刻返回。
func (s *Service) handleForward(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Paths []string `json:"paths"`
		Addr  string   `json:"addr"`
		Fp    string   `json:"fp"`
		Note  string   `json:"note"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	addr := strings.TrimSpace(in.Addr)
	if addr == "" {
		failCode(w, http.StatusBadRequest, errcodeNoTarget, "缺少目标地址")
		return
	}
	if len(in.Paths) == 0 {
		failCode(w, http.StatusBadRequest, errcodeNoFiles, "没有可转发的文件")
		return
	}
	entries := make([]transfer.FileEntry, 0, len(in.Paths))
	total := int64(0)
	for _, p := range in.Paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			failCode(w, http.StatusBadRequest, errcodeNoFiles, "文件不存在或不可读："+filepath.Base(p))
			return
		}
		entries = append(entries, transfer.FileEntry{Name: info.Name(), Path: p, Size: info.Size()})
		total += info.Size()
	}
	if len(entries) == 0 {
		failCode(w, http.StatusBadRequest, errcodeNoFiles, "没有可转发的文件")
		return
	}

	if err := s.beginSend(); err != nil {
		failCode(w, http.StatusConflict, errcodeBusy, err.Error())
		return
	}
	fp := strings.ToLower(strings.TrimSpace(in.Fp))
	peerLabel := addr
	if p, ok := s.peerByFingerprint(fp); ok && fp != "" {
		peerLabel = p.Name
	}
	t, tctx, tcancel := s.newSendTask(peerLabel)
	s.mu.Lock()
	t.dto.BytesTotal = total
	if len(entries) == 1 {
		t.dto.FileName = entries[0].Name
	}
	s.mu.Unlock()
	s.emitTasks()

	crash.Guard("webui-forward", func() {
		defer s.endSend()
		defer tcancel()
		res, err := transfer.SendWithOptions(tctx, addr, entries, transfer.SendOptions{
			ExpectedFingerprint: fp,
			FromName:            s.Cfg().DeviceName,
			Note:                strings.TrimSpace(in.Note),
			Gate:                t.gate,
			Limiter:             s.sendLimiter,
		}, func(p transfer.Progress) {
			s.mu.Lock()
			t.dto.BytesDone = p.BytesDone
			t.dto.BytesTotal = p.BytesTotal
			t.dto.Verifying = p.Verifying
			if p.FileName != "" {
				t.dto.FileName = p.FileName
			}
			s.mu.Unlock()
		})
		if err != nil {
			state := "failed"
			msg := err.Error()
			if errors.Is(err, context.Canceled) {
				state = "canceled"
				msg = "已取消"
			}
			s.endTask(t.dto.ID, state, msg, true)
			s.appendHistory(HistoryItem{
				Time: time.Now().Unix(), Kind: "transfer", Direction: "send",
				Peer: peerLabel, FileCount: len(entries), TotalBytes: total,
				OK: false, Error: msg,
			})
			return
		}
		s.mu.Lock()
		t.dto.Verified = res.Verified
		s.mu.Unlock()
		s.endTask(t.dto.ID, "done", "", true)
		s.appendHistory(HistoryItem{
			Time: time.Now().Unix(), Kind: "transfer", Direction: "send",
			Peer: peerLabel, FileName: entries[0].Name,
			FileCount: len(entries), TotalBytes: res.TotalBytes,
			OK: true,
		})
	})
	okJSON(w, map[string]any{"ok": true, "taskId": t.dto.ID})
}

// handleChatForward 把一条聊天消息转发给另一个会话。一次一个目标，
// 页面逐目标调用（失败逐条展示——与 GUI 的「转发到多个会话逐个报」
// 同口径）。targets 由页面组织：room = 群 ID；fp = 好友指纹。
func (s *Service) handleChatForward(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
		Room  string `json:"room"` // 转发目标：群
		Fp    string `json:"fp"`   // 转发目标：好友（room 与 fp 二选一）
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	conv := strings.TrimSpace(in.Conv)
	msgID := strings.TrimSpace(in.MsgID)
	room := strings.TrimSpace(in.Room)
	fp := strings.ToLower(strings.TrimSpace(in.Fp))
	if conv == "" || msgID == "" {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, "转发参数不完整")
		return
	}
	if (room == "") == (fp == "") {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, "转发目标必须是群或好友之一")
		return
	}

	// 源消息在源会话里找（源可以是房间也可以是 1 对 1，ThreadConv
	// 两种键通吃——ThreadRoom 内部就是 ThreadConv(fpKey(roomID))）。
	m, found := findThreadMsg(fpKeyOf(conv), msgID)
	if !found {
		failCode(w, http.StatusNotFound, errcodeNotFound, "消息不存在")
		return
	}
	if m.State == "recalled" {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, "已撤回的消息不能转发")
		return
	}

	if room != "" {
		if err := s.forwardToRoom(room, m); err != nil {
			failCode(w, http.StatusBadRequest, errcodeChatInvalid, err.Error())
			return
		}
		okJSON(w, nil)
		return
	}
	if err := s.forwardToContact(fp, m); err != nil {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, err.Error())
		return
	}
	okJSON(w, nil)
}

// forwardToRoom 把一条消息转发进群（编排层负责附件归档与扇出）。
func (s *Service) forwardToRoom(room string, m chat.Message) error {
	if _, ok := chat.FindRoom(room); !ok {
		return fmt.Errorf("群聊不存在")
	}
	path := ""
	if m.Kind != chat.KindText {
		path = m.Path
		if path == "" {
			return fmt.Errorf("文件还没下载到本机，先点「下载」再转发")
		}
		if _, err := os.Stat(path); err != nil {
			return fmt.Errorf("文件已不在本机，无法转发")
		}
	}
	_, err := s.rooms.SendRoom(room, string(m.Kind), m.Text, path, "")
	return err
}

// forwardToContact 把一条消息转发给一位好友（与 handleChatSend 的
// 尾段同构：ack 同步、串行发送、附件归档、失败落库）。
func (s *Service) forwardToContact(fp string, m chat.Message) error {
	peer, online := s.peerByFingerprint(fp)
	if !online || peer.ChatPort <= 0 {
		return fmt.Errorf("对方不在线，无法发送")
	}
	addr := s.chatDialAddr(fp, peer.Addr)
	peerName := peer.Name
	if c, ok := chat.FindContact(fp); ok {
		peerName = c.Name
	}

	out := chat.Outgoing{
		ID:   chat.NewMessageID(),
		Kind: m.Kind,
		Text: m.Text,
	}
	out.Name, out.Mime = m.Name, m.Mime

	if m.Kind != chat.KindText {
		if m.Path == "" {
			return fmt.Errorf("文件还没下载到本机，先点「下载」再转发")
		}
		info, err := os.Stat(m.Path)
		if err != nil {
			return fmt.Errorf("文件已不在本机，无法转发")
		}
		// 附件口径与手发一致：超限自动转大文件卡片——但转卡片必须
		// 先归档再发（卡片只带元数据，fget 在发送后才可能到来）；
		// 未超限直接以本机存档原件为载荷（转发不复制临时文件——
		// 原件本来就在存档里，发送成功后归档层再复制进目标会话）。
		if (m.Kind == chat.KindImage || m.Kind == chat.KindFile) && info.Size() > chat.MaxAttachmentBytes {
			copied := chat.CopyAttachmentForSend(fpKeyOf(fp), m.Path, m.Name)
			if copied == "" {
				return fmt.Errorf("附件归档失败")
			}
			out.Kind = chat.KindBigFile
			out.PayloadPath = copied
		} else {
			out.PayloadPath = m.Path
		}
	}
	if err := out.Validate(); err != nil {
		return err
	}
	if out.Kind != chat.KindText {
		out.Progress = func(sent, total int64) {
			s.hub.broadcast("chat-progress", map[string]any{
				"id": out.ID, "conv": fpKeyOf(fp), "sent": sent, "total": total,
			})
		}
	}

	// 待发气泡先上屏（与手发同一视觉口径）。
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath,
		PeerFP: fp, PeerName: peerName, TS: time.Now().UnixMilli(),
	}
	s.hub.broadcast("chat-msg", pending)

	s.chatMu.Lock()
	sent, err := chat.Send(s.ctx, addr, fp, s.deviceName(), peerName, out)
	s.chatMu.Unlock()

	// 转发的载荷是原会话的存档件（或刚归档的卡片原件）：无论成败都
	// 保留——原件归原会话引用，归档件归本会话卡片引用，一个都不能删
	//（那条红线在 removeAttachmentQuiet）。
	if err != nil {
		return err
	}
	sent.PeerFP = fp
	if sent.State == "ok" {
		if sent.Kind != chat.KindText && sent.Kind != chat.KindBigFile {
			sent.Path = chat.CopyAttachmentForSend(fpKeyOf(fp), out.PayloadPath, out.Name)
		}
		chat.UpsertContact(fp, "", true)
		_ = chat.AppendMessage(sent)
	} else {
		_ = chat.AppendMessage(sent)
	}
	s.hub.broadcast("chat-msg", sent)
	s.emitChatContacts()
	return nil
}
