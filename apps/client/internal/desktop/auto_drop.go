package desktop

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
)

const (
	autoDropPollInterval = time.Second
	autoDropStableChecks = 3
	maxAutoDropFiles     = 10000
)

// AutoDropDTO 描述本次运行中显式启用的自动投递任务。
type AutoDropDTO struct {
	Active      bool   `json:"active"`
	Folder      string `json:"folder,omitempty"`
	Addr        string `json:"addr,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

func (s *Service) GetAutoDrop() AutoDropDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.autoDropState
}

// PickAutoDropDir 选择监听目录，不修改接收目录。
func (s *Service) PickAutoDropDir() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	return s.app.Dialog.OpenFile().SetTitle(msg(s.currentLang(), "选择自动投递目录", "Choose auto-send folder")).CanChooseDirectories(true).CanChooseFiles(false).PromptForSingleSelection()
}

// StartAutoDrop 只向已信任且当前发现的目标发送新文件；重启后须重新启用。
func (s *Service) StartAutoDrop(folder, addr, fingerprint string) error {
	s.autoDropMu.Lock()
	defer s.autoDropMu.Unlock()
	if !filepath.IsAbs(folder) {
		return fmt.Errorf("自动投递目录必须是绝对路径")
	}
	folder = filepath.Clean(folder)
	resolved, err := filepath.EvalSymlinks(folder)
	if err != nil {
		return err
	}
	folder = resolved
	info, err := os.Stat(folder)
	if err != nil {
		return err
	}
	if !info.IsDir() || filepath.Dir(folder) == folder {
		return fmt.Errorf("请选择具体目录，不能监听磁盘根目录")
	}
	dataDir, err := config.Dir()
	if err != nil {
		return err
	}
	if resolvedData, e := filepath.EvalSymlinks(dataDir); e == nil {
		dataDir = resolvedData
	}
	dest := s.GetSettings().DestDir
	if resolvedDest, e := filepath.EvalSymlinks(dest); e == nil {
		dest = resolvedDest
	}
	if pathsOverlap(folder, dataDir) || (dest != "" && pathsOverlap(folder, dest)) {
		return fmt.Errorf("监听目录不能与配置目录或接收目录重叠")
	}
	addr = strings.TrimSpace(addr)
	fingerprint = strings.ToLower(strings.TrimSpace(fingerprint))
	if addr == "" || len(fingerprint) != 64 || !s.autoDropTargetValid(addr, fingerprint) {
		return fmt.Errorf("目标必须是当前在线且指纹一致的已信任设备")
	}
	known, err := snapshotAutoDrop(folder)
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.autoDropCancel != nil {
		s.mu.Unlock()
		return errCode(ErrCodeBusy)
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	done := make(chan struct{})
	s.autoDropCancel, s.autoDropDone = cancel, done
	s.autoDropState = AutoDropDTO{Active: true, Folder: folder, Addr: addr, Fingerprint: fingerprint}
	s.mu.Unlock()
	crash.Guard("auto-drop", func() {
		defer close(done)
		defer cancel()
		defer func() {
			s.mu.Lock()
			if s.autoDropDone == done {
				s.autoDropCancel, s.autoDropDone = nil, nil
				s.autoDropState = AutoDropDTO{}
			}
			s.mu.Unlock()
		}()
		ticker := time.NewTicker(autoDropPollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			if ctx.Err() != nil {
				return
			}
			current, err := os.Stat(folder)
			if err != nil || !os.SameFile(info, current) {
				return
			}
			resolved, err := filepath.EvalSymlinks(folder)
			if err != nil || !sameAutoDropPath(resolved, folder) {
				return
			}
			files, err := scanAutoDrop(folder, known)
			if err != nil {
				return
			}
			for _, file := range files {
				if ctx.Err() != nil || !s.autoDropTargetValid(addr, fingerprint) {
					return
				}
				if err := s.sendToContext(ctx, []string{addr}, []FileDTO{file}, map[string]string{addr: fingerprint}, ""); err == nil {
					known[file.Path].sent = true
				}
			}
		}
	})
	return nil
}

func sameAutoDropPath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
func pathsOverlap(a, b string) bool {
	a, b = strings.ToLower(filepath.Clean(a)), strings.ToLower(filepath.Clean(b))
	return a == b || strings.HasPrefix(a, b+string(filepath.Separator)) || strings.HasPrefix(b, a+string(filepath.Separator))
}

// StopAutoDrop 停止监听并取消此监听发起的在途传输。
func (s *Service) StopAutoDrop() {
	s.autoDropMu.Lock()
	defer s.autoDropMu.Unlock()
	s.mu.Lock()
	cancel, done := s.autoDropCancel, s.autoDropDone
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

type autoDropFile struct {
	size    int64
	modTime time.Time
	stable  int
	sent    bool
}

func snapshotAutoDrop(folder string) (map[string]*autoDropFile, error) {
	known := make(map[string]*autoDropFile)
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, err
	}
	if len(entries) > maxAutoDropFiles {
		return nil, fmt.Errorf("监听目录最多允许 %d 项", maxAutoDropFiles)
	}
	for _, entry := range entries {
		path := filepath.Join(folder, entry.Name())
		info, err := os.Lstat(path)
		if err == nil && info.Mode().IsRegular() {
			known[path] = &autoDropFile{sent: true}
		}
	}
	return known, nil
}

func scanAutoDrop(folder string, known map[string]*autoDropFile) ([]FileDTO, error) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, err
	}
	if len(entries) > maxAutoDropFiles {
		return nil, fmt.Errorf("监听目录项数超过上限")
	}
	present := make(map[string]bool, len(entries))
	var ready []FileDTO
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			continue
		}
		path := filepath.Join(folder, entry.Name())
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		present[path] = true
		state, exists := known[path]
		if !exists {
			known[path] = &autoDropFile{size: info.Size(), modTime: info.ModTime(), stable: 1}
			continue
		}
		if state.sent {
			continue
		}
		if state.size != info.Size() || !state.modTime.Equal(info.ModTime()) {
			state.size, state.modTime, state.stable = info.Size(), info.ModTime(), 1
			continue
		}
		state.stable++
		if state.stable >= autoDropStableChecks {
			ready = append(ready, FileDTO{Name: info.Name(), Path: path, Size: info.Size()})
		}
	}
	for path := range known {
		if !present[path] {
			delete(known, path)
		}
	}
	return ready, nil
}

func (s *Service) autoDropTargetValid(addr, fingerprint string) bool {
	if !isTrusted(fingerprint) {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	peer, ok := s.peers[addr]
	return ok && peer.Compatible && strings.EqualFold(peer.Fingerprint, fingerprint)
}
