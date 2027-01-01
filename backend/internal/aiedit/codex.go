package aiedit

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
)

const maxCodexLookups = 8

func openIsolatedCodex(ctx context.Context, model string, withWorkspace bool, baseInst ...string) (*codexRPC, string, func(), error) {
	paths, err := codexPaths()
	if err != nil {
		return nil, "", nil, err
	}
	systemInst := instructions
	devInst := "Return the proposed cell source using the supplied output schema."
	if len(baseInst) > 0 && baseInst[0] != "" {
		systemInst = baseInst[0]
	}
	if len(baseInst) > 1 && baseInst[1] != "" {
		devInst = baseInst[1]
	}
	var firstError error
	for _, path := range paths {
		rpc, closeProcess, err := openCodex(ctx, path)
		if err == nil {
			var threadID string
			threadID, err = rpc.isolatedThread(model, withWorkspace, systemInst, devInst)
			if err == nil {
				err = rpc.checkManagedHooks(map[string]string{"threadId": threadID})
				if err == nil {
					return rpc, threadID, closeProcess, nil
				}
			}
			closeProcess()
		}
		if firstError == nil {
			firstError = err
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, "", nil, firstError
}

func loadCodexModels(ctx context.Context, model string, catalog *ModelCatalog) error {
	// Probe the isolation capability before advertising models.
	rpc, _, closeProcess, err := openIsolatedCodex(ctx, "", false)
	if err != nil {
		return err
	}
	defer closeProcess()
	seen := make(map[string]bool)
	params := map[string]any{"limit": 100, "includeHidden": false}
	for range 10 {
		var page struct {
			NextCursor string `json:"nextCursor"`
			Data       []struct {
				Model         string `json:"model"`
				DisplayName   string `json:"displayName"`
				Hidden        bool   `json:"hidden"`
				IsDefault     bool   `json:"isDefault"`
				DefaultEffort string `json:"defaultReasoningEffort"`
				Efforts       []struct {
					Effort string `json:"reasoningEffort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
		}
		if err := rpc.call("model/list", params, &page); err != nil {
			return err
		}
		for _, item := range page.Data {
			if item.Hidden || item.Model == "" || seen[item.Model] {
				continue
			}
			seen[item.Model] = true
			option := ModelOption{ID: item.Model, Name: item.DisplayName, DefaultEffort: item.DefaultEffort}
			for _, level := range item.Efforts {
				if level.Effort != "" && validEffort(level.Effort) {
					option.Efforts = append(option.Efforts, level.Effort)
				}
			}
			catalog.Models = append(catalog.Models, option)
			if item.IsDefault && model == "" {
				catalog.DefaultModel = item.Model
			}
		}
		if page.NextCursor == "" {
			if len(catalog.Models) == 0 {
				return errors.New("Codex did not list any available models")
			}
			return nil
		}
		params["cursor"] = page.NextCursor
	}
	return errors.New("Codex returned too many pages of models")
}

func suggestWithCodex(ctx context.Context, model, effort, user string, root *os.Root, project string, currentProject func() string) (string, error) {
	rpc, threadID, closeProcess, err := openIsolatedCodex(ctx, model, root != nil)
	if err != nil {
		return "", err
	}
	defer closeProcess()
	return rpc.editTurn(threadID, effort, user, root, project, currentProject)
}

func (rpc *codexRPC) isolatedThread(model string, withWorkspace bool, inst ...string) (string, error) {
	baseInst := instructions
	devInst := "Return the proposed cell source using the supplied output schema."
	if len(inst) > 0 && inst[0] != "" {
		baseInst = inst[0]
	}
	if len(inst) > 1 && inst[1] != "" {
		devInst = inst[1]
	}
	params := map[string]any{
		"cwd": rpc.cwd, "modelProvider": "openai",
		"ephemeral": true, "isolatedDynamicTools": true, "environments": []any{},
		"approvalPolicy": "never", "sandbox": "read-only",
		"baseInstructions": baseInst, "developerInstructions": devInst,
		"dynamicTools": []any{},
	}
	if model != "" {
		params["model"] = model
	}
	if withWorkspace {
		tools := make([]map[string]any, 0, 2)
		for _, tool := range projectTools() {
			tools = append(tools, map[string]any{
				"type": "function", "name": tool["name"], "description": tool["description"], "inputSchema": tool["parameters"],
			})
		}
		params["dynamicTools"] = tools
	}
	var result struct {
		IsolatedDynamicTools bool   `json:"isolatedDynamicTools"`
		ModelProvider        string `json:"modelProvider"`
		Thread               struct {
			ID           string            `json:"id"`
			Ephemeral    bool              `json:"ephemeral"`
			Environments []json.RawMessage `json:"environments"`
		} `json:"thread"`
	}
	err := rpc.call("thread/start", params, &result)
	if err != nil || !result.IsolatedDynamicTools || !result.Thread.Ephemeral || len(result.Thread.Environments) != 0 {
		return "", errors.New("Codex did not confirm an isolated session. Update the Codex CLI to a release with isolated dynamic tools")
	}
	if result.Thread.ID == "" || result.ModelProvider != "openai" {
		return "", errors.New("Codex did not start the requested OpenAI session")
	}
	return result.Thread.ID, nil
}

func (rpc *codexRPC) editTurn(threadID, effort, user string, root *os.Root, project string, currentProject func() string) (string, error) {
	if root != nil && project != currentProject() {
		return "", errors.New("The workspace changed. Reopen AI Edit and try again")
	}
	var started struct {
		Turn struct{ ID string } `json:"turn"`
	}
	params := map[string]any{
		"threadId": threadID, "input": []map[string]string{{"type": "text", "text": user}},
		"outputSchema": cellEditSchema(), "environments": []any{},
	}
	if effort != "" {
		params["effort"] = effort
	}
	if err := rpc.call("turn/start", params, &started); err != nil {
		return "", err
	}
	if started.Turn.ID == "" {
		return "", errors.New("Codex did not return an edit turn")
	}

	var finalText string
	lookups := 0
	for {
		message, err := rpc.receive()
		if err != nil {
			return "", err
		}
		if len(message.ID) > 0 {
			if message.Method != "item/tool/call" {
				return "", errors.New("Codex requested an action outside PyXPL's read-only tools")
			}
			lookups++
			if err := rpc.workspaceLookup(message, threadID, started.Turn.ID, root, project, currentProject, lookups); err != nil {
				return "", err
			}
			continue
		}
		switch message.Method {
		case "item/completed":
			var event struct {
				ThreadID string `json:"threadId"`
				TurnID   string `json:"turnId"`
				Item     struct {
					Type  string `json:"type"`
					Phase string `json:"phase"`
					Text  string `json:"text"`
				} `json:"item"`
			}
			if json.Unmarshal(message.Params, &event) == nil && event.ThreadID == threadID && event.TurnID == started.Turn.ID &&
				event.Item.Type == "agentMessage" && event.Item.Phase != "commentary" {
				finalText = event.Item.Text
			}
		case "turn/completed":
			var event struct {
				ThreadID string                      `json:"threadId"`
				Turn     struct{ ID, Status string } `json:"turn"`
			}
			if json.Unmarshal(message.Params, &event) != nil || event.ThreadID != threadID || event.Turn.ID != started.Turn.ID {
				return "", errors.New("Codex returned an unexpected edit turn")
			}
			if event.Turn.Status != "completed" {
				return "", errors.New("Codex did not finish the edit. Check your ChatGPT sign-in and plan usage")
			}
			return parseCellEdit("Codex", finalText)
		}
	}
}

func (rpc *codexRPC) workspaceLookup(message codexMessage, threadID, turnID string, root *os.Root, project string, currentProject func() string, lookups int) error {
	var call struct {
		ThreadID  string          `json:"threadId"`
		TurnID    string          `json:"turnId"`
		Tool      string          `json:"tool"`
		Namespace string          `json:"namespace"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if json.Unmarshal(message.Params, &call) != nil || call.ThreadID != threadID || call.TurnID != turnID ||
		call.Namespace != "" || (call.Tool != "list_workspace" && call.Tool != "read_workspace_file") {
		return errors.New("Codex requested an action outside PyXPL's read-only tools")
	}
	if root == nil || project != currentProject() {
		return errors.New("Workspace file access is unavailable for this request")
	}
	if lookups > maxCodexLookups {
		return errors.New("AI edit exceeded the workspace lookup limit")
	}
	content := projectTool(root, call.Tool, string(call.Arguments))
	if project != currentProject() {
		return errors.New("The workspace changed. Reopen AI Edit and try again")
	}
	return rpc.input.Encode(map[string]any{
		"id": message.ID,
		"result": map[string]any{
			"success":      !strings.HasPrefix(content, "Error: "),
			"contentItems": []map[string]string{{"type": "inputText", "text": content}},
		},
	})
}
