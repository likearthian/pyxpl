package aiedit

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type responseTransport func(*http.Request) (*http.Response, error)

func (transport responseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return transport(req)
}

func TestSuggestWithWorkspaceLookup(t *testing.T) {
	t.Run("OpenAI", func(t *testing.T) {
		t.Setenv("PYXPL_AI_PROVIDER", "")
		t.Setenv("OPENAI_API_KEY", "openai-test-key")
		t.Setenv("PYXPL_AI_MODEL", "")
		testWorkspaceLookup(t, "https://api.openai.com/v1/responses", "openai-test-key", "gpt-5.4-mini", false)
	})
	t.Run("OpenCode Go", func(t *testing.T) {
		t.Setenv("PYXPL_AI_PROVIDER", "opencode-go")
		t.Setenv("OPENAI_API_KEY", "openai-test-key")
		t.Setenv("OPENCODE_API_KEY", "opencode-test-key")
		t.Setenv("PYXPL_AI_MODEL", "opencode-go/gpt-6-luna")
		testWorkspaceLookup(t, "https://opencode.ai/inference/go/openai/v1/responses", "opencode-test-key", "gpt-6-luna", true)
	})
}

func testWorkspaceLookup(t *testing.T, endpoint, key, model string, needsSession bool) {
	t.Helper()
	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, "schema.csv"), []byte("order_id,total"), 0600); err != nil {
		t.Fatal(err)
	}

	client := http.DefaultClient
	t.Cleanup(func() { http.DefaultClient = client })
	requests := 0
	var session string
	http.DefaultClient = &http.Client{Transport: responseTransport(func(req *http.Request) (*http.Response, error) {
		requests++
		defer req.Body.Close()
		var body struct {
			Model string           `json:"model"`
			Input []map[string]any `json:"input"`
			Store *bool            `json:"store"`
			Tools []map[string]any `json:"tools"`
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if req.URL.String() != endpoint || req.Header.Get("Authorization") != "Bearer "+key || body.Model != model ||
			body.Store == nil || *body.Store || len(body.Tools) != 2 {
			t.Fatalf("unexpected request on turn %d", requests)
		}
		header := req.Header.Get("X-OpenCode-Session")
		if needsSession {
			if header == "" || req.UserAgent() != "PyXPL" || (requests > 1 && header != session) {
				t.Fatalf("missing client identity or inconsistent session on turn %d", requests)
			}
			session = header
		} else if header != "" {
			t.Fatal("OpenAI request contains an OpenCode Go session header")
		}
		if requests == 1 {
			var prompt struct {
				Source          string          `json:"source"`
				NotebookContext json.RawMessage `json:"notebook_context"`
			}
			content, _ := body.Input[0]["content"].(string)
			if json.Unmarshal([]byte(content), &prompt) != nil || prompt.Source != "print(df)" ||
				!strings.Contains(string(prompt.NotebookContext), "import pandas as pd") {
				t.Fatal("expected the selected source and the open notebook context")
			}
			return mockResponse(`{"status":"completed","output":[{"type":"function_call","name":"read_workspace_file","call_id":"call_1","arguments":"{\"path\":\"schema.csv\"}"}]}`), nil
		}
		if requests != 2 || len(body.Input) != 3 {
			t.Fatalf("unexpected replay on turn %d", requests)
		}
		output := body.Input[2]
		if output["type"] != "function_call_output" || output["call_id"] != "call_1" || output["output"] != "order_id,total" {
			t.Fatalf("unexpected tool result: %v", output)
		}
		return mockResponse(`{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"{\"source\":\"print(df.total)\"}"}]}]}`), nil
	})}
	p, err := resolveProvider("", "", func() (string, error) { return "", nil })
	if err != nil {
		t.Fatal(err)
	}
	notebook := json.RawMessage(`{"target_cell":2,"cell_count":2,"omitted_cells":0,"cells":[{"index":1,"cell_type":"code","source":"import pandas as pd"}]}`)
	suggestion, err := suggest(p, "Print the total column", "code", "print(df)", project, notebook, func() string { return project })
	if err != nil || suggestion != "print(df.total)" || requests != 2 {
		t.Fatalf("Suggest returned %q and %v after %d requests", suggestion, err, requests)
	}
}

func TestOpenCodeGoConfiguration(t *testing.T) {
	t.Setenv("PYXPL_AI_PROVIDER", "opencode-go")
	t.Setenv("PYXPL_AI_MODEL", "")
	t.Setenv("OPENAI_API_KEY", "openai-test-key")
	t.Setenv("OPENCODE_API_KEY", "")
	missing := func() (string, error) { return "", nil }
	if _, err := resolveProvider("", "", missing); err == nil || !strings.Contains(err.Error(), "OPENCODE_API_KEY") {
		t.Fatalf("expected a missing OpenCode Go credential error, got %v", err)
	}
	t.Setenv("OPENCODE_API_KEY", "opencode-test-key")
	first, err := resolveProvider("", "", missing)
	if err != nil || first.model != "gpt-5.6-luna" || first.session == "" {
		t.Fatal("unexpected OpenCode Go defaults")
	}
	second, err := resolveProvider("", "", missing)
	if err != nil || second.session == first.session {
		t.Fatal("each edit must have a distinct session")
	}
}

func TestSettingsOverrideEnvironment(t *testing.T) {
	t.Setenv("PYXPL_AI_PROVIDER", "openai")
	t.Setenv("PYXPL_AI_MODEL", "openai-model")
	t.Setenv("OPENCODE_API_KEY", "environment-key")
	saved := func() (string, error) { return "saved-key", nil }
	p, err := resolveProvider("opencode-go", "", saved)
	if err != nil || p.model != "gpt-5.6-luna" || p.key != "saved-key" {
		t.Fatal("expected provider defaults and the saved key")
	}
	p, err = resolveProvider("opencode-go", "opencode-go/gpt-6-luna", func() (string, error) { return "", nil })
	if err != nil || p.model != "gpt-6-luna" || p.key != "environment-key" {
		t.Fatal("expected the selected model and environment fallback")
	}
}

func mockResponse(body string) *http.Response {
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}
}
