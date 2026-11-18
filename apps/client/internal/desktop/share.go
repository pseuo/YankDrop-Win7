package desktop

// 「手机扫码互传」的服务端接线。
//
// 传输本体在 internal/lanshare（一个只认同网的 HTTP 服务），这里只负责：
// 生命周期、二维码地址、把收到的文件写进历史/弹通知、以及「把选中的文件
// 开放给手机下载」这个反向动作。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/lanshare"
)

type lanShare struct {
	mu      sync.Mutex
	srv     *lanshare.Server
	url     string
	port    int
	token   string
	expires time.Time // 令牌过期时间（Unix 秒暴露给 DTO）；到点后 lanshare 侧拒绝一切请求
	// stopTimer 是「到点自动停服」的定时器，StopLanShare 时停掉。
	stopTimer *time.Timer
}

// shareTokenTTL 是手机互传令牌的有效期。
//
// 「一次性」名不副实的问题必须诚实处理：旧令牌永不过期，二维码被拍照、
// 转发到群里之后，几个月后仍然能上传文件 / 下载共享 / 注入剪贴板。
// 固定有效期 + 手动轮换（RotateShareToken）是同一信任等级下的务实解。
// 有效期到了之后所有请求 403，桌面层收到 OnExpired 自动停服并提示。
const shareTokenTTL = 4 * time.Hour

// shareToken 生成访问令牌（32 字节 hex = 256 位熵，塞得进二维码）。
//
// 随机源不可用时**必须失败**，而不是像旧版那样退化成时间戳——
// UnixNano 只有约 44 位熵，且可预测（知道大概什么时候开的页面就能枚举）。
// 令牌是这个页面唯一的身份凭据，熵坍缩等于开门揖盗。
// rand.Reader 来自操作系统 CSPRNG，失败意味着系统级异常，fail closed。
func shareToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("生成访问令牌失败（系统随机源不可用）：%w", err)
	}
	return hex.EncodeToString(b), nil
}

// StartLanShare 开启手机互传页面。
//
// 默认端口 = 接收端口 + 1（接收端口固定时，二维码才有「重启仍然有效」的可能）；
// 接收端口是 0（随机）时手机页面也用随机端口——反正二维码是当场展示的。
func (s *Service) StartLanShare() (LanShareStateDTO, error) {
	s.mu.Lock()
	if s.share != nil {
		st := s.lanShareStateLocked()
		s.mu.Unlock()
		return st, nil
	}
	dest := s.settings.DestDir
	name := s.settings.DeviceName
	maxMB := s.settings.MaxReceiveMB
	port := s.settings.LanSharePort
	listen := s.settings.ListenPort
	preferred := s.settings.PreferredInterface
	lang := normalizeLanguage(s.settings.Language)
	s.mu.Unlock()

	addr := ":0"
	if port > 0 {
		addr = fmt.Sprintf(":%d", port)
	} else if listen > 0 && listen < 65535 {
		addr = fmt.Sprintf(":%d", listen+1)
	}

	token, err := shareToken()
	if err != nil {
		// fail closed：令牌生成不了就绝不对外开服务。
		return LanShareStateDTO{Error: err.Error()}, err
	}
	sh := &lanShare{token: token, expires: time.Now().Add(shareTokenTTL)}
	srv := lanshare.New(lanshare.Options{
		DestDir:    dest,
		Token:      sh.token,
		DeviceName: name,
		MaxBytes:   int64(maxMB) * 1024 * 1024,
		// 有效期交给 lanshare 侧强制（过期即 403）；桌面侧用定时器在到点时
		// 自动停服并提示——用户需要的动作是「重新生成二维码」（RotateShareToken），
		// 不是「页面还开着但所有请求都被拒」。
		TokenTTL: shareTokenTTL,
		OnUpload: func(path string, bytes int64) {
			s.onPhoneUpload(path, bytes)
		},
		OnText: func(text string) {
			if s.app != nil {
				s.app.Clipboard.SetText(text)
			}
			s.emit(EventToast, msg(lang, "手机发来一段文本，已放进剪贴板", "Got a text from the phone — copied to your clipboard"))
		},
		// HEIC 缩略走 Windows 系统编解码器（WIC）：不引第三方库、
		// 不破坏 CGO_ENABLED=0 的纯 Go 构建。没装 HEIF 扩展时转换失败，
		// 手机端自动退回图标——体验降级但不出错。
		HeicToJpeg: heicToJpeg,
	})

	actual, err := srv.Start(addr)
	if err != nil {
		return LanShareStateDTO{Error: err.Error()}, err
	}
	sh.srv = srv
	sh.port = actual
	// 到点自动停服 + 提示（lanshare 侧此刻起也在拒绝一切请求）。
	// 定时器在 StopLanShare 时停掉，避免「关了开关，4 小时后突然冒一条提示」。
	stopTimer := time.AfterFunc(shareTokenTTL, func() {
		if s.GetLanShare().Active {
			s.emit(EventToast, msg(normalizeLanguage(s.settings.Language),
				"手机互传二维码已过期（4 小时），已自动停止；重新开启即可换新码",
				"The phone-share QR code expired (4h) — the page was stopped; turn it back on for a new code"))
			_ = s.StopLanShare()
		}
	})
	sh.stopTimer = stopTimer

	ip, _ := selectLANIP(preferred)
	sh.url = fmt.Sprintf("http://%s:%d/?t=%s", ip, actual, sh.token)

	s.mu.Lock()
	s.share = sh
	s.settings.LanShareEnabled = true
	settings := s.settings
	st := s.lanShareStateLocked()
	s.mu.Unlock()

	// 开关状态要落盘：下次启动若设置了「开启手机互传」，这里会重新拉起。
	_ = persistSettings(settings)
	return st, nil
}

