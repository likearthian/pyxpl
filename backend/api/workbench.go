package api

import (
	"encoding/json"
	"io/fs"

	"github.com/likearthian/pyxpl/backend/gateway"
	"github.com/likearthian/pyxpl/backend/internal/python"
	"github.com/likearthian/pyxpl/backend/internal/workspace"
)

type Workbench struct {
	*gateway.Desktop
	*python.Runtime
	*workspace.Workspace
	manifest []byte
}

func (w *Workbench) AppVersion() (string, error) {
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(w.manifest, &manifest); err != nil {
		return "", err
	}
	return manifest.Version, nil
}

func Run(initialPath string, manifest []byte, web fs.FS) error {
	desktop, stopWatching := gateway.NewDesktop(initialPath)
	runtime, stopPython := python.NewRuntime()
	defer stopPython()
	defer stopWatching()
	workbench := &Workbench{
		Desktop:   desktop,
		Runtime:   runtime,
		Workspace: workspace.NewWorkspace(python.PreviewParquet),
		manifest:  manifest,
	}
	return gateway.Run(desktop, workbench, web)
}
