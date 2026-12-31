package database

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"
)

// GoogleSetup owns one cancellable browser login per workbench.
type GoogleSetup struct {
	mu     sync.Mutex
	cancel context.CancelFunc
}

func (g *GoogleSetup) GoogleCloudSetupStatus() string {
	switch {
	case os.Getenv("GOOGLE_APPLICATION_CREDENTIALS") != "":
		return "override"
	case os.Getenv("CLOUDSDK_CONFIG") != "":
		return "custom"
	case !supportsGoogleCloudSetup:
		return "manual"
	case findGoogleCloudCLI() == "":
		return "missing"
	default:
		return "ready"
	}
}

func (g *GoogleSetup) DownloadGoogleCloudCLI() error {
	if g.GoogleCloudSetupStatus() != "missing" {
		return errors.New("check the Google Cloud CLI again")
	}
	return openGoogleCloudInstaller()
}

func (g *GoogleSetup) SignInBigQuery(ctx context.Context) error {
	g.mu.Lock()
	if g.cancel != nil {
		g.mu.Unlock()
		return errors.New("Google sign-in is already running")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	g.cancel = cancel
	g.mu.Unlock()
	defer func() {
		cancel()
		g.mu.Lock()
		g.cancel = nil
		g.mu.Unlock()
	}()
	if g.GoogleCloudSetupStatus() != "ready" {
		return errors.New("check the Google Cloud CLI and credential settings again")
	}
	err := loginGoogleCloudADC(ctx, findGoogleCloudCLI())
	if ctx.Err() != nil {
		return errors.New("Google sign-in cancelled or timed out")
	}
	return err
}

func (g *GoogleSetup) CancelBigQuerySignIn() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.cancel != nil {
		g.cancel()
	}
}
