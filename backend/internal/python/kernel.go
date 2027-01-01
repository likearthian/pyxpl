package python

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

//go:embed kernel_bridge.py
var bridge string

type kernel struct {
	bundledRuntime bool
	cmd            *exec.Cmd
	input          io.WriteCloser
	out            chan kernelReply
	run            sync.Mutex
	write          sync.Mutex
	done           chan struct{}
}

type kernelReply struct {
	Error   string          `json:"error"`
	Result  json.RawMessage `json:"result"`
	Started bool            `json:"started"`
}

func localPaths(name string) []string {
	var paths []string
	if dir, err := os.Getwd(); err == nil {
		paths = append(paths, filepath.Join(dir, name))
	}
	if executable, err := os.Executable(); err == nil {
		dir := filepath.Dir(executable)
		for range 4 {
			paths = append(paths, filepath.Join(dir, name))
			dir = filepath.Dir(dir)
		}
	}
	return paths
}

func pythonCommand(ctx context.Context, python, mode, folder string, restoreBundledRuntime bool, args ...string) (*exec.Cmd, bool, error) {
	if location, inWSL := wsl.ParseUNC(folder); inWSL {
		python, err := wslPythonExecutable(python)
		if err != nil {
			return nil, false, err
		}
		// Keep subprocesses launched by notebook code on the selected interpreter's path.
		script := "import os, sys\nos.environ['PATH'] = os.path.dirname(sys.executable) + os.pathsep + os.environ.get('PATH', '')\n" + bridge
		cmd, err := wsl.Command(ctx, location, python, append([]string{"-u", "-c", script, mode}, args...)...)
		return cmd, false, err
	}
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
				python = candidate
				break
			}
		}
	}
	useLocalRuntime := python == ""
	if useLocalRuntime {
		for _, candidate := range []string{"python", "python3"} {
			if path, err := exec.LookPath(candidate); err == nil {
				python = path
				break
			}
		}
	}
	if python == "" {
		return nil, false, errors.New("Python was not found. Choose a Python interpreter from the kernel menu.")
	}
	cmd := exec.CommandContext(ctx, python, append([]string{"-u", "-c", bridge, mode}, args...)...)
	configurePython(cmd)
	applyCondaEnv(cmd, python)
	if useLocalRuntime || restoreBundledRuntime {
		for _, path := range localPaths(".runtime") {
			if _, err := os.Stat(filepath.Join(path, "ipykernel")); err == nil {
				pythonPath := path
				if existing := os.Getenv("PYTHONPATH"); existing != "" {
					pythonPath += string(os.PathListSeparator) + existing
				}
				cmd.Env = append(cmd.Environ(), "PYTHONPATH="+pythonPath)
				return cmd, true, nil
			}
		}
	}
	if restoreBundledRuntime {
		return nil, false, errors.New("PyXPL's bundled Python packages are unavailable. Choose a Python interpreter from the kernel menu.")
	}
	return cmd, false, nil
}

func (k *kernel) send(message any) error {
	k.write.Lock()
	defer k.write.Unlock()
	return json.NewEncoder(k.input).Encode(message)
}

func (k *kernel) receive() (json.RawMessage, error) {
	reply, ok := <-k.out
	if !ok {
		return nil, errors.New("The Python kernel disconnected. Restart the kernel to continue.")
	}
	if reply.Error != "" {
		return nil, errors.New(reply.Error)
	}
	return reply.Result, nil
}

func (k *kernel) stop() {
	k.write.Lock()
	_ = k.input.Close()
	k.write.Unlock()
	select {
	case <-k.done:
	case <-time.After(4 * time.Second):
		_ = k.cmd.Process.Kill()
		<-k.done
	}
}

func (w *Runtime) getKernel(id, python, folder string, restoreBundledRuntime bool) (*kernel, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if existing := w.kernels[id]; existing != nil {
		select {
		case <-existing.done:
			delete(w.kernels, id)
		default:
			return existing, nil
		}
	}
	cmd, bundledRuntime, err := pythonCommand(context.Background(), python, "kernel", folder, restoreBundledRuntime)
	if err != nil {
		return nil, err
	}
	if _, inWSL := wsl.ParseUNC(folder); !inWSL {
		cmd.Dir = folder
	}
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	output, writer, err := os.Pipe()
	if err != nil {
		input.Close()
		return nil, err
	}
	cmd.Stdout = writer
	if err := cmd.Start(); err != nil {
		input.Close()
		output.Close()
		writer.Close()
		return nil, err
	}
	writer.Close()
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64<<10), 16<<20)
	k := &kernel{cmd: cmd, input: input, out: make(chan kernelReply, 2), done: make(chan struct{}), bundledRuntime: bundledRuntime}
	w.kernels[id] = k
	go func() {
		defer close(k.out)
		defer output.Close()
		for scanner.Scan() {
			var reply kernelReply
			if err := json.Unmarshal(scanner.Bytes(), &reply); err != nil {
				reply.Error = "Invalid response from the Python kernel: " + err.Error()
			}
			k.out <- reply
		}
		if err := scanner.Err(); err != nil {
			k.out <- kernelReply{Error: err.Error()}
		}
	}()
	go func() {
		_ = cmd.Wait()
		close(k.done)
	}()
	return k, nil
}

