package main

// update 子命令的参数校验测试。
//
// 不测网络路径（那在 internal/update 里已经用 httptest 覆盖）：
// 这里锁的是「命令行的边界」——多余参数、不支持的用法、非 https 地址
// 都必须被拒绝，而不是静默跑起来。

import (
	"strings"
	"testing"
)

func TestUpdateRequiresCheckFlag(t *testing.T) {
	err := cmdUpdate(nil)
	if err == nil {
		t.Fatal("不带 --check 应报错（目前只实现了检查）")
	}
	if !strings.Contains(err.Error(), "update --check") {
		t.Fatalf("错误文案应指明正确用法，实际：%v", err)
	}
}

func TestUpdateRejectsExtraArgs(t *testing.T) {
	err := cmdUpdate([]string{"--check", "install"})
	if err == nil {
		t.Fatal("多余参数应报错")
	}
	if !strings.Contains(err.Error(), "多余参数") {
		t.Fatalf("错误文案不符：%v", err)
	}
}

func TestUpdateRejectsPlainHTTPMetadata(t *testing.T) {
	// 明文 http 的 metadata 可以被中间人整份替换，验签就成了摆设。
	err := cmdUpdate([]string{"--check", "--metadata", "http://example.com/m.json"})
	if err == nil {
		t.Fatal("http 地址应被拒")
	}
}
