package desktop

// 自动更新：下载 → 校验 → 原地替换 → 重启。
//
// 设计取舍：
//   - **替换需要用户点一下**。检查更新可以是静默的，但把正在运行的程序换掉
//     不能静默——万一新版有严重问题，用户至少要能说出「我什么时候升的」。
//   - **必须校验 sha256**。发布包走的是用户自建服务器，链路里任何一环都能替换
//     文件；没有摘要就等于「谁都能给我推一个 exe」。服务端没提供 sha256 时
//     拒绝自动替换，退化为「打开下载页」。
//   - **先改名再写入**。Windows 不允许覆盖正在运行的 exe，但允许改名；
//     先用 exe → exe.old，再把新文件写到原路径，失败则把 .old 改回来。
//     这样最坏情况是「没升级成功」，而不是「程序不见了」。

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/discovery"
)

// maxUpdateBytes 是更新包上限（100 MB）：防止服务端被投毒后往死里写盘。
const maxUpdateBytes = 100 << 20

/**
 * DownloadUpdate 下载最新版安装包到可执行文件旁边，返回本地路径。
 *
 * 放旁边而不是临时目录：替换时要在同一个卷上 rename，跨卷 rename 会退化成
 * 「复制 + 删除」，在 Windows 上还可能因为文件被占用失败。
 */
func (s *Service) DownloadUpdate() (string, error) {
	info := s.CheckUpdate()
	if info.Reason != "" {
		return "", errCodeDetail(ErrCodeUpdateFailed, info.Reason)
	}
	if !info.HasUpdate || info.DownloadUrl == "" {
		return "", errCode(ErrCodeUpdateNone)
	}
	// 摘要缺失直接拒绝，不等下载完才发现：发布链路上任何一环都能替换文件，
	// 没有 sha256 的自动替换就是「谁都能给我推一个 exe」。此时退化为「打开下载页」。
	if strings.TrimSpace(info.SHA256) == "" {
		return "", errCodeDetail(ErrCodeUpdateFailed, "update metadata missing sha256; refusing to install")
	}

	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	dir := filepath.Dir(exe)
	target := filepath.Join(dir, "yankdrop-update.zip")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, info.DownloadUrl, nil)
	if err != nil {
		return "", err
	}
	res, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return "", errCodeDetail(ErrCodeUpdateFailed, err.Error())
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", errCodeDetail(ErrCodeUpdateFailed, fmt.Sprintf("HTTP %d", res.StatusCode))
	}

	f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()

	hasher := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(res.Body, maxUpdateBytes))
	if err != nil {
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, err.Error())
	}
	if n >= maxUpdateBytes {
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, "package too large")
	}
	if err := f.Sync(); err != nil {
		_ = os.Remove(target)
		return "", err
	}
	_ = f.Close()

	// 校验是强制的（fail closed）：want 在下载前已确认非空，这里只比对
	want := strings.ToLower(strings.TrimSpace(info.SHA256))
	got := hex.EncodeToString(hasher.Sum(nil))
	if got != want {
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, "sha256 mismatch")
	}
	return target, nil
}

/**
 * ApplyUpdate 把下载好的 zip 换成当前可执行文件，并重启。
 *
 * 步骤（Windows 上运行的 exe 不能被写入，但可以被改名）：
 *  1. 从 zip 里取出与当前程序同名的那个文件，写到 exe 旁边的 .new；
 *  2. exe → exe.old；
 *  3. .new → exe；
 *  4. 启动新进程，然后退出当前进程。
 *
 * 任一步失败都把 .old 改回来。整个过程不碰用户数据（settings/history）。
 */
func (s *Service) ApplyUpdate(zipPath string) error {
	if zipPath == "" {
		return errCode(ErrCodeUpdateNone)
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if runtime.GOOS == "darwin" {
		// macOS 是 .app 包，单文件替换会破坏签名与 bundle 结构。
		return errCodeDetail(ErrCodeUpdateFailed, "macOS uses app bundles; please install from the download page")
	}

	newBin := exe + ".new"
	if err := extractBinary(zipPath, filepath.Base(exe), newBin); err != nil {
		return errCodeDetail(ErrCodeUpdateFailed, err.Error())
	}
	if err := os.Chmod(newBin, 0o755); err != nil && runtime.GOOS != "windows" {
		_ = os.Remove(newBin)
		return err
	}

	old := exe + ".old"
	_ = os.Remove(old)
	if err := os.Rename(exe, old); err != nil {
		_ = os.Remove(newBin)
		return errCodeDetail(ErrCodeUpdateFailed, "cannot rename current binary: "+err.Error())
	}
	if err := os.Rename(newBin, exe); err != nil {
		// 回滚：把原来的程序放回去，别留下一个「没有 exe」的安装目录。
		_ = os.Rename(old, exe)
		_ = os.Remove(newBin)
		return errCodeDetail(ErrCodeUpdateFailed, "cannot write new binary: "+err.Error())
	}

	// 新进程接管；当前进程退出。argv 原样传（--send 之类的参数不丢）。
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		// 启动失败说明新包有问题，回滚到旧版并把自己重启回来。
		_ = os.Remove(exe)
		_ = os.Rename(old, exe)
		return errCodeDetail(ErrCodeUpdateFailed, "new build won't start: "+err.Error())
	}
	_ = os.Remove(zipPath)
	if s.app != nil {
		s.app.Quit()
	}
	return nil
}

// InstallUpdate 是「下载 + 校验 + 替换」的一步式入口（界面上的「立即升级」）。
func (s *Service) InstallUpdate() error {
	zipPath, err := s.DownloadUpdate()
	if err != nil {
		return err
	}
	return s.ApplyUpdate(zipPath)
}

// extractBinary 从 zip 里取出名为 want 的条目写到 dst。
//
// 只认基名完全一致的条目，忽略目录与其他文件：发布包里可能带 README、
// 脚本、多平台二进制，逐个解压既没必要也不安全（zip slip）。
func extractBinary(zipPath, want, dst string) error {
	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer func() { _ = r.Close() }()

	for _, f := range r.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if filepath.Base(f.Name) != want {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(rc, maxUpdateBytes))
		_ = out.Close()
		_ = rc.Close()
		if copyErr != nil {
			_ = os.Remove(dst)
			return copyErr
		}
		return nil
	}
	return fmt.Errorf("%s 里没有找到 %s", filepath.Base(zipPath), want)
}

// 供前端显示「当前版本 → 最新版本」。
func (s *Service) VersionInfo() map[string]string {
	return map[string]string{
		"current":  CurrentVersion,
		"protocol": discovery.ProtocolVersion,
	}
}
