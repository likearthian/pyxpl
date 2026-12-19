package gateway

import (
	"errors"
	"io/fs"
	"log"
	"path/filepath"
	"runtime"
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
	case "python":
		opts.Title = "Choose Python interpreter"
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

func (w *Desktop) PickSave(folder, name string) (string, error) {
	return mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent: w.window, Title: "Save notebook", DefaultPath: filepath.Join(folder, name),
		Filters: notebookFilter, CreateDirectories: true,
	})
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
