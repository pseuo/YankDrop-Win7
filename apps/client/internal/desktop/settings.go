package desktop

// 本地偏好设置的落盘：放到各平台的用户配置目录，避免塞进下载目录或程序目录。
// Windows: %AppData%/yankdrop/settings.json
// macOS:   ~/Library/Application Support/yankdrop/settings.json
// Linux:   $XDG_CONFIG_HOME/yankdrop/settings.json（缺省 ~/.config）
//
// 之前 SetSettings 只改内存，重启即丢；这里补上读写，并做字段校验，
// 避免磁盘上的脏数据把内存态带坏。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/yankdrop/client/internal/config"
)

const settingsFileName = "settings.json"

func settingsPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, settingsFileName), nil
}

// defaultSettings 给出无配置文件 / 配置文件损坏时的兜底值。
func defaultSettings() SettingsDTO {
	home, _ := os.UserHomeDir()
	if home == "" {
		home = "."
	}
	return SettingsDTO{
		DeviceName:      defaultName(),
		DestDir:         filepath.Join(home, "Downloads"),
		Theme:           "auto",
		Glass:           "full",
		ConflictPolicy:  ConflictRename, // 默认改名，绝不静默覆盖丢文件
		MinimizeToTray:  true,           // AirDrop 式常驻：关窗缩到托盘
		NotifyOnReceive: true,           // 到件弹系统通知
		ListenPort:      0,              // 0 = 系统分配；用户可固定端口
		RequireConfirm:  false,          // 默认像 0.4 一样「能发现就能投递」
		MaxReceiveMB:    0,              // 0 = 不限
		CleanupDays:     7,              // 「清理收件」的默认天数（手动触发）
		Language:        LangZH,         // 默认中文；用户可切英文，选择会落盘
	}
}

