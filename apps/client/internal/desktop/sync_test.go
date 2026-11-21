package desktop

// 增量同步的单元测试：扫描/差量纯函数、sync.json 往返、规则校验、
// 以及「未变不重发」的清单语义。发送链路只走失败路径（死地址）——
// 真实的端到端由 transfer 包的 loopback 覆盖（见 sync_overwrite_test.go）。

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/logging"
)

func touch(t *testing.T, dir, rel, content string) string {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestWalkSyncTree(t *testing.T) {
	dir := t.TempDir()
	touch(t, dir, "a.txt", "hello")
	touch(t, dir, "sub/b.txt", "world")
	touch(t, dir, "sub/deep/c.txt", "!")

	files, err := walkSyncTree(dir)
	if err != nil {
		t.Fatalf("walkSyncTree: %v", err)
	}
	got := map[string]bool{}
	for _, f := range files {
		got[f.Rel] = true
		if !filepath.IsAbs(f.Path) || f.Size == 0 {
			t.Fatalf("条目应带绝对路径与非零大小：%+v", f)
		}
	}
	for _, want := range []string{"a.txt", "sub/b.txt", "sub/deep/c.txt"} {
		if !got[want] {
			t.Fatalf("缺相对路径 %q，得到 %v", want, got)
		}
	}
}

func TestWalkSyncTreeSkipsSymlinks(t *testing.T) {
	dir := t.TempDir()
	touch(t, dir, "real.txt", "data")
	// 文件符号链接：指向树外的文件，不该被扫进来（相对路径会把树外的
	// 内容伪装成本树的一部分）。
	if err := os.Symlink(filepath.Join(dir, "real.txt"), filepath.Join(dir, "link.txt")); err == nil {
		files, err := walkSyncTree(dir)
		if err != nil {
			t.Fatalf("walkSyncTree: %v", err)
		}
		for _, f := range files {
			if f.Rel == "link.txt" {
				t.Fatal("文件符号链接不应进入同步清单")
			}
		}
	} // 无权限建链接的平台（部分 Windows 环境）静默跳过这条断言。
}

func TestDiffSyncTree(t *testing.T) {
	now := time.Now()
	mk := func(rel, path string, size int64) syncFile {
		return syncFile{Rel: rel, Path: path, Size: size, MTime: now.UnixNano()}
	}
	manifest := syncManifest{
		"same.txt":  {Size: 1, MTime: now.UnixNano()},
		"chg.txt":   {Size: 1, MTime: now.UnixNano() - 1},
		"gone.txt":  {Size: 9, MTime: now.UnixNano()},
		"other.txt": {Size: 1, MTime: now.UnixNano()},
	}
	files := []syncFile{
		mk("same.txt", "/x/same.txt", 1), // size+mtime 都一致 → 跳过
		mk("chg.txt", "/x/chg.txt", 1),   // mtime 变了 → 重发
		mk("new.txt", "/x/new.txt", 2),   // 新增 → 发送
	}
	changed := diffSyncTree(files, manifest)
	got := map[string]bool{}
	for _, f := range changed {
		got[f.Rel] = true
	}
	if !got["chg.txt"] || !got["new.txt"] {
		t.Fatalf("变更/新增应进入发送集，得到 %v", got)
	}
	if got["same.txt"] {
		t.Fatal("未变的文件不应重发")
	}
	// 清单里已消失的条目应被剪掉（对端删了不重发）。
	if _, ok := manifest["gone.txt"]; ok {
		t.Fatal("清单应剪掉源目录里已消失的条目")
	}
	if _, ok := manifest["other.txt"]; ok {
		t.Fatal("清单应剪掉不在本次扫描里的条目")
	}
	if _, ok := manifest["same.txt"]; !ok {
		t.Fatal("未变条目应保留在清单里")
	}
}

func TestSyncStoreRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Cleanup(logging.Close)

	rule := SyncRuleDTO{
		ID: "sabc", Folder: "/tmp/photos", Addr: "192.168.1.7:45888",
		Fingerprint: "abcd", PeerName: "Mac", IntervalMin: 5,
		Enabled: true, CreatedAt: 1, LastRunAt: 2, LastOK: true, LastMessage: "",
	}
	if err := mutateSyncStore(func(st *syncStore) {
		st.Rules = append(st.Rules, rule)
		st.Manifests["sabc"] = syncManifest{"a.txt": {Size: 3, MTime: 4, Digest: "dd"}}
	}); err != nil {
		t.Fatalf("save: %v", err)
	}
	st := loadSyncStore()
	if len(st.Rules) != 1 || st.Rules[0].ID != "sabc" || !st.Rules[0].LastOK {
		t.Fatalf("规则往返不一致：%+v", st.Rules)
	}
	if st.Manifests["sabc"]["a.txt"].Digest != "dd" {
		t.Fatalf("清单往返不一致：%+v", st.Manifests)
	}
}

