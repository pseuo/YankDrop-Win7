package desktop

// 「网盘」的服务端接线。
//
// 传输本体在 internal/drive（一个只认同网、默认只读的 HTTP 页面），这里
// 只负责：生命周期、二维码地址、把收到的文件写进历史/弹通知。与手机互传
// （share.go）是平行的两套开关——互传是「临时的、明确的」，网盘是
// 「常驻的、按目录的」，生命周期策略刻意不同：互传令牌 4 小时一换，
// 网盘令牌 7 天一换（常驻共享每 4 小时重扫码是折磨，但「永不过期」
// 又回到老路上；7 天 + 一键轮换是同一信任等级下的务实解）。

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/drive"
)

type driveState struct {
	mu      sync.Mutex
	srv     *drive.Server
	url     string
	port    int
	token   string
	expires time.Time // 令牌过期时间（Unix 秒暴露给 DTO）；到点后 drive 侧拒绝一切请求
	// stopTimer 是「到点自动停服」的定时器，StopDrive 时停掉。
	stopTimer *time.Timer
}

// driveTokenTTL 是网盘令牌的有效期。
//
// 为什么不是互传的 4 小时：网盘的访问者往往是「家里另一台设备」这种
// 常驻关系，二维码可能就贴在 NAS 的标签上。太短让人天天重扫码，太长
// 等于不过期——7 天 + 一键轮换（RotateDriveToken）是折中，且到点自动停。
const driveTokenTTL = 7 * 24 * time.Hour

func validDriveDuration(mode string) bool {
	return mode == "" || mode == "30m" || mode == "2h" || mode == "today" || mode == "7d"
}

func driveTTLForMode(mode string) time.Duration {
	switch mode {
	case "30m":
		return 30 * time.Minute
	case "2h":
		return 2 * time.Hour
	case "today":
		now := time.Now()
		return time.Until(time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, now.Location()))
	default:
		return driveTokenTTL
	}
}

// StartDrive 开启网盘共享页面。
//
// 端口规则与互传一致：显式 DrivePort 优先；否则随接收端口偏移（互传占
// +1，网盘占 +2，重启后端口才有可能稳定）；接收端口随机时网盘也随机。
// 共享目录没设置或不存在时拒绝开启——「共享一个不存在的文件夹」只会
// 让对方看到空白页，把错误留在开启的这一刻才好修。
func (s *Service) StartDrive() (DriveStateDTO, error) {
	s.mu.Lock()
	if s.drive != nil {
		st := s.driveStateLocked()
		s.mu.Unlock()
		return st, nil
	}
	root := s.settings.DriveDir
	name := s.settings.DeviceName
	maxMB := s.settings.MaxReceiveMB
	port := s.settings.DrivePort
	listen := s.settings.ListenPort
	preferred := s.settings.PreferredInterface
	pass := s.settings.DriveUploadPass
	ttl := driveTTLForMode(s.settings.DriveDuration)
	s.mu.Unlock()

	if strings.TrimSpace(root) == "" {
		return DriveStateDTO{Error: errCode(ErrCodeDriveNoDir).Error()}, errCode(ErrCodeDriveNoDir)
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() {
		return DriveStateDTO{Error: errCode(ErrCodeDriveNoDir).Error()}, errCode(ErrCodeDriveNoDir)
	}

	addr := ":0"
	if port > 0 {
		addr = fmt.Sprintf(":%d", port)
	} else if listen > 0 && listen < 65535 {
		addr = fmt.Sprintf(":%d", listen+2)
	}

	token, err := shareToken()
	if err != nil {
		// fail closed：令牌生成不了就绝不对外开服务。
		return DriveStateDTO{Error: err.Error()}, err
	}
	st := &driveState{token: token, expires: time.Now().Add(ttl)}
	srv := drive.New(drive.Options{
		Root: root,
		// 口令为空 = 上传端点对一切请求 403（internal/drive 的默认只读闸）。
		UploadPass: pass,
		Token:      st.token,
		DeviceName: name,
		MaxBytes:   int64(maxMB) * 1024 * 1024,
		// 到点 drive 侧拒绝一切请求；桌面侧用定时器在到点时自动停服并提示
		// ——用户需要的动作是「重新生成二维码」（RotateDriveToken），
		// 不是「页面还开着但所有请求都被拒」。
		TokenTTL:   ttl,
		HeicToJpeg: heicToJpeg,
		OnUpload: func(path string, bytes int64) {
			s.onDriveUpload(path, bytes)
		},
	})

	actual, err := srv.Start(addr)
	if err != nil {
		return DriveStateDTO{Error: err.Error()}, err
	}
	st.srv = srv
	st.port = actual
	// 到点自动停服 + 提示。令牌轮换会重置本次开放时长。
	stopTimer := time.AfterFunc(ttl, func() {
		s.mu.Lock()
		active := s.drive == st
		lang := normalizeLanguage(s.settings.Language)
		s.mu.Unlock()
		if !active {
			return
		}
		msgText := msg(lang, "网盘开放时限已到，已自动关闭", "The scheduled drive sharing period ended and sharing was stopped")
		if ttl == driveTokenTTL {
			msgText = msg(lang, "网盘二维码已过期（7 天），已自动停止；重新开启即可换新码", "The drive QR code expired (7 days) — the page was stopped; turn it back on for a new code")
		}
		s.emit(EventToast, msgText)
		_ = s.StopDrive()
	})
	st.stopTimer = stopTimer

	ip, _ := selectLANIP(preferred)
	st.url = fmt.Sprintf("http://%s:%d/?t=%s", ip, actual, st.token)

	s.mu.Lock()
	s.drive = st
	s.settings.DriveEnabled = true
	settings := s.settings
	state := s.driveStateLocked()
	s.mu.Unlock()

	// 开关状态要落盘：下次启动若设置了「开启网盘」，这里会重新拉起。
	_ = persistSettings(settings)
	return state, nil
}

// StopDrive 关闭网盘共享页面。
func (s *Service) StopDrive() error {
	s.mu.Lock()
	st := s.drive
	s.drive = nil
	s.settings.DriveEnabled = false
	settings := s.settings
	s.mu.Unlock()

	if st != nil {
		if st.stopTimer != nil {
			st.stopTimer.Stop()
		}
		if st.srv != nil {
			st.srv.Stop()
		}
	}
	_ = persistSettings(settings)
	return nil
}

/**
 * RotateDriveToken 换一个令牌，旧二维码立即失效。
 *
 * 网盘的二维码可能贴在墙上、压在 NAS 标签下，比互传码更容易长期流传。
 * 用户发现「刚才那个码谁都能扫」时，需要的是「换一把钥匙，其他都不变」：
 * 目录、端口、口令都不动，只重建令牌。
 */
func (s *Service) RotateDriveToken() (DriveStateDTO, error) {
	if !s.GetDrive().Active {
		return DriveStateDTO{}, errCode(ErrCodeDriveOff)
	}
	_ = s.StopDrive()
	s.mu.Lock()
	s.settings.DriveEnabled = true
	s.mu.Unlock()
	return s.StartDrive()
}

// GetDrive 返回当前状态（前端首屏主动拉一次，避免只依赖事件）。
func (s *Service) GetDrive() DriveStateDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.driveStateLocked()
}

