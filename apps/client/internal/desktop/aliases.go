package desktop

// 设备本机别名：按对端证书指纹给设备起一个「自己看得懂」的名字。
//
// 为什么不用 mDNS 广播的 name：那是对方自报的，随时能改，也无法表达
// 「这是我三楼的 NAS」这种本地语义。指纹来自 TLS 层、不可伪造且稳定，
// 是记住「这台设备是谁」的正确锚点。
//
// 与 settings/trusted/bookmarks 同目录：aliases.json（0600）。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/yankdrop/client/internal/config"
)

const aliasFileName = "aliases.json"

// aliasMu 串行化「读-改-写」，与 bookmarkMu 同理。
var aliasMu sync.Mutex

type aliasStore struct {
	Entries map[string]string `json:"entries"` // 小写指纹 → 别名
}

func aliasPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, aliasFileName), nil
}

func loadAliases() map[string]string {
	p, err := aliasPath()
	if err != nil {
		return map[string]string{}
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return map[string]string{}
	}
	var st aliasStore
	if err := json.Unmarshal(b, &st); err != nil || st.Entries == nil {
		return map[string]string{}
	}
	out := make(map[string]string, len(st.Entries))
	for fp, name := range st.Entries {
		fp = strings.ToLower(strings.TrimSpace(fp))
		if fp != "" && strings.TrimSpace(name) != "" {
			out[fp] = name
		}
	}
	return out
}

func saveAliases(entries map[string]string) error {
	p, err := aliasPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(aliasStore{Entries: entries}, "", "  ")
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

// aliasFor 返回某指纹的别名；没有则返回空串（调用方回落到自报名）。
func aliasFor(fp string) string {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return ""
	}
	return loadAliases()[fp]
}

// SetDeviceAlias 给指纹设别名。别名留空表示清除该条（恢复显示自报名）。
func (s *Service) SetDeviceAlias(fingerprint, name string) error {
	aliasMu.Lock()
	defer aliasMu.Unlock()
	fp := strings.ToLower(strings.TrimSpace(fingerprint))
	if fp == "" {
		return errCode(ErrCodeBadAddr)
	}
	entries := loadAliases()
	name = strings.TrimSpace(name)
	if name == "" {
		delete(entries, fp)
	} else {
		entries[fp] = name
	}
	if err := saveAliases(entries); err != nil {
		return err
	}
	s.refreshPeersAliases()
	return nil
}

// refreshPeersAliases 在别名变化后重建设备快照并推给前端，避免要等下一轮 mDNS 广播。
func (s *Service) refreshPeersAliases() {
	s.mu.Lock()
	for id, d := range s.peers {
		d.Alias = aliasFor(d.Fingerprint)
		if d.Alias != "" {
			d.DisplayName = d.Alias
		} else {
			d.DisplayName = d.Name
		}
		s.peers[id] = d
	}
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emit(EventDevicesFound, snapshot)
}
