package desktop

import (
	"testing"

	"github.com/yankdrop/client/internal/transfer"
)

func TestInstallerTargetsFiltersAndDeduplicatesPeers(t *testing.T) {
	peers := []PeerDTO{
		{ID: " old:1 ", Compatible: true, AppVersion: "1.0.0"},
		{ID: "incompatible:2", Compatible: false, AppVersion: "1.2.0"},
		{Addr: "new:3", Compatible: true, AppVersion: "1.2.0"},
		{Addr: "unknown:4", Compatible: true},
		{Addr: "old:1", Compatible: false},
		{Addr: "  ", Compatible: false},
	}

	got := installerTargets(peers, "1.2.0")
	if len(got) != 2 {
		t.Fatalf("expected old and incompatible peers, got %+v", got)
	}
	if got[0].Addr != "old:1" || got[1].Addr != "incompatible:2" {
		t.Fatalf("unexpected targets: %+v", got)
	}
}

func TestIncomingFileDTOsMarksSingleTextEntry(t *testing.T) {
	got := incomingFileDTOs(transfer.Offer{
		HasText: true,
		Entries: []transfer.OfferFile{{Index: 0, Name: "clipboard.txt", Size: 12}},
	})
	if len(got) != 1 || !got[0].Text {
		t.Fatalf("single text entry should be marked: %+v", got)
	}
}

func TestIncomingFileDTOsDoesNotMarkMixedEntriesAsText(t *testing.T) {
	got := incomingFileDTOs(transfer.Offer{
		HasText: true,
		Entries: []transfer.OfferFile{
			{Index: 0, Name: "notes.txt", Size: 12},
			{Index: 1, Name: "photo.png", Size: 32},
		},
	})
	if len(got) != 2 || got[0].Text || got[1].Text {
		t.Fatalf("mixed entries must not be marked as text without per-entry metadata: %+v", got)
	}
}
