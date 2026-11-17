package desktop

// 「手机扫码互传」的服务端接线。
//
// 传输本体在 internal/lanshare（一个只认同网的 HTTP 服务），这里只负责：
// 生命周期、二维码地址、把收到的文件写进历史/弹通知、以及「把选中的文件
// 开放给手机下载」这个反向动作。

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/lanshare"
)

type lanShare struct {
	mu    sync.Mutex
	srv   *lanshare.Server
	url   string
	port  int
	token string
}

// shareToken 生成一次性访问令牌（16 字节 hex，够长且能塞进二维码）。
func shareToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		// rand 不可用时退化为时间戳：局域网临时页面，不值得因此拒绝对外服务。
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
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

	sh := &lanShare{token: shareToken()}
	srv := lanshare.New(lanshare.Options{
		DestDir:    dest,
		Token:      sh.token,
		DeviceName: name,
		MaxBytes:   int64(maxMB) * 1024 * 1024,
		OnUpload: func(path string, bytes int64) {
			s.onPhoneUpload(path, bytes)
		},
		OnText: func(text string) {
			if s.app != nil {
				s.app.Clipboard.SetText(text)
			}
			s.emit(EventToast, msg(lang, "手机发来一段文本，已放进剪贴板", "Got a text from the phone — copied to your clipboard"))
		},
	})

	actual, err := srv.Start(addr)
	if err != nil {
		return LanShareStateDTO{Error: err.Error()}, err
	}
	sh.srv = srv
	sh.port = actual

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

	if sh != nil && sh.srv != nil {
		sh.srv.Stop()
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
