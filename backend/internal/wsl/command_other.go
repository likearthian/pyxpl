//go:build !windows

package wsl

import (
	"context"
	"errors"
	"os/exec"
)

func command(context.Context, ...string) (*exec.Cmd, error) {
	return nil, errors.New("WSL workspaces are available on Windows")
}
