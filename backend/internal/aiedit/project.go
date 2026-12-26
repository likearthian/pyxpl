package aiedit

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"runtime"
	"sort"
	"strings"
	"unicode/utf8"
)

const maxFileBytes = 48 << 10

func projectTools() []map[string]any {
	parameters := objectSchema(map[string]any{"path": map[string]string{"type": "string"}}, "path")
	return []map[string]any{
		{"type": "function", "name": "list_workspace", "description": "List files and subdirectories in a workspace directory. Use . for the workspace root.", "parameters": parameters, "strict": true},
		{"type": "function", "name": "read_workspace_file", "description": "Read a UTF-8 text file (up to 48 KiB) by slash-separated workspace-relative path.", "parameters": parameters, "strict": true},
	}
}

func visibleName(name string) bool {
	name = strings.ToLower(name)
	if strings.HasPrefix(name, ".") {
		return false
	}
	switch name {
	case "node_modules", "__pycache__", "venv", "dist", "credentials", "credentials.json", "secrets", "secrets.json", "id_rsa", "id_ed25519":
		return false
	}
	switch path.Ext(name) {
	case ".key", ".pem", ".pfx", ".p12":
		return false
	}
	return true
}

func projectTool(root *os.Root, name, arguments string) string {
	var args struct {
		Path string `json:"path"`
	}
	if json.Unmarshal([]byte(arguments), &args) != nil || !fs.ValidPath(args.Path) || strings.ContainsAny(args.Path, "\\:") {
		return "Error: use a slash-separated workspace-relative path."
	}
	if args.Path != "." {
		var prefix string
		for _, part := range strings.Split(args.Path, "/") {
			if !visibleName(part) || strings.TrimRight(part, " .") != part || (runtime.GOOS == "windows" && strings.Contains(part, "~")) {
				return "Error: this path is excluded from AI access."
			}
			prefix = path.Join(prefix, part)
			info, err := root.Lstat(prefix)
			if err != nil || info.Mode()&os.ModeSymlink != 0 {
				return "Error: workspace path is unavailable."
			}
		}
	}
	var output string
	var err error
	switch name {
	case "list_workspace":
		output, err = listDirectory(root, args.Path)
	case "read_workspace_file":
		output, err = readFile(root, args.Path)
	default:
		return "Error: unknown workspace tool."
	}
	if err != nil {
		return "Error: " + err.Error()
	}
	return output
}

func listDirectory(root *os.Root, name string) (string, error) {
	file, err := root.Open(name)
	if err != nil {
		return "", errors.New("could not open workspace directory")
	}
	defer file.Close()
	names := make([]string, 0)
	truncated := false
	for scanned := 0; scanned < 2000; scanned += 100 {
		entries, err := file.ReadDir(100)
		if err != nil && err != io.EOF {
			return "", errors.New("could not list workspace directory")
		}
		for _, entry := range entries {
			if !visibleName(entry.Name()) || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			suffix := ""
			if entry.IsDir() {
				suffix = "/"
			}
			names = append(names, entry.Name()+suffix)
			if len(names) == 200 {
				truncated = true
				break
			}
		}
		if truncated || err == io.EOF {
			break
		}
		truncated = scanned+100 == 2000
	}
	sort.Strings(names)
	result, err := json.Marshal(struct {
		Entries   []string `json:"entries"`
		Truncated bool     `json:"truncated"`
	}{names, truncated})
	return string(result), err
}

func readFile(root *os.Root, name string) (string, error) {
	info, err := root.Stat(name)
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("workspace file is unavailable")
	}
	if info.Size() > maxFileBytes {
		return "", errors.New("workspace file exceeds 48 KiB")
	}
	file, err := root.Open(name)
	if err != nil {
		return "", errors.New("could not open workspace file")
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil {
		return "", errors.New("could not read workspace file")
	}
	if len(data) > maxFileBytes || !utf8.Valid(data) || strings.ContainsRune(string(data), 0) {
		return "", errors.New("expected a UTF-8 text file of up to 48 KiB")
	}
	return string(data), nil
}
