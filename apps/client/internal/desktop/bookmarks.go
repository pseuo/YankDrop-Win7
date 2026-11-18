package desktop

// 地址簿：记住手动直连过的 IP:端口。
//
// 为什么需要：mDNS 依赖组播，企业网、容器、开了 AP 隔离的 Wi-Fi 里经常收不到
// 广播。这时唯一的路径是手动填 IP:端口——端口固定后这串地址是长期有效的，
// 每次重粘一遍毫无意义，而且粘贴错了只会看到「连接超时」。
//
// 存储与 settings/trusted 同目录：bookmarks.json（0600）。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/transfer"
)

const bookmarkFileName = "bookmarks.json"

/**
 * bookmarkMu 串行化地址簿的「读-改-写」。
 *
 * 这个文件是「整份读出来、改一处、整份写回去」的模式，没有锁的话：
 * 群发到 3 台手动地址时，3 个 goroutine 各自读到同一份旧表、各自写回，
 * 最后只有一个新增活下来，另外两台设备的 TOFU 指纹白记。
 */
var bookmarkMu sync.Mutex

// bookmarkStore 是地址簿里的一条记录。
type bookmarkStore struct {
	Addr        string `json:"addr"`
	Name        string `json:"name,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	LastUsed    int64  `json:"lastUsed"`
	Pinned      bool   `json:"pinned,omitempty"`
}

func bookmarkPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, bookmarkFileName), nil
}

func loadBookmarks() []bookmarkStore {
	p, err := bookmarkPath()
	if err != nil {
		return nil
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var list []bookmarkStore
	if err := json.Unmarshal(b, &list); err != nil {
		return nil
	}
	out := make([]bookmarkStore, 0, len(list))
	for _, it := range list {
		if strings.TrimSpace(it.Addr) != "" {
			out = append(out, it)
		}
	}
	return out
}

func saveBookmarks(list []bookmarkStore) error {
	p, err := bookmarkPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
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

// maxBookmarks 防止地址簿无限增长后把首页撑爆。
const maxBookmarks = 50

// BookmarkAddr 记下（或更新）一个手动地址。
func (s *Service) BookmarkAddr(addr, name, fingerprint string) error {
	bookmarkMu.Lock()
	defer bookmarkMu.Unlock()

	addr = strings.TrimSpace(addr)
	if addr == "" {
		return errCode(ErrCodeBadAddr)
	}
	list := loadBookmarks()
	now := time.Now().Unix()
	for i := range list {
		if list[i].Addr == addr {
			if name != "" {
				list[i].Name = name
			}
			if fingerprint != "" {
				list[i].Fingerprint = strings.ToLower(fingerprint)
			}
			list[i].LastUsed = now
			return saveBookmarks(list)
		}
	}
	list = append(list, bookmarkStore{
		Addr: addr, Name: strings.TrimSpace(name),
		Fingerprint: strings.ToLower(strings.TrimSpace(fingerprint)),
		LastUsed:    now,
	})
	if len(list) > maxBookmarks {
		// 先按「常用的优先」排，再截断，别把刚加进来的挤掉。
		sort.SliceStable(list, func(i, j int) bool { return list[i].LastUsed > list[j].LastUsed })
		list = list[:maxBookmarks]
	}
	return saveBookmarks(list)
}

// ListBookmarks 返回地址簿（置顶优先，其次最近使用）。
func (s *Service) ListBookmarks() []BookmarkDTO {
	list := loadBookmarks()
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Pinned != list[j].Pinned {
			return list[i].Pinned
		}
		return list[i].LastUsed > list[j].LastUsed
	})
	out := make([]BookmarkDTO, 0, len(list))
	for _, it := range list {
		out = append(out, BookmarkDTO{
			Addr: it.Addr, Name: it.Name, Fingerprint: it.Fingerprint,
			// ShortCode 是指纹短码（a1b2-c3d4-…）：TOFU 记下的那台设备的
			// 「脸」。界面上把它摆出来，用户才能真的去核对——TOFO 信任模型
			// 成立的前提是「首次指纹真的被看过」，而不是藏在 JSON 里。
			ShortCode: transfer.ShortFingerprint(it.Fingerprint),
			LastUsed:  it.LastUsed, Pinned: it.Pinned,
		})
	}
	return out
}

// RemoveBookmark 删掉一条地址。
func (s *Service) RemoveBookmark(addr string) error {
	bookmarkMu.Lock()
	defer bookmarkMu.Unlock()

	list := loadBookmarks()
	out := make([]bookmarkStore, 0, len(list))
	for _, it := range list {
		if it.Addr != strings.TrimSpace(addr) {
			out = append(out, it)
		}
	}
	return saveBookmarks(out)
}

// PinBookmark 切换置顶。
func (s *Service) PinBookmark(addr string, pinned bool) error {
	bookmarkMu.Lock()
	defer bookmarkMu.Unlock()

	addr = strings.TrimSpace(addr)
	list := loadBookmarks()
	for i := range list {
		if list[i].Addr == addr {
			list[i].Pinned = pinned
			return saveBookmarks(list)
		}
	}
	return errCode(ErrCodeBadAddr)
}

// peekBookmarkFingerprint 取某个地址记住的指纹，供手动直连时校验身份。
//
// 这是手动直连唯一能做的 TOFU：第一次连的时候没有可信来源（用户自己粘的地址），
// 之后每次都用记住的指纹核对，换了机器（或有人抢了那个 IP）就会握手失败。
func peekBookmarkFingerprint(addr string) string {
	for _, it := range loadBookmarks() {
		if it.Addr == strings.TrimSpace(addr) && it.Fingerprint != "" {
			return it.Fingerprint
		}
	}
	return ""
}
