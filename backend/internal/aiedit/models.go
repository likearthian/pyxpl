package aiedit

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"
)

type ModelOption struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Efforts       []string `json:"efforts,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
}

type ModelCatalog struct {
	DefaultModel string        `json:"defaultModel"`
	Models       []ModelOption `json:"models"`
	Status       string        `json:"status"`
}

type catalogModel struct {
	ModelOption
	Type         string `json:"type"`
	Capabilities struct {
		StructuredOutput bool `json:"structured_output"`
		Reasoning        struct {
			Effort []string `json:"effort"`
		} `json:"reasoning"`
		Tools struct {
			Supported bool `json:"supported"`
		} `json:"tools"`
	} `json:"capabilities"`
}

func ListModels(selected string) (ModelCatalog, error) {
	p, err := providerSettings(selected, "")
	if err != nil {
		return ModelCatalog{}, err
	}
	catalog := ModelCatalog{DefaultModel: p.model, Models: []ModelOption{}}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if p.id == "codex" {
		if err := loadCodexModels(ctx, p.model, &catalog); err != nil {
			catalog.Status = err.Error()
		}
		return catalog, nil
	}

	endpoint := "https://opencode.ai/inference/go/v1/models"
	key := ""
	if p.id == "openai" {
		endpoint = "https://api.openai.com/v1/models"
		key = strings.TrimSpace(os.Getenv(p.keyEnv))
		if key == "" {
			catalog.Status = "Set OPENAI_API_KEY to load available OpenAI models."
			return catalog, nil
		}
	}
	catalog.Models, err = fetchModels(ctx, p, endpoint, key)
	if err != nil {
		catalog.Status = err.Error()
	} else if len(catalog.Models) == 0 {
		catalog.Status = "No compatible models were returned."
	}
	return catalog, nil
}

func fetchModels(ctx context.Context, p provider, endpoint, key string) ([]ModelOption, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "PyXPL")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("Could not load the %s model list. Try refreshing the list", p.name)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
			return nil, fmt.Errorf("%s denied model list access. Check your API credentials", p.name)
		}
		return nil, fmt.Errorf("%s returned HTTP %d while loading models", p.name, res.StatusCode)
	}
	var result struct {
		Data []catalogModel `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(&result); err != nil || result.Data == nil {
		return nil, fmt.Errorf("Could not read the %s model list", p.name)
	}
	models := make([]ModelOption, 0, len(result.Data))
	seen := make(map[string]bool)
	for _, item := range result.Data {
		if item.ID == "" || seen[item.ID] || !supportsCellEdit(p.id, item) {
			continue
		}
		seen[item.ID] = true
		item.ModelOption.Efforts = item.Capabilities.Reasoning.Effort
		models = append(models, item.ModelOption)
	}
	slices.SortFunc(models, func(a, b ModelOption) int { return strings.Compare(a.ID, b.ID) })
	return models, nil
}

func validEffort(effort string) bool {
	switch effort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	}
	return false
}

func supportsCellEdit(providerID string, item catalogModel) bool {
	if providerID == "opencode-go" {
		return item.Type == "chat" && item.Capabilities.StructuredOutput && item.Capabilities.Tools.Supported
	}
	// OpenAI's list returns IDs without capability metadata.
	for _, part := range strings.Split(item.ID, "-") {
		switch part {
		case "audio", "realtime", "transcribe", "tts", "search", "image", "instruct", "deepresearch", "preview":
			return false
		}
	}
	for _, family := range []string{"gpt-6", "gpt-5", "gpt-4.1", "gpt-4o", "o3", "o4"} {
		if (item.ID == family || strings.HasPrefix(item.ID, family+"-") || strings.HasPrefix(item.ID, family+".")) && item.ID != "gpt-4o-2024-05-13" {
			return true
		}
	}
	return item.ID == "o1" || item.ID == "o1-2024-12-17"
}
