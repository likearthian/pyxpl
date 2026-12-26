package api

import (
	"encoding/json"
	"io/fs"

	"github.com/likearthian/pyxpl/backend/gateway"
	"github.com/likearthian/pyxpl/backend/internal/aiedit"
	"github.com/likearthian/pyxpl/backend/internal/python"
	"github.com/likearthian/pyxpl/backend/internal/workspace"
	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

type Workbench struct {
	*gateway.Desktop
	*python.Runtime
	*workspace.Workspace
	manifest []byte
}

func (w *Workbench) WSLDistributions() ([]string, error) { return wsl.Distributions() }

func (w *Workbench) WSLHome(distro string) (string, error) { return wsl.Home(distro) }

func (w *Workbench) WSLFolder(distro, folder string) (string, error) {
	return wsl.Folder(distro, folder)
}

func (w *Workbench) SuggestCellEdit(instruction, kind, source, project, provider, model, effort string, notebook json.RawMessage) (string, error) {
	return aiedit.Suggest(instruction, kind, source, project, provider, model, effort, notebook, w.Desktop.ProjectFolder)
}

func (w *Workbench) WSLFolders(distro, folder string) ([]string, error) {
	return wsl.Folders(distro, folder)
}

func (w *Workbench) OpenCodeGoKeyStatus() (aiedit.KeyStatus, error) {
	return aiedit.OpenCodeGoKeyStatus()
}

func (w *Workbench) AIModels(provider string) (aiedit.ModelCatalog, error) {
	return aiedit.ListModels(provider)
}

func (w *Workbench) SaveOpenCodeGoKey(key string) error {
	return aiedit.SaveOpenCodeGoKey(key)
}

func (w *Workbench) RemoveOpenCodeGoKey() error {
	return aiedit.RemoveOpenCodeGoKey()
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
