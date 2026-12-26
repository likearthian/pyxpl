package python

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

func wslPythonExecutable(python string) (string, error) {
	if python == "" {
		return "python3", nil
	}
	if !wsl.IsLinuxPath(python) {
		return "", errors.New("Choose an absolute Linux Python path for this WSL notebook")
	}
	return python, nil
}

func findWSLTy(location wsl.Location, python string) (string, error) {
	python, err := wslPythonExecutable(python)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	const probe = `import importlib.util, sys
if importlib.util.find_spec("ty") is not None:
    print(sys.executable)
`
	cmd, err := wsl.Command(ctx, location, python, "-I", "-c", probe)
	if err != nil {
		return "", err
	}
	output, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("Could not check ty in WSL using %s: %w", python, err)
	}
	path := strings.TrimRight(string(output), "\r\n")
	if path != "" && !wsl.IsLinuxPath(path) {
		return "", errors.New("WSL returned an invalid Python interpreter path")
	}
	return path, nil
}

func installWSLTy(location wsl.Location, python string) error {
	python, err := wslPythonExecutable(python)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd, err := wsl.Command(ctx, location, python, "-I", "-m", "pip", "install", "--only-binary=:all:", "ty")
	if err != nil {
		return err
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		detail := strings.TrimSpace(string(output))
		if len(detail) > 600 {
			detail = detail[len(detail)-600:]
		}
		if detail != "" {
			return fmt.Errorf("Could not install ty in the selected WSL Python environment: %s", detail)
		}
		return fmt.Errorf("Could not install ty in the selected WSL Python environment: %w", err)
	}
	return nil
}
