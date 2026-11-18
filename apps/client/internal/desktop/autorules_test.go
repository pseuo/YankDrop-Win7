package desktop

import (
	"fmt"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/transfer"
)

func TestEvaluateAutoRules(t *testing.T) {
	tests := []struct {
		name    string
		rules   AutoRulesDTO
		offer   transfer.Offer
		trusted bool
		decided bool
		accept  bool
	}{
		{
			name:    "disabled rules never decide",
			rules:   AutoRulesDTO{TrustedAutoAccept: true, BlockText: true, AutoAcceptExts: "pdf"},
			offer:   transfer.Offer{HasText: true, Entries: []transfer.OfferFile{{Name: "doc.pdf"}}},
			trusted: true,
		},
		{
			name:    "reject takes priority for entire batch",
			rules:   AutoRulesDTO{Enabled: true, AutoAcceptExts: "PDF", AutoRejectExts: "exe"},
			offer:   transfer.Offer{Entries: []transfer.OfferFile{{Name: "doc.PDF"}, {Name: "program.EXE"}}},
			decided: true,
		},
		{
			name:    "all accepted extensions accept case-insensitively",
			rules:   AutoRulesDTO{Enabled: true, AutoAcceptExts: ".PDF, txt"},
			offer:   transfer.Offer{Entries: []transfer.OfferFile{{Name: "doc.PdF"}, {Name: "note.TXT"}}},
			decided: true,
			accept:  true,
		},
		{
			name:  "mixed text and files are not accepted by extension rule",
			rules: AutoRulesDTO{Enabled: true, AutoAcceptExts: "pdf"},
			offer: transfer.Offer{HasText: true, Entries: []transfer.OfferFile{{Name: "doc.pdf"}}},
		},
		{
			name:    "block text rejects text",
			rules:   AutoRulesDTO{Enabled: true, BlockText: true, TrustedAutoAccept: true},
			offer:   transfer.Offer{HasText: true},
			trusted: true,
			decided: true,
		},
		{
			name:    "trusted sender is accepted when no reject rule matches",
			rules:   AutoRulesDTO{Enabled: true, TrustedAutoAccept: true, AutoRejectExts: "exe"},
			offer:   transfer.Offer{Entries: []transfer.OfferFile{{Name: "doc.pdf"}}},
			trusted: true,
			decided: true,
			accept:  true,
		},
		{
			name:  "unmatched batch remains undecided",
			rules: AutoRulesDTO{Enabled: true, AutoAcceptExts: "pdf"},
			offer: transfer.Offer{Entries: []transfer.OfferFile{{Name: "doc.txt"}}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			decision, decided := evaluateAutoRules(tt.rules, tt.offer, tt.trusted)
			if decided != tt.decided || decision.Accept != tt.accept {
				t.Fatalf("evaluateAutoRules() = (%+v, %v), want (Accept:%v, %v)", decision, decided, tt.accept, tt.decided)
			}
		})
	}
}

func TestParseExtListIgnoresMalformedExtensions(t *testing.T) {
	got := parseExtList("PDF, .txt，bad/name, ..., " + string(make([]byte, 33)))
	if len(got) != 2 || !got[".pdf"] || !got[".txt"] {
		t.Fatalf("parseExtList() = %#v, want only .pdf and .txt", got)
	}
}

func TestValidAutoRulesLimitsAndValidatesExtensions(t *testing.T) {
	if !validAutoRules(AutoRulesDTO{AutoAcceptExts: "pdf, .tar-gz, data_1"}) {
		t.Fatal("valid extension list should be accepted")
	}
	var many strings.Builder
	for i := 0; i < 129; i++ {
		if i > 0 {
			many.WriteByte(',')
		}
		many.WriteString(fmt.Sprintf("e%d", i))
	}
	if validAutoRules(AutoRulesDTO{AutoAcceptExts: many.String()}) {
		t.Fatal("more than 128 distinct extensions should be rejected")
	}
	if validAutoRules(AutoRulesDTO{AutoRejectExts: strings.Repeat("x", 4097)}) {
		t.Fatal("oversized extension input should be rejected")
	}
}
