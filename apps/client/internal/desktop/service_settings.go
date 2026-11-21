// Package desktop —— 设置与历史（GetSettings/SetSettings/导出清理）。
// 从 service.go 拆出（同包，纯代码搬移）。
package desktop

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
)

func (s *Service) GetSettings() SettingsDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

// SetSettings 校验并保存设置：更新内存态并原子落盘，重启后仍保留。
func (s *Service) SetSettings(v SettingsDTO) error {
	// 校验要以「当前设置」为兜底，先取一份快照：直接读 s.settings 会在
	// 另一笔传输改设置时构成数据竞争（-race 下能稳定复现）。
	s.mu.Lock()
	cur := s.settings
	s.mu.Unlock()

	v.DeviceName = strings.TrimSpace(v.DeviceName)
	if v.DeviceName == "" {
		return errCode(ErrCodeNameEmpty)
	}
	if strings.TrimSpace(v.DestDir) == "" {
		v.DestDir = cur.DestDir
	}
	if !validTheme(v.Theme) {
		v.Theme = cur.Theme
	}
	if !validGlass(v.Glass) {
		v.Glass = cur.Glass
	}
	if !validConflictPolicy(v.ConflictPolicy) {
		v.ConflictPolicy = cur.ConflictPolicy
	}
	if v.ConflictPolicy == "" {
		v.ConflictPolicy = ConflictRename
	}
	if v.ListenPort < 0 || v.ListenPort > 65535 {
		return errCode(ErrCodePortInvalid)
	}
	if v.LanSharePort < 0 || v.LanSharePort > 65535 {
		return errCode(ErrCodePortInvalid)
	}
	// 网盘：端口范围与互传同一套；目录留空表示「未设置」，非空必须是绝对路径
	// （相对路径会随启动目录漂移，config_io 的导入校验同口径）；上传口令是
	// 本机秘密，只做长度上限与空白裁剪。
	if v.DrivePort < 0 || v.DrivePort > 65535 {
		return errCode(ErrCodePortInvalid)
	}
	v.DriveDir = strings.TrimSpace(v.DriveDir)
	if v.DriveDir != "" && !filepath.IsAbs(v.DriveDir) {
		return errCodeDetail(ErrCodeNameEmpty, "drive dir must be absolute")
	}
	v.DriveUploadPass = strings.TrimSpace(v.DriveUploadPass)
	if !validDriveDuration(v.DriveDuration) {
		v.DriveDuration = cur.DriveDuration
	}
	if len(v.DriveUploadPass) > 128 {
		return errCodeDetail(ErrCodeNameEmpty, "drive upload pass too long")
	}
	v.MountProtocol = strings.ToLower(strings.TrimSpace(v.MountProtocol))
	v.MountSource = strings.TrimSpace(v.MountSource)
	v.MountUsername = strings.TrimSpace(v.MountUsername)
	if len(v.MountPassword) > 256 || strings.ContainsAny(v.MountPassword, "\r\n") {
		return errCode(ErrCodeMountInvalid)
	}
	v.MountPoint = strings.TrimSpace(v.MountPoint)
	if runtime.GOOS == "windows" && driveLetterRE.MatchString(v.MountPoint) {
		v.MountPoint = strings.ToUpper(v.MountPoint)
	}
	if v.MountProtocol != "" || v.MountSource != "" || v.MountPoint != "" {
		if err := validateMountConfig(MountConfigDTO{Protocol: v.MountProtocol, Source: v.MountSource, Username: v.MountUsername, Password: v.MountPassword, MountPoint: v.MountPoint}); err != nil {
			return err
		}
	}
	if s.mountStateActive() && (cur.MountProtocol != v.MountProtocol || cur.MountSource != v.MountSource || cur.MountUsername != v.MountUsername || cur.MountPassword != v.MountPassword || cur.MountPoint != v.MountPoint) {
		return errCodeDetail(ErrCodeBusy, "unmount the current share before changing its configuration")
	}
	if v.DailyQuotaMB < 0 || v.DailyQuotaMB > 1024*1024 {
		v.DailyQuotaMB = cur.DailyQuotaMB
	}
	if v.SpeedLimitMBps < 0 || v.SpeedLimitMBps > 10240 {
		v.SpeedLimitMBps = cur.SpeedLimitMBps
	}
	if v.RecvSpeedLimitMBps < 0 || v.RecvSpeedLimitMBps > 10240 {
		v.RecvSpeedLimitMBps = cur.RecvSpeedLimitMBps
	}
	// 接收后命令：长度上限 + 空白裁剪。内容由用户自担（本机自跑本机的配置），
	// 只拦明显的误填（换行会让命令的行为不可预期）。
	v.RecvCommand = strings.TrimSpace(v.RecvCommand)
	if len(v.RecvCommand) > 500 {
		return errCodeDetail(ErrCodeNameEmpty, "recv command too long")
	}
	if strings.ContainsAny(v.RecvCommand, "\n") {
		return errCodeDetail(ErrCodeNameEmpty, "recv command must be a single line")
	}
	// 全局热键加速键：空 = 未设置；非空必须符合修饰键+单键的格式。
	if !validAccel(v.HotkeyShow) || !validAccel(v.HotkeyShot) {
		return errCodeDetail(ErrCodeNameEmpty, "invalid hotkey accelerator")
	}
	if v.MaxReceiveMB < 0 || v.MaxReceiveMB > 1024*1024 {
		v.MaxReceiveMB = cur.MaxReceiveMB
	}
	if v.CleanupDays < 0 || v.CleanupDays > 3650 {
		v.CleanupDays = cur.CleanupDays
	}
	// 并发接收数：0 按「单笔」语义放行（存 0 = 默认单笔），有效域 0..8。
	if v.MaxConcurrentRecv < 0 || v.MaxConcurrentRecv > 8 {
		v.MaxConcurrentRecv = cur.MaxConcurrentRecv
	}
	// 聊天保留期：0 = 永久保留，有效域 0..3650（10 年）。越界回落当前值，
	// 与其他数值类设置同一套「脏数据不能带坏内存态」的语义。
	if v.ChatRetentionDays < 0 || v.ChatRetentionDays > 3650 {
		v.ChatRetentionDays = cur.ChatRetentionDays
	}
	// 传输口令只做长度上限与空白裁剪：它是本机秘密，允许任意可见字符。
	v.TransferPassphrase = strings.TrimSpace(v.TransferPassphrase)
	if len(v.TransferPassphrase) > 128 {
		return errCodeDetail(ErrCodeNameEmpty, "passphrase too long")
	}
	// 语言：未知值回落到当前语言，空值按默认中文处理。
	// 不做 trim 之外的猜测——把 "en-US" 猜成 "en" 只会让以后加地区变麻烦。
	if !validLanguage(v.Language) {
		v.Language = normalizeLanguage(cur.Language)
	}
	// 接收三态：未知值回落当前值，空值按 online 落盘（新键显式写上，
	// 用户切过一次勿扰再切回来时，文件里留下的是 online 而不是空）。
	v.ReceiveMode = strings.ToLower(strings.TrimSpace(v.ReceiveMode))
	if !validReceiveMode(v.ReceiveMode) {
		v.ReceiveMode = cur.ReceiveMode
	}
	if v.ReceiveMode == "" {
		v.ReceiveMode = ReceiveModeOnline
	}
	v.PreferredInterface = strings.TrimSpace(v.PreferredInterface)
	// 服务地址去掉首尾空白与末尾斜杠。留空 = 纯局域网零出站。
	v.ServerURL = strings.TrimSpace(v.ServerURL)
	// 定时勿扰：启用则两个时刻必须合法（HH:MM），非法整体回落当前值——
	// 前端 time 控件基本给不出非法值，这道闸挡的是导入/手改配置文件。
	if v.QuietHours.Enabled {
		v.QuietHours.Start = strings.TrimSpace(v.QuietHours.Start)
		v.QuietHours.End = strings.TrimSpace(v.QuietHours.End)
	}
	if !validQuietHours(v.QuietHours) {
		v.QuietHours = cur.QuietHours
	}

	s.mu.Lock()
	prev := cur
	s.settings = v
	receiving := s.receiving
	s.mu.Unlock()

	// 设置变更后同步后台常驻行为：托盘/通知/开机自启。失败不阻断设置保存。
	s.applyRuntimeSettings(v)

	// 崩溃上报的开关与去向跟着设置走（ServerURL 变了，上报目标也要立刻变）
	crash.Configure(crash.Config{
		Enabled:   v.CrashReportEnabled,
		ServerURL: v.ServerURL,
		Version:   CurrentVersion,
	})

	if err := persistSettings(v); err != nil {
		return fmt.Errorf("设置已应用，但写入配置文件失败：%w", err)
	}

	// 定时勿扰的生效状态翻转了：立刻广播一次，不让收件页徽标等下一分钟的
	// 哨兵 tick。是否弹 toast 交给哨兵同一套判断（非在线态不打扰）。
	if prevQ, curQ := quietActive(prev.QuietHours, time.Now()), quietActive(v.QuietHours, time.Now()); prevQ != curQ {
		s.emit(EventReceiveState, s.GetReceiveState())
		s.emit(EventToast, s.quietTransitionToast(curQ))
	}

	// 端口或设备名变了，广播/监听都要重建，否则界面上写的地址是假的。
	// 并发接收数变了同理：信号量容量在 StartReceive 时定格，必须重建。
	// 接收三态变了也要重建：隐身是否广播、勿扰的逐笔判断都在 StartReceive
	// / receiveOptions 时定格。StopReceive 现在会等监听真正关闭（不再靠
	// sleep 赌时序）。
	if receiving && (prev.ListenPort != v.ListenPort || prev.DeviceName != v.DeviceName ||
		prev.MaxConcurrentRecv != v.MaxConcurrentRecv || prev.ReceiveMode != v.ReceiveMode) {
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "重启接收失败：", "Couldn't restart the receiver: ")+err.Error())
		}
	}

	// 手机互传页面：开关、端口、设备名、接收目录变了都要重建（二维码里的地址会变）。
	if prev.LanShareEnabled != v.LanShareEnabled || prev.LanSharePort != v.LanSharePort ||
		prev.DeviceName != v.DeviceName || prev.DestDir != v.DestDir {
		if v.LanShareEnabled {
			_ = s.StopLanShare()
			s.mu.Lock()
			s.settings.LanShareEnabled = true
			s.mu.Unlock()
			if _, err := s.StartLanShare(); err != nil {
				s.emit(EventToast, msg(s.currentLang(), "手机互传页面重启失败：", "Couldn't restart the phone page: ")+err.Error())
			}
		} else if s.GetLanShare().Active {
			_ = s.StopLanShare()
		}
	}

	// 网盘：开关、端口、设备名、共享目录、上传口令变了都要重建。
	// 目录决定服务能看到的世界，口令决定能不能写——两者都不能「下个生效」。
	if prev.DriveEnabled != v.DriveEnabled || prev.DrivePort != v.DrivePort ||
		prev.DeviceName != v.DeviceName || prev.DriveDir != v.DriveDir ||
		prev.DriveUploadPass != v.DriveUploadPass || prev.DriveDuration != v.DriveDuration {
		if v.DriveEnabled {
			_ = s.StopDrive()
			s.mu.Lock()
			s.settings.DriveEnabled = true
			s.mu.Unlock()
			if _, err := s.StartDrive(); err != nil {
				s.emit(EventToast, msg(s.currentLang(), "网盘页面重启失败：", "Couldn't restart the drive page: ")+err.Error())
			}
		} else if s.GetDrive().Active {
			_ = s.StopDrive()
		}
	}

	// 全局热键：主开关或任一加速键变了才重注册，避免每次改设置都去抢系统资源。
	if prev.HotkeyEnabled != v.HotkeyEnabled || prev.HotkeyShow != v.HotkeyShow || prev.HotkeyShot != v.HotkeyShot {
		s.syncHotkeys(v)
	}
	// 托盘里的勾选态可能变了（手机互传/接收），重建一次菜单。
	s.refreshTrayRecent()
	return nil
}

