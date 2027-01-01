package python

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

type LSPInfo struct {
	Available bool   `json:"available"`
	Running   bool   `json:"running"`
	Server    string `json:"server"`
	Path      string `json:"path"`
}

type LSPCompletionItem struct {
	Label      string `json:"label"`
	Kind       int    `json:"kind"`
	Detail     string `json:"detail,omitempty"`
	InsertText string `json:"insertText,omitempty"`
}

type LSPDiagnostic struct {
	StartLine int    `json:"startLine"`
	StartChar int    `json:"startChar"`
	EndLine   int    `json:"endLine"`
	EndChar   int    `json:"endChar"`
	Severity  int    `json:"severity"`
	Message   string `json:"message"`
	Source    string `json:"source,omitempty"`
}

type LSPSignature struct {
	Label           string   `json:"label"`
	Documentation   string   `json:"documentation,omitempty"`
	Parameters      []string `json:"parameters,omitempty"`
	ActiveParameter int      `json:"activeParameter"`
}

type lspClient struct {
	server  string
	exe     string
	python  string
	folder  string
	root    string
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex
	nextID  atomic.Int64

	pendMu  sync.Mutex
	pending map[int64]chan json.RawMessage

	docMu  sync.Mutex
	docs   map[string]int
	diags  map[string][]LSPDiagnostic
	diagCh map[string]chan struct{}

	done chan struct{}
}

func resolvePythonPath(python string) string {
	if python == "" {
		python = os.Getenv("PYXPL_PYTHON")
	}
	if python == "" {
		venv := ".venv/bin/python"
		if runtime.GOOS == "windows" {
			venv = ".venv/Scripts/python.exe"
		}
		for _, candidate := range localPaths(venv) {
			if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
				return candidate
			}
		}
	}
	if python == "" {
		for _, candidate := range []string{"python", "python3"} {
			if path, err := exec.LookPath(candidate); err == nil {
				return path
			}
		}
	}
	return python
}

func managedTyPath() (string, error) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	binary := "ty"
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	return filepath.Join(cache, "PyXPL", "lsp", binary), nil
}

func findLSPBinary(python string) (name, exe string, args []string) {
	if path, err := managedTyPath(); err == nil {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return "ty", path, []string{"server"}
		}
	}
	py := resolvePythonPath(python)
	var searchDirs []string
	if py != "" {
		dir := filepath.Dir(filepath.Clean(py))
		searchDirs = append(searchDirs, dir)
		if runtime.GOOS == "windows" {
			searchDirs = append(searchDirs, filepath.Join(dir, "Scripts"))
		} else {
			searchDirs = append(searchDirs, filepath.Join(dir, "bin"))
		}
	}

	type spec struct {
		name string
		bins []string
		args []string
	}
	specs := []spec{
		{name: "ty", bins: []string{"ty.exe", "ty"}, args: []string{"server"}},
		{name: "basedpyright", bins: []string{"basedpyright-langserver.exe", "basedpyright-langserver.cmd", "basedpyright-langserver"}, args: []string{"--stdio"}},
		{name: "pyright", bins: []string{"pyright-langserver.exe", "pyright-langserver.cmd", "pyright-langserver"}, args: []string{"--stdio"}},
	}

	for _, s := range specs {
		for _, dir := range searchDirs {
			for _, bin := range s.bins {
				candidate := filepath.Join(dir, bin)
				if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
					return s.name, candidate, s.args
				}
			}
		}
		for _, bin := range s.bins {
			if path, err := exec.LookPath(bin); err == nil {
				return s.name, path, s.args
			}
		}
	}
	return "", "", nil
}

func pathToFileURI(p string) string {
	if location, ok := wsl.ParseUNC(p); ok {
		return (&url.URL{Scheme: "file", Path: location.Path}).String()
	}
	abs, err := filepath.Abs(p)
	if err == nil {
		p = abs
	}
	p = filepath.ToSlash(p)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	u := url.URL{Scheme: "file", Path: p}
	return u.String()
}

