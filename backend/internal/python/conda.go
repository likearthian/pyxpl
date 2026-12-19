package python

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

type PythonInterpreter struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
	Path string `json:"path"`
	Env  string `json:"env,omitempty"`
}

func condaEnvDir(python string) (string, string, bool) {
	if python == "" {
		return "", "", false
	}
	dir := filepath.Dir(filepath.Clean(python))
	if runtime.GOOS != "windows" && strings.EqualFold(filepath.Base(dir), "bin") {
		dir = filepath.Dir(dir)
	}
	info, err := os.Stat(filepath.Join(dir, "conda-meta"))
	if err != nil || !info.IsDir() {
		return "", "", false
	}
	name := filepath.Base(dir)
	parent := filepath.Base(filepath.Dir(dir))
	if !strings.EqualFold(parent, "envs") {
		lower := strings.ToLower(name)
		if strings.Contains(lower, "conda") || strings.Contains(lower, "mamba") || strings.Contains(lower, "miniforge") {
			name = "base"
		}
	}
	return dir, name, true
}

func applyCondaEnv(cmd *exec.Cmd, python string) {
	envDir, envName, ok := condaEnvDir(python)
	if !ok {
		return
	}
	var prefixPaths []string
	if runtime.GOOS == "windows" {
		prefixPaths = []string{
			envDir,
			filepath.Join(envDir, "Library", "mingw-w64", "bin"),
			filepath.Join(envDir, "Library", "usr", "bin"),
			filepath.Join(envDir, "Library", "bin"),
			filepath.Join(envDir, "Scripts"),
			filepath.Join(envDir, "bin"),
		}
	} else {
		prefixPaths = []string{filepath.Join(envDir, "bin")}
	}
	var existing []string
	for _, p := range prefixPaths {
		if info, err := os.Stat(p); err == nil && info.IsDir() {
			existing = append(existing, p)
		}
	}
	env := cmd.Env
	if len(env) == 0 {
		env = os.Environ()
	}
	updated := make([]string, 0, len(env)+3)
	pathSet := false
	for _, entry := range env {
		key, val, found := strings.Cut(entry, "=")
		if !found {
			updated = append(updated, entry)
			continue
		}
		upper := strings.ToUpper(key)
		switch upper {
		case "PATH":
			if len(existing) > 0 {
				val = strings.Join(existing, string(os.PathListSeparator)) + string(os.PathListSeparator) + val
			}
			updated = append(updated, key+"="+val)
			pathSet = true
		case "CONDA_PREFIX", "CONDA_DEFAULT_ENV":
			continue
		default:
			updated = append(updated, entry)
		}
	}
	if !pathSet && len(existing) > 0 {
		updated = append(updated, "PATH="+strings.Join(existing, string(os.PathListSeparator)))
	}
	updated = append(updated, "CONDA_PREFIX="+envDir, "CONDA_DEFAULT_ENV="+envName)
	cmd.Env = updated
}

func condaPythonIn(envDir string) string {
	candidates := []string{filepath.Join(envDir, "bin", "python")}
	if runtime.GOOS == "windows" {
		candidates = []string{
			filepath.Join(envDir, "python.exe"),
			filepath.Join(envDir, "Scripts", "python.exe"),
		}
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() {
			return c
		}
	}
	return ""
}

func findCondaExecutable() string {
	if exe := os.Getenv("CONDA_EXE"); exe != "" {
		if info, err := os.Stat(exe); err == nil && info.Mode().IsRegular() {
			return exe
		}
	}
	if path, err := exec.LookPath("conda"); err == nil {
		return path
	}
	for _, root := range standardCondaRoots() {
		candidates := []string{filepath.Join(root, "condabin", "conda"), filepath.Join(root, "bin", "conda")}
		if runtime.GOOS == "windows" {
			candidates = []string{
				filepath.Join(root, "condabin", "conda.bat"),
				filepath.Join(root, "Scripts", "conda.exe"),
			}
		}
		for _, c := range candidates {
			if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() {
				return c
			}
		}
	}
	return ""
}

