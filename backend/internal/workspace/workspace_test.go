package workspace

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestNotebookRoundTripAndExternalEdit(t *testing.T) {
	workbench := &Workspace{}
	path := filepath.Join(t.TempDir(), "analysis.ipynb")
	source := `{"nbformat":4,"nbformat_minor":4,"metadata":{"custom":{"keep":true}},"cells":[{"cell_type":"code","metadata":{},"execution_count":1,"source":["import csv\n","42"],"outputs":[{"output_type":"execute_result","execution_count":1,"data":{"text/plain":["42"]},"metadata":{}}]}]}`
	created, err := workbench.Save(path, "", source)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := workbench.Open(path)
	if err != nil || opened.Revision != created.Revision || !bytes.Equal(opened.Notebook, []byte(source)) {
		t.Fatalf("round-trip failed: %v, %s", err, opened.Notebook)
	}
	updated, err := workbench.Save(path, opened.Revision, source+"\n")
	if err != nil || updated.Revision == opened.Revision {
		t.Fatalf("save of an existing notebook failed: %v", err)
	}
	if err := os.WriteFile(path, []byte(source+"\n\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := workbench.Save(path, updated.Revision, source); err == nil {
		t.Fatal("overwrote an external edit")
	}
}

func TestCreateFolder(t *testing.T) {
	workbench := &Workspace{}
	root := t.TempDir()

	created, err := workbench.CreateFolder(root, "notebooks")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(created)
	if err != nil || !info.IsDir() {
		t.Fatalf("expected created folder %s: %v", created, err)
	}

	if _, err := workbench.CreateFolder(root, "notebooks"); err == nil {
		t.Fatal("expected error for duplicate folder")
	}

	for _, invalid := range []string{"", "   ", ".", "..", "a/b", `a\b`} {
		if _, err := workbench.CreateFolder(root, invalid); err == nil {
			t.Fatalf("expected error for invalid folder name %q", invalid)
		}
	}

	file := filepath.Join(root, "note.txt")
	if err := os.WriteFile(file, []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := workbench.CreateFolder(file, "child"); err == nil {
		t.Fatal("expected error when parent is a file")
	}
}

func TestPythonFileRoundTripAndExternalEdit(t *testing.T) {
	workbench := &Workspace{}
	root := t.TempDir()

	created, err := workbench.CreatePythonFile(root, "script")
	if err != nil {
		t.Fatal(err)
	}
	if created.Name != "script.py" {
		t.Fatalf("expected .py extension, got %q", created.Name)
	}
	if _, err := workbench.CreatePythonFile(root, "script.py"); err == nil {
		t.Fatal("expected error for duplicate file")
	}
	for _, invalid := range []string{"", "   ", ".", "..", "a/b.py", `a\b.py`} {
		if _, err := workbench.CreatePythonFile(root, invalid); err == nil {
			t.Fatalf("expected error for invalid file name %q", invalid)
		}
	}

	source := "print('hello')\n"
	updated, err := workbench.SaveTextFile(created.Path, created.Revision, source)
	if err != nil || updated.Revision == created.Revision {
		t.Fatalf("save failed: %v", err)
	}
	opened, err := workbench.OpenTextFile(created.Path)
	if err != nil || opened.Revision != updated.Revision || opened.Content != source {
		t.Fatalf("round-trip failed: %v, %q", err, opened.Content)
	}

	if err := os.WriteFile(created.Path, []byte("external\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := workbench.SaveTextFile(created.Path, updated.Revision, "stale\n"); err == nil {
		t.Fatal("overwrote an external edit")
	}

	if err := os.Remove(created.Path); err != nil {
		t.Fatal(err)
	}
	if _, err := workbench.SaveTextFile(created.Path, updated.Revision, "gone\n"); err == nil {
		t.Fatal("saved over a deleted file")
	}
}
