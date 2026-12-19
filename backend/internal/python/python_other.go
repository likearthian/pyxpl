//go:build !windows

package python

import "os/exec"

func configurePython(_ *exec.Cmd) {}
