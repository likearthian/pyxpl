package api

import (
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/likearthian/pyxpl/backend/gateway"
	"github.com/likearthian/pyxpl/backend/internal/aiedit"
	"github.com/likearthian/pyxpl/backend/internal/database"
	"github.com/likearthian/pyxpl/backend/internal/python"
	"github.com/likearthian/pyxpl/backend/internal/workspace"
	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

type Workbench struct {
	*gateway.Desktop
	*python.Runtime
	*workspace.Workspace
	database.Service
	*database.Introspector
	database.GoogleSetup
	database.Queries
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

func (w *Workbench) AskAITab(instruction, openuiPrompt, currentOpenUI, project, provider, model, effort string, history, notebook json.RawMessage) (aiedit.AITabResponse, error) {
	return aiedit.AskAITab(instruction, openuiPrompt, currentOpenUI, project, provider, model, effort, history, notebook, w.Desktop.ProjectFolder)
}

func (w *Workbench) AskSQL(instruction, provider, model, effort string, history, sqlContext json.RawMessage) (string, error) {
	return aiedit.AskSQL(instruction, provider, model, effort, history, sqlContext)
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
	var cache string
	if dir, err := os.UserCacheDir(); err == nil {
		cache = filepath.Join(dir, "PyXPL", "schema")
	}
	workbench := &Workbench{
		Introspector: database.NewIntrospector(cache),
		Desktop:      desktop,
		Runtime:      runtime,
		Workspace:    workspace.NewWorkspace(python.PreviewParquet),
		manifest:     manifest,
	}
	defer database.StopIntrospection(workbench.Introspector)
	defer workbench.CancelBigQuerySignIn()
	defer workbench.StopQueries()
	return gateway.Run(desktop, workbench, web)
}

func (w *Workbench) ExportAllCSV(id string) (string, error) {
	return gateway.SaveStream(w.Desktop, "Export all query rows", "results.csv", "csv", func(out io.Writer) error {
		return database.StreamCSV(&w.Queries, id, out)
	})
}

func (w *Workbench) ExecuteQueryCSV(ctx context.Context, id string, c database.Connection, billing, sql string) (string, error) {
	return w.ExecuteQueryFile(ctx, id, c, billing, sql, "csv")
}

func (w *Workbench) ExecuteQueryFile(ctx context.Context, id string, c database.Connection, billing, sql, format string) (string, error) {
	ext, err := database.ExportExtension(format)
	if err != nil {
		return "", err
	}
	return gateway.SaveStream(w.Desktop, "Execute query to file", "results."+ext, ext, func(out io.Writer) error {
		return w.Queries.ExecuteExport(ctx, id, c, billing, sql, format, out)
	})
}
