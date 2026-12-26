package aiedit

import (
	"os"
	"path/filepath"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	appModel                   = windows.NewLazySystemDLL("kernel32.dll")
	getPackagesByPackageFamily = appModel.NewProc("GetPackagesByPackageFamily")
	getPackagePathByFullName   = appModel.NewProc("GetPackagePathByFullName")
)

func installedCodexPaths() []string {
	// Start menu launches can have a different PATH from the Codex desktop shell.
	family := windows.StringToUTF16Ptr("OpenAI.Codex_2p2nqsd0c76g0")
	var count, length uint32
	status, _, _ := getPackagesByPackageFamily.Call(uintptr(unsafe.Pointer(family)), uintptr(unsafe.Pointer(&count)), 0, uintptr(unsafe.Pointer(&length)), 0)
	if status != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) || count == 0 || count > 64 || length == 0 || length > 32768 {
		return nil
	}
	names := make([]*uint16, count)
	buffer := make([]uint16, length)
	status, _, _ = getPackagesByPackageFamily.Call(
		uintptr(unsafe.Pointer(family)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&names[0])),
		uintptr(unsafe.Pointer(&length)), uintptr(unsafe.Pointer(&buffer[0])),
	)
	if status != 0 {
		return nil
	}
	var paths []string
	for _, name := range names[:count] {
		if root := installedPackagePath(name); root != "" {
			path := filepath.Join(root, "app", "resources", "codex.exe")
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
				paths = append(paths, path)
			}
		}
	}
	runtime.KeepAlive(buffer)
	return paths
}

func installedPackagePath(name *uint16) string {
	if name == nil {
		return ""
	}
	var length uint32
	status, _, _ := getPackagePathByFullName.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&length)), 0)
	if status != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) || length == 0 || length > 32768 {
		return ""
	}
	buffer := make([]uint16, length)
	status, _, _ = getPackagePathByFullName.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&length)), uintptr(unsafe.Pointer(&buffer[0])))
	if status != 0 {
		return ""
	}
	return windows.UTF16ToString(buffer)
}