func docURI(folder, docID string) string {
	base := folder
	if base == "" {
		base = os.TempDir()
	}
	return pathToFileURI(filepath.Join(base, ".pyxpl_"+docID+".py"))
}

func lspWorkspaceRoot(folder, workspaceRoot string) string {
	if workspaceRoot == "" {
		return folder
	}
	location, inWSL := wsl.ParseUNC(folder)
	root, rootInWSL := wsl.ParseUNC(workspaceRoot)
	if inWSL != rootInWSL || (inWSL && !strings.EqualFold(location.Distro, root.Distro)) {
		return folder
	}
	return workspaceRoot
}

func startLSPClient(python, folder, root string) (*lspClient, error) {
	location, inWSL := wsl.ParseUNC(folder)
	var server, exe, py string
	var cmd *exec.Cmd
	if inWSL {
		var err error
		py, err = findWSLTy(location, python)
		if err != nil || py == "" {
			return nil, err
		}
		server, exe = "ty", py
		cmd, err = wsl.Command(context.Background(), location, py, "-I", "-m", "ty", "server")
		if err != nil {
			return nil, err
		}
	} else {
		var args []string
		server, exe, args = findLSPBinary(python)
		if exe == "" {
			return nil, nil
		}
		cmd = exec.Command(exe, args...)
		cmd.Dir = folder
		configurePython(cmd)
		py = resolvePythonPath(python)
	}
	if !inWSL && py != "" {
		applyCondaEnv(cmd, py)
		// If it's a virtualenv (pyvenv.cfg in parent dir), set VIRTUAL_ENV so ty resolves site-packages.
		envDir := filepath.Dir(filepath.Dir(filepath.Clean(py)))
		if _, err := os.Stat(filepath.Join(envDir, "pyvenv.cfg")); err == nil {
			env := cmd.Env
			if len(env) == 0 {
				env = os.Environ()
			}
			cmd.Env = append(env, "VIRTUAL_ENV="+envDir)
		}
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		stdin.Close()
		return nil, err
	}

	c := &lspClient{
		server:  server,
		exe:     exe,
		python:  python,
		folder:  folder,
		root:    root,
		cmd:     cmd,
		stdin:   stdin,
		pending: make(map[int64]chan json.RawMessage),
		docs:    make(map[string]int),
		diags:   make(map[string][]LSPDiagnostic),
		diagCh:  make(map[string]chan struct{}),
		done:    make(chan struct{}),
	}

	go c.readLoop(stdout)
	go func() {
		_ = cmd.Wait()
		close(c.done)
	}()

	var rootURI any = nil
	if root != "" {
		rootURI = pathToFileURI(root)
	}
	initParams := map[string]any{
		"processId": os.Getpid(),
		"rootUri":   rootURI,
		"capabilities": map[string]any{
			"textDocument": map[string]any{
				"synchronization": map[string]any{"didSave": false},
				"completion": map[string]any{
					"completionItem": map[string]any{"snippetSupport": false},
				},
				"hover": map[string]any{
					"contentFormat": []string{"markdown", "plaintext"},
				},
				"signatureHelp": map[string]any{
					"signatureInformation": map[string]any{
						"documentationFormat":    []string{"markdown", "plaintext"},
						"activeParameterSupport": true,
					},
				},
				"publishDiagnostics": map[string]any{},
			},
		},
	}
	if inWSL {
		initParams["processId"] = nil
	}
	if uri, ok := rootURI.(string); ok && uri != "" {
		initParams["workspaceFolders"] = []map[string]any{
			{"uri": uri, "name": filepath.Base(root)},
		}
	}
	if server == "ty" && py != "" {
		envCfg := map[string]any{
			"python": py,
		}
		// Conda-forge noarch packages on Windows can live in <env>/lib/python/site-packages,
		// which ty may not scan by default.
		if !inWSL {
			var extraPaths []string
			pyDir := filepath.Dir(filepath.Clean(py))
			for _, candidate := range []string{
				filepath.Join(pyDir, "lib", "python", "site-packages"),
				filepath.Join(filepath.Dir(pyDir), "lib", "python", "site-packages"),
			} {
				if info, err := os.Stat(candidate); err == nil && info.IsDir() {
					extraPaths = append(extraPaths, candidate)
				}
			}
			if len(extraPaths) > 0 {
				envCfg["extra-paths"] = extraPaths
			}
		}
		initParams["initializationOptions"] = map[string]any{
			"configuration": map[string]any{
				"environment": envCfg,
			},
		}
	}
	if _, err := c.request("initialize", initParams, 8*time.Second); err != nil {
		c.stop()
		return nil, err
	}
	_ = c.notify("initialized", map[string]any{})
	return c, nil
}

