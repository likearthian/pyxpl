package workspace

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestAISidecarRoundTripAndConflict(t *testing.T) {
	dir := t.TempDir()
	nb := filepath.Join(dir, "sales.ipynb")
	w := NewWorkspace(nil)

	opened, err := w.OpenAISidecar(nb)
	if err != nil {
		t.Fatalf("OpenAISidecar default failed: %v", err)
	}
	if opened.Exists {
		t.Fatalf("expected Exists=false for missing sidecar")
	}
	if filepath.Base(opened.Path) != "sales.ai.json" {
		t.Fatalf("unexpected sidecar path: %s", opened.Path)
	}

	before := "x = 1"
	payload := AISidecar{
		Title: "Sales",
		OtherChats: []AIChat{{
			Title: "Expenses",
			Messages: []AISidecarMessage{
				{Role: "user", Content: "Update the cost calculation"},
				{Role: "assistant", Content: "Review the proposal", CellProposal: &AICellProposal{
					Fingerprint: strings.Repeat("a", 64),
					Changes: []AICellChange{
						{Index: 0, Before: &before, After: "x = 2", Type: "code"},
						{Index: 1, After: "# Costs", Type: "markdown"},
					},
				}},
			},
			Dashboard: AISidecarDashboard{OpenUI: "root = Stack([costs])"},
		}},
		Version:  1,
		Notebook: "sales.ipynb",
		Messages: []AISidecarMessage{
			{ID: "m1", Role: "user", Content: "Show KPIs"},
			{ID: "m2", Role: "assistant", Content: "Here is your dashboard.", OpenUI: "root = Stack([])"},
		},
		Dashboard: AISidecarDashboard{
			Title:  "Sales KPIs",
			OpenUI: "root = Stack([])",
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}

	saved, err := w.SaveAISidecar(nb, opened.Revision, string(raw))
	if err != nil {
		t.Fatalf("SaveAISidecar failed: %v", err)
	}
	if !saved.Exists || saved.Revision == "" {
		t.Fatalf("expected saved sidecar with revision")
	}

	reopened, err := w.OpenAISidecar(saved.Path)
	if err != nil {
		t.Fatalf("OpenAISidecar by sidecar path failed: %v", err)
	}
	if !reopened.Exists || reopened.Revision != saved.Revision {
		t.Fatalf("expected matching revision on reopen")
	}
	if filepath.Base(reopened.NotebookPath) != "sales.ipynb" {
		t.Fatalf("expected linked notebook sales.ipynb, got %s", reopened.NotebookPath)
	}

	var restored AISidecar
	if err := json.Unmarshal(reopened.Sidecar, &restored); err != nil {
		t.Fatal(err)
	}
	if restored.Title != payload.Title || len(restored.OtherChats) != 1 ||
		restored.OtherChats[0].Dashboard.OpenUI != payload.OtherChats[0].Dashboard.OpenUI ||
		len(restored.OtherChats[0].Messages) != len(payload.OtherChats[0].Messages) {
		t.Fatalf("chat or dashboard lost on reopen: %+v", restored)
	}
	proposal := restored.OtherChats[0].Messages[1].CellProposal
	if proposal == nil || proposal.Fingerprint != strings.Repeat("a", 64) || len(proposal.Changes) != 2 ||
		proposal.Changes[0].Before == nil || *proposal.Changes[0].Before != before ||
		proposal.Changes[0].After != "x = 2" || proposal.Changes[1].Before != nil {
		t.Fatalf("pending proposal lost on reopen: %+v", proposal)
	}

	_, err = w.SaveAISidecar(nb, "stale-revision", string(raw))
	if err == nil || !strings.Contains(err.Error(), "changed on disk") {
		t.Fatalf("expected conflict error, got %v", err)
	}
}
