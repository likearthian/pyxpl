package gateway

import (
	"context"
	"errors"
	"time"

	"github.com/egoist/mygo"
)

type updateStatus struct {
	Phase   string `json:"phase"`
	Version string `json:"version"`
}

var updateChanged = mygo.NewEvent[updateStatus]("pyxpl:update-changed")

// Update state is owned by the native UI thread.
type updateState struct {
	ctx        context.Context
	cancel     context.CancelFunc
	timer      *time.Timer
	checking   bool
	installing bool
	restarting bool
	version    string
}

func (w *Desktop) startUpdateChecks() {
	w.updates.ctx, w.updates.cancel = context.WithCancel(context.Background())
	if !mygo.IsDev() {
		w.scheduleUpdateCheck(10 * time.Second)
	}
}

func (w *Desktop) stopUpdateChecks() {
	if w.updates.cancel != nil {
		w.updates.cancel()
	}
	if w.updates.timer != nil {
		w.updates.timer.Stop()
	}
}

func (w *Desktop) scheduleUpdateCheck(delay time.Duration) {
	if w.updates.timer != nil {
		w.updates.timer.Stop()
	}
	ctx := w.updates.ctx
	w.updates.timer = time.AfterFunc(delay, func() {
		mygo.RunOnMain(func() {
			if ctx.Err() == nil {
				w.checkForUpdates(false)
			}
		})
	})
}

func (w *Desktop) CheckForUpdates() {
	mygo.RunOnMain(func() { w.checkForUpdates(true) })
}

func (w *Desktop) checkForUpdates(manual bool) {
	state := &w.updates
	if state.ctx == nil || state.ctx.Err() != nil {
		return
	}
	if state.checking || state.installing {
		if manual {
			w.updateMessage("An update check or installation is already in progress.", "")
		}
		return
	}
	if state.version != "" {
		if manual {
			w.confirmUpdateRestart()
		}
		return
	}

	state.checking = true
	go func() {
		ctx, cancel := context.WithTimeout(state.ctx, 30*time.Second)
		defer cancel()
		update, err := mygo.Updater.Check(ctx)
		mygo.RunOnMain(func() {
			if state.ctx.Err() != nil {
				return
			}
			state.checking = false
			if !errors.Is(err, mygo.ErrUpdatesDisabled) {
				w.scheduleUpdateCheck(24 * time.Hour)
			}
			switch {
			case err == nil && update != nil:
				w.offerUpdate(update)
			case !manual:
			case errors.Is(err, mygo.ErrUpdatesDisabled):
				w.updateMessage("Updates are unavailable for this installation.", "Use an updater-enabled PyXPL release installed in a writable location.")
			case err != nil:
				w.updateMessage("Could not check for updates.", err.Error())
			default:
				w.updateMessage("PyXPL is up to date.", "")
			}
		})
	}()
}

func (w *Desktop) offerUpdate(update *mygo.Update) {
	state := &w.updates
	state.checking = true
	answer, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent: w.window, Title: "PyXPL Updates", Message: "Version " + update.Version + " is available.",
		Detail: update.Notes, Buttons: []string{"Later", "Install Update"},
	})
	state.checking = false
	if err != nil || answer.Button != 1 || state.ctx.Err() != nil {
		return
	}

	state.installing = true
	_ = updateChanged.Emit(w.window, updateStatus{Phase: "installing", Version: update.Version})
	go func() {
		ctx, cancel := context.WithTimeout(state.ctx, 10*time.Minute)
		defer cancel()
		err := update.Install(ctx, nil)
		mygo.RunOnMain(func() {
			if state.ctx.Err() != nil {
				return
			}
			state.installing = false
			if err != nil {
				_ = updateChanged.Emit(w.window, updateStatus{Phase: "idle"})
				w.updateMessage("Could not install the update.", err.Error())
				return
			}
			state.version = update.Version
			_ = updateChanged.Emit(w.window, updateStatus{Phase: "ready", Version: state.version})
			w.confirmUpdateRestart()
		})
	}()
}

func (w *Desktop) confirmUpdateRestart() {
	w.updates.checking = true
	answer, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent: w.window, Title: "PyXPL Updates", Message: "Restart PyXPL to finish updating?",
		Detail: "Restarting closes the current Python sessions.", Buttons: []string{"Later", "Restart Now"},
	})
	w.updates.checking = false
	if err == nil && answer.Button == 1 && w.updates.ctx.Err() == nil {
		go w.window.Page().Eval("window.requestWorkbenchUpdateRestart()")
	}
}

func (w *Desktop) RestartToUpdate() {
	mygo.RunOnMain(func() {
		if w.updates.version == "" || w.updates.restarting || w.updates.ctx.Err() != nil {
			return
		}
		if w.hasUnsaved.Load() {
			w.updateMessage("Save your notebooks before restarting.", "The update is ready whenever you are.")
			return
		}
		w.updates.restarting = true
		mygo.App.Relaunch()
	})
}

func (w *Desktop) updateMessage(message, detail string) {
	_, _ = mygo.Dialog.Message(mygo.MessageOptions{Parent: w.window, Title: "PyXPL Updates", Message: message, Detail: detail})
}
