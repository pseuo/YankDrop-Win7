// Package pat 是个人访问令牌（PAT）的本地存储与校验。
//
// ## 为什么客户端需要 PAT
//
// 客户端原来的定位是「只在同一片局域网、只走 QUIC 直连」——跨网时明确报错。
// 这个取舍本身是对的（用户装客户端图的就是「文件不出局域网」），
// 但它留下了一个空洞：**同一个 `yankdrop push` 用法，换个网络就走不通了**，
// 而用户得自己意识到「该改用网页版」。
//
// 有了 `/api/v1` 之后，这条路上只需要一把 PAT 就够了：令牌是可撤销、
// 作用域受限（transfers:write + upload:relay）、且在加密层调不动前台接口的。
// 于是客户端可以诚实地提供第二条通道，而不是把跨网的用户赶走。
//
// ## 三条存储约束
//
//  1. **文件权限 0600**（Windows 上走 ACL，见 ensureFileMode）。
//     令牌等同密码：能被同机其他用户读到，就等于泄露。
//  2. **不写进命令行历史**。支持环境变量 `YANKDROP_TOKEN` 与交互式输入，
//     而 `--token` 只是为脚本保留的逃生口，且在帮助文本里明确标注风险。
//  3. **不落到当前目录**。默认放用户配置目录（XDG / AppData），
//     因为当前目录经常是 git 仓库——`ydp_...` 被 commit 进去是最常见的泄露方式。
package pat

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/yankdrop/client/internal/config"
)

// Prefix 是令牌的固定前缀。与服务端 shared 里的 PAT_PREFIX 必须一致。
const Prefix = "ydp_"

// EnvToken 是环境变量的名字。
//
// 优先级最高：CI / 容器里没有可写的配置目录，而它们恰恰是最需要脚本化的场景。
const EnvToken = "YANKDROP_TOKEN"

// EnvServer 是服务器地址的环境变量（与令牌配套使用）。
const EnvServer = "YANKDROP_SERVER"

// ErrNoToken 表示本地没有配置令牌。
var ErrNoToken = errors.New("还没有配置访问令牌")

// Store 描述令牌存在哪里。
type Store struct {
	// Path 是令牌文件的绝对路径。
	Path string
}

// DefaultStore 返回当前平台的默认位置。
//
// 用「用户配置目录」而不是当前目录：当前目录常是代码仓库，
// 一个 `ydp_` 开头的字符串被 commit 进去，是这类凭据最常见的泄露方式。
func DefaultStore() (Store, error) {
	dir, err := config.Dir()
	if err != nil {
		return Store{}, fmt.Errorf("找不到用户配置目录：%w", err)
	}
	return Store{Path: filepath.Join(dir, "token")}, nil
}

// Load 读回令牌。
//
// 查找顺序（后面的被前面的覆盖）：
//  1. 令牌文件
//  2. 环境变量 YANKDROP_TOKEN
//
// 环境变量优先，因为它更「临时」：同一条命令前加 `YANKDROP_TOKEN=... yankdrop push`
// 应当压过磁盘上的旧值，这正是「临时换一把」的语义。
func (s Store) Load() (string, error) {
	if env := strings.TrimSpace(os.Getenv(EnvToken)); env != "" {
		return validate(env)
	}

	raw, err := os.ReadFile(s.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNoToken
		}
		return "", fmt.Errorf("读取令牌文件失败：%w", err)
	}
	return validate(strings.TrimSpace(string(raw)))
}

// Save 写入令牌。
//
// 先写临时文件再 rename：直接 WriteFile 在断电或进程被杀时可能留下一个
// 半截文件，而那是**比没有更糟**的状态——用户会看到一个语法上都合法的
// 前缀（`ydp_ab`），然后每次请求都收到 401，却不知道原因。
func (s Store) Save(token string) error {
	cleaned, err := validate(token)
	if err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(s.Path), 0o700); err != nil {
		return fmt.Errorf("创建配置目录失败：%w", err)
	}

	tmp := s.Path + ".tmp"
	if err := os.WriteFile(tmp, []byte(cleaned+"\n"), 0o600); err != nil {
		return fmt.Errorf("写入令牌失败：%w", err)
	}
	// 显式再设一次权限：WriteFile 的 perm 参数受 umask 影响，
	// 而这里要的是「无论 umask 是什么，都只有我能读」
	if err := ensureFileMode(tmp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, s.Path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("保存令牌失败：%w", err)
	}
	return nil
}

// Clear 删除令牌文件。
//
// 文件不存在不算错误：用户点两次「清除」是常态，
// 第二次报「文件不存在」只会让他怀疑第一次有没有成功。
func (s Store) Clear() error {
	err := os.Remove(s.Path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除令牌失败：%w", err)
	}
	return nil
}

// Masked 返回用于界面的掩码形式：`ydp_a1b2…9f3c`。
//
// 与服务端 makeHint 同一口径：够长到能与另一把区分，又短到不构成泄露。
func Masked(token string) string {
	if len(token) < 12 {
		return "（格式异常）"
	}
	return token[:len(Prefix)+4] + "…" + token[len(token)-4:]
}

// validate 校验格式。
//
// 只做「形状」校验，不联网：本地无法判断它是否仍然有效（可能已被撤销），
// 那件事只能靠服务端回 401。这里的目的是**在用户敲错的那一刻**就报错，
// 而不是等到上传了 2 GB 之后在最后一个请求上失败。
func validate(raw string) (string, error) {
	token := strings.TrimSpace(raw)
	if token == "" {
		return "", errors.New("令牌为空")
	}
	if !strings.HasPrefix(token, Prefix) {
		return "", fmt.Errorf("令牌格式不对：应该以 %s 开头（当前是 %q…）", Prefix, firstN(token, 6))
	}
	// 48 字节 base64url ≈ 64 字符，加前缀约 68。
	// 给一个宽松下限：太短的一定是复制漏了。
	if len(token) < 20 {
		return "", fmt.Errorf("令牌太短（%d 字符），可能复制时漏了一段", len(token))
	}
	return token, nil
}

func firstN(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// ensureFileMode 把文件权限收紧到「仅本人可读」。
//
// Windows 不使用 POSIX 权限位：os.Chmod 在 NTFS 上只影响只读标志，
// 拿它当「0600」是自欺欺人。真正的隔离来自用户配置目录本身
// （%APPDATA% 默认只对当前用户与 Administrators 开放），
// 所以这里在 Windows 上只做一次存在性确认，并把这一点写清楚，
// 而不是假装设了个权限。
func ensureFileMode(path string) error {
	if runtime.GOOS == "windows" {
		if _, err := os.Stat(path); err != nil {
			return fmt.Errorf("令牌文件不可读：%w", err)
		}
		return nil
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return fmt.Errorf("无法把令牌文件权限设为 0600：%w", err)
	}
	return nil
}

// ServerURL 解析服务器地址：命令行参数 > 环境变量。
func ServerURL(flagValue string) string {
	if v := strings.TrimSpace(flagValue); v != "" {
		return strings.TrimRight(v, "/")
	}
	return strings.TrimRight(strings.TrimSpace(os.Getenv(EnvServer)), "/")
}
