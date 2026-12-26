package aiedit

import (
	"net/http"
	"reflect"
	"testing"
)

func TestListModels(t *testing.T) {
	t.Setenv("PYXPL_AI_PROVIDER", "opencode-go")
	t.Setenv("PYXPL_AI_MODEL", "opencode-go/gpt-6-luna")
	t.Setenv("OPENAI_API_KEY", "openai-test-key")
	t.Setenv("OPENCODE_API_KEY", "opencode-test-key")
	client := http.DefaultClient
	t.Cleanup(func() { http.DefaultClient = client })
	http.DefaultClient = &http.Client{Transport: responseTransport(func(req *http.Request) (*http.Response, error) {
		switch req.URL.String() {
		case "https://api.openai.com/v1/models":
			if req.Method != http.MethodGet || req.Header.Get("Authorization") != "Bearer openai-test-key" {
				t.Fatal("OpenAI catalog request requires its own key")
			}
			return mockResponse(`{"data":[{"id":"gpt-5.4-mini"},{"id":"text-embedding-3-large"},{"id":"gpt-4o-audio-preview"},{"id":"gpt-6.3-astra"},{"id":"gpt-5.4-mini"}]}`), nil
		case "https://opencode.ai/inference/go/v1/models":
			if req.Method != http.MethodGet || req.Header.Get("Authorization") != "" {
				t.Fatal("OpenCode Go catalog must not receive an API key")
			}
			return mockResponse(`{"data":[
				{"id":"gpt-6-luna","name":"GPT 6 Luna","type":"chat","capabilities":{"structured_output":true,"tools":{"supported":true}}},
				{"id":"jev","type":"decision","capabilities":{"structured_output":true,"tools":{"supported":true}}},
				{"id":"plain","type":"chat","capabilities":{"structured_output":false,"tools":{"supported":true}}}
			]}`), nil
		default:
			t.Fatalf("unexpected model endpoint: %s", req.URL)
			return nil, nil
		}
	})}
	openai, err := ListModels("openai")
	if err != nil || openai.DefaultModel != "gpt-5.4-mini" || openai.Status != "" ||
		!reflect.DeepEqual(openai.Models, []ModelOption{{ID: "gpt-5.4-mini"}, {ID: "gpt-6.3-astra"}}) {
		t.Fatalf("unexpected OpenAI catalog: %+v, %v", openai, err)
	}
	goCatalog, err := ListModels("")
	if err != nil || goCatalog.DefaultModel != "gpt-6-luna" || goCatalog.Status != "" ||
		!reflect.DeepEqual(goCatalog.Models, []ModelOption{{ID: "gpt-6-luna", Name: "GPT 6 Luna"}}) {
		t.Fatalf("unexpected OpenCode Go catalog: %+v, %v", goCatalog, err)
	}

	t.Setenv("OPENAI_API_KEY", "")
	withoutKey, err := ListModels("openai")
	if err != nil || withoutKey.DefaultModel != "gpt-5.4-mini" || withoutKey.Status == "" || len(withoutKey.Models) != 0 {
		t.Fatalf("unexpected missing-key catalog: %+v, %v", withoutKey, err)
	}
}