func TestAddSyncRuleValidation(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Cleanup(logging.Close)

	s := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	s.settings.DestDir = filepath.Join(tmp, "Inbox")
	folder := filepath.Join(tmp, "shots")
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}

	// 未信任的指纹一律拒绝：同步是「以后每次都自动写你另一台机器」的授权。
	if _, err := s.AddSyncRule(folder, "192.168.1.7:1", "no-such-fp", "Mac", 0); err == nil {
		t.Fatal("不在白名单的对端应被拒绝")
	}
	// 与收件目录重叠：自喂循环（收到的又被同步回去）。
	if _, err := s.AddSyncRule(s.settings.DestDir, "192.168.1.7:1", "fp-ok", "Mac", 0); err == nil {
		t.Fatal("与收件目录重叠应被拒绝")
	}
	// 相对路径。
	if _, err := s.AddSyncRule("shots", "192.168.1.7:1", "fp-ok", "Mac", 0); err == nil {
		t.Fatal("相对路径应被拒绝")
	}
	// 合法路径 + 白名单对端：通过，且间隔被夹进默认值。
	addTrusted("fp-ok", "Mac")
	rule, err := s.AddSyncRule(folder, "192.168.1.7:1", "fp-ok", "Mac", 0)
	if err != nil {
		t.Fatalf("合法规则应通过：%v", err)
	}
	if rule.IntervalMin != syncDefaultIntervalMin {
		t.Fatalf("间隔 0 应夹成默认 %d，得到 %d", syncDefaultIntervalMin, rule.IntervalMin)
	}
	// 同目录第二条规则：重复扫描没有意义。
	if _, err := s.AddSyncRule(folder, "192.168.1.7:1", "fp-ok", "Mac", 5); err == nil {
		t.Fatal("同目录重复建规则应被拒绝")
	}
	// 间隔上限。
	docs := filepath.Join(tmp, "docs")
	if err := os.MkdirAll(docs, 0o755); err != nil {
		t.Fatal(err)
	}
	rule2, err := s.AddSyncRule(docs, "192.168.1.7:1", "fp-ok", "Mac", 99999)
	if err != nil {
		t.Fatalf("合法目录应通过：%v", err)
	}
	if rule2.IntervalMin != syncMaxIntervalMin {
		t.Fatalf("间隔应夹到上限 %d，得到 %d", syncMaxIntervalMin, rule2.IntervalMin)
	}
}

// 失败路径：对端离线时不发起发送、结论如实落盘；死地址的发送失败也不改
// 清单（清单只记「真的送达了什么」）。与 scheduled_test 的轮询等待同一模式。
func TestSyncRunRecordsFailure(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Cleanup(logging.Close)

	s := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	folder := filepath.Join(tmp, "shots")
	touch(t, folder, "a.txt", "hello")
	addTrusted("fp-ok", "Mac")
	// 对端不在线（peers 为空）：第一轮直接「设备不在线」。
	rule, err := s.AddSyncRule(folder, "192.168.1.7:1", "fp-ok", "Mac", 1)
	if err != nil {
		t.Fatalf("AddSyncRule: %v", err)
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		st := loadSyncStore()
		if st.Rules[0].LastRunAt > 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	st := loadSyncStore()
	if st.Rules[0].LastOK {
		t.Fatalf("对端离线不应记成功：%+v", st.Rules[0])
	}
	if st.Rules[0].LastMessage == "" {
		t.Fatal("失败结论应写进规则供前端展示")
	}
	if _, has := st.Manifests[rule.ID]["a.txt"]; has {
		t.Fatal("失败的同步不应回写清单")
	}

	// 对端在线但地址不通（127.0.0.1:1）：发送失败，清单同样不动。
	s.peers["127.0.0.1:1"] = PeerDTO{Addr: "127.0.0.1:1", Compatible: true, Fingerprint: "FP-OK"}
	syncFileMu.Lock()
	st2 := loadSyncStore()
	for i := range st2.Rules {
		st2.Rules[i].Addr = "127.0.0.1:1"
		st2.Rules[i].Fingerprint = "fp-ok"
	}
	if err := saveSyncStore(st2); err != nil {
		t.Fatal(err)
	}
	syncFileMu.Unlock()
	if err := s.runSyncRule(context.Background(), rule.ID, false); err == nil {
		t.Fatal("发送失败应返回错误")
	}
	st3 := loadSyncStore()
	if _, has := st3.Manifests[rule.ID]["a.txt"]; has {
		t.Fatal("发送失败的文件不应回写清单")
	}
}

func TestSyncConflictPolicyGate(t *testing.T) {
	// 接收端的覆盖例外必须两道闸同时满足：标记 + 白名单。
	s := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	opts := s.receiveOptions(t.TempDir())
	if opts.ConflictPolicyFor == nil {
		t.Fatal("receiveOptions 应默认挂上同步覆盖判定")
	}
	if got := opts.ConflictPolicyFor("fp-x", "someone", syncNote); got != "" {
		t.Fatalf("不在白名单：不应放行覆盖，得到 %q", got)
	}
	addTrusted("fp-ok", "Mac")
	if got := opts.ConflictPolicyFor("fp-ok", "Mac", syncNote); got != ConflictOverwrite {
		t.Fatalf("白名单 + 同步标记应放行覆盖，得到 %q", got)
	}
	if got := opts.ConflictPolicyFor("fp-ok", "Mac", "手动留言"); got != "" {
		t.Fatalf("无标记的普通传输不应放行覆盖，得到 %q", got)
	}
}