// PickDestDir 打开原生目录选择对话框。
func (s *Service) PickDestDir() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	sel, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择接收目录", "Choose a receive folder")).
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
	prevDest := s.settings.DestDir
	s.settings.DestDir = sel
	snapshot := s.settings
	receiving := s.receiving
	s.mu.Unlock()

	/**
	 * 换目录必须把接收端与手机页面一起重建。
	 *
	 * 接收循环在 StartReceive 时就把 dest 捕获进闭包了，只改设置不重启的话，
	 * 界面上写着新目录、文件却继续落进旧目录——用户下次找文件时才会发现，
	 * 而且完全不知道去哪了。手机互传页面同理（它自己也持有一份 DestDir）。
	 */
	if receiving && prevDest != sel {
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "切换收件目录后重启接收失败：", "Receiver restart failed after changing the inbox: ")+err.Error())
		}
	}
	if s.GetLanShare().Active {
		_ = s.StopLanShare()
		s.mu.Lock()
		s.settings.LanShareEnabled = true
		s.mu.Unlock()
		if _, err := s.StartLanShare(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "手机互传页面重启失败：", "Couldn't restart the phone page: ")+err.Error())
		}
	}

	if err := persistSettings(snapshot); err != nil {
		return sel, fmt.Errorf("目录已更新，但写入配置文件失败：%w", err)
	}
	return sel, nil
}

