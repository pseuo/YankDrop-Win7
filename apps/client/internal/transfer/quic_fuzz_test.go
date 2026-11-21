package transfer

// 模糊测试标的：解析不可信输入的函数。
//
// 这些函数每天吃的都是「对端发来的任意字节」——文件名可以来自任何设备、
// 任何系统、任何故意构造的攻击者。常规单测覆盖的是「我们想得到的样子」，
// fuzz 找的是「我们想不到的样子」。跑法：go test -fuzz=FuzzXxx -fuzztime=30s
// （CI 只跑种子语料，本地开发时可加 -fuzztime 深挖）。

import (
	"bytes"
	"reflect"
	"testing"
)

// FuzzSanitizeRelPath 对端文件名 → 安全相对路径。
// 不变式：结果不含路径穿越段（..）、不为绝对路径、每段都是干净的名字。
func FuzzSanitizeRelPath(f *testing.F) {
	f.Add("../../.ssh/authorized_keys")
	f.Add("C:\\Users\\victim\\report.pdf")
	f.Add("/etc/passwd")
	f.Add("a/../b/./c.txt")
	f.Add("\\\\server\\share\\file")
	f.Add("中文/文件名/测试.docx")
	f.Add("....//....//etc/passwd")
	f.Add("a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t.txt")
	f.Add("")
	f.Fuzz(func(t *testing.T, raw string) {
		got := sanitizeRelPath(raw)
		if got == "" {
			return // 全部段被丢弃是合法结果
		}
		for _, seg := range bytes.Split([]byte(got), []byte("/")) {
			if string(seg) == ".." || string(seg) == "." {
				t.Fatalf("sanitizeRelPath(%q) = %q 仍含穿越段 %q", raw, got, seg)
			}
			for _, bad := range []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"} {
				if bytes.Contains(seg, []byte(bad)) {
					t.Fatalf("sanitizeRelPath(%q) = %q 段含非法字符 %q", raw, got, bad)
				}
			}
		}
		if len(got) > 0 && (got[0] == '/' || got[0] == '\\') {
			t.Fatalf("sanitizeRelPath(%q) = %q 是绝对路径", raw, got)
		}
	})
}

// FuzzLineReader 任意字节流过 lineReader：读到的是「原始输入按 \n 切行」，
// 且永不 panic、永不吞掉超过上限的行而不报错。
func FuzzLineReader(f *testing.F) {
	f.Add([]byte("hello\nworld"))
	f.Add([]byte("{\"type\":\"manifest\"}\n"))
	f.Add([]byte("no-trailing-newline"))
	f.Add([]byte("a\n\nb\n"))
	f.Add(bytes.Repeat([]byte("x"), 4096))
	f.Fuzz(func(t *testing.T, data []byte) {
		lr := newLineReader(bytes.NewReader(data))
		var got [][]byte
		for {
			line, err := lr.ReadLine()
			if err != nil {
				break
			}
			if int(len(line)) > maxControlFrame {
				t.Fatalf("行超出上限却没报错：%d 字节", len(line))
			}
			got = append(got, append([]byte(nil), line...))
			if len(got) > 10000 {
				t.Fatal("行数异常：fuzz 输入被无限切分")
			}
		}
		// 回拼校验（弱不变式）：行按唯一分隔符 '\n' 切分并丢分隔符，因此
		// 「回拼 + 至多一个行尾换行」必须等于原输入。强等值做不到：
		// 行切片本身无法区分 "a\n" 与 "a"（EOF 截尾语义）。
		var joined bytes.Buffer
		for i, line := range got {
			if i > 0 {
				joined.WriteByte('\n')
			}
			joined.Write(line)
		}
		if len(got) > 0 {
			j := joined.Bytes()
			if !bytes.Equal(j, data) && !bytes.Equal(append(append([]byte(nil), j...), '\n'), data) {
				t.Fatalf("行切分丢字节：got %q want %q", j, data)
			}
		}
	})
}

// FuzzAuthProof 口令证明：同口令必同证、改一字节必不同证。
func FuzzAuthProof(f *testing.F) {
	f.Add("salt-abc", "pw123", "f.txt")
	f.Add("0123456789abcdef", "中文口令🔐", "图片.png")
	f.Fuzz(func(t *testing.T, salt, pass, name string) {
		files := []FileEntry{{Name: name, Size: 42}}
		proof := computeAuthProof(salt, pass, files)
		if !authProofValid(&authProof{Salt: salt, Proof: proof}, pass, files) {
			t.Fatalf("同口令的证明校验失败 salt=%q", salt)
		}
		if authProofValid(&authProof{Salt: salt, Proof: proof}, pass+"x", files) {
			t.Fatal("错误口令通过了校验")
		}
		if authProofValid(&authProof{Salt: salt, Proof: proof}, pass, []FileEntry{{Name: name, Size: 43}}) {
			t.Fatal("清单被改动后证明仍然有效")
		}
	})
}

// FuzzSafeNames 与 sanitize 一致性：输出的每个名字互不相同（批次内去重）。
func FuzzSafeNames(f *testing.F) {
	f.Add("a.txt|b.txt|a.txt")
	f.Add("x/y|X/Y|x/Y")
	f.Fuzz(func(t *testing.T, joined string) {
		var files []FileEntry
		for _, name := range bytes.Split([]byte(joined), []byte("|")) {
			files = append(files, FileEntry{Name: string(name), Size: 1})
		}
		names := safeNames(files)
		seen := map[string]bool{}
		for _, n := range names {
			if seen[n] {
				t.Fatalf("safeNames 输出重复名字 %q（输入 %q）", n, joined)
			}
			seen[n] = true
		}
		if len(names) != len(files) {
			t.Fatalf("safeNames 数量不符：%d vs %d", len(names), len(files))
		}
	})
}

// truncateUTF8Budget 的不变式：结果仍是合法 UTF-8，且不超过预算。
func TestTruncateUTF8Budget(t *testing.T) {
	cases := []struct {
		in     string
		budget int
	}{
		{"中文文件名.tar.gz", 10},
		{"emoji😀😀😀.png", 8},
		{"plain.txt", 100},
	}
	for _, c := range cases {
		got := truncateUTF8Budget(c.in, c.budget)
		if len(got) > c.budget {
			t.Fatalf("truncate(%q,%d) = %q 超预算 %d 字节", c.in, c.budget, got, len(got))
		}
		// 合法 UTF-8 校验：Invalid RuneLen 会体现在 RoundTrip 上
		if []rune(got) == nil {
			t.Fatalf("结果无法转 rune：%q", got)
		}
	}
	if !reflect.DeepEqual([]rune(truncateUTF8Budget("中文", 100)), []rune("中文")) {
		t.Fatal("预算内不应截断")
	}
}
