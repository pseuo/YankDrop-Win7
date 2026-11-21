package main

import (
	"reflect"
	"testing"
)

// 右键菜单靠 `--send "%1"` 把路径递进来；多选时 Explorer 会把所有选中项
// 依次附在后面，所以「--send 之后的所有参数都是路径」是硬约定。
// URL 协议（yankdrop://open / send?text= / send?path=）走同一个解析入口。
func TestParseLaunchIntent(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want launchIntent
	}{
		{"无参数", nil, launchIntent{}},
		{"没有 send", []string{"yankdrop-gui.exe", "--other"}, launchIntent{}},
		{"单个路径", []string{"--send", `C:\a b\one.txt`}, launchIntent{paths: []string{`C:\a b\one.txt`}}},
		{"多选", []string{"--send", `C:\a.txt`, `D:\b c.txt`}, launchIntent{paths: []string{`C:\a.txt`, `D:\b c.txt`}}},
		{"等号形式", []string{`--send=C:\a.txt`, `D:\b.txt`}, launchIntent{paths: []string{`C:\a.txt`, `D:\b.txt`}}},
		{"只有开关", []string{"--send"}, launchIntent{}},
		{"开关在前置参数后", []string{"--port", "0", "--send", `C:\a.txt`}, launchIntent{paths: []string{`C:\a.txt`}}},
		{"send 优先于 URL", []string{"yankdrop://open", "--send", `C:\a.txt`}, launchIntent{paths: []string{`C:\a.txt`}}},
		{"协议 open", []string{"yankdrop://open"}, launchIntent{}},
		{"协议发文本", []string{"yankdrop://send?text=%E4%BD%A0%E5%A5%BD"}, launchIntent{text: "你好"}},
		{"协议发路径", []string{`yankdrop://send?path=C:\a.txt`}, launchIntent{paths: []string{`C:\a.txt`}}},
		{"协议多路径", []string{"yankdrop://send?path=C%3A%5Ca.txt&path=D%3A%5Cb.txt"},
			launchIntent{paths: []string{`C:\a.txt`, `D:\b.txt`}}},
		{"协议空 send", []string{"yankdrop://send"}, launchIntent{}},
		{"非 yankdrop 协议忽略", []string{"https://example.com/yankdrop"}, launchIntent{}},
	}
	for _, c := range cases {
		got := parseLaunchIntent(c.args)
		if !reflect.DeepEqual(got, c.want) {
			t.Fatalf("%s: parseLaunchIntent(%q) = %+v, want %+v", c.name, c.args, got, c.want)
		}
	}
}
