package aiedit

import (
	"crypto/rand"
	"errors"
	"os"
	"strings"
)

type provider struct {
	name     string
	id       string
	endpoint string
	key      string
	keyEnv   string
	model    string
	session  string
	effort   string
}

func configuredProvider(selected, model string) (provider, error) {
	return resolveProvider(selected, model, readOpenCodeGoKey)
}

func resolveProvider(selected, model string, readKey func() (string, error)) (provider, error) {
	p, err := providerSettings(selected, model)
	if err != nil {
		return p, err
	}
	if p.id == "codex" {
		return p, nil
	}
	p.key = strings.TrimSpace(os.Getenv(p.keyEnv))
	if p.id == "opencode-go" {
		p.session = "ses_" + rand.Text()
		key, err := readKey()
		if err != nil && p.key == "" {
			return p, err
		}
		if key != "" {
			p.key = key
		}
	}
	if p.key == "" {
		if p.id == "opencode-go" && credentialStorageAvailable {
			return p, errors.New("Save your OpenCode Go API key in Settings → AI or set OPENCODE_API_KEY")
		}
		return p, errors.New("Set " + p.keyEnv + " in the environment and restart PyXPL to use AI edits")
	}
	return p, nil
}

func providerSettings(selected, model string) (provider, error) {
	if selected == "" {
		selected = strings.ToLower(strings.TrimSpace(os.Getenv("PYXPL_AI_PROVIDER")))
		if model == "" {
			model = os.Getenv("PYXPL_AI_MODEL")
		}
	}
	var p provider
	switch selected {
	case "", "openai":
		p = provider{
			id: "openai", name: "OpenAI", endpoint: "https://api.openai.com/v1/responses",
			keyEnv: "OPENAI_API_KEY", model: "gpt-5.4-mini",
		}
	case "opencode-go":
		p = provider{
			id: "opencode-go", name: "OpenCode Go", endpoint: "https://opencode.ai/inference/go/openai/v1/responses",
			keyEnv: "OPENCODE_API_KEY", model: "gpt-5.6-luna",
		}
	case "codex":
		p = provider{id: "codex", name: "Codex (local)"}
	default:
		return p, errors.New("Set PYXPL_AI_PROVIDER to openai, opencode-go or codex and restart PyXPL")
	}
	if model = strings.TrimSpace(model); model != "" {
		if p.id == "opencode-go" {
			model = strings.TrimPrefix(model, "opencode-go/")
			if model == "" {
				return p, errors.New("Choose a model ID available on OpenCode Go")
			}
		}
		p.model = model
	}
	return p, nil
}
