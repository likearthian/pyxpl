package aiedit

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type codexMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

type codexRPC struct {
	input  *json.Encoder
	output *bufio.Scanner
	nextID int
	cwd    string
}

func codexPaths() ([]string, error) {
	if path := strings.TrimSpace(os.Getenv("PYXPL_CODEX_PATH")); path != "" {
		if !filepath.IsAbs(path) {
			return nil, errors.New("PYXPL_CODEX_PATH must point to an absolute Codex executable path")
		}
		return []string{path}, nil
	}
	paths := installedCodexPaths()
	seen := make(map[string]bool)
	for _, path := range paths {
		seen[path] = true
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if !filepath.IsAbs(dir) {
			continue
		}
		path, err := exec.LookPath(filepath.Join(dir, "codex"))
		if err == nil && !seen[path] {
			paths = append(paths, path)
			seen[path] = true
		}
	}
	if len(paths) == 0 {
		return nil, errors.New("Install Codex Desktop or make the Codex CLI available on PATH")
	}
	return paths, nil
}

func openCodex(ctx context.Context, path string) (*codexRPC, func(), error) {
	cwd, err := os.MkdirTemp("", "pyxpl-codex-")
	if err != nil {
		return nil, nil, fmt.Errorf("Could not create a temporary directory for Codex: %w", err)
	}
	processCtx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(processCtx, path, "app-server", "--listen", "stdio://", "-c", `model_provider="openai"`)
	cmd.Dir = cwd
	cmd.Env = codexEnvironment(cmd.Environ())
	configureCodexProcess(cmd)
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		_ = os.Remove(cwd)
		return nil, nil, err
	}
	output, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		_ = input.Close()
		if output != nil {
			_ = output.Close()
		}
		cancel()
		_ = os.Remove(cwd)
		return nil, nil, fmt.Errorf("Could not start the Codex app server: %w", err)
	}
	closeProcess := func() {
		_ = input.Close()
		cancel()
		_ = cmd.Wait()
		_ = os.Remove(cwd)
	}
	rpc := newCodexRPC(input, output, cwd)
	if err := rpc.connect(); err != nil {
		closeProcess()
		return nil, nil, err
	}
	return rpc, closeProcess, nil
}

func codexEnvironment(env []string) []string {
	filtered := make([]string, 0, len(env))
	for _, value := range env {
		name, _, _ := strings.Cut(value, "=")
		switch strings.ToUpper(name) {
		case "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENCODE_API_KEY", "PWD", "OLDPWD":
			continue
		}
		filtered = append(filtered, value)
	}
	return filtered
}

func newCodexRPC(input io.Writer, output io.Reader, cwd string) *codexRPC {
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64<<10), 2<<20)
	return &codexRPC{input: json.NewEncoder(input), output: scanner, cwd: cwd}
}

func (rpc *codexRPC) connect() error {
	if err := rpc.call("initialize", map[string]any{
		"clientInfo":   map[string]string{"name": "pyxpl", "title": "PyXPL", "version": "1"},
		"capabilities": map[string]bool{"experimentalApi": true},
	}, nil); err != nil {
		return err
	}
	if err := rpc.input.Encode(map[string]string{"method": "initialized"}); err != nil {
		return err
	}
	var account struct {
		Account struct {
			Type string `json:"type"`
		} `json:"account"`
	}
	if err := rpc.call("account/read", map[string]bool{"refreshToken": false}, &account); err != nil {
		return err
	}
	if account.Account.Type != "chatgpt" {
		return errors.New("Sign in to Codex with ChatGPT using codex login, then refresh models")
	}
	return rpc.checkManagedHooks(map[string][]string{"cwds": {rpc.cwd}})
}

func (rpc *codexRPC) checkManagedHooks(params any) error {
	// Isolated Codex threads retain administrator-managed hooks, so check both
	// before creating the thread and on the thread before sending notebook data.
	var result struct {
		Data []struct {
			Hooks []struct {
				Managed bool   `json:"isManaged"`
				Trust   string `json:"trustStatus"`
			} `json:"hooks"`
			Errors []json.RawMessage `json:"errors"`
		} `json:"data"`
	}
	if err := rpc.call("hooks/list", params, &result); err != nil || len(result.Data) == 0 {
		return errors.New("Codex could not verify its hook configuration. Update the Codex CLI to a release with isolated dynamic tools")
	}
	for _, item := range result.Data {
		if len(item.Errors) > 0 {
			return errors.New("Codex could not verify its hook configuration")
		}
		for _, hook := range item.Hooks {
			if hook.Managed || hook.Trust == "managed" {
				return errors.New("PyXPL cannot use this Codex installation while administrator-managed hooks are configured")
			}
		}
	}
	return nil
}

func (rpc *codexRPC) receive() (codexMessage, error) {
	var message codexMessage
	if !rpc.output.Scan() {
		return message, errors.New("The Codex app server stopped responding before completing the request")
	}
	if err := json.Unmarshal(rpc.output.Bytes(), &message); err != nil {
		return message, errors.New("The Codex app server sent an invalid message")
	}
	return message, nil
}

func (rpc *codexRPC) call(method string, params, result any) error {
	rpc.nextID++
	id := rpc.nextID
	if err := rpc.input.Encode(map[string]any{"id": id, "method": method, "params": params}); err != nil {
		return err
	}
	for {
		message, err := rpc.receive()
		if err != nil {
			return err
		}
		if message.Method != "" {
			if len(message.ID) > 0 {
				return errors.New("Codex requested an action outside PyXPL's read-only tools")
			}
			continue
		}
		if string(message.ID) != strconv.Itoa(id) {
			return errors.New("Codex returned a message for an unexpected request")
		}
		if len(message.Error) > 0 {
			return fmt.Errorf("Codex could not complete %s", method)
		}
		if len(message.Result) == 0 || (result != nil && json.Unmarshal(message.Result, result) != nil) {
			return fmt.Errorf("Codex returned an invalid %s result", method)
		}
		return nil
	}
}
