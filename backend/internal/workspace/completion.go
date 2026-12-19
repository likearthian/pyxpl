package workspace

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const completionLimit = 80

func (w *Workspace) CompletePath(folder, prefix string) []string {
	if runtime.GOOS == "windows" {
		prefix = strings.ReplaceAll(prefix, `\`, "/")
	}
	cut := strings.LastIndexByte(prefix, '/') + 1
	directory, name := prefix[:cut], prefix[cut:]
	target := filepath.FromSlash(directory)
	if !filepath.IsAbs(target) {
		target = filepath.Join(folder, target)
	}
	if target == "" {
		target = "."
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil
	}
	if runtime.GOOS == "windows" {
		name = strings.ToLower(name)
	}
	matches := make([]string, 0, min(len(entries), completionLimit))
	for _, entry := range entries {
		candidate := entry.Name()
		if strings.HasPrefix(candidate, ".") && !strings.HasPrefix(name, ".") {
			continue
		}
		comparison := candidate
		if runtime.GOOS == "windows" {
			comparison = strings.ToLower(comparison)
		}
		if !strings.HasPrefix(comparison, name) {
			continue
		}
		isDir := entry.IsDir()
		if entry.Type()&os.ModeSymlink != 0 {
			if info, err := os.Stat(filepath.Join(target, candidate)); err == nil {
				isDir = info.IsDir()
			}
		}
		if isDir {
			candidate += "/"
		}
		matches = append(matches, directory+candidate)
		if len(matches) == completionLimit {
			break
		}
	}
	return matches
}
