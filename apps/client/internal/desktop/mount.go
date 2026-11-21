package desktop

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

var driveLetterRE = regexp.MustCompile(`^[A-Za-z]:$`)

// mountState 保存当前系统网络盘映射。密码不放入状态 DTO，也不进入日志。
type mountState struct {
	opMu   sync.Mutex
	mu     sync.Mutex
	active bool
	cfg    MountConfigDTO
	err    string
}

func (s *Service) mountStateActive() bool {
	s.mount.mu.Lock()
	defer s.mount.mu.Unlock()
	return s.mount.active
}

// GetMount 返回当前网络盘映射状态。
func (s *Service) GetMount() MountStateDTO {
	s.mu.Lock()
	configured := MountStateDTO{Protocol: s.settings.MountProtocol, Source: s.settings.MountSource, MountPoint: s.settings.MountPoint}
	s.mu.Unlock()
	s.mount.mu.Lock()
	defer s.mount.mu.Unlock()
	if !s.mount.active {
		configured.Error = s.mount.err
		return configured
	}
	return MountStateDTO{Active: true, Protocol: s.mount.cfg.Protocol, Source: s.mount.cfg.Source, MountPoint: s.mount.cfg.MountPoint}
}

// StartMount 将远程 WebDAV/SMB 共享挂载到系统路径。
func (s *Service) StartMount() (MountStateDTO, error) {
	s.mount.opMu.Lock()
	defer s.mount.opMu.Unlock()
	s.mu.Lock()
	cfg := MountConfigDTO{
		Protocol: s.settings.MountProtocol, Source: s.settings.MountSource,
		Username: s.settings.MountUsername, Password: s.settings.MountPassword,
		MountPoint: s.settings.MountPoint,
	}
	s.mu.Unlock()
	if err := validateMountConfig(cfg); err != nil {
		return MountStateDTO{Error: err.Error()}, err
	}
	if st := s.GetMount(); st.Active {
		return st, nil
	}
	var err error
	switch runtime.GOOS {
	case "windows":
		err = mapWindowsNetworkDrive(cfg)
	case "darwin", "linux":
		err = mountPosixNetworkDrive(cfg)
	default:
		err = errCode(ErrCodeMountUnsupported)
	}
	if err != nil {
		coded := errCodeDetail(ErrCodeMountFailed, err.Error())
		s.mount.mu.Lock()
		s.mount.err = coded.Error()
		s.mount.mu.Unlock()
		return MountStateDTO{Error: coded.Error()}, coded
	}
	s.mount.mu.Lock()
	s.mount.active = true
	s.mount.cfg = cfg
	s.mount.err = ""
	s.mount.mu.Unlock()
	return s.GetMount(), nil
}

// StopMount 解除当前系统网络盘映射。
func (s *Service) StopMount() error {
	s.mount.opMu.Lock()
	defer s.mount.opMu.Unlock()
	st := s.GetMount()
	if !st.Active {
		return nil
	}
	var err error
	switch runtime.GOOS {
	case "windows":
		err = unmapWindowsNetworkDrive(st.MountPoint)
	case "darwin", "linux":
		err = unmountPosixNetworkDrive(st.MountPoint)
	default:
		err = errCode(ErrCodeMountUnsupported)
	}
	if err != nil {
		return errCodeDetail(ErrCodeMountFailed, err.Error())
	}
	s.mount.mu.Lock()
	s.mount.active = false
	s.mount.err = ""
	s.mount.mu.Unlock()
	return nil
}

func validateMountConfig(cfg MountConfigDTO) error {
	cfg.Protocol = strings.ToLower(strings.TrimSpace(cfg.Protocol))
	if cfg.Protocol != "smb" && cfg.Protocol != "webdav" {
		return errCode(ErrCodeMountInvalid)
	}
	if strings.TrimSpace(cfg.Source) == "" || strings.TrimSpace(cfg.MountPoint) == "" {
		return errCode(ErrCodeMountInvalid)
	}
	if err := validateMountPoint(runtime.GOOS, cfg.MountPoint); err != nil {
		return err
	}
	if strings.ContainsAny(cfg.Username, "\r\n") || strings.ContainsAny(cfg.Password, "\r\n") {
		return errCode(ErrCodeMountInvalid)
	}
	if cfg.Protocol == "smb" {
		src := strings.ReplaceAll(strings.TrimSpace(cfg.Source), "\\", "/")
		if !strings.HasPrefix(src, "//") || strings.Count(strings.TrimPrefix(src, "//"), "/") < 1 || strings.Contains(src, "..") {
			return errCodeDetail(ErrCodeMountInvalid, "SMB source must be //server/share")
		}
		return nil
	}
	u, err := url.Parse(strings.TrimSpace(cfg.Source))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return errCodeDetail(ErrCodeMountInvalid, "WebDAV source must be an http(s) URL without credentials")
	}
	if strings.ContainsAny(u.Host+u.Path, "\r\n") {
		return errCode(ErrCodeMountInvalid)
	}
	return nil
}

