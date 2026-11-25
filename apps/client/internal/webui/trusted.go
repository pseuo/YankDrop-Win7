package webui

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yankdrop/client/internal/chat"
)

// TrustedDeviceMeta 只提供显示信息；只有 Config.Trusted 能授予免确认权限。
type TrustedDeviceMeta struct {
	Name string `json:"name"`
	Note string `json:"note"`
}

// trustedMax 限制记住的设备数量；淘汰最旧指纹时同步清理元数据。
const trustedMax = 512

const trustedNoteMax = 60

type trustedDeviceDTO struct {
	FP   string `json:"fp"`
	Name string `json:"name"`
	Note string `json:"note"`
}

func trustedFingerprint(fp string) string {
	return strings.ToLower(strings.TrimSpace(fp))
}

func (s *Service) isTrusted(fp string) bool {
	fp = trustedFingerprint(fp)
	if fp == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.isTrustedLocked(fp)
}

// isTrustedLocked 的调用方必须持有 s.mu；不能从持锁路径调用 isTrusted。
func (s *Service) isTrustedLocked(fp string) bool {
	for _, saved := range s.cfg.Trusted {
		if trustedFingerprint(saved) == fp {
			return true
		}
	}
	return false
}

// rememberTrusted 保留只传指纹的旧调用口径；名称来自用户确认的 offer。
// 指纹去重、容量淘汰和元数据清理在同一把锁下完成，落盘及事件在锁外。
func (s *Service) rememberTrusted(fp string, names ...string) error {
	fp = trustedFingerprint(fp)
	if fp == "" {
		return nil
	}
	name := ""
	if len(names) > 0 {
		name = strings.TrimSpace(names[0])
	}
	s.mu.Lock()
	seen := make(map[string]bool, len(s.cfg.Trusted)+1)
	trusted := make([]string, 0, len(s.cfg.Trusted)+1)
	for _, saved := range s.cfg.Trusted {
		saved = trustedFingerprint(saved)
		if saved != "" && !seen[saved] {
			seen[saved] = true
			trusted = append(trusted, saved)
		}
	}
	if !seen[fp] {
		trusted = append(trusted, fp)
	}
	if len(trusted) > trustedMax {
		trusted = trusted[len(trusted)-trustedMax:]
	}
	// 重建只含仍受信指纹的 map，防止被淘汰设备的旧备注残留。
	meta := make(map[string]TrustedDeviceMeta, len(trusted))
	for _, saved := range trusted {
		if m, ok := s.cfg.TrustedMeta[saved]; ok {
			meta[saved] = m
		}
	}
	if name != "" {
		m := meta[fp]
		m.Name = name
		meta[fp] = m
	}
	s.cfg.Trusted = trusted
	s.cfg.TrustedMeta = meta
	s.mu.Unlock()

	err := s.saveConfig()
	s.emitTrustedChanged(fp)
	if err != nil {
		logf("信任表落盘失败：%v", err)
	}
	return err
}

// forgetTrusted 先撤销内存授权，再尝试保存；保存失败也绝不恢复授权。
// 对已撤销指纹仍保存一次，允许用户在修复存储故障后重试落盘。
func (s *Service) forgetTrusted(fp string) error {
	fp = trustedFingerprint(fp)
	s.mu.Lock()
	trusted := make([]string, 0, len(s.cfg.Trusted))
	for _, saved := range s.cfg.Trusted {
		if trustedFingerprint(saved) != fp {
			trusted = append(trusted, saved)
		}
	}
	s.cfg.Trusted = trusted
	for saved := range s.cfg.TrustedMeta {
		if trustedFingerprint(saved) == fp {
			delete(s.cfg.TrustedMeta, saved)
		}
	}
	s.mu.Unlock()

	err := s.saveConfig()
	// 即使落盘失败，其他页面也应刷新已经撤销的当前进程状态。
	s.emitTrustedChanged(fp)
	if err != nil {
		logf("撤销信任保存失败：%v", err)
		return fmt.Errorf("当前进程已撤销免确认，但未能保存；重启后可能恢复：%w", err)
	}
	return nil
}

func (s *Service) emitTrustedChanged(fp string) {
	s.hub.broadcast("trusted-changed", map[string]string{"fp": fp})
}

