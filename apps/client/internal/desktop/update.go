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
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/discovery"
)

// maxUpdateBytes 是更新包上限（100 MB）：防止服务端被投毒后往死里写盘。
const maxUpdateBytes = 100 << 20

// upgradeWaitEnv 是「升级重启」时传给新进程的环境变量，值是旧进程的 PID。
// 新进程启动后必须先等旧进程退出（见 waitForUpgradeParent，GUI 入口调用），
// 否则会撞上单实例锁竞态：新进程把参数转给还没退的旧实例后自杀，
// 旧实例再 Quit——最终零个实例在跑，用户看到的就是「点升级后程序消失了」。
const upgradeWaitEnv = "YANKDROP_UPGRADE_WAIT_PID"

// updateMetaSidecar 是下载侧写在 zip 旁边的元数据缓存（<zip>.meta.json）。
//
// DownloadUpdate 下载并校验通过后，把「服务端当时的版本 / sha256 / 签名」
// 缓存下来；ApplyUpdate 据此重验 zip——这样「点立即升级」时即使已经离线
// 也能完成校验（不需要服务器再在线一次），而校验依据仍是发布时刻的元数据。
const updateMetaSidecar = ".meta.json"

// cachedUpdateMeta 是 sidecar 的落盘结构。
type cachedUpdateMeta struct {
	Version   string `json:"version"`
	SHA256    string `json:"sha256"`
	URL       string `json:"url"`
	Signature string `json:"signature,omitempty"`
}

// insecureReason 是「链路不安全，拒绝拉取/安装」的 reason 值。
const insecureReason = "insecure"

/**
 * plainHTTPAllowed 判断「明文 http 是否在可接受范围内」。
 *
 * 更新链路允许明文 http 的唯一场景：服务端就架在**同一片局域网**里
 * （ServerURL 文档里明示支持 http://192.168.1.9:8787）。这与传输本身
 * 的信任边界一致——mDNS/QUIC 直连本来就假设「局域网里没有攻击者」，
 * 这层假设不该由更新功能单方面收紧到把自建服务器的用户全部挡掉。
 *
 * 回环地址与私网/链路本地地址放行；其余（公网域名走 http）一律拒绝，
 * 返回 insecureReason。真正的抗 MITM 由 ed25519 签名提供（见
 * verifyReleaseSignature）：配置了发布公钥后，签名不过就拒绝安装。
 */
func plainHTTPAllowed(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Hostname() == "" {
		return false
	}
	host := strings.Trim(u.Hostname(), "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false // 域名走 http 一律不放行
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
}

/**
 * DownloadUpdate 下载最新版安装包到本地，返回本地路径。
 *
 * 位置优先可执行文件同目录（替换时要在同一个卷上 rename，跨卷 rename 会退化成
 * 「复制 + 删除」，在 Windows 上还可能因为文件被占用失败）；写不进去时
 * （Program Files 安装、无管理员权限）回退到系统临时目录——
 * 否则自动更新永远静默失败，连一句「权限不够」都没有。
 */
func (s *Service) DownloadUpdate() (string, error) {
	info := s.CheckUpdate()
	if info.Reason != "" {
		return "", errCodeDetail(ErrCodeUpdateFailed, info.Reason)
	}
	if !info.HasUpdate || info.DownloadUrl == "" {
		return "", errCode(ErrCodeUpdateNone)
	}
	// 明文 http 只对回环/局域网地址放行（见 plainHTTPAllowed）；
	// 公网走 http 的元数据 + 安装包，等于把「替换 exe」的权力交给链路上的任何人。
	if strings.HasPrefix(info.DownloadUrl, "http://") && !plainHTTPAllowed(info.DownloadUrl) {
		return "", errCodeDetail(ErrCodeUpdateFailed, insecureReason)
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
	candidates := []string{filepath.Dir(exe)}
	if tmp := os.TempDir(); tmp != "" {
		candidates = append(candidates, tmp)
	}

	/**
	 * 预下载复用：自动更新已经后台下载并校验过的 zip 直接用，不再全量重拉。
	 *
	 * 旧版 InstallUpdate 无视本地已有的更新包，点「立即升级」又要从服务器
	 * 下一遍——GB 级链路上这是最扎心的重复等待。判据不是「文件存在」，
	 * 而是 sha256 仍然与当前发布元数据一致：过期的/写坏的残留会在启动
	 * 清理（cleanupStaleUpdateArtifacts）时删掉，不会在这里误用。
	 */
	want := strings.ToLower(strings.TrimSpace(info.SHA256))
	for _, dir := range candidates {
		try := filepath.Join(dir, "yankdrop-update.zip")
		fi, err := os.Stat(try)
		if err != nil || fi.Size() == 0 || fi.Size() >= maxUpdateBytes {
			continue
		}
		if fileSHA256(try) == want {
			slog.Info("复用预下载的更新包", "path", try)
			// sidecar 可能已被单独清掉；复用前补一份，离线安装才走得通。
			writeUpdateMetaSidecar(try, cachedUpdateMeta{
				Version:   info.LatestVersion,
				SHA256:    want,
				URL:       info.DownloadUrl,
				Signature: updateSignatureOf(info),
			})
			return try, nil
		}
		slog.Info("忽略不一致的更新包残留", "path", try)
		_ = os.Remove(try)
	}

	var target string
	var f *os.File
	for _, dir := range candidates {
		try := filepath.Join(dir, "yankdrop-update.zip")
		file, err := os.OpenFile(try, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			continue // exe 目录写不进去（Program Files）→ 试下一个候选
		}
		target, f = try, file
		break
	}
	if f == nil {
		return "", errCodeDetail(ErrCodeUpdateFailed, "no writable location for the update package")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, info.DownloadUrl, nil)
	if err != nil {
		_ = f.Close()
		return "", err
	}
	res, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		_ = f.Close()
		return "", errCodeDetail(ErrCodeUpdateFailed, err.Error())
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		_ = f.Close()
		return "", errCodeDetail(ErrCodeUpdateFailed, fmt.Sprintf("HTTP %d", res.StatusCode))
	}

	hasher := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(res.Body, maxUpdateBytes))
	if err != nil {
		_ = f.Close()
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, err.Error())
	}
	if n >= maxUpdateBytes {
		_ = f.Close()
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, "package too large")
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(target)
		return "", err
	}
	_ = f.Close()

	// 校验是强制的（fail closed）：want 在下载前已确认非空，这里只比对
	got := hex.EncodeToString(hasher.Sum(nil))
	if got != want {
		_ = os.Remove(target)
		return "", errCodeDetail(ErrCodeUpdateFailed, "sha256 mismatch")
	}
	// 把发布时刻的元数据缓存到 zip 旁边：ApplyUpdate 离线也能完成同样的校验。
	writeUpdateMetaSidecar(target, cachedUpdateMeta{
		Version:   info.LatestVersion,
		SHA256:    want,
		URL:       info.DownloadUrl,
		Signature: updateSignatureOf(info),
	})
	slog.Info("更新包下载完成", "bytes", n, "sha256", want)
	return target, nil
}