// driveStateLocked 调用方须持有 s.mu。
func (s *Service) driveStateLocked() DriveStateDTO {
	if s.drive == nil {
		return DriveStateDTO{Root: s.settings.DriveDir, UploadEnabled: s.settings.DriveUploadPass != ""}
	}
	return DriveStateDTO{
		Active: true, URL: s.drive.url, Port: s.drive.port,
		Token: s.drive.token, Root: s.settings.DriveDir,
		UploadEnabled: s.settings.DriveUploadPass != "",
		ExpiresAt:     s.drive.expires.Unix(),
	}
}

// PickDriveDir 打开原生目录选择对话框并落盘为网盘根目录。
// 与 PickDestDir 同一套交互：选中即保存，并按需重启页面。
func (s *Service) PickDriveDir() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	sel, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择网盘共享的文件夹", "Choose the drive folder")).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		PromptForSingleSelection()
	if err != nil {
		return "", err
	}
	if sel == "" {
		return "", nil
	}
	s.mu.Lock()
	s.settings.DriveDir = sel
	snapshot := s.settings
	active := s.drive != nil
	s.mu.Unlock()
	_ = persistSettings(snapshot)

	// 目录变了必须重建页面：根目录在 StartDrive 时就钉进服务里，
	// 只改设置不重启的话，页面里浏览的还是旧目录。
	if active {
		if _, err := s.StartDrive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "网盘页面重启失败：", "Couldn't restart the drive page: ")+err.Error())
		}
	}
	return sel, nil
}

// onDriveUpload 在有人往网盘传完一个文件后调用：写历史、弹通知。
func (s *Service) onDriveUpload(path string, bytes int64) {
	lang := s.currentLang()
	name := filepath.Base(path)
	_ = appendHistory(HistoryDTO{
		Time:       time.Now().Unix(),
		Direction:  "recv",
		Peer:       msg(lang, "网盘访客", "Drive visitor"),
		FileName:   name,
		FileCount:  1,
		TotalBytes: bytes,
		OK:         true,
		Dest:       filepath.Dir(path),
		Paths:      []string{path},
	})
	s.emit(EventRecordsChanged, nil)
	s.emit(EventToast, fmt.Sprintf(msg(lang, "网盘收到「%s」", "Drive got “%s”"), name))
	s.notifyIncoming(1, name, filepath.Dir(path), msg(lang, "网盘访客", "Drive visitor"), false, nil)
}

// ensureDriveOnStartup 在启动时按设置恢复网盘页面。
func (s *Service) ensureDriveOnStartup() {
	s.mu.Lock()
	enabled := s.settings.DriveEnabled
	dir := s.settings.DriveDir
	s.mu.Unlock()
	if !enabled {
		return
	}
	// 目录没设置（新开关被误留）或目录已不存在：不启动，提示用户处理。
	if dir == "" {
		s.mu.Lock()
		s.settings.DriveEnabled = false
		s.mu.Unlock()
		_ = persistSettings(s.settings)
		return
	}
	if _, err := s.StartDrive(); err != nil {
		s.emit(EventToast, msg(s.currentLang(), "网盘页面启动失败：", "Couldn't start the drive page: ")+err.Error())
	}
}