/* ───────────────────────── 传输记录 ───────────────────────── */

// ListHistory 返回本机持久化的传输记录（最新在前）。
func (s *Service) ListHistory() []HistoryDTO {
	all := loadHistory()
	// 文件里是追加顺序（旧→新），前端要最新在前。
	for i, j := 0, len(all)-1; i < j; i, j = i+1, j-1 {
		all[i], all[j] = all[j], all[i]
	}
	return all
}

/**
 * ExportHistoryCSV 把传输记录导出成 CSV，供对账 / 走报销 / 贴到工单里。
 *
 * 带 UTF-8 BOM：Excel 在中文 Windows 上默认按 GBK 打开无 BOM 的 CSV，
 * 中文文件名会全变乱码，而这正是这个功能最常见的去向。
 */
func (s *Service) ExportHistoryCSV() (string, error) {
	return s.exportHistoryCSVFile(HistoryFilterDTO{}, "yankdrop-history.csv")
}

// HistoryFilterDTO 是记录导出的过滤条件，口径与记录页界面上那组筛选一致
// （搜索框 / 设备下拉 / 方向与失败段选 / 时间窗）。前端传当前筛选，
// 导出的就是「看到的」——导出内容与界面显示对不上，审计就会出错。
type HistoryFilterDTO struct {
	// Direction 是 send / recv；空 = 不限。
	Direction string `json:"direction,omitempty"`
	// FailOnly 为 true 时只导出失败记录（界面的「失败」段选）。
	FailOnly bool `json:"failOnly,omitempty"`
	// Peer 是对端名精确匹配（与设备下拉一致）；空 = 不限。
	Peer string `json:"peer,omitempty"`
	// Query 是包含式搜索（文件名 / 设备 / 路径 / 错误，大小写不敏感），与搜索框一致。
	Query string `json:"query,omitempty"`
	// Since / Until 是 Unix 秒时间窗，0 = 不限。「今天 / 近 7 天 / 近 30 天」
	// 由前端换算成 Since 传入，与界面同一套边界。
	Since int64 `json:"since,omitempty"`
	Until int64 `json:"until,omitempty"`
}

