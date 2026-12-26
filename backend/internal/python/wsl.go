package python

import (
	"context"
	"errors"
	"path"
	"strings"
	"time"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

func (w *Runtime) WSLInterpreters(folder, project string) ([]PythonInterpreter, error) {
	location, ok := wsl.ParseUNC(folder)
	if !ok {
		return nil, errors.New("Open a WSL notebook before choosing a Linux interpreter")
	}
	locations := []wsl.Location{location}
	if root, ok := wsl.ParseUNC(project); ok && strings.EqualFold(root.Distro, location.Distro) && root.Path != location.Path {
		locations = append(locations, root)
	}
	candidates := make(map[string]PythonInterpreter)
	var args []string
	for _, root := range locations {
		for _, name := range []string{".venv", "venv"} {
			linuxPath := path.Join(root.Path, name, "bin", "python")
			args = append(args, linuxPath)
			candidates[linuxPath] = PythonInterpreter{
				Name: path.Base(root.Path) + " " + name, Kind: "venv", Path: linuxPath,
			}
		}
	}
	// Test executability in Linux so venv Python symlinks are resolved inside the distro.
	const discover = `for candidate do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then printf '%s\0' "$candidate"; fi
done
system=$(command -v python3)
if [ -n "$system" ]; then printf '%s\0' "$system"; fi
`
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd, err := wsl.Command(ctx, location, "sh", append([]string{"-c", discover, "pyxpl-discover"}, args...)...)
	if err != nil {
		return nil, err
	}
	output, err := cmd.Output()
	if err != nil {
		return nil, errors.New("Could not list the Python interpreters in this WSL distribution")
	}
	interpreters := make([]PythonInterpreter, 0)
	for executable := range strings.SplitSeq(string(output), "\x00") {
		if info, ok := candidates[executable]; ok {
			interpreters = append(interpreters, info)
		} else if wsl.IsLinuxPath(executable) {
			interpreters = append(interpreters, PythonInterpreter{Name: "Default Python in " + location.Distro, Kind: "WSL", Path: executable})
		}
	}
	return interpreters, nil
}
