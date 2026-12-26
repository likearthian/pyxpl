package wsl

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os/exec"
	"path"
	"slices"
	"strings"
	"time"
	"unicode/utf16"
)

type Location struct {
	Distro string
	Path   string
}

// ParseUNC converts either Windows WSL share prefix to a distro and Linux path.
func ParseUNC(value string) (Location, bool) {
	value = strings.ReplaceAll(value, "/", "\\")
	if strings.HasPrefix(strings.ToLower(value), `\\?\unc\`) {
		value = `\\` + value[len(`\\?\unc\`):]
	}
	prefix := `\\wsl.localhost\`
	if strings.HasPrefix(strings.ToLower(value), `\\wsl$\`) {
		prefix = `\\wsl$\`
	}
	if !strings.HasPrefix(strings.ToLower(value), prefix) {
		return Location{}, false
	}
	distro, subpath, _ := strings.Cut(value[len(prefix):], "\\")
	location := Location{Distro: distro, Path: path.Clean("/" + strings.ReplaceAll(subpath, "\\", "/"))}
	return location, validDistro(distro)
}

func Folder(distro, folder string) (string, error) {
	if !validDistro(distro) || !IsLinuxPath(folder) {
		return "", errors.New("Choose a WSL distribution and enter an absolute Linux folder path")
	}
	share := `\\wsl.localhost\` + distro
	return share + strings.ReplaceAll(path.Clean(folder), "/", "\\"), nil
}

func validDistro(distro string) bool {
	return distro != "" && distro != "." && distro != ".." && !strings.HasPrefix(distro, "-") &&
		!strings.ContainsAny(distro, "\\/:\"<>|?*\x00\r\n")
}

func IsLinuxPath(value string) bool {
	return path.IsAbs(value) && !strings.ContainsAny(value, "\\\x00")
}

// Command invokes a Linux executable directly, without interpreting arguments in a shell.
func Command(ctx context.Context, location Location, executable string, args ...string) (*exec.Cmd, error) {
	if !validDistro(location.Distro) || (!IsLinuxPath(location.Path) && location.Path != "~") ||
		executable == "" || strings.HasPrefix(executable, "-") || strings.ContainsRune(executable, 0) {
		return nil, errors.New("Invalid WSL command location or executable")
	}
	commandArgs := []string{"--distribution", location.Distro, "--cd", location.Path, "--exec", executable}
	return command(ctx, append(commandArgs, args...)...)
}

func Distributions() ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd, err := command(ctx, "--list", "--quiet")
	if err != nil {
		return nil, err
	}
	output, err := cmd.Output()
	if err != nil {
		return nil, errors.New("Could not list WSL distributions. Check that WSL is installed and available")
	}
	return distroNames(output), nil
}

func distroNames(output []byte) []string {
	text := string(output)
	// wsl.exe writes UTF-16LE when listing distributions through a pipe.
	if bytes.IndexByte(output, 0) >= 0 || bytes.HasPrefix(output, []byte{0xff, 0xfe}) {
		units := make([]uint16, len(output)/2)
		for i := range units {
			units[i] = binary.LittleEndian.Uint16(output[i*2:])
		}
		text = string(utf16.Decode(units))
	}
	var names []string
	for line := range strings.SplitSeq(strings.TrimPrefix(text, "\ufeff"), "\n") {
		if name := strings.TrimSpace(line); validDistro(name) {
			names = append(names, name)
		}
	}
	return names
}

func Home(distro string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd, err := Command(ctx, Location{Distro: distro, Path: "~"}, "pwd")
	if err != nil {
		return "", err
	}
	output, err := cmd.Output()
	folder := strings.TrimRight(string(output), "\r\n")
	if err != nil || !IsLinuxPath(folder) {
		return "", fmt.Errorf("Could not open the home folder in WSL distribution %s", distro)
	}
	return folder, nil
}

func Folders(distro, folder string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	// Resolve symlinks in Linux and preserve names containing whitespace.
	const list = `for entry in ./* ./.[!.]* ./..?*; do
    if [ -d "$entry" ]; then printf '%s\0' "${entry#./}"; fi
done`
	cmd, err := Command(ctx, Location{Distro: distro, Path: folder}, "sh", "-c", list)
	if err != nil {
		return nil, err
	}
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("Could not list %s in %s: %w", folder, distro, err)
	}
	names := make([]string, 0)
	for name := range strings.SplitSeq(string(output), "\x00") {
		if name != "" {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names, nil
}

// CommitFile performs the final atomic save inside Linux because WSL's Windows
// share does not support creating hard links.
func CommitFile(destination Location, tempName string, replace bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	dir := Location{Distro: destination.Distro, Path: path.Dir(destination.Path)}
	operation, option := "ln", "-T"
	if replace {
		operation, option = "mv", "-fT"
	}
	cmd, err := Command(ctx, dir, operation, option, "--", tempName, path.Base(destination.Path))
	if err != nil {
		return err
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		if detail := strings.TrimSpace(string(output)); detail != "" {
			return fmt.Errorf("Could not save the notebook in WSL: %s", detail)
		}
		return fmt.Errorf("Could not save the notebook in WSL: %w", err)
	}
	return nil
}