// ExportHistoryCSVFiltered 按当前筛选导出传输记录（保存对话框与旧接口同一套）。
func (s *Service) ExportHistoryCSVFiltered(f HistoryFilterDTO) (string, error) {
	return s.exportHistoryCSVFile(f, "yankdrop-history.csv")
}

// exportHistoryCSVFile 是两个导出入口共用的落盘路径。
func (s *Service) exportHistoryCSVFile(f HistoryFilterDTO, filename string) (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	lang := s.currentLang()
	target, err := s.app.Dialog.SaveFile().
		SetMessage(msg(lang, "导出传输记录", "Export transfer history")).
		SetFilename(filename).
		AddFilter("CSV", "*.csv").
		PromptForSingleSelection()
	if err != nil || target == "" {
		return "", err
	}

	recs := applyHistoryFilter(s.ListHistory(), f)
	if err := os.WriteFile(target, []byte(historyCSV(recs)), 0o600); err != nil {
		return "", err
	}
	return target, nil
}

// historyCSV 组装 CSV 文本：UTF-8 BOM + RFC 4180 行尾（CRLF），与 web 端
// 审计导出同一套口径。BOM 不能省（中文 Excel 无 BOM 按 GBK 解，整表乱码）；
// CRLF 不能省（RFC 4180 明确要求，老版 Excel 对裸 \n 的兼容也不稳）。
func historyCSV(recs []HistoryDTO) string {
	var b strings.Builder
	b.WriteString("\ufeff")
	b.WriteString("time,direction,peer,file,count,bytes,duration_ms,verified,ok,error,dest\r\n")
	for _, r := range recs {
		row := []string{
			time.Unix(r.Time, 0).Format("2006-01-02 15:04:05"),
			r.Direction, r.Peer, r.FileName,
			fmt.Sprintf("%d", r.FileCount),
			fmt.Sprintf("%d", r.TotalBytes),
			fmt.Sprintf("%d", r.DurationMS),
			fmt.Sprintf("%t", r.Verified),
			fmt.Sprintf("%t", r.OK),
			r.Error, r.Dest,
		}
		for i := range row {
			row[i] = csvEscape(row[i])
		}
		b.WriteString(strings.Join(row, ","))
		b.WriteString("\r\n")
	}
	return b.String()
}

// applyHistoryFilter 按界面同口径过滤记录（导出与未来可能的查询共用）。
func applyHistoryFilter(all []HistoryDTO, f HistoryFilterDTO) []HistoryDTO {
	q := strings.ToLower(strings.TrimSpace(f.Query))
	peer := strings.TrimSpace(f.Peer)
	out := make([]HistoryDTO, 0, len(all))
	for _, r := range all {
		if f.Direction != "" && r.Direction != f.Direction {
			continue
		}
		if f.FailOnly && r.OK {
			continue
		}
		if peer != "" && r.Peer != peer {
			continue
		}
		if f.Since > 0 && r.Time < f.Since {
			continue
		}
		if f.Until > 0 && r.Time > f.Until {
			continue
		}
		if q != "" {
			hay := strings.ToLower(r.FileName + "\n" + r.Peer + "\n" + r.Dest + "\n" + r.Error + "\n" + strings.Join(r.Paths, "\n"))
			if !strings.Contains(hay, q) {
				continue
			}
		}
		out = append(out, r)
	}
	return out
}

// ClearHistory 清空本机传输记录。
func (s *Service) ClearHistory() error {
	if err := clearHistory(); err != nil {
		return err
	}
	s.emit(EventRecordsChanged, nil)
	return nil
}
