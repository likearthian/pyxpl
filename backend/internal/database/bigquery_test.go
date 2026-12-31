package database

import (
	"encoding/json"
	"testing"

	bq "google.golang.org/api/bigquery/v2"
)

func TestBigQueryNestedPreview(t *testing.T) {
	field := &bq.TableFieldSchema{
		Name: "items", Type: "RECORD", Mode: "REPEATED",
		Fields: []*bq.TableFieldSchema{
			{Name: "id", Type: "INTEGER"},
			{Name: "labels", Type: "STRING", Mode: "REPEATED"},
		},
	}
	var cell bq.TableCell
	if err := json.Unmarshal([]byte(`{"v":[{"v":{"f":[{"v":"9007199254740993"},{"v":[{"v":"one"},{"v":"two"}]}]}},{"v":{"f":[{"v":null},{"v":[]}]}}]}`), &cell); err != nil {
		t.Fatal(err)
	}
	const want = `[{"id":"9007199254740993","labels":["one","two"]},{"id":null,"labels":[]}]`
	if got := bigQueryCell(cell.V, field); got != want {
		t.Errorf("preview = %s, want %s", got, want)
	}
	columns := bigQueryColumns([]*bq.TableFieldSchema{field}, "")
	if len(columns) != 3 || !columns[0].Repeated || columns[1].Parent != "items" || columns[1].Name != "items.id" || columns[2].Type != "ARRAY<STRING>" {
		t.Errorf("unexpected columns: %+v", columns)
	}
}