// fileSHA256 计算一个本地文件的 sha256（小写 hex）；读不了返回空串。
func fileSHA256(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

// cleanupStaleUpdateArtifacts 清掉上一轮升级留下的残留物：
// exe.old（旧进程退出后才能删，所以只能在新进程启动时做）、exe.new、
// 以及上次没装完的 yankdrop-update.zip（+ sidecar）。
//
// 残留 zip 不是错误状态——下次「立即升级」会重新下载并校验；
// 留着只会占掉几十 MB 且永远不会被复用（sha 已过期，见预下载复用的判据）。
func cleanupStaleUpdateArtifacts() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	dir := filepath.Dir(exe)
	for _, name := range []string{
		filepath.Base(exe) + ".old",
		filepath.Base(exe) + ".new",
	} {
		if p := filepath.Join(dir, name); removeIfExists(p) {
			slog.Info("已清理升级残留", "file", name)
		}
	}
	if p := filepath.Join(os.TempDir(), "yankdrop-update.zip"); removeIfExists(p) {
		_ = os.Remove(p + updateMetaSidecar)
		slog.Info("已清理未安装的更新包残留", "file", p)
	}
}

func removeIfExists(path string) bool {
	if err := os.Remove(path); err != nil {
		return false
	}
	return true
}

// updateSignatureOf 取当前元数据里的发布签名（没有则空串）。
func updateSignatureOf(info UpdateDTO) string {
	return info.Signature
}

// writeUpdateMetaSidecar 原子写 sidecar；失败只影响「离线安装」的可用性，
// 不影响本次安全属性（ApplyUpdate 会在没有 sidecar 时走在线重验）。
func writeUpdateMetaSidecar(zipPath string, m cachedUpdateMeta) {
	raw, err := json.Marshal(m)
	if err != nil {
		return
	}
	p := zipPath + updateMetaSidecar
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		_ = os.WriteFile(p, raw, 0o600)
	}
}

