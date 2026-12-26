//go:build !windows

package aiedit

import "os/exec"

func configureCodexProcess(*exec.Cmd) {}

func installedCodexPaths() []string { return nil }