func standardCondaRoots() []string {
	var roots []string
	names := []string{"miniconda3", "anaconda3", "miniforge3", "mambaforge", "Miniconda3", "Anaconda3", "Miniforge3", "Mambaforge"}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, name := range names {
			roots = append(roots, filepath.Join(home, name))
		}
	}
	if runtime.GOOS == "windows" {
		for _, base := range []string{os.Getenv("LOCALAPPDATA"), os.Getenv("ProgramData"), `C:\`} {
			if base == "" {
				continue
			}
			for _, name := range names {
				roots = append(roots, filepath.Join(base, name))
			}
		}
	} else {
		for _, base := range []string{"/opt", "/usr/local"} {
			for _, name := range names {
				roots = append(roots, filepath.Join(base, name))
			}
		}
	}
	return roots
}

func discoverCondaEnvDirs() []string {
	seen := map[string]struct{}{}
	var dirs []string
	add := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		dir = filepath.Clean(dir)
		key := dir
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if _, ok := seen[key]; ok {
			return
		}
		if info, err := os.Stat(filepath.Join(dir, "conda-meta")); err != nil || !info.IsDir() {
			return
		}
		seen[key] = struct{}{}
		dirs = append(dirs, dir)
	}

	if prefix := os.Getenv("CONDA_PREFIX"); prefix != "" {
		add(prefix)
	}

	// 1. Ask conda CLI if available.
	if condaExe := findCondaExecutable(); condaExe != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		cmd := exec.CommandContext(ctx, condaExe, "env", "list", "--json")
		configurePython(cmd)
		if out, err := cmd.Output(); err == nil {
			var parsed struct {
				Envs []string `json:"envs"`
			}
			if json.Unmarshal(out, &parsed) == nil {
				for _, envDir := range parsed.Envs {
					add(envDir)
				}
			}
		}
		cancel()
	}

	// 2. Read ~/.conda/environments.txt.
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if data, err := os.ReadFile(filepath.Join(home, ".conda", "environments.txt")); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				add(line)
			}
		}
	}

	// 3. Scan standard conda roots and their envs/ directories.
	for _, root := range standardCondaRoots() {
		add(root)
		entries, err := os.ReadDir(filepath.Join(root, "envs"))
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				add(filepath.Join(root, "envs", entry.Name()))
			}
		}
	}

	return dirs
}

func (w *Runtime) warmInterpreters() {
	w.interpMu.Lock()
	if w.interpCached || w.interpLoading != nil {
		w.interpMu.Unlock()
		return
	}
	done := make(chan struct{})
	w.interpLoading = done
	w.interpMu.Unlock()
	go func() {
		list := discoverInterpreters()
		w.interpMu.Lock()
		w.interpreters = list
		w.interpCached = true
		w.interpLoading = nil
		close(done)
		w.interpMu.Unlock()
	}()
}

func (w *Runtime) Interpreters(refresh bool) ([]PythonInterpreter, error) {
	w.interpMu.Lock()
	if !refresh && w.interpCached {
		out := append([]PythonInterpreter(nil), w.interpreters...)
		w.interpMu.Unlock()
		return out, nil
	}
	if w.interpLoading != nil {
		done := w.interpLoading
		w.interpMu.Unlock()
		<-done
		w.interpMu.Lock()
		out := append([]PythonInterpreter(nil), w.interpreters...)
		w.interpMu.Unlock()
		return out, nil
	}
	done := make(chan struct{})
	w.interpLoading = done
	w.interpMu.Unlock()

	list := discoverInterpreters()

	w.interpMu.Lock()
	w.interpreters = list
	w.interpCached = true
	w.interpLoading = nil
	close(done)
	out := append([]PythonInterpreter(nil), w.interpreters...)
	w.interpMu.Unlock()
	return out, nil
}

func discoverInterpreters() []PythonInterpreter {
	seen := map[string]struct{}{}
	var list []PythonInterpreter
	add := func(item PythonInterpreter) {
		if item.Path == "" {
			return
		}
		clean := filepath.Clean(item.Path)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if _, ok := seen[key]; ok {
			return
		}
		if info, err := os.Stat(clean); err != nil || !info.Mode().IsRegular() {
			return
		}
		seen[key] = struct{}{}
		item.Path = clean
		list = append(list, item)
	}

	if envPy := os.Getenv("PYXPL_PYTHON"); envPy != "" {
		add(PythonInterpreter{Name: "PYXPL_PYTHON", Kind: "env", Path: envPy})
	}

	venv := ".venv/bin/python"
	if runtime.GOOS == "windows" {
		venv = ".venv/Scripts/python.exe"
	}
	for _, candidate := range localPaths(venv) {
		add(PythonInterpreter{Name: ".venv", Kind: "venv", Path: candidate})
	}

	var condaItems []PythonInterpreter
	for _, envDir := range discoverCondaEnvDirs() {
		py := condaPythonIn(envDir)
		if py == "" {
			continue
		}
		_, envName, _ := condaEnvDir(py)
		condaItems = append(condaItems, PythonInterpreter{
			Name: envName,
			Kind: "conda",
			Path: py,
			Env:  envName,
		})
	}
	sort.Slice(condaItems, func(i, j int) bool {
		if condaItems[i].Name == "base" && condaItems[j].Name != "base" {
			return true
		}
		if condaItems[j].Name == "base" && condaItems[i].Name != "base" {
			return false
		}
		return strings.ToLower(condaItems[i].Name) < strings.ToLower(condaItems[j].Name)
	})
	for _, item := range condaItems {
		add(item)
	}

	for _, candidate := range []string{"python", "python3"} {
		if path, err := exec.LookPath(candidate); err == nil {
			kind := "system"
			name := "System Python"
			if _, envName, ok := condaEnvDir(path); ok {
				kind = "conda"
				name = envName
			}
			add(PythonInterpreter{Name: name, Kind: kind, Path: path})
		}
	}

	return list
}
