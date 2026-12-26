package gateway

import (
	"context"
	"fmt"
	"log"
	"path"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/likearthian/pyxpl/backend/internal/workspace"
	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

var projectFilesChanged = mygo.NewEvent[int]("pyxpl:project-files-changed")

type projectWatch struct {
	mu      sync.Mutex
	request int
	cancel  context.CancelFunc
	folder  string
}

func (w *Desktop) ProjectFolder() string {
	w.projectWatch.mu.Lock()
	defer w.projectWatch.mu.Unlock()
	return w.projectWatch.folder
}

func (p *projectWatch) stop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cancel != nil {
		p.cancel()
		p.cancel = nil
	}
}

func (w *Desktop) WatchProject(folder string, request int) error {
	p := &w.projectWatch
	p.mu.Lock()
	if request <= p.request {
		p.mu.Unlock()
		return nil
	}
	p.request = request
	p.folder = folder
	if p.cancel != nil {
		p.cancel()
		p.cancel = nil
	}
	if folder == "" {
		p.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel = cancel
	p.mu.Unlock()

	if _, inWSL := wsl.ParseUNC(folder); inWSL {
		// Windows directory notifications are not reliable over the WSL share.
		go func() {
			defer cancel()
			ticker := time.NewTicker(3 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if err := projectFilesChanged.Emit(w.window, request); err != nil {
						return
					}
				}
			}
		}()
		return nil
	}

	watcher, err := mygo.WatchFiles(ctx, folder, mygo.FileWatchOptions{
		Recursive: true,
		HintsOnly: true,
		Debounce:  150 * time.Millisecond,
		Ignore: func(name string, _ bool) bool {
			return workspace.HideExplorerEntry(path.Base(name))
		},
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		cancel()
		return fmt.Errorf("Unable to watch the project folder: %w", err)
	}
	go func() {
		defer cancel()
		defer watcher.Close()
		for ctx.Err() == nil {
			if _, err := watcher.Next(ctx); err != nil {
				if ctx.Err() == nil {
					log.Printf("Project watcher for %s stopped: %v", folder, err)
				}
				return
			}
			if ctx.Err() == nil {
				if err := projectFilesChanged.Emit(w.window, request); err != nil {
					return
				}
			}
		}
	}()
	return nil
}
