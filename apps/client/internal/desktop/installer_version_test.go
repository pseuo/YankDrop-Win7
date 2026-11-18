package desktop

// 安装包版本解析与守卫的单测。
//
// 「发他新版」发出去一份旧包，版本碎片治理就反向变成碎片制造机。
// 这里把「从哪读版本、读不出怎么办、不一致谁拦」三个环节都钉死。

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
)

// writeInstallerZip 产出一个测试用安装包 zip；带 VERSION 时写入根目录条目。
func writeInstallerZip(t *testing.T, dir, name, version string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	f, err := os.Create(p)
	if err != nil {
		t.Fatalf("创建 %s 失败: %v", p, err)
	}
	zw := zip.NewWriter(f)
	if version != "" {
		w, err := zw.Create("VERSION")
		if err != nil {
			t.Fatalf("写入 VERSION 条目失败: %v", err)
		}
		if _, err := w.Write([]byte(version + "\n")); err != nil {
			t.Fatalf("写 VERSION 内容失败: %v", err)
		}
	}
	w, err := zw.Create("YankDrop.exe")
	if err != nil {
		t.Fatalf("写入 exe 条目失败: %v", err)
	}
	if _, err := w.Write([]byte("MZ")); err != nil {
		t.Fatalf("写 exe 内容失败: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("收尾 zip 失败: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("关闭文件失败: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(p) })
	return p
}

func TestInstallerVersionOf(t *testing.T) {
	dir := t.TempDir()

	cases := []struct {
		name   string
		zipVer string
		file   string
		want   string
	}{
		// 优先 zip 内 VERSION 条目——文件名里的版本可能被改过名
		{"zip entry wins", "0.7.0", "YankDrop-Windows-x64-v0.3.0.zip", "0.7.0"},
		// 文件名兜底
		{"filename fallback", "", "yankdrop-win7-cli-v0.6.2.zip", "0.6.2"},
		// 两处都没有：不猜，返回空串
		{"unknown stays empty", "", "whatever-yankdrop.zip", ""},
		// VERSION 带可选 v 前缀也接受
		{"v prefix stripped", "v0.8.1", "YankDrop-Windows-x64-v0.8.1.zip", "0.8.1"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := writeInstallerZip(t, dir, c.file, c.zipVer)
			if got := installerVersionOf(p, c.file); got != c.want {
				t.Fatalf("installerVersionOf(%s) = %q, want %q", c.file, got, c.want)
			}
		})
	}
}

func TestInstallerVersionOfNonZip(t *testing.T) {
	// 坏 zip / 不存在的文件：不 panic，走文件名兜底
	if got := installerVersionOf(filepath.Join(t.TempDir(), "missing.zip"), "yankdrop-x64-v1.2.3.zip"); got != "1.2.3" {
		t.Fatalf("缺失文件应走文件名兜底，得到 %q", got)
	}
	p := filepath.Join(t.TempDir(), "broken-yankdrop.zip")
	if err := os.WriteFile(p, []byte("not a zip"), 0o600); err != nil {
		t.Fatalf("写入坏 zip 失败: %v", err)
	}
	if got := installerVersionOf(p, "broken-yankdrop.zip"); got != "" {
		t.Fatalf("坏 zip 应返回空串，得到 %q", got)
	}
}
