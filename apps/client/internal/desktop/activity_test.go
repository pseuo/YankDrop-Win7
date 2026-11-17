package desktop

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func toJSONLine(h HistoryDTO) string {
	b, _ := json.Marshal(h)
	return string(b)
}

func isolatedConfig(t *testing.T) {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)
}

func TestAliasRoundTrip(t *testing.T) {
	isolatedConfig(t)
	if err := saveAliases(map[string]string{"aabbccdd": "三楼 NAS"}); err != nil {
		t.Fatal(err)
	}
	if got := aliasFor("AABBCCDD"); got != "三楼 NAS" { // 指纹大小写不敏感
		t.Fatalf("别名读回不符：%q", got)
	}
	if got := aliasFor("0000"); got != "" {
		t.Fatalf("不存在的指纹应返回空，得到 %q", got)
	}
}

func TestAliasSetAndClear(t *testing.T) {
	isolatedConfig(t)
	s := &Service{peers: map[string]PeerDTO{}}
	s.SetDeviceAlias("aa11bb22", "张三的电脑")
	if got := aliasFor("aa11bb22"); got != "张三的电脑" {
		t.Fatalf("设置别名失败：%q", got)
	}
	// 清除别名
	s.SetDeviceAlias("aa11bb22", "")
	if got := aliasFor("aa11bb22"); got != "" {
		t.Fatalf("清除别名后应为空，得到 %q", got)
	}
}

func TestRefreshPeerStats(t *testing.T) {
	isolatedConfig(t)
	now := time.Now().Unix()
	p, err := historyPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	fp := "0123456789abcdef"
	lines := ""
	lines += toJSONLine(HistoryDTO{Time: now - 100, Direction: "send", OK: true, PeerFingerprint: fp}) + "\n"
	lines += toJSONLine(HistoryDTO{Time: now - 50, Direction: "recv", OK: true, PeerFingerprint: fp}) + "\n"
	lines += toJSONLine(HistoryDTO{Time: now - 10, Direction: "recv", OK: false, PeerFingerprint: fp}) + "\n" // 失败不计
	if err := os.WriteFile(p, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}

	s := &Service{peerStats: map[string]peerActivity{}}
	s.refreshPeerStats()
	activity, last, count := s.activityOf(fp, 0)
	if count != 2 {
		t.Fatalf("成功传输应计 2 次，得到 %d", count)
	}
	if last != now-50 {
		t.Fatalf("最近传输时间不符：got %d want %d", last, now-50)
	}
	if activity != "hot" {
		t.Fatalf("最近 10 分钟传过应为 hot，得到 %q", activity)
	}
}

func TestActivityOfOnlineButNeverTransferred(t *testing.T) {
	s := &Service{peerStats: map[string]peerActivity{}}
	activity, last, count := s.activityOf("ffffffff", time.Now().Unix())
	if count != 0 || last != 0 {
		t.Fatalf("无传输记录应为 0，得到 last=%d count=%d", last, count)
	}
	if activity != "warm" {
		t.Fatalf("当前在线应为 warm，得到 %q", activity)
	}
}
