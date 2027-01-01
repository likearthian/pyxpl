package aiedit

import "testing"

func TestParseAITabResponse(t *testing.T) {
	got, err := parseAITabResponse("OpenAI", `{"reply":"Here is a summary.","openui":"root = Stack([])"}`)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Reply != "Here is a summary." || got.OpenUI != "root = Stack([])" {
		t.Fatalf("unexpected result: %+v", got)
	}

	got, err = parseAITabResponse("OpenAI", `{"reply":"No dashboard change needed.","openui":""}`)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.OpenUI != "" {
		t.Fatalf("expected empty openui, got %q", got.OpenUI)
	}

	if _, err := parseAITabResponse("OpenAI", `not-json`); err == nil {
		t.Fatalf("expected error for invalid JSON")
	}
}

func TestParseAITabCellEdits(t *testing.T) {
	got, err := parseAITabResponse("OpenAI", `{"reply":"Review these edits.","openui":"","cell_edits":[{"cell":1,"cell_type":"code","source":""},{"cell":0,"cell_type":"markdown","source":"# Results"}]}`)
	if err != nil || len(got.CellEdits) != 2 || got.CellEdits[0] != (AICellEdit{Cell: 1, CellType: "code"}) ||
		got.CellEdits[1] != (AICellEdit{CellType: "markdown", Source: "# Results"}) {
		t.Fatalf("unexpected proposal: %+v, %v", got, err)
	}
	for _, edits := range []string{
		`[{"cell_type":"code","source":"x"}]`,
		`[{"cell":1,"cell_type":"code"}]`,
		`[{"cell":1,"cell_type":"code","source":"x"},{"cell":1,"cell_type":"code","source":"y"}]`,
	} {
		if _, err := parseAITabResponse("OpenAI", `{"reply":"Review","cell_edits":`+edits+`}`); err == nil {
			t.Errorf("accepted invalid edits %s", edits)
		}
	}
}