func (c *lspClient) writeMessage(payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	header := fmt.Sprintf("Content-Length: %d\r\n\r\n", len(body))
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if _, err := io.WriteString(c.stdin, header); err != nil {
		return err
	}
	_, err = c.stdin.Write(body)
	return err
}

func (c *lspClient) notify(method string, params any) error {
	return c.writeMessage(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (c *lspClient) request(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	id := c.nextID.Add(1)
	ch := make(chan json.RawMessage, 1)
	c.pendMu.Lock()
	c.pending[id] = ch
	c.pendMu.Unlock()

	if err := c.writeMessage(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	}); err != nil {
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
		return nil, err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case res, ok := <-ch:
		if !ok {
			return nil, errors.New("LSP closed")
		}
		return res, nil
	case <-c.done:
		return nil, errors.New("LSP exited")
	case <-timer.C:
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
		return nil, errors.New("LSP timeout")
	}
}

func (c *lspClient) readLoop(r io.Reader) {
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		contentLen := -1
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				c.closePending()
				return
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				break
			}
			if k, v, ok := strings.Cut(line, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Content-Length") {
				if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
					contentLen = n
				}
			}
		}
		if contentLen <= 0 {
			continue
		}
		body := make([]byte, contentLen)
		if _, err := io.ReadFull(br, body); err != nil {
			c.closePending()
			return
		}
		var msg struct {
			ID     *int64          `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
		}
		if json.Unmarshal(body, &msg) != nil {
			continue
		}
		if msg.ID != nil && msg.Method == "" {
			c.pendMu.Lock()
			ch := c.pending[*msg.ID]
			delete(c.pending, *msg.ID)
			c.pendMu.Unlock()
			if ch != nil {
				ch <- msg.Result
			}
			continue
		}
		if msg.ID != nil && msg.Method != "" {
			_ = c.writeMessage(map[string]any{
				"jsonrpc": "2.0",
				"id":      *msg.ID,
				"result":  nil,
			})
			continue
		}
		if msg.Method == "textDocument/publishDiagnostics" {
			var p struct {
				URI         string `json:"uri"`
				Diagnostics []struct {
					Range struct {
						Start struct {
							Line      int `json:"line"`
							Character int `json:"character"`
						} `json:"start"`
						End struct {
							Line      int `json:"line"`
							Character int `json:"character"`
						} `json:"end"`
					} `json:"range"`
					Severity int    `json:"severity"`
					Message  string `json:"message"`
					Source   string `json:"source"`
				} `json:"diagnostics"`
			}
			if json.Unmarshal(msg.Params, &p) == nil {
				out := make([]LSPDiagnostic, 0, len(p.Diagnostics))
				for _, d := range p.Diagnostics {
					out = append(out, LSPDiagnostic{
						StartLine: d.Range.Start.Line,
						StartChar: d.Range.Start.Character,
						EndLine:   d.Range.End.Line,
						EndChar:   d.Range.End.Character,
						Severity:  d.Severity,
						Message:   d.Message,
						Source:    d.Source,
					})
				}
				c.docMu.Lock()
				c.diags[p.URI] = out
				if ch := c.diagCh[p.URI]; ch != nil {
					close(ch)
					delete(c.diagCh, p.URI)
				}
				c.docMu.Unlock()
			}
		}
	}
}

func (c *lspClient) closePending() {
	c.pendMu.Lock()
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
	c.pendMu.Unlock()
}

func (c *lspClient) isAlive() bool {
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}

func (c *lspClient) stop() {
	_ = c.notify("shutdown", nil)
	_ = c.notify("exit", nil)
	c.writeMu.Lock()
	_ = c.stdin.Close()
	c.writeMu.Unlock()
	select {
	case <-c.done:
	case <-time.After(2 * time.Second):
		_ = c.cmd.Process.Kill()
		<-c.done
	}
}

func (w *Runtime) ensureLSP(python, folder, workspaceRoot string) (*lspClient, error) {
	root := lspWorkspaceRoot(folder, workspaceRoot)
	w.lspMu.Lock()
	defer w.lspMu.Unlock()
	if w.lsp != nil && w.lsp.isAlive() && w.lsp.python == python && w.lsp.folder == folder && w.lsp.root == root {
		return w.lsp, nil
	}
	if w.lsp != nil {
		w.lsp.stop()
		w.lsp = nil
	}
	client, err := startLSPClient(python, folder, root)
	if err != nil || client == nil {
		return nil, err
	}
	w.lsp = client
	return client, nil
}

func (w *Runtime) stopLSP() {
	w.lspMu.Lock()
	c := w.lsp
	w.lsp = nil
	w.lspMu.Unlock()
	if c != nil {
		c.stop()
	}
}

func (w *Runtime) LSPStatus(python, folder, workspaceRoot string) LSPInfo {
	root := lspWorkspaceRoot(folder, workspaceRoot)
	var name, exe string
	if location, ok := wsl.ParseUNC(folder); ok {
		name = "ty"
		exe, _ = findWSLTy(location, python)
	} else {
		name, exe, _ = findLSPBinary(python)
	}
	w.lspMu.Lock()
	running := w.lsp != nil && w.lsp.python == python && w.lsp.folder == folder && w.lsp.root == root && w.lsp.exe == exe && w.lsp.isAlive()
	w.lspMu.Unlock()
	return LSPInfo{
		Available: exe != "",
		Running:   running,
		Server:    name,
		Path:      exe,
	}
}

func (w *Runtime) InstallLSP(python, folder, workspaceRoot string) (LSPInfo, error) {
	if location, ok := wsl.ParseUNC(folder); ok {
		if err := installWSLTy(location, python); err != nil {
			return LSPInfo{}, err
		}
		w.stopLSP()
		return w.LSPStatus(python, folder, workspaceRoot), nil
	}
	py := resolvePythonPath(python)
	if py == "" {
		return LSPInfo{}, errors.New("Python was not found. Select a Python interpreter first.")
	}
	destination, err := managedTyPath()
	if err != nil {
		return LSPInfo{}, fmt.Errorf("locate the PyXPL cache: %w", err)
	}
	dir := filepath.Dir(destination)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return LSPInfo{}, fmt.Errorf("create the PyXPL language server directory: %w", err)
	}
	staging, err := os.MkdirTemp(dir, "ty-install-")
	if err != nil {
		return LSPInfo{}, fmt.Errorf("create the ty staging directory: %w", err)
	}
	defer os.RemoveAll(staging)

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, py, "-m", "pip", "--isolated", "install",
		"--ignore-installed", "--only-binary=:all:", "--prefix", staging, "ty")
	configurePython(cmd)
	applyCondaEnv(cmd, py)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(out.String())
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		if msg != "" {
			return w.LSPStatus(python, folder, workspaceRoot), fmt.Errorf("Failed to install ty: %s", msg)
		}
		return w.LSPStatus(python, folder, workspaceRoot), fmt.Errorf("Failed to install ty: %w", err)
	}
	scripts := "bin"
	if runtime.GOOS == "windows" {
		scripts = "Scripts"
	}
	binary := filepath.Join(staging, scripts, filepath.Base(destination))
	if info, err := os.Stat(binary); err != nil || !info.Mode().IsRegular() {
		return LSPInfo{}, errors.New("The ty wheel did not install a language server executable.")
	}

	w.lspMu.Lock()
	if w.lsp != nil {
		w.lsp.stop()
		w.lsp = nil
	}
	err = os.Rename(binary, destination)
	w.lspMu.Unlock()
	if err != nil {
		return LSPInfo{}, fmt.Errorf("save the PyXPL language server: %w", err)
	}
	return w.LSPStatus(python, folder, workspaceRoot), nil
}

func (w *Runtime) LSPSync(docID, python, folder, text, workspaceRoot string) ([]LSPDiagnostic, error) {
	c, err := w.ensureLSP(python, folder, workspaceRoot)
	if err != nil || c == nil {
		return nil, nil
	}
	uri := docURI(folder, docID)
	c.docMu.Lock()
	ver, opened := c.docs[uri]
	ver++
	c.docs[uri] = ver
	waitCh := make(chan struct{})
	c.diagCh[uri] = waitCh
	c.docMu.Unlock()

	if !opened {
		_ = c.notify("textDocument/didOpen", map[string]any{
			"textDocument": map[string]any{
				"uri":        uri,
				"languageId": "python",
				"version":    ver,
				"text":       text,
			},
		})
	} else {
		_ = c.notify("textDocument/didChange", map[string]any{
			"textDocument":   map[string]any{"uri": uri, "version": ver},
			"contentChanges": []map[string]any{{"text": text}},
		})
	}

	select {
	case <-waitCh:
	case <-time.After(180 * time.Millisecond):
	}
	c.docMu.Lock()
	diags := append([]LSPDiagnostic(nil), c.diags[uri]...)
	c.docMu.Unlock()
	return diags, nil
}

func (w *Runtime) LSPComplete(docID, python, folder string, line, character int, workspaceRoot string) ([]LSPCompletionItem, error) {
	c, err := w.ensureLSP(python, folder, workspaceRoot)
	if err != nil || c == nil {
		return nil, nil
	}
	uri := docURI(folder, docID)
	raw, err := c.request("textDocument/completion", map[string]any{
		"textDocument": map[string]any{"uri": uri},
		"position":     map[string]any{"line": line, "character": character},
	}, 2*time.Second)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var items []LSPCompletionItem
	if raw[0] == '[' {
		_ = json.Unmarshal(raw, &items)
	} else {
		var list struct {
			Items []LSPCompletionItem `json:"items"`
		}
		if json.Unmarshal(raw, &list) == nil {
			items = list.Items
		}
	}
	if len(items) > 1000 {
		items = items[:1000]
	}
	return items, nil
}

func (w *Runtime) LSPHover(docID, python, folder string, line, character int, workspaceRoot string) (string, error) {
	c, err := w.ensureLSP(python, folder, workspaceRoot)
	if err != nil || c == nil {
		return "", nil
	}
	uri := docURI(folder, docID)
	raw, err := c.request("textDocument/hover", map[string]any{
		"textDocument": map[string]any{"uri": uri},
		"position":     map[string]any{"line": line, "character": character},
	}, 2*time.Second)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return "", nil
	}
	var hover struct {
		Contents json.RawMessage `json:"contents"`
	}
	if json.Unmarshal(raw, &hover) != nil || len(hover.Contents) == 0 {
		return "", nil
	}
	var s string
	if json.Unmarshal(hover.Contents, &s) == nil {
		return strings.TrimSpace(s), nil
	}
	var markup struct {
		Value string `json:"value"`
	}
	if json.Unmarshal(hover.Contents, &markup) == nil && markup.Value != "" {
		return strings.TrimSpace(markup.Value), nil
	}
	var parts []json.RawMessage
	if json.Unmarshal(hover.Contents, &parts) == nil {
		var texts []string
		for _, p := range parts {
			var str string
			if json.Unmarshal(p, &str) == nil && str != "" {
				texts = append(texts, str)
				continue
			}
			var obj struct {
				Value string `json:"value"`
			}
			if json.Unmarshal(p, &obj) == nil && obj.Value != "" {
				texts = append(texts, obj.Value)
			}
		}
		return strings.TrimSpace(strings.Join(texts, "\n\n")), nil
	}
	return "", nil
}

func (w *Runtime) LSPSignatureHelp(docID, python, folder string, line, character int, workspaceRoot string) (*LSPSignature, error) {
	c, err := w.ensureLSP(python, folder, workspaceRoot)
	if err != nil || c == nil {
		return nil, nil
	}
	uri := docURI(folder, docID)
	raw, err := c.request("textDocument/signatureHelp", map[string]any{
		"textDocument": map[string]any{"uri": uri},
		"position":     map[string]any{"line": line, "character": character},
	}, 2*time.Second)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var resp struct {
		Signatures []struct {
			Label         string          `json:"label"`
			Documentation json.RawMessage `json:"documentation"`
			Parameters    []struct {
				Label json.RawMessage `json:"label"`
			} `json:"parameters"`
			ActiveParameter *int `json:"activeParameter"`
		} `json:"signatures"`
		ActiveSignature int `json:"activeSignature"`
		ActiveParameter int `json:"activeParameter"`
	}
	if json.Unmarshal(raw, &resp) != nil || len(resp.Signatures) == 0 {
		return nil, nil
	}
	idx := resp.ActiveSignature
	if idx < 0 || idx >= len(resp.Signatures) {
		idx = 0
	}
	sig := resp.Signatures[idx]
	activeParam := resp.ActiveParameter
	if sig.ActiveParameter != nil {
		activeParam = *sig.ActiveParameter
	}
	var doc string
	if len(sig.Documentation) > 0 {
		var s string
		if json.Unmarshal(sig.Documentation, &s) == nil {
			doc = strings.TrimSpace(s)
		} else {
			var m struct {
				Value string `json:"value"`
			}
			if json.Unmarshal(sig.Documentation, &m) == nil {
				doc = strings.TrimSpace(m.Value)
			}
		}
	}
	params := make([]string, 0, len(sig.Parameters))
	for _, p := range sig.Parameters {
		var s string
		if json.Unmarshal(p.Label, &s) == nil && s != "" {
			params = append(params, s)
			continue
		}
		var offsets [2]int
		if json.Unmarshal(p.Label, &offsets) == nil && offsets[0] >= 0 && offsets[1] <= len(sig.Label) && offsets[0] < offsets[1] {
			params = append(params, sig.Label[offsets[0]:offsets[1]])
		}
	}
	return &LSPSignature{
		Label:           sig.Label,
		Documentation:   doc,
		Parameters:      params,
		ActiveParameter: activeParam,
	}, nil
}

func (w *Runtime) LSPCloseDoc(docID, folder string) {
	w.lspMu.Lock()
	c := w.lsp
	w.lspMu.Unlock()
	if c == nil || !c.isAlive() {
		return
	}
	uri := docURI(folder, docID)
	c.docMu.Lock()
	_, opened := c.docs[uri]
	delete(c.docs, uri)
	delete(c.diags, uri)
	c.docMu.Unlock()
	if opened {
		_ = c.notify("textDocument/didClose", map[string]any{
			"textDocument": map[string]any{"uri": uri},
		})
	}
}
