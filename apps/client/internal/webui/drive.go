package webui

// 「网盘」的服务端接线（与 desktop/drive.go 同构，砍掉与 Wails 耦合的部分）。
//
// 传输本体在 internal/drive：一个只认同网、默认只读的 HTTP 页面。这里
// 只负责生命周期（令牌 TTL 到点自动停）、二维码图片、把页面动作翻译成
// drive.Options。令牌口径与桌面版一致：7 天一换 + 一键轮换——常驻共享
// 每 4 小时重扫码是折磨，但「永不过期」又回到老路上。
//
// 端口规则与桌面版一致：显式端口优先；否则随传输端口偏移 +2（重启后
// 端口才可能稳定）；传输端口随机时网盘也随机。

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/skip2/go-qrcode"
	"github.com/yankdrop/client/internal/drive"
)

// driveTokenTTL 是网盘令牌的有效期（与桌面版同值）。
const driveTokenTTL = 7 * 24 * time.Hour

// drivePortOffset 是「随接收端口偏移」规则里网盘占的偏移量
// （桌面版约定：互传占 +1，网盘占 +2）。
const drivePortOffset = 2

// StartDrive 开启网盘共享页面。共享目录没设置或不存在时拒绝开启——
// 「共享一个不存在的文件夹」只会让访问者看到空白页，错误留在开启的
// 这一刻才好修。
func (s *Service) StartDrive() (DriveStateDTO, error) {
	return s.startDriveWithToken("")
}

