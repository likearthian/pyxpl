package python

import (
	"context"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/likearthian/pyxpl/backend/internal/workspace"
	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

func TestWSLLanguageServerFileURI(t *testing.T) {
	const folder = `\\wsl.localhost\Ubuntu\home\me\My Project`
	if got := pathToFileURI(folder); got != "file:///home/me/My%20Project" {
		t.Fatalf("WSL workspace URI = %q", got)
	}
	if got := docURI(folder, "notebook"); got != "file:///home/me/My%20Project/.pyxpl_notebook.py" {
		t.Fatalf("WSL notebook URI = %q", got)
	}
}

func TestWSLNotebook(t *testing.T) {
	distro, interpreter := os.Getenv("PYXPL_TEST_WSL_DISTRO"), os.Getenv("PYXPL_TEST_WSL_PYTHON")
	if distro == "" || interpreter == "" {
		t.Skip("set PYXPL_TEST_WSL_DISTRO and PYXPL_TEST_WSL_PYTHON to a Linux interpreter with ipykernel")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	tmp := wsl.Location{Distro: distro, Path: "/tmp"}
	cmd, err := wsl.Command(ctx, tmp, "mktemp", "-d", "/tmp/pyxpl-notebook.XXXXXXXX")
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.Output()
	dir := strings.TrimSpace(string(output))
	if err != nil || !strings.HasPrefix(dir, "/tmp/pyxpl-notebook.") {
		t.Fatalf("could not create a WSL test directory: %v", err)
	}
	winDir, err := wsl.Folder(distro, dir)
	if err != nil {
		t.Fatal(err)
	}
	notebook := filepath.Join(winDir, "Notebook.ipynb")
	subfolder := filepath.Join(winDir, "Analysis files")
	t.Cleanup(func() {
		_ = os.Remove(notebook)
		_ = os.Remove(subfolder)
		if cmd, err := wsl.Command(context.Background(), tmp, "rmdir", "--", dir); err == nil {
			if err := cmd.Run(); err != nil {
				t.Error(err)
			}
		}
	})

	store := workspace.NewWorkspace(nil)
	const original = `{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[{"id":"test","cell_type":"code","source":"1","metadata":{},"execution_count":null,"outputs":[]}]}`
	saved, err := store.Save(notebook, "", original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(subfolder, 0700); err != nil {
		t.Fatal(err)
	}
	if names, err := wsl.Folders(distro, dir); err != nil || !slices.Equal(names, []string{"Analysis files"}) {
		t.Fatalf("WSL directory listing = %q, %v", names, err)
	}
	if _, err := store.Save(notebook, "", original); err == nil {
		t.Fatal("first save should not overwrite an existing notebook")
	}
	updated := strings.Replace(original, `"source":"1"`, `"source":"2"`, 1)
	if _, err := store.Save(saved.Path, saved.Revision, updated); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save(saved.Path, saved.Revision, original); err == nil {
		t.Fatal("a stale revision should not overwrite a WSL notebook")
	}
	opened, err := store.Open(notebook)
	if err != nil || string(opened.Notebook) != updated {
		t.Fatalf("could not reopen updated WSL notebook: %v", err)
	}

	runtime, stop := NewRuntime()
	defer stop()
	envDir := path.Dir(path.Dir(interpreter))
	if name := path.Base(envDir); name == ".venv" || name == "venv" {
		project, _ := wsl.Folder(distro, path.Dir(envDir))
		interpreters, err := runtime.WSLInterpreters(opened.Folder, project)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, candidate := range interpreters {
			found = found || candidate.Path == path.Join(envDir, "bin", "python")
		}
		if !found {
			t.Fatalf("WSL discovery missed the project virtual environment: %+v", interpreters)
		}
	}
	env, err := runtime.Environment(interpreter, false, opened.Folder)
	if err != nil {
		t.Fatal(err)
	}
	var inspected struct {
		Python  string
		Jupyter bool
	}
	if err := json.Unmarshal(env, &inspected); err != nil || !inspected.Jupyter || inspected.Python != interpreter {
		t.Fatalf("unexpected WSL interpreter: %+v, %v", inspected, err)
	}
	result, err := runtime.Execute("wsl-test", inspected.Python, opened.Folder, "import os, sys\nprint(os.getcwd())\nprint(sys.executable)", false, opened.Folder)
	var execution struct {
		Status  string
		Outputs json.RawMessage
		Python  string
	}
	if err != nil || json.Unmarshal(result, &execution) != nil || execution.Status != "ok" || execution.Python != interpreter ||
		!strings.Contains(string(execution.Outputs), dir) || !strings.Contains(string(execution.Outputs), interpreter) {
		t.Fatalf("unexpected WSL execution result: %s, %v", result, err)
	}
}
