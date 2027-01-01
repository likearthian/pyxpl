package gateway

import (
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"

	"github.com/egoist/mygo"
)

type Desktop struct {
	initialPath  string
	window       *mygo.Window
	hasUnsaved   atomic.Bool
	allowClose   atomic.Bool
	projectWatch projectWatch
	updates      updateState
}

func NewDesktop(initialPath string) (*Desktop, func()) {
	if initialPath != "" {
		if path, err := filepath.Abs(initialPath); err == nil {
			initialPath = path
		}
	}
	desktop := &Desktop{initialPath: initialPath}
	return desktop, desktop.projectWatch.stop
}

func (w *Desktop) InitialPath() string   { return w.initialPath }
func (w *Desktop) SetUnsaved(value bool) { w.hasUnsaved.Store(value) }
func (w *Desktop) CloseWindow() {
	w.allowClose.Store(true)
	w.window.Close()
}

func (w *Desktop) Pick(kind, folder string) (string, error) {
	opts := mygo.OpenDialogOptions{Parent: w.window, DefaultPath: folder}
	switch kind {
	case "folder":
		opts.Title, opts.Directory = "Open workspace", true
	case "notebook":
		opts.Title, opts.Filters = "Open notebook", notebookFilter
	case "python-file":
		opts.Title, opts.Filters = "Open Python file", pythonFilter
	case "python":
		opts.Title = "Choose Python interpreter"
	case "bigquery-credentials":
		opts.Title = "Choose BigQuery service account key"
		opts.Filters = []mygo.FileFilter{{Name: "JSON key file", Extensions: []string{"json"}}}
	case "sqlite":
		opts.Title = "Open SQLite database"
		opts.Filters = []mygo.FileFilter{{Name: "SQLite database", Extensions: []string{"sqlite", "sqlite3", "db"}}}
	case "duckdb":
		opts.Title = "Open DuckDB database"
		opts.Filters = []mygo.FileFilter{{Name: "DuckDB database", Extensions: []string{"duckdb", "db"}}}
	case "ssh-key":
		opts.Title = "Choose SSH private key"
	default:
		return "", errors.New("Unknown file picker")
	}
	paths, err := mygo.Dialog.Open(opts)
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

var notebookFilter = []mygo.FileFilter{{Name: "Jupyter notebook", Extensions: []string{"ipynb"}}}
var pythonFilter = []mygo.FileFilter{{Name: "Python file", Extensions: []string{"py"}}}

func (w *Desktop) PickSave(folder, name string) (string, error) {
	return mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent: w.window, Title: "Save notebook", DefaultPath: filepath.Join(folder, name),
		Filters: notebookFilter, CreateDirectories: true,
	})
}

func (w *Desktop) PickSavePython(folder, name string) (string, error) {
	return mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent: w.window, Title: "Save Python file", DefaultPath: filepath.Join(folder, name),
		Filters: pythonFilter, CreateDirectories: true,
	})
}

func (w *Desktop) PickCreateSQLite(folder string) (string, error) {
	return mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent: w.window, Title: "New SQLite database", DefaultPath: filepath.Join(folder, "database.sqlite"),
		Filters:           []mygo.FileFilter{{Name: "SQLite database", Extensions: []string{"sqlite", "sqlite3", "db"}}},
		CreateDirectories: true,
	})
}

func (w *Desktop) SaveSQL(folder, name, source string) (string, error) {
	return w.saveText("Save SQL", filepath.Join(folder, filepath.Base(name)), "sql", source)
}

func (w *Desktop) ExportQueryCSV(source string) (string, error) {
	return w.saveText("Export loaded rows", "results.csv", "csv", source)
}

func (w *Desktop) saveText(title, destination, ext, source string) (string, error) {
	return SaveStream(w, title, destination, ext, func(out io.Writer) error { _, err := io.WriteString(out, source); return err })
}

func SaveStream(w *Desktop, title, destination, ext string, write func(io.Writer) error) (string, error) {
	path, err := mygo.Dialog.Save(mygo.SaveDialogOptions{Parent: w.window, Title: title, DefaultPath: destination, Filters: []mygo.FileFilter{{Name: strings.ToUpper(ext), Extensions: []string{ext}}}, CreateDirectories: true})
	if err != nil || path == "" {
		return "", err
	}
	if !strings.EqualFold(filepath.Ext(path), "."+ext) {
		return "", errors.New("choose a ." + ext + " file")
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".pyxpl-sql-*.tmp")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	writeErr := write(file)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return "", err
	}
	return path, os.Rename(file.Name(), path)
}

func Run(app *Desktop, service any, web fs.FS) error {
	icon, err := fs.ReadFile(web, "pyxpl-icon.png")
	if err != nil {
		return err
	}
	if err := mygo.Protocol.Handle("pyxpl", mygo.FileServer(web)); err != nil {
		return err
	}
	mygo.App.SetName("PyXPL")
	mygo.BindAs("Workbench", service)
	defer app.stopUpdateChecks()
	defer mygo.App.OnQuitCanceled(func() { app.updates.restarting = false })()
	maximizedChanged := mygo.NewEvent[bool]("pyxpl:maximized")
	mygo.App.WhenReady(func() {
		options := mygo.WindowOptions{
			Title: "PyXPL", Width: 1440, Height: 940, MinWidth: 870, MinHeight: 610,
			BackgroundColor: "#282a2e", URL: "pyxpl://app/",
		}
		if runtime.GOOS == "windows" {
			options.TitleBarStyle = mygo.TitleBarHidden
			options.HideWindowButtons = true
		}
		app.window = mygo.NewWindow(options)
		if runtime.GOOS == "windows" || runtime.GOOS == "linux" {
			if err := app.window.SetIcon(icon); err != nil {
				log.Printf("Set PyXPL window icon: %v", err)
			}
		}
		if runtime.GOOS == "windows" {
			app.window.OnMaximize(func() { _ = maximizedChanged.Emit(app.window, true) })
			app.window.OnUnmaximize(func() { _ = maximizedChanged.Emit(app.window, false) })
		}
		app.window.OnClose(func(event *mygo.CloseEvent) {
			if app.updates.installing {
				event.PreventDefault()
				app.allowClose.Store(false)
				app.updateMessage("PyXPL is installing an update.", "Wait for the installation to finish before closing PyXPL.")
				return
			}
			if app.hasUnsaved.Load() && !app.allowClose.Load() {
				event.PreventDefault()
				if app.updates.restarting {
					app.updateMessage("Save your notebooks before restarting.", "The update is ready whenever you are.")
					return
				}
				go app.window.Page().Eval("window.requestWorkbenchClose()")
			}
		})
		app.window.OnClosed(app.stopUpdateChecks)
		app.startUpdateChecks()
	})
	return mygo.App.Run()
}