// trustedDevices 在锁内复制配置与在线名称，联系人磁盘读取在锁外进行。
// 身份只按完整指纹匹配，绝不从传输记录或同名设备推断。
func (s *Service) trustedDevices() []trustedDeviceDTO {
	s.mu.Lock()
	online := make(map[string]PeerInfo, len(s.peers))
	for _, peer := range s.peers {
		fp := trustedFingerprint(peer.Fingerprint)
		if strings.TrimSpace(peer.Name) == "" {
			continue
		}
		old, ok := online[fp]
		if !ok || peer.LastSeen > old.LastSeen || (peer.LastSeen == old.LastSeen && peer.Name < old.Name) {
			online[fp] = peer
		}
	}
	devices := make([]trustedDeviceDTO, 0, len(s.cfg.Trusted))
	seen := make(map[string]bool, len(s.cfg.Trusted))
	for _, saved := range s.cfg.Trusted {
		fp := trustedFingerprint(saved)
		if fp == "" || seen[fp] {
			continue
		}
		seen[fp] = true
		meta := s.cfg.TrustedMeta[fp]
		name := strings.TrimSpace(online[fp].Name)
		if name == "" {
			name = strings.TrimSpace(meta.Name)
		}
		devices = append(devices, trustedDeviceDTO{FP: fp, Name: name, Note: meta.Note})
	}
	s.mu.Unlock()

	var contacts map[string]string
	for i := range devices {
		if devices[i].Name != "" {
			continue
		}
		if contacts == nil {
			contacts = make(map[string]string)
			for _, c := range chat.ListContacts() {
				contacts[trustedFingerprint(c.FP)] = strings.TrimSpace(c.Name)
			}
		}
		devices[i].Name = contacts[devices[i].FP]
	}
	return devices
}

// handleTrustedDevices 返回 {"devices":[{"fp":...,"name":...,"note":...}]}。
// 空列表必须编码为 []，不从孤立元数据或联系人新增任何授权。
func (s *Service) handleTrustedDevices(w http.ResponseWriter, r *http.Request) {
	okJSON(w, map[string]any{"devices": s.trustedDevices()})
}

func validTrustedNote(note string) bool {
	if !utf8.ValidString(note) || utf8.RuneCountInString(note) > trustedNoteMax {
		return false
	}
	for _, ch := range note {
		if unicode.IsControl(ch) {
			return false
		}
	}
	return true
}

// handleTrustedDevice 只允许改备注或撤销，不能通过元数据授信。
func (s *Service) handleTrustedDevice(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action string  `json:"action"`
		FP     string  `json:"fp"`
		Note   *string `json:"note"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	if err := decoder.Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	// 不能忽略有效 JSON 后面的第二份 JSON 或截断的超限尾部。
	if err := decoder.Decode(new(any)); err != io.EOF {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	fp := trustedFingerprint(in.FP)
	if !validChatFingerprint(fp) {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "设备指纹必须是完整的 64 位十六进制字符串")
		return
	}
	switch in.Action {
	case "note":
		if in.Note == nil || !validTrustedNote(*in.Note) {
			failCode(w, http.StatusBadRequest, errcodeBadReq, "备注最多 60 个 Unicode 字符，且不能包含控制字符")
			return
		}
		s.mu.Lock()
		if !s.isTrustedLocked(fp) {
			s.mu.Unlock()
			failCode(w, http.StatusNotFound, errcodeNotFound, "设备不在受信列表中")
			return
		}
		if s.cfg.TrustedMeta == nil {
			s.cfg.TrustedMeta = make(map[string]TrustedDeviceMeta)
		}
		meta := s.cfg.TrustedMeta[fp]
		meta.Note = *in.Note
		s.cfg.TrustedMeta[fp] = meta
		s.mu.Unlock()
		if err := s.saveConfig(); err != nil {
			logf("信任备注保存失败：%v", err)
			s.emitTrustedChanged(fp)
			failCode(w, http.StatusInternalServerError, errcodeNotReady, "当前进程已更新备注，但未能保存")
			return
		}
		s.emitTrustedChanged(fp)
	case "revoke":
		if err := s.forgetTrusted(fp); err != nil {
			failCode(w, http.StatusInternalServerError, errcodeNotReady, err.Error())
			return
		}
	default:
		failCode(w, http.StatusBadRequest, errcodeBadReq, "操作只支持 note / revoke")
		return
	}
	okJSON(w, nil)
}
