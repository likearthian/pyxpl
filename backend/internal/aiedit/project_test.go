package aiedit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkspaceToolAccess(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"schema.csv": "id,name",
		".env":       "hidden-data",
		"token.pem":  "private-data",
		"binary":     "\x00",
		"large.txt":  strings.Repeat("a", maxFileBytes+1),
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	list := projectTool(root, "list_workspace", `{"path":"."}`)
	if !strings.Contains(list, "schema.csv") || strings.Contains(list, ".env") || strings.Contains(list, "token.pem") {
		t.Fatalf("unexpected workspace listing: %s", list)
	}
	if got := projectTool(root, "read_workspace_file", `{"path":"schema.csv"}`); got != "id,name" {
		t.Fatalf("unexpected file contents: %s", got)
	}
	for _, args := range []string{
		`{"path":"../schema.csv"}`,
		`{"path":"C:/schema.csv"}`,
		`{"path":".env"}`,
		`{"path":"token.pem"}`,
		`{"path":"binary"}`,
		`{"path":"large.txt"}`,
	} {
		if got := projectTool(root, "read_workspace_file", args); !strings.HasPrefix(got, "Error:") {
			t.Errorf("expected rejected path for %s", args)
		}
	}
}
