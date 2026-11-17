package main

import (
	"reflect"
	"testing"
)

// 右键菜单靠 `--send "%1"` 把路径递进来；多选时 Explorer 会把所有选中项
// 依次附在后面，所以「--send 之后的所有参数都是路径」是硬约定。
func TestExtractSendPaths(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want []string
	}{
		{"无参数", nil, nil},
		{"没有 send", []string{"yankdrop-gui.exe", "--other"}, nil},
		{"单个路径", []string{"--send", `C:\a b\one.txt`}, []string{`C:\a b\one.txt`}},
		{"多选", []string{"--send", `C:\a.txt`, `D:\b c.txt`}, []string{`C:\a.txt`, `D:\b c.txt`}},
		{"等号形式", []string{`--send=C:\a.txt`, `D:\b.txt`}, []string{`C:\a.txt`, `D:\b.txt`}},
		{"只有开关", []string{"--send"}, nil},
		{"开关在前置参数后", []string{"--port", "0", "--send", `C:\a.txt`}, []string{`C:\a.txt`}},
	}
	for _, c := range cases {
		got := extractSendPaths(c.args)
		if !reflect.DeepEqual(got, c.want) {
			t.Fatalf("%s: extractSendPaths(%q) = %q, want %q", c.name, c.args, got, c.want)
		}
	}
}