// startDriveWithToken 是 StartDrive 的实现体。token 为空时生成新的；
// 非空时沿用（改上传口令重启页面用——二维码不变，口令立即生效）。
func (s *Service) startDriveWithToken(token string) (DriveStateDTO, error) {
	s.mu.Lock()
	if s.drive != nil {
		st := s.driveStateLocked()
		s.mu.Unlock()
		return st, nil
	}
	root := s.cfg.DriveDir
	name := s.cfg.DeviceName
	port := s.cfg.ListenPort
	pass := s.cfg.DriveUploadPass
	s.mu.Unlock()

	if strings.TrimSpace(root) == "" {
		return DriveStateDTO{}, fmt.Errorf("请先在「网盘」页设置要共享的文件夹")
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() {
		return DriveStateDTO{}, fmt.Errorf("网盘目录不可用：%s", root)
	}

	if token == "" {
		var err error
		token, err = shareToken()
		if err != nil {
			// fail closed：令牌生成不了就绝不对外开服务。
			return DriveStateDTO{}, fmt.Errorf("生成访问令牌失败：%w", err)
		}
	}
	ttl := driveTokenTTL
	st := &driveState{token: token, expires: time.Now().Add(ttl)}
	srv := drive.New(drive.Options{
		Root: root,
		// 口令为空 = 上传端点对一切请求 403（internal/drive 的默认只读闸）。
		UploadPass: pass,
		Token:      st.token,
		DeviceName: name,
		TokenTTL:   ttl,
		OnUpload: func(path string, bytes int64) {
			s.onDriveUpload(path, bytes)
		},
	})

	addr := ":0"
	if port > 0 && port < 65535-drivePortOffset {
		addr = fmt.Sprintf(":%d", port+drivePortOffset)
	}
	actual, err := srv.Start(addr)
	if err != nil {
		return DriveStateDTO{}, err
	}
	st.srv = srv
	st.port = actual

	st.url = fmt.Sprintf("http://%s:%d/?t=%s", lanIP(), actual, st.token)

	s.mu.Lock()
	s.drive = st
	// 到点自动停服 + 提示：令牌轮换会重置本次开放时长。
	s.driveTimer = time.AfterFunc(ttl, func() {
		s.mu.Lock()
		active := s.drive == st
		s.mu.Unlock()
		if !active {
			return
		}
		s.hub.broadcast("toast", map[string]string{
			"text": "网盘二维码已过期（7 天），已自动停止；重新开启即可换新码",
		})
		_ = s.StopDrive()
	})
	s.mu.Unlock()

	s.emitState()
	logf("网盘已开启 port=%d root=%s upload=%v", actual, root, pass != "")
	return s.driveStateLocked(), nil
}

// StopDrive 关闭网盘共享页面。
func (s *Service) StopDrive() error {
	s.stopDriveLocked()
	s.emitState()
	return nil
}

// stopDrive 是 Stop() 用的内部关停（不触发 emitState——进程都在退出了）。
func (s *Service) stopDrive() {
	s.stopDriveLocked()
}

func (s *Service) stopDriveLocked() {
	s.mu.Lock()
	st := s.drive
	s.drive = nil
	if s.driveTimer != nil {
		s.driveTimer.Stop()
		s.driveTimer = nil
	}
	s.mu.Unlock()
	if st != nil && st.srv != nil {
		st.srv.Stop()
	}
}

// driveStateLocked 调用方须持有 s.mu。
func (s *Service) driveStateLocked() DriveStateDTO {
	if s.drive == nil {
		return DriveStateDTO{Root: s.cfg.DriveDir, UploadEnabled: s.cfg.DriveUploadPass != ""}
	}
	return DriveStateDTO{
		Active: true, URL: s.drive.url, Port: s.drive.port,
		Token: s.drive.token, Root: s.cfg.DriveDir,
		UploadEnabled: s.cfg.DriveUploadPass != "",
		ExpiresAt:     s.drive.expires.Unix(),
	}
}

// onDriveUpload 在有人往网盘传完一个文件后调用：写历史 + 推提示。
func (s *Service) onDriveUpload(path string, bytes int64) {
	s.appendHistory(HistoryItem{
		Time: time.Now().Unix(), Kind: "drive", Direction: "recv",
		Peer: "网盘访客", FileName: baseName(path), FileCount: 1,
		TotalBytes: bytes, OK: true, Paths: []string{path},
	})
	s.hub.broadcast("toast", map[string]string{
		"text": fmt.Sprintf("网盘收到「%s」", baseName(path)),
	})
}

// handleDriveOn 开启网盘共享。
func (s *Service) handleDriveOn(w http.ResponseWriter, r *http.Request) {
	st, err := s.StartDrive()
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	okJSON(w, map[string]any{"ok": true, "drive": st})
}

// handleDriveOff 关闭网盘共享。
func (s *Service) handleDriveOff(w http.ResponseWriter, r *http.Request) {
	_ = s.StopDrive()
	okJSON(w, nil)
}

// handleDriveRotate 换一个令牌，旧二维码立即失效。
// 目录、端口、口令都不动，只重建令牌——「发现码泄露了，换一把钥匙」。
func (s *Service) handleDriveRotate(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	active := s.drive != nil
	s.mu.Unlock()
	if !active {
		fail(w, http.StatusBadRequest, "网盘未开启")
		return
	}
	_ = s.StopDrive()
	st, err := s.StartDrive()
	if err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	okJSON(w, map[string]any{"ok": true, "drive": st})
}

// handleDrivePass 设置 / 清空上传口令。口令存在 drive.Options 里，
// 改口令必须重启页面；令牌沿用（二维码不变，口令立即生效）。
func (s *Service) handleDrivePass(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Pass string `json:"pass"`
	}
	if err := jsonDecodeBody(w, r, &in); err != nil {
		return
	}
	s.mu.Lock()
	wasActive := s.drive != nil
	token := ""
	if s.drive != nil {
		token = s.drive.token
	}
	s.cfg.DriveUploadPass = strings.TrimSpace(in.Pass)
	cfg := s.cfg
	s.mu.Unlock()

	if err := SaveConfig(cfg); err != nil {
		logf("配置落盘失败：%v", err)
	}
	if wasActive {
		_ = s.StopDrive()
		st, err := s.startDriveWithToken(token)
		if err != nil {
			fail(w, http.StatusInternalServerError, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "drive": st})
		return
	}
	s.emitState()
	okJSON(w, nil)
}

// handleDriveQR 输出网盘地址的二维码 PNG（skip2/go-qrcode，纯 Go 实现，
// Go 1.20 兼容——页面上不引任何外部库）。
func (s *Service) handleDriveQR(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	st := s.driveStateLocked()
	s.mu.Unlock()
	if !st.Active || st.URL == "" {
		http.Error(w, "drive not active", http.StatusBadRequest)
		return
	}
	png, err := qrcode.Encode(st.URL, qrcode.Medium, 256)
	if err != nil {
		http.Error(w, "qr encode failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(png)
}

// shareToken 生成网盘访问令牌（128 位随机，hex）。
func shareToken() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// lanIP 取局域网出口 IP（网盘地址要给别的设备访问，不能用 127.0.0.1）。
// 默认路由法：拨一个 UDP 假地址看内核选哪个源 IP——不真正发包，
// 避开 Docker/WSL/VPN 虚拟网卡。
func lanIP() string {
	conn, err := net.Dial("udp", "8.8.8.8:80")
	if err != nil {
		return "127.0.0.1"
	}
	defer func() { _ = conn.Close() }()
	addr := conn.LocalAddr().String()
	if i := strings.LastIndex(addr, ":"); i >= 0 {
		return strings.Trim(addr[:i], "[]")
	}
	return "127.0.0.1"
}

// baseName 取路径最后一段（历史展示用）。
func baseName(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}
