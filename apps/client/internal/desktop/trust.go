package desktop

// 设备白名单（首次信任 / TOFU）。
//
// 为什么需要它：接收默认「能发现就能投递」，但打开「投递前确认」之后，
// 每来一次都要点一下，高频使用会烦。让用户把常用设备记成白名单，
// 之后它就静默放行——而识别的依据必须是**证书指纹**，不是设备名：
// 名字谁都能改，而指纹要换就得换私钥。
//
// 存储与 settings/history 同目录：trusted.json（0600）。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/transfer"
)

const trustFileName = "trusted.json"

// TrustedPeer 是白名单里的一台设备。
type TrustedPeer struct {
	Fingerprint string `json:"fingerprint"`
	Name        string `json:"name"`
	AddedAt     int64  `json:"addedAt"`
}

func trustPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, trustFileName), nil
}

func loadTrusted() []TrustedPeer {
	p, err := trustPath()
	if err != nil {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var list []TrustedPeer
	if err := json.Unmarshal(b, &list); err != nil {
		return nil
	}
	out := make([]TrustedPeer, 0, len(list))
	for _, t := range list {
		if strings.TrimSpace(t.Fingerprint) != "" {
			out = append(out, t)
		}
	}
	return out
}

func saveTrusted(list []TrustedPeer) error {
	p, err := trustPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return os.WriteFile(p, b, 0o600)
	}
	return nil
}

func isTrusted(fp string) bool {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return false
	}
	for _, t := range loadTrusted() {
		if strings.EqualFold(t.Fingerprint, fp) {
			return true
		}
	}
	return false
}

func addTrusted(fp, name string) error {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return nil
	}
	list := loadTrusted()
	for i := range list {
		if strings.EqualFold(list[i].Fingerprint, fp) {
			if name != "" {
				list[i].Name = name
			}
			return saveTrusted(list)
		}
	}
	if name == "" {
		name = "未知设备"
	}
	list = append(list, TrustedPeer{Fingerprint: fp, Name: name, AddedAt: time.Now().Unix()})
	return saveTrusted(list)
}

func removeTrusted(fp string) error {
	fp = strings.ToLower(strings.TrimSpace(fp))
	list := loadTrusted()
	out := make([]TrustedPeer, 0, len(list))
	for _, t := range list {
		if !strings.EqualFold(t.Fingerprint, fp) {
			out = append(out, t)
		}
	}
	return saveTrusted(out)
}

// toTrustedDTO 把存储结构转成前端 DTO，附上便于核对的短码。
func toTrustedDTO(t TrustedPeer) TrustedPeerDTO {
	return TrustedPeerDTO{
		Fingerprint: t.Fingerprint,
		ShortCode:   transfer.ShortFingerprint(t.Fingerprint),
		Name:        t.Name,
		AddedAt:     t.AddedAt,
	}
}

// ListTrusted 返回白名单（新的在前）。
func (s *Service) ListTrusted() []TrustedPeerDTO {
	list := loadTrusted()
	out := make([]TrustedPeerDTO, 0, len(list))
	for _, t := range list {
		out = append(out, toTrustedDTO(t))
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].AddedAt > out[j].AddedAt })
	return out
}

// ForgetTrusted 从白名单里移除一台设备。
func (s *Service) ForgetTrusted(fingerprint string) error {
	if err := removeTrusted(fingerprint); err != nil {
		return err
	}
	s.emit(EventRecordsChanged, nil)
	return nil
}
