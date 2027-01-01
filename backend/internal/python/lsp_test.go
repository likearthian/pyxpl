package python

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLSPResolvesWorkspaceImports(t *testing.T) {
	interpreter := os.Getenv("PYXPL_TEST_LSP_PYTHON")
	if interpreter == "" {
		t.Skip("set PYXPL_TEST_LSP_PYTHON to a Python interpreter with ty installed")
	}
	root := t.TempDir()
	folder := filepath.Join(root, "notebooks")
	pkg := filepath.Join(root, "pyxpl_workspace_fixture")
	for _, dir := range []string{folder, pkg} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(pkg, "__init__.py"), []byte("answer = 42\n"), 0600); err != nil {
		t.Fatal(err)
	}

	runtime, stop := NewRuntime()
	defer stop()
	client, err := runtime.ensureLSP(interpreter, folder, root)
	if err != nil || client == nil {
		t.Fatalf("start language server: %v", err)
	}
	const docID = "workspace-import"
	const source = "from pyxpl_workspace_fixture import answer\nimport pyxpl_missing_fixture\nprint(answer, pyxpl_missing_fixture)\n"
	if _, err := runtime.LSPSync(docID, interpreter, folder, source, root); err != nil {
		t.Fatal(err)
	}
	uri := docURI(folder, docID)
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		client.docMu.Lock()
		diagnostics := client.diags[uri]
		client.docMu.Unlock()
		for _, diagnostic := range diagnostics {
			if strings.Contains(diagnostic.Message, "pyxpl_workspace_fixture") {
				t.Fatalf("workspace import was flagged: %s", diagnostic.Message)
			}
		}
		for _, diagnostic := range diagnostics {
			if strings.Contains(diagnostic.Message, "pyxpl_missing_fixture") {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("language server did not report the deliberately missing import")
}