// StopLanShare 关闭手机互传页面。
func (s *Service) StopLanShare() error {
	s.mu.Lock()
	sh := s.share
	s.share = nil
	s.settings.LanShareEnabled = false
	settings := s.settings
	s.mu.Unlock()

	if sh != nil {
		if sh.stopTimer != nil {
			sh.stopTimer.Stop()
		}
		if sh.srv != nil {
			sh.srv.Stop()
		}
	}
	_ = persistSettings(settings)
	return nil
}

/**
 * RotateShareToken 换一个一次性令牌，旧二维码立即失效。
 *
 * 二维码会被拍照、被转发到群里、被投到会议大屏上。用户发现「刚才那个码
 * 谁都能用」时，需要的不是把页面关掉（那会让正在传的人中断），而是
 * 「换一把钥匙，其他都不变」。实现上就是换 token 重建服务——页面本身
 * 没有状态，重建的代价可以忽略。
 */
func (s *Service) RotateShareToken() (LanShareStateDTO, error) {
	if !s.GetLanShare().Active {
		return LanShareStateDTO{}, errCode(ErrCodeShareOff)
	}
	_ = s.StopLanShare()
	s.mu.Lock()
	s.settings.LanShareEnabled = true
	s.mu.Unlock()
	return s.StartLanShare()
}

// GetLanShare 返回当前状态（前端首屏主动拉一次，避免只依赖事件）。
func (s *Service) GetLanShare() LanShareStateDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lanShareStateLocked()
}

// lanShareStateLocked 调用方须持有 s.mu。
func (s *Service) lanShareStateLocked() LanShareStateDTO {
	if s.share == nil {
		return LanShareStateDTO{Active: false}
	}
	shared := 0
	if s.share.srv != nil {
		shared = len(s.share.srv.Shared())
	}
	return LanShareStateDTO{
		Active: true, URL: s.share.url, Port: s.share.port,
		Token: s.share.token, Shared: shared,
		ExpiresAt: s.share.expires.Unix(),
	}
}

/**
 * SharePathsToPhone 把一批本机文件开放给手机下载。
 *
 * 只开放「明确选中的文件」，不做目录浏览：这个页面没有登录态，
 * 一旦能列目录，同网段任何人只要拿到二维码就能翻你的下载文件夹。
 */
func (s *Service) SharePathsToPhone(paths []string) (int, error) {
	s.mu.Lock()
	sh := s.share
	s.mu.Unlock()
	if sh == nil || sh.srv == nil {
		return 0, errCode(ErrCodeShareOff)
	}
	items := sh.srv.SetShared(paths)
	if len(items) == 0 {
		return 0, errCode(ErrCodeNoFiles)
	}
	return len(items), nil
}

