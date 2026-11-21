package desktop

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const maxSettingsImportBytes = 1 << 20

// ExportSettings 通过原生保存对话框导出非敏感设置，不包含口令或身份密钥。
func (s *Service) ExportSettings() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	lang := s.currentLang()
	target, err := s.app.Dialog.SaveFile().
		SetMessage(msg(lang, "导出设置", "Export settings")).
		SetFilename("yankdrop-settings.json").
		AddFilter("JSON", "*.json").
		PromptForSingleSelection()
	if err != nil || target == "" {
		return "", err
	}
	return target, exportSettingsFile(target, s.GetSettings())
}

// ImportSettings 选择并校验设置文件，通过 SetSettings 统一应用及落盘。
func (s *Service) ImportSettings() error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	lang := s.currentLang()
	source, err := s.app.Dialog.OpenFile().
		SetTitle(msg(lang, "导入设置", "Import settings")).
		CanChooseFiles(true).
		CanChooseDirectories(false).
		AddFilter("JSON", "*.json").
		PromptForSingleSelection()
	if err != nil || source == "" {
		return err
	}
	return importSettingsFile(source, s)
}

func exportSettingsFile(path string, settings SettingsDTO) error {
	settings.TransferPassphrase = ""
	// 上传口令与传输口令同级的本机秘密，导出文件里同样一个字节都不带。
	settings.DriveUploadPass = ""
	if u, err := url.Parse(settings.ServerURL); err == nil && u.User != nil {
		u.User = nil
		settings.ServerURL = u.String()
	}
	data, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func decodeSettings(data []byte, current SettingsDTO) (SettingsDTO, error) {
	if len(data) == 0 || len(data) > maxSettingsImportBytes {
		return SettingsDTO{}, fmt.Errorf("设置文件大小无效")
	}
	if !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) {
		return SettingsDTO{}, fmt.Errorf("设置文件必须是 JSON 对象")
	}
	secret := current.TransferPassphrase
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&current); err != nil {
		return SettingsDTO{}, fmt.Errorf("设置文件格式无效：%w", err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return SettingsDTO{}, fmt.Errorf("设置文件包含多余内容")
	}
	current.TransferPassphrase = secret
	if strings.TrimSpace(current.DeviceName) == "" || len(current.DeviceName) > 256 ||
		!validTheme(current.Theme) || !validGlass(current.Glass) ||
		!validConflictPolicy(current.ConflictPolicy) || !validLanguage(current.Language) ||
		!validDriveDuration(current.DriveDuration) ||
		current.ListenPort < 0 || current.ListenPort > 65535 ||
		current.LanSharePort < 0 || current.LanSharePort > 65535 ||
		current.DrivePort < 0 || current.DrivePort > 65535 ||
		current.DailyQuotaMB < 0 || current.DailyQuotaMB > 1024*1024 ||
		current.MaxReceiveMB < 0 || current.MaxReceiveMB > 1024*1024 ||
		current.SpeedLimitMBps < 0 || current.SpeedLimitMBps > 10240 ||
		current.RecvSpeedLimitMBps < 0 || current.RecvSpeedLimitMBps > 10240 ||
		current.CleanupDays < 0 || current.CleanupDays > 3650 ||
		current.MaxConcurrentRecv < 0 || current.MaxConcurrentRecv > 8 ||
		!validAccel(current.HotkeyShow) || !validAccel(current.HotkeyShot) ||
		!validQuietHours(current.QuietHours) {
		return SettingsDTO{}, fmt.Errorf("设置字段值超出有效范围")
	}
	if len(current.RecvCommand) > 500 || strings.ContainsAny(current.RecvCommand, "\r\n") {
		return SettingsDTO{}, fmt.Errorf("接收后命令必须是单行且不超过 500 字符")
	}
	if !filepath.IsAbs(current.DestDir) || strings.ContainsRune(current.DestDir, 0) {
		return SettingsDTO{}, fmt.Errorf("接收目录必须是有效绝对路径")
	}
	// 网盘目录可为空（未设置），但一旦给了就必须是绝对路径——相对路径
	// 会随启动目录漂移，共享的到底是什么就说不清了。
	if current.DriveDir != "" && (!filepath.IsAbs(current.DriveDir) || strings.ContainsRune(current.DriveDir, 0)) {
		return SettingsDTO{}, fmt.Errorf("网盘目录必须是有效绝对路径")
	}
	if len(current.DriveUploadPass) > 128 {
		return SettingsDTO{}, fmt.Errorf("上传口令过长（上限 128 字符）")
	}
	if current.ServerURL != "" {
		u, err := url.Parse(current.ServerURL)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil {
			return SettingsDTO{}, fmt.Errorf("服务地址必须为不含凭据的 HTTP(S) 地址")
		}
	}
	return current, nil
}

func importSettingsFile(path string, service *Service) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxSettingsImportBytes+1))
	if err != nil {
		return err
	}
	current := service.GetSettings()
	settings, err := decodeSettings(data, current)
	if err != nil {
		return err
	}
	return service.SetSettings(settings)
}