/**
 * ApplyUpdate 把下载好的 zip 换成当前可执行文件，并重启。
 *
 * 安全前提（fail closed，任一不满足就拒绝替换）：
 *  - zip 的 sha256 必须与发布元数据一致。校验依据优先用 DownloadUpdate
 *    缓存在 zip 旁边的 sidecar（离线也能装）；没有 sidecar（比如前端
 *    直接塞进来一个来历不明的路径）就在线重拉元数据比对。
 *  - 配置了发布公钥（YANKDROP_UPDATE_PUBKEY）时，还必须通过 ed25519
 *    签名验证。没有这一层，攻击链是「MITM 同时替换包和哈希」——
 *    sha256 只能证明「你下到的就是元数据描述的那个」，证明不了元数据
 *    本身没被换。
 *
 * 步骤（Windows 上运行的 exe 不能被写入，但可以被改名）：
 *  1. 从 zip 里取出与当前程序同名的那个文件，写到 exe 旁边的 .new；
 *  2. exe → exe.old；
 *  3. .new → exe；
 *  4. 启动新进程（带升级等待标记），然后退出当前进程。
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

	// ① 内容校验：zip 的 sha256 必须与发布元数据一致。
	//    没有校验就替换，等于把「WebView 里一段 JS 就能换掉整个程序」的
	//    权力交给任何能在前端执行代码的人——校验只在下载路径上做是不够的，
	//    ApplyUpdate 本身暴露给前端绑定，必须自己把关。
	if err := s.verifyUpdatePackage(zipPath); err != nil {
		return err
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
	//
	// 单实例锁竞态：Wails 的单实例实现里，「第二个进程」会把启动参数转发给
	// 已在运行的那个实例然后退出。如果我们先启动新进程再 Quit，新进程
	// 撞上的正是还没退出的我们——它转发参数后自杀，我们随后 Quit，
	// 最终零个实例在跑。因此把本进程 PID 通过环境变量交给新进程，
	// 新进程在拿到锁之前先等我们退出（见 cmd/yankdrop-gui 的
	// waitForUpgradeParent）。
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Dir = filepath.Dir(exe)
	cmd.Env = append(os.Environ(), upgradeWaitEnv+"="+strconv.Itoa(os.Getpid()))
	if err := cmd.Start(); err != nil {
		// 启动失败说明新包有问题，回滚到旧版并把自己重启回来。
		_ = os.Remove(exe)
		_ = os.Rename(old, exe)
		return errCodeDetail(ErrCodeUpdateFailed, "new build won't start: "+err.Error())
	}
	_ = os.Remove(zipPath)
	_ = os.Remove(zipPath + updateMetaSidecar)
	if s.app != nil {
		s.app.Quit()
	}
	return nil
}

/**
 * verifyUpdatePackage 校验 zip 的 sha256（必要时加签名）。
 *
 * 校验依据两条路，按优先级：
 *  1. sidecar（DownloadUpdate 写在 zip 旁边的发布元数据缓存）——离线可用；
 *  2. 在线重拉 CheckUpdate——sidecar 缺失/损坏时兜底。
 *
 * 配置了发布公钥时，两条路都要求签名验证通过；没配公钥时退化为
 * 「sha256 与服务端元数据一致」——这仍是强制的：连哈希都不肯给的
 * 包绝不允许替换二进制。
 */
func (s *Service) verifyUpdatePackage(zipPath string) error {
	got := ""
	{
		f, err := os.Open(zipPath)
		if err != nil {
			return errCodeDetail(ErrCodeUpdateFailed, err.Error())
		}
		h := sha256.New()
		_, copyErr := io.Copy(h, f)
		_ = f.Close()
		if copyErr != nil {
			return errCodeDetail(ErrCodeUpdateFailed, copyErr.Error())
		}
		got = hex.EncodeToString(h.Sum(nil))
	}

	want, sig := "", ""
	raw, err := os.ReadFile(zipPath + updateMetaSidecar)
	if err == nil {
		var m cachedUpdateMeta
		if json.Unmarshal(raw, &m) == nil && strings.TrimSpace(m.SHA256) != "" {
			want = strings.ToLower(strings.TrimSpace(m.SHA256))
			sig = strings.TrimSpace(m.Signature)
		}
	}
	if want == "" {
		// sidecar 缺失/不可读：在线重拉元数据。此时必须能连上发布服务器，
		// 否则拒绝安装——比「装了一个来路不明的包」好得多。
		info := s.CheckUpdate()
		if info.Reason != "" {
			return errCodeDetail(ErrCodeUpdateFailed,
				"cannot verify update package (release metadata unavailable: "+info.Reason+")")
		}
		want = strings.ToLower(strings.TrimSpace(info.SHA256))
		sig = info.Signature
	}
	if want == "" {
		return errCodeDetail(ErrCodeUpdateFailed, "update metadata missing sha256; refusing to install")
	}
	if got != want {
		return errCodeDetail(ErrCodeUpdateFailed, "sha256 mismatch: package does not match the published one")
	}
	if err := verifyReleaseSignature(sig, want); err != nil {
		return errCodeDetail(ErrCodeUpdateFailed, err.Error())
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

// 供前端显示「当前版本 → 最新版本」与「上次检查更新」。
func (s *Service) VersionInfo() map[string]string {
	s.mu.Lock()
	last := s.lastUpdateCheck
	s.mu.Unlock()
	lastStr := ""
	if !last.IsZero() {
		// 本地时区、分钟粒度就够——「上次检查」是让人安心用的，不是排期依据
		lastStr = last.Format("2006-01-02 15:04")
	}
	return map[string]string{
		"current":         CurrentVersion,
		"protocol":        discovery.ProtocolVersion,
		"lastUpdateCheck": lastStr,
	}
}
