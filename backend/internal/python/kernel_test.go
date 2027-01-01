package python

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestJupyterSession(t *testing.T) {
	if os.Getenv("PYXPL_TEST_JUPYTER") != "1" {
		t.Skip("set PYXPL_TEST_JUPYTER=1 with ipykernel installed")
	}
	t.Chdir(filepath.Join("..", "..", ".."))
	runtime, stop := NewRuntime()
	defer stop()
	root := t.TempDir()
	folder := filepath.Join(root, "notebooks")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyxpl_workspace_fixture.py"), []byte("answer = 42\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("IPYTHONDIR", filepath.Join(folder, ".ipython"))
	t.Setenv("JUPYTER_RUNTIME_DIR", filepath.Join(folder, "runtime"))
	type runResult struct {
		Status         string
		Python         string
		BundledRuntime bool
		ExecutionCount int
		Outputs        json.RawMessage
		Variables      json.RawMessage
	}
	run := func(source, python string, bundledRuntime bool) runResult {
		t.Helper()
		data, err := runtime.Execute("notebook", python, folder, source, bundledRuntime, root)
		if err != nil {
			t.Fatal(err)
		}
		var result runResult
		if err := json.Unmarshal(data, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	first := run("import os\nfrom IPython.display import HTML, display\nfrom pyxpl_workspace_fixture import answer\nsettings = {'items': [(answer,)]}\nprint(os.getcwd())\ndisplay(HTML('<table><tr><td>42</td></tr></table>'))", "", false)
	if first.Status != "ok" || first.ExecutionCount != 1 || !filepath.IsAbs(first.Python) || !bytes.Contains(first.Outputs, []byte("text/html")) || !bytes.Contains(first.Outputs, []byte(filepath.Base(folder))) || !bytes.Contains(first.Variables, []byte("answer")) {
		t.Fatalf("unexpected first result: %s %s %s", first.Status, first.Outputs, first.Variables)
	}
	variables, err := runtime.InspectVariable("notebook", "", nil, false)
	if err != nil {
		t.Fatal(err)
	}
	var names []struct {
		Name    string
		Special bool
	}
	if err := json.Unmarshal(variables, &names); err != nil {
		t.Fatal(err)
	}
	hasHistory := false
	for _, variable := range names {
		hasHistory = hasHistory || variable.Name == "In" && variable.Special
	}
	if !hasHistory {
		t.Fatalf("refresh did not return special variables: %s, %v", variables, err)
	}
	children, err := runtime.InspectVariable("notebook", "settings", []int{0, 0}, false)
	if err != nil {
		t.Fatal(err)
	}
	var inspected struct {
		Children []struct {
			Value string
		}
	}
	if err := json.Unmarshal(children, &inspected); err != nil || len(inspected.Children) != 1 || inspected.Children[0].Value != "42" {
		t.Fatalf("unexpected nested variable: %s, %v", children, err)
	}
	second := run("answer * 2", "", false)
	if second.Status != "ok" || second.ExecutionCount != 2 || !bytes.Contains(second.Outputs, []byte("84")) {
		t.Fatalf("kernel did not retain state: %s", second.Outputs)
	}
	running := make(chan error, 1)
	go func() {
		data, err := runtime.Execute("notebook", "", folder, "while True:\n    pass", false, root)
		if err == nil && !bytes.Contains(data, []byte("KeyboardInterrupt")) {
			err = fmt.Errorf("expected KeyboardInterrupt, got %s", data)
		}
		running <- err
	}()
	time.Sleep(600 * time.Millisecond)
	if err := runtime.Interrupt("notebook"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-running:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("kernel did not interrupt")
	}
	runtime.StopKernel("notebook")
	t.Setenv("PYXPL_PYTHON", filepath.Join(folder, "missing-python"))
	reset := run("'answer' in globals()", first.Python, first.BundledRuntime)
	if reset.ExecutionCount != 1 || reset.Python != first.Python || reset.BundledRuntime != first.BundledRuntime || !bytes.Contains(reset.Outputs, []byte("False")) {
		t.Fatalf("kernel did not restart: %s", reset.Outputs)
	}
}
