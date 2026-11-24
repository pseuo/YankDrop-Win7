package chat

import (
	"strings"
	"testing"
)

func TestSetContactChatAddrRoundTrip(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	fp := strings.Repeat("a", 64)
	if got := UpsertContact(fp, "test", false); got.FP == "" {
		t.Fatal("contact creation failed")
	}
	addr := "192.168.3.10:46001"
	if got := SetContactChatAddr(fp, addr); got.ChatAddr != addr {
		t.Fatalf("address was not set: %+v", got)
	}
	got, ok := FindContact(fp)
	if !ok || got.ChatAddr != addr {
		t.Fatalf("address did not round-trip: %+v, found=%v", got, ok)
	}
}

func TestLegacyContactWithoutChatAddrLoads(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	fp := strings.Repeat("b", 64)
	if got := UpsertContact(fp, "legacy", false); got.FP == "" {
		t.Fatal("contact creation failed")
	}
	got, ok := FindContact(fp)
	if !ok || got.ChatAddr != "" {
		t.Fatalf("legacy contact should load without manual address: %+v, found=%v", got, ok)
	}
}