// ShareSendText 把一段文字推到手机页面（电脑→手机方向）。
//
// 手机端顶部出现文字卡，一键复制——验证码、链接这类「在电脑上看到、
// 要在手机上用」的内容，以前只能微信文件传输助手绕一圈，这个方向把
// 互传闭环补全。手机页在下一轮 /api/info 轮询里取走显示。
func (s *Service) ShareSendText(text string) error {
	s.mu.Lock()
	sh := s.share
	s.mu.Unlock()
	if sh == nil || sh.srv == nil {
		return errCode(ErrCodeShareOff)
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return errCode(ErrCodeTextEmpty)
	}
	if len(text) > 1<<20 {
		return errCode(ErrCodeTextTooLong)
	}
	sh.srv.PushText(text)
	return nil
}

/**
 * heicToJpeg 用 Windows 系统编解码器（WIC，经 WPF 的 BitmapDecoder）
 * 把一张 HEIC/HEIF 转成 JPEG 字节。
 *
 * 为什么这么绕：
 *  - 手机浏览器（除 iOS Safari）都没有 HEVC 解码器，HEIC 必须服务端转；
 *  - Go 生态的 HEIC 解码全是 CGO（libheif），而这个项目刻意保持
 *    CGO_ENABLED=0 的纯 Go 构建——引 CGO 等于把整个发布流程拖下水；
 *  - Windows 10/11 带了 HEIF/HEVC 编解码器（或商店免费装一次），
 *    WIC 会自动用上。没装时启动解码进程会失败，调用方按「无缩略」
 *    优雅降级，绝不把错误冒泡到手机页面上。
 *
 * 每张图起一次 PowerShell（秒级），上游 lanshare 有内存缓存兜着，
 * 只有首次滚动列表会付这个代价。
 */
func heicToJpeg(path string) ([]byte, error) {
	// 非 Windows 无 WIC，直接报「无缩略」，上游按降级处理。
	if !strings.EqualFold(filepath.Ext(path), ".heic") &&
		!strings.EqualFold(filepath.Ext(path), ".heif") {
		return nil, fmt.Errorf("不是 HEIC/HEIF 文件：%s", path)
	}
	out := filepath.Join(os.TempDir(), fmt.Sprintf("yd-thumb-%d.jpg", time.Now().UnixNano()))
	defer func() { _ = os.Remove(out) }()

	// 单引号里再包一层：PS 字符串用单引号，路径里的单引号翻倍转义。
	psPath := strings.ReplaceAll(path, "'", "''")
	psOut := strings.ReplaceAll(out, "'", "''")
	script := "Add-Type -AssemblyName PresentationCore; " +
		"$d=[Windows.Media.Imaging.BitmapDecoder]::Create([Uri]::New('" + psPath + "')); " +
		"$f=$d.Frames[0]; " +
		"$e=New-Object Windows.Media.Imaging.JpegBitmapEncoder; " +
		"$e.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($f)); " +
		"$m=New-Object System.IO.MemoryStream; $e.Save($m); " +
		"[System.IO.File]::WriteAllBytes('" + psOut + "', $m.ToArray())"

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", script)
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("HEIC 解码失败（可能未安装 HEIF 编解码器）：%w：%s", err, strings.TrimSpace(string(output)))
	}
	data, err := os.ReadFile(out)
	if err != nil {
		return nil, fmt.Errorf("读取转换结果失败：%w", err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("转换结果为空")
	}
	return data, nil
}

// onPhoneUpload 在手机传完一个文件后调用：写历史、弹通知。
func (s *Service) onPhoneUpload(path string, bytes int64) {
	lang := s.currentLang()
	name := filepath.Base(path)
	_ = appendHistory(HistoryDTO{
		Time:       time.Now().Unix(),
		Direction:  "recv",
		Peer:       msg(lang, "手机浏览器", "Phone browser"),
		FileName:   name,
		FileCount:  1,
		TotalBytes: bytes,
		OK:         true,
		Dest:       filepath.Dir(path),
		Paths:      []string{path},
	})
	s.emit(EventRecordsChanged, nil)
	s.emit(EventToast, fmt.Sprintf(msg(lang, "手机传来「%s」", "Got “%s” from the phone"), name))
	s.notifyIncoming(1, name, filepath.Dir(path), msg(lang, "手机浏览器", "Phone browser"), false, nil)
}

// ensureShareOnStartup 在启动时按设置恢复手机互传页面。
func (s *Service) ensureShareOnStartup() {
	s.mu.Lock()
	enabled := s.settings.LanShareEnabled
	s.mu.Unlock()
	if !enabled {
		return
	}
	if _, err := s.StartLanShare(); err != nil {
		s.emit(EventToast, msg(s.currentLang(), "手机互传页面启动失败：", "Couldn't start the phone page: ")+err.Error())
	}
}