// loadSettings 从磁盘读取设置；任何缺失或非法字段都回落到默认值，
// 保证读到的 SettingsDTO 永远是可直接使用的完整值。
func loadSettings() SettingsDTO {
	s := defaultSettings()
	p, err := settingsPath()
	if err != nil {
		return s
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return s
	}
	var disk SettingsDTO
	if err := json.Unmarshal(b, &disk); err != nil {
		return s
	}
	// 老版本配置没有这几个键，JSON 会解析成 false/zero。为让升级用户
	// 自动获得 AirDrop 式常驻，只在键确实存在时才用磁盘值覆盖默认 true。
	var keys map[string]json.RawMessage
	_ = json.Unmarshal(b, &keys)
	_, hasMinimize := keys["minimizeToTray"]
	_, hasNotify := keys["notifyOnReceive"]
	_, hasConflict := keys["conflictPolicy"]
	// 新字段按「键存在才覆盖」处理：CleanupDays 的默认值是 7，
	// 若用户显式存了 0（关闭清理），不能被默认值悄悄改回去。
	_, hasPort := keys["listenPort"]
	_, hasConfirm := keys["requireConfirm"]
	_, hasMaxMB := keys["maxReceiveMB"]
	_, hasCleanup := keys["cleanupDays"]
	_, hasLanguage := keys["language"]
	_, hasOnboarding := keys["onboardingDone"]
	// v0.6 及之后新增的安全/成本类字段。它们都带 omitempty，值为零时不会落盘，
	// 但一旦用户设成非默认值就必须读回——否则重启后静默回退（TrustedOnly 从
	// 开变关更是安全回退）。这里逐个判断「键存在才覆盖」，与老字段同一套语义。
	_, hasTrustedOnly := keys["trustedOnly"]
	_, hasDailyQuota := keys["dailyQuotaMB"]
	_, hasSpeedLimit := keys["speedLimitMBps"]
	_, hasLanShare := keys["lanShareEnabled"]
	_, hasLanSharePort := keys["lanSharePort"]
	_, hasHotkey := keys["hotkeyEnabled"]
	_, hasAutoUpdate := keys["autoUpdate"]
	_, hasCrashReport := keys["crashReportEnabled"]
	_, hasPerDeviceDir := keys["perDeviceDir"]
	_, hasDedupOnReceive := keys["dedupOnReceive"]
	_, hasOpenFolderOnReceive := keys["openFolderOnReceive"]
	_, hasMaxConcurrentRecv := keys["maxConcurrentRecv"]
	_, hasTransferPassphrase := keys["transferPassphrase"]
	_, hasAutoRules := keys["autoRules"]
	_, hasChatRetention := keys["chatRetentionDays"]
	// 定时勿扰（本次新增）：整个结构体键存在且时刻合法才覆盖。
	_, hasQuietHours := keys["quietHours"]
	// 接收限速 / 接收后动作 / 扩展热键（本次新增字段，全部键存在才覆盖）。
	_, hasRecvSpeedLimit := keys["recvSpeedLimitMBps"]
	_, hasCopyHash := keys["copyHashOnReceive"]
	_, hasRecvCommand := keys["recvCommand"]
	_, hasHotkeyShow := keys["hotkeyShow"]
	_, hasHotkeyShot := keys["hotkeyShot"]
	// 网盘（本次新增）：开关 / 端口 / 共享目录 / 上传口令，同键存在才覆盖。
	_, hasDriveEnabled := keys["driveEnabled"]
	_, hasDrivePort := keys["drivePort"]
	_, hasDriveDir := keys["driveDir"]
	_, hasDriveUploadPass := keys["driveUploadPass"]
	_, hasDriveDuration := keys["driveDuration"]
	_, hasMountProtocol := keys["mountProtocol"]
	_, hasMountSource := keys["mountSource"]
	_, hasMountUsername := keys["mountUsername"]
	_, hasMountPassword := keys["mountPassword"]
	_, hasMountPoint := keys["mountPoint"]

	if strings.TrimSpace(disk.DeviceName) != "" {
		s.DeviceName = disk.DeviceName
	}
	if strings.TrimSpace(disk.DestDir) != "" {
		s.DestDir = disk.DestDir
	}
	if validTheme(disk.Theme) {
		s.Theme = disk.Theme
	}
	if validGlass(disk.Glass) {
		s.Glass = disk.Glass
	}
	if hasConflict && validConflictPolicy(disk.ConflictPolicy) && disk.ConflictPolicy != "" {
		s.ConflictPolicy = disk.ConflictPolicy
	}
	s.Autostart = disk.Autostart
	s.PreferredInterface = disk.PreferredInterface
	// 服务地址默认空 = 纯局域网。这里直接取磁盘值：留空就是零联网，
	// 老配置没有这个键时解析成空串，正好是安全的默认值。
	s.ServerURL = strings.TrimSpace(disk.ServerURL)
	if hasMinimize {
		s.MinimizeToTray = disk.MinimizeToTray
	}
	if hasNotify {
		s.NotifyOnReceive = disk.NotifyOnReceive
	}
	if hasPort && disk.ListenPort >= 0 && disk.ListenPort <= 65535 {
		s.ListenPort = disk.ListenPort
	}
	if hasConfirm {
		s.RequireConfirm = disk.RequireConfirm
	}
	if hasMaxMB && disk.MaxReceiveMB >= 0 {
		s.MaxReceiveMB = disk.MaxReceiveMB
	}
	if hasCleanup && disk.CleanupDays >= 0 {
		s.CleanupDays = disk.CleanupDays
	}
	// 老配置没有 language 键：保持默认中文，不因为零值把界面切成英文。
	if hasLanguage && validLanguage(disk.Language) {
		s.Language = disk.Language
	}
	/**
	 * 引导只对「真正的新装用户」弹。
	 *
	 * 判断依据是「配置文件里有没有这个键」，而不是它的值：老用户升级上来时
	 * 键不存在，若按 bool 零值处理就会给他们弹一遍新手引导——这些人早就
	 * 用了一年，只会觉得被冒犯。没有配置文件（或键缺失）的首次启动才走引导。
	 */
	s.OnboardingDone = true
	if hasOnboarding {
		s.OnboardingDone = disk.OnboardingDone
	}

	// v0.6+ 字段读回：范围校验与 SetSettings 保持一致，磁盘脏数据不能带坏内存态。
	if hasTrustedOnly {
		s.TrustedOnly = disk.TrustedOnly
	}
	if hasDailyQuota && disk.DailyQuotaMB >= 0 && disk.DailyQuotaMB <= 1024*1024 {
		s.DailyQuotaMB = disk.DailyQuotaMB
	}
	if hasSpeedLimit && disk.SpeedLimitMBps >= 0 && disk.SpeedLimitMBps <= 10240 {
		s.SpeedLimitMBps = disk.SpeedLimitMBps
	}
	if hasLanShare {
		s.LanShareEnabled = disk.LanShareEnabled
	}
	if hasLanSharePort && disk.LanSharePort >= 0 && disk.LanSharePort <= 65535 {
		s.LanSharePort = disk.LanSharePort
	}
	if hasHotkey {
		s.HotkeyEnabled = disk.HotkeyEnabled
	}
	if hasAutoUpdate {
		s.AutoUpdate = disk.AutoUpdate
	}
	// 崩溃上报默认关：只在用户显式存过 true 时打开（键存在才覆盖，与 autoUpdate 同语义）
	if hasCrashReport {
		s.CrashReportEnabled = disk.CrashReportEnabled
	}
	if hasPerDeviceDir {
		s.PerDeviceDir = disk.PerDeviceDir
	}
	if hasDedupOnReceive {
		s.DedupOnReceive = disk.DedupOnReceive
	}
	// v0.7 新增字段：「收完打开目录」键存在才覆盖（默认关）；
	// 并发接收数夹在 1..8；传输口令原样读回（settings.json 0600，本机秘密）。
	if hasOpenFolderOnReceive {
		s.OpenFolderOnReceive = disk.OpenFolderOnReceive
	}
	if hasMaxConcurrentRecv && disk.MaxConcurrentRecv >= 0 && disk.MaxConcurrentRecv <= 8 {
		s.MaxConcurrentRecv = disk.MaxConcurrentRecv
	}
	if hasTransferPassphrase {
		s.TransferPassphrase = disk.TransferPassphrase
	}
	if hasAutoRules && validAutoRules(disk.AutoRules) {
		s.AutoRules = disk.AutoRules
	}
	// 聊天保留期：0 = 永久（默认不动用户历史）。上限 10 年——更合理的做法
	// 是用户真要留一辈子就保持 0，而不是用一个天文数字表达「永久」。
	if hasChatRetention && disk.ChatRetentionDays >= 0 && disk.ChatRetentionDays <= 3650 {
		s.ChatRetentionDays = disk.ChatRetentionDays
	}
	if hasRecvSpeedLimit && disk.RecvSpeedLimitMBps >= 0 && disk.RecvSpeedLimitMBps <= 10240 {
		s.RecvSpeedLimitMBps = disk.RecvSpeedLimitMBps
	}
	if hasCopyHash {
		s.CopyHashOnReceive = disk.CopyHashOnReceive
	}
	if hasRecvCommand {
		s.RecvCommand = disk.RecvCommand
	}
	if hasHotkeyShow && validAccel(disk.HotkeyShow) {
		s.HotkeyShow = disk.HotkeyShow
	}
	if hasHotkeyShot && validAccel(disk.HotkeyShot) {
		s.HotkeyShot = disk.HotkeyShot
	}
	// 网盘字段读回：端口范围校验与 SetSettings 一致；共享目录必须绝对路径
	// （相对路径在换工作目录启动时会指向别处，宁可当没设过）；上传口令
	// 原样读回（settings.json 0600，本机秘密，与传输口令同一待遇）。
	if hasDriveEnabled {
		s.DriveEnabled = disk.DriveEnabled
	}
	if hasDrivePort && disk.DrivePort >= 0 && disk.DrivePort <= 65535 {
		s.DrivePort = disk.DrivePort
	}
	if hasDriveDir && filepath.IsAbs(disk.DriveDir) {
		s.DriveDir = disk.DriveDir
	}
	if hasDriveUploadPass {
		s.DriveUploadPass = disk.DriveUploadPass
	}
	if hasDriveDuration && validDriveDuration(disk.DriveDuration) {
		s.DriveDuration = disk.DriveDuration
	}
	if hasMountProtocol {
		s.MountProtocol = disk.MountProtocol
	}
	if hasMountSource {
		s.MountSource = disk.MountSource
	}
	if hasMountUsername {
		s.MountUsername = disk.MountUsername
	}
	if hasMountPassword {
		s.MountPassword = disk.MountPassword
	}
	if hasMountPoint {
		s.MountPoint = disk.MountPoint
	}
	// 定时勿扰：Enabled=true 但时刻非法时整体丢弃（回落默认关闭），
	// 与 SetSettings 的校验同一口径——脏配置不能带出一个随机生效的时段。
	if hasQuietHours && validQuietHours(disk.QuietHours) {
		s.QuietHours = disk.QuietHours
	}
	return s
}

// persistSettings 原子落盘：先写临时文件再重命名，避免中途崩溃留下半截 JSON。
func persistSettings(v SettingsDTO) error {
	p, err := settingsPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		// 某些平台（如 Windows 上目标被占用）rename 会失败，退回直接写。
		_ = os.Remove(tmp)
		return os.WriteFile(p, b, 0o600)
	}
	return nil
}

func validTheme(s string) bool {
	return s == "dark" || s == "light" || s == "auto"
}

func validGlass(s string) bool {
	return s == "full" || s == "static"
}