func (w *Runtime) Execute(id, python, folder, source string, restoreBundledRuntime bool, workspaceRoot string) (json.RawMessage, error) {
	k, err := w.getKernel(id, python, folder, restoreBundledRuntime)
	if err != nil {
		return nil, err
	}
	k.run.Lock()
	defer k.run.Unlock()
	if location, inWSL := wsl.ParseUNC(folder); inWSL {
		root, ok := wsl.ParseUNC(workspaceRoot)
		workspaceRoot = ""
		if ok && strings.EqualFold(location.Distro, root.Distro) {
			workspaceRoot = root.Path
		}
	}
	if err := k.send(map[string]any{"op": "execute", "source": source, "bundledRuntime": k.bundledRuntime, "workspaceRoot": workspaceRoot}); err != nil {
		return nil, errors.New("The Python kernel disconnected. Restart the kernel to continue.")
	}
	startup := time.NewTimer(40 * time.Second)
	defer startup.Stop()
	select {
	case reply, ok := <-k.out:
		if !ok {
			return nil, errors.New("The Python kernel disconnected before execution started.")
		}
		if reply.Error != "" {
			return nil, errors.New(reply.Error)
		}
		if !reply.Started {
			return nil, errors.New("Unexpected response from the Python kernel.")
		}
		return k.receive()
	case <-startup.C:
		_ = k.cmd.Process.Kill()
		<-k.done
		return nil, errors.New("The Python kernel did not start within 40 seconds. Check the selected interpreter and its Jupyter installation.")
	}
}

func (w *Runtime) Complete(id, source string, cursor int) (json.RawMessage, error) {
	return w.complete(id, map[string]any{"op": "complete", "source": source, "cursor": cursor},
		json.RawMessage(`{"matches":[],"start":0,"end":0}`))
}

func (w *Runtime) CompleteColumns(id, name, prefix, kind string) (json.RawMessage, error) {
	return w.complete(id, map[string]any{"op": "complete_columns", "name": name, "prefix": prefix, "kind": kind}, json.RawMessage(`[]`))
}

func (w *Runtime) complete(id string, request map[string]any, empty json.RawMessage) (json.RawMessage, error) {
	w.mu.Lock()
	k := w.kernels[id]
	w.mu.Unlock()
	if k == nil || !k.run.TryLock() {
		return empty, nil
	}
	defer k.run.Unlock()
	if err := k.send(request); err != nil {
		return empty, nil
	}
	res, err := k.receive()
	if err != nil {
		return empty, nil
	}
	return res, nil
}

func (w *Runtime) Inspect(id, source string, cursor int) (json.RawMessage, error) {
	w.mu.Lock()
	k := w.kernels[id]
	w.mu.Unlock()
	if k == nil || !k.run.TryLock() {
		return json.RawMessage(`{"found":false,"text":""}`), nil
	}
	defer k.run.Unlock()
	if err := k.send(map[string]any{"op": "inspect", "source": source, "cursor": cursor}); err != nil {
		return json.RawMessage(`{"found":false,"text":""}`), nil
	}
	res, err := k.receive()
	if err != nil {
		return json.RawMessage(`{"found":false,"text":""}`), nil
	}
	return res, nil
}

func (w *Runtime) InspectVariable(id, name string, path []int, view bool) (json.RawMessage, error) {
	if len(path) > 40 {
		return nil, errors.New("Variable path is too deep")
	}
	w.mu.Lock()
	k := w.kernels[id]
	w.mu.Unlock()
	if k == nil {
		return nil, errors.New("Run a cell to start the kernel")
	}
	k.run.Lock()
	defer k.run.Unlock()
	request := map[string]any{"op": "variable"}
	if name != "" {
		request["name"] = name
		request["path"] = append([]int{}, path...)
		request["view"] = view
	}
	if err := k.send(request); err != nil {
		return nil, errors.New("The Python kernel disconnected")
	}
	return k.receive()
}

func (w *Runtime) Interrupt(id string) error {
	w.mu.Lock()
	k := w.kernels[id]
	w.mu.Unlock()
	if k == nil {
		return nil
	}
	return k.send(map[string]string{"op": "interrupt"})
}

func (w *Runtime) StopKernel(id string) {
	w.mu.Lock()
	k := w.kernels[id]
	delete(w.kernels, id)
	w.mu.Unlock()
	if k != nil {
		k.stop()
	}
}

func (w *Runtime) Environment(python string, restoreBundledRuntime bool, folder string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd, _, err := pythonCommand(ctx, python, "environment", folder, restoreBundledRuntime)
	if err != nil {
		return nil, err
	}
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("Unable to inspect the Python interpreter: %w", err)
	}
	if !json.Valid(output) {
		return nil, errors.New("Python returned invalid environment information")
	}
	return json.RawMessage(output), nil
}

func (w *Runtime) close() {
	w.stopLSP()
	w.mu.Lock()
	kernels := w.kernels
	w.kernels = make(map[string]*kernel)
	w.mu.Unlock()
	var shutdown sync.WaitGroup
	for _, k := range kernels {
		shutdown.Go(k.stop)
	}
	shutdown.Wait()
}
