package python

import "sync"

type Runtime struct {
	mu            sync.Mutex
	kernels       map[string]*kernel
	interpMu      sync.Mutex
	interpCached  bool
	interpLoading chan struct{}
	interpreters  []PythonInterpreter
	lspMu         sync.Mutex
	lsp           *lspClient
}

func NewRuntime() (*Runtime, func()) {
	api := &Runtime{kernels: make(map[string]*kernel)}
	api.warmInterpreters()
	return api, api.close
}
