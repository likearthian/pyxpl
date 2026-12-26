package aiedit

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const isolatedThreadReply = `{"id":1,"result":{"isolatedDynamicTools":true,"modelProvider":"openai","thread":{"id":"thread","ephemeral":true,"environments":[]}}}`
const startedTurnReply = `{"id":2,"result":{"turn":{"id":"turn"}}}`

func TestCodexRefusesUnconfirmedIsolation(t *testing.T) {
	for _, reply := range []string{
		`{"id":1,"result":{"modelProvider":"openai","thread":{"id":"thread","ephemeral":true}}}`,
		`{"id":1,"result":{"isolatedDynamicTools":true,"modelProvider":"openai","thread":{"id":"thread","ephemeral":true,"environments":[{}]}}}`,
		`{"id":1,"result":{"isolatedDynamicTools":true,"modelProvider":"custom","thread":{"id":"thread","ephemeral":true}}}`,
	} {
		var sent bytes.Buffer
		rpc := newCodexRPC(&sent, strings.NewReader(reply), "empty")
		if _, err := rpc.isolatedThread("", false); err == nil {
			t.Fatal("expected the unconfirmed thread to be rejected")
		}
		if strings.Contains(sent.String(), "private cell") || strings.Contains(sent.String(), "turn/start") {
			t.Fatal("cell data was sent before isolation was confirmed")
		}
	}
}

func TestCodexWorkspaceToolBoundary(t *testing.T) {
	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, "data.txt"), []byte("workspace-data"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(project)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	for _, test := range []struct {
		name       string
		root       *os.Root
		current    string
		method     string
		tool       string
		path       string
		wantError  bool
		wantResult string
	}{
		{"allowed file", root, project, "item/tool/call", "read_workspace_file", "data.txt", false, "workspace-data"},
		{"traversal", root, project, "item/tool/call", "read_workspace_file", "../data.txt", false, "workspace-relative path"},
		{"access disabled", nil, project, "item/tool/call", "read_workspace_file", "data.txt", true, ""},
		{"workspace switched", root, "another workspace", "item/tool/call", "read_workspace_file", "data.txt", true, ""},
		{"unknown tool", root, project, "item/tool/call", "execute", "data.txt", true, ""},
		{"approval request", root, project, "item/commandExecution/requestApproval", "read_workspace_file", "data.txt", true, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			toolRequest := `{"id":"server-tool","method":"` + test.method + `","params":{"threadId":"thread","turnId":"turn","tool":"` + test.tool + `","arguments":{"path":"` + test.path + `"}}}`
			output := strings.Join([]string{
				isolatedThreadReply, startedTurnReply, toolRequest,
				`{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"agentMessage","phase":"final_answer","text":"{\"source\":\"replacement\"}"}}}`,
				`{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}}`,
			}, "\n")
			var sent bytes.Buffer
			rpc := newCodexRPC(&sent, strings.NewReader(output), "empty")
			threadID, err := rpc.isolatedThread("", test.root != nil)
			if err != nil {
				t.Fatal(err)
			}
			source, err := rpc.editTurn(threadID, "high", "selected cell", test.root, project, func() string { return test.current })
			if test.current == project && !strings.Contains(sent.String(), `"effort":"high"`) {
				t.Fatal("selected effort was not sent to Codex")
			}
			if test.wantError {
				if err == nil || strings.Contains(sent.String(), `"id":"server-tool"`) || strings.Contains(sent.String(), "workspace-data") {
					t.Fatal("unauthorized tool action was allowed")
				}
			} else if err != nil || source != "replacement" || !strings.Contains(sent.String(), test.wantResult) {
				t.Fatalf("expected an edit and tool response, got source %q, error %v", source, err)
			}
			if !strings.Contains(sent.String(), `"environments":[]`) || strings.Contains(sent.String(), project) {
				t.Fatal("workspace path or environment was sent")
			}
			if test.root == nil && !strings.Contains(sent.String(), `"dynamicTools":[]`) {
				t.Fatal("tools were enabled even though workspace access was disabled")
			}
		})
	}
}

func TestCodexRequiresChatGPTLogin(t *testing.T) {
	var sent bytes.Buffer
	rpc := newCodexRPC(&sent, strings.NewReader(
		"{\"id\":1,\"result\":{}}\n"+`{"id":2,"result":{"account":{"type":"apiKey"}}}`,
	), "empty")
	if err := rpc.connect(); err == nil || !strings.Contains(err.Error(), "codex login") {
		t.Fatalf("expected a ChatGPT sign-in requirement, got %v", err)
	}
}

func TestCodexRejectsManagedHooks(t *testing.T) {
	var sent bytes.Buffer
	rpc := newCodexRPC(&sent, strings.NewReader(
		"{\"id\":1,\"result\":{}}\n"+
			"{\"id\":2,\"result\":{\"account\":{\"type\":\"chatgpt\"}}}\n"+
			`{"id":3,"result":{"data":[{"hooks":[{"isManaged":true,"trustStatus":"managed"}],"errors":[]}]}}`,
	), "empty")
	if err := rpc.connect(); err == nil || !strings.Contains(err.Error(), "administrator-managed hooks") {
		t.Fatalf("expected Codex with managed hooks to be rejected, got %v", err)
	}
	if strings.Contains(sent.String(), "thread/start") {
		t.Fatal("started a thread with managed hooks")
	}
}