func validateMountPoint(goos, point string) error {
	point = strings.TrimSpace(point)
	if goos == "windows" {
		if !driveLetterRE.MatchString(point) {
			return errCodeDetail(ErrCodeMountInvalid, "Windows network shares require a drive letter such as Z:")
		}
		return nil
	}
	if goos == "darwin" || goos == "linux" {
		if !strings.HasPrefix(point, "/") {
			return errCodeDetail(ErrCodeMountInvalid, "mount point must be an absolute local folder")
		}
		return nil
	}
	if !filepath.IsAbs(point) {
		return errCodeDetail(ErrCodeMountInvalid, "mount point must be an absolute local folder")
	}
	return nil
}

func mapWindowsNetworkDrive(cfg MountConfigDTO) error {
	source := cfg.Source
	if cfg.Protocol == "smb" {
		source = strings.ReplaceAll(strings.TrimSpace(source), "/", "\\")
	} else {
		u, _ := url.Parse(cfg.Source)
		path := strings.Trim(u.EscapedPath(), "/")
		davHost := u.Hostname()
		if port := u.Port(); port != "" {
			davHost += "+" + port
		}
		if strings.EqualFold(u.Scheme, "https") {
			davHost += "@SSL"
		}
		source = `\\` + davHost + `\DavWWWRoot`
		if path != "" {
			source += `\` + strings.ReplaceAll(path, "/", `\`)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "net", "use", cfg.MountPoint, source, "/user:"+cfg.Username, "*", "/persistent:no")
	cmd.Stdin = strings.NewReader(cfg.Password + "\n")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("system mapping failed: %s", sanitizeMountOutput(out, cfg))
	}
	return nil
}

func unmapWindowsNetworkDrive(point string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "net", "use", point, "/delete", "/y")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("system unmount failed: %s", sanitizeMountOutput(out, MountConfigDTO{MountPoint: point}))
	}
	return nil
}

func mountPosixNetworkDrive(cfg MountConfigDTO) error {
	point := filepath.Clean(cfg.MountPoint)
	if err := os.MkdirAll(point, 0o700); err != nil {
		return fmt.Errorf("create mount folder: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		if cfg.Username != "" || cfg.Password != "" {
			return errCodeDetail(ErrCodeMountUnsupported, "macOS mount authentication must be configured in Keychain or ~/.nsmbrc before mounting")
		}
		if cfg.Protocol == "smb" {
			cmd = exec.CommandContext(ctx, "mount_smbfs", "-N", strings.ReplaceAll(cfg.Source, "\\", "/"), point)
		} else {
			u, _ := url.Parse(cfg.Source)
			cmd = exec.CommandContext(ctx, "mount_webdav", "-S", "-v", u.Host+u.EscapedPath(), point)
		}
	} else {
		if cfg.Protocol == "smb" {
			credFile, err := os.CreateTemp("", "yankdrop-mount-cred-*")
			if err != nil {
				return fmt.Errorf("create temporary credential file: %w", err)
			}
			credPath := credFile.Name()
			defer os.Remove(credPath)
			if err := credFile.Chmod(0o600); err != nil {
				credFile.Close()
				return err
			}
			_, writeErr := fmt.Fprintf(credFile, "username=%s\npassword=%s\n", cfg.Username, cfg.Password)
			closeErr := credFile.Close()
			if writeErr != nil {
				return writeErr
			}
			if closeErr != nil {
				return closeErr
			}
			cmd = exec.CommandContext(ctx, "mount", "-t", "cifs", strings.ReplaceAll(cfg.Source, "\\", "/"), point, "-o", "credentials="+credPath+",nosuid,nodev")
		} else {
			credFile, err := os.CreateTemp("", "yankdrop-davfs-cred-*")
			if err != nil {
				return fmt.Errorf("create temporary credential file: %w", err)
			}
			credPath := credFile.Name()
			defer os.Remove(credPath)
			if err := credFile.Chmod(0o600); err != nil {
				credFile.Close()
				return err
			}
			_, writeErr := fmt.Fprintf(credFile, "%s %s %s\n", cfg.Source, cfg.Username, cfg.Password)
			closeErr := credFile.Close()
			if writeErr != nil {
				return writeErr
			}
			if closeErr != nil {
				return closeErr
			}
			cmd = exec.CommandContext(ctx, "mount", "-t", "davfs", cfg.Source, point, "-o", "nosuid,nodev,secrets="+credPath)
		}
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("system mount failed (check required mount helper and permissions): %s", sanitizeMountOutput(out, cfg))
	}
	return nil
}

func unmountPosixNetworkDrive(point string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	binary, args := "umount", []string{point}
	if runtime.GOOS == "darwin" {
		binary = "diskutil"
		args = []string{"unmount", point}
	}
	cmd := exec.CommandContext(ctx, binary, args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("system unmount failed: %s", sanitizeMountOutput(out, MountConfigDTO{MountPoint: point}))
	}
	return nil
}

func sanitizeMountOutput(b []byte, cfg MountConfigDTO) string {
	msg := strings.TrimSpace(string(b))
	for _, secret := range []string{cfg.Password, cfg.Username} {
		if secret != "" {
			msg = strings.ReplaceAll(msg, secret, "[redacted]")
		}
	}
	if msg == "" {
		return "unknown system error"
	}
	if len(msg) > 300 {
		msg = msg[:300]
	}
	return msg
}
