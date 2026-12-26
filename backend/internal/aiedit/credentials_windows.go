package aiedit

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	credentialStorageAvailable = true
	credentialGeneric          = 1
	credentialPersistLocal     = 2
)

// credential matches CREDENTIALW in wincred.h.
type credential struct {
	flags          uint32
	kind           uint32
	target         *uint16
	comment        *uint16
	lastWritten    windows.Filetime
	blobSize       uint32
	blob           *byte
	persist        uint32
	attributeCount uint32
	attributes     unsafe.Pointer
	targetAlias    *uint16
	username       *uint16
}

var (
	advapi           = windows.NewLazySystemDLL("advapi32.dll")
	credRead         = advapi.NewProc("CredReadW")
	credWrite        = advapi.NewProc("CredWriteW")
	credDelete       = advapi.NewProc("CredDeleteW")
	credFree         = advapi.NewProc("CredFree")
	credentialTarget = windows.StringToUTF16Ptr("PyXPL/OpenCodeGo")
)

func readOpenCodeGoKey() (string, error) {
	return readCredential(credentialTarget)
}

func readCredential(target *uint16) (string, error) {
	var entry *credential
	ok, _, err := credRead.Call(uintptr(unsafe.Pointer(target)), credentialGeneric, 0, uintptr(unsafe.Pointer(&entry)))
	if ok == 0 {
		if errors.Is(err, windows.ERROR_NOT_FOUND) {
			return "", nil
		}
		return "", fmt.Errorf("Could not read Windows Credential Manager: %w", err)
	}
	defer credFree.Call(uintptr(unsafe.Pointer(entry)))
	if entry.blobSize == 0 {
		return "", nil
	}
	if entry.blob == nil || entry.blobSize > maxCredentialBytes {
		return "", errors.New("Windows Credential Manager returned an invalid OpenCode Go credential")
	}
	blob := unsafe.Slice(entry.blob, entry.blobSize)
	defer clear(blob)
	return string(blob), nil
}

func writeOpenCodeGoKey(key string) error {
	return writeCredential(credentialTarget, key)
}

func writeCredential(target *uint16, key string) error {
	blob := []byte(key)
	defer clear(blob)
	entry := credential{
		kind: credentialGeneric, target: target, blobSize: uint32(len(blob)),
		blob: unsafe.SliceData(blob), persist: credentialPersistLocal,
		username: windows.StringToUTF16Ptr("OpenCode Go"),
	}
	if ok, _, err := credWrite.Call(uintptr(unsafe.Pointer(&entry)), 0); ok == 0 {
		return fmt.Errorf("Could not save to Windows Credential Manager: %w", err)
	}
	return nil
}

func deleteOpenCodeGoKey() error {
	return deleteCredential(credentialTarget)
}

func deleteCredential(target *uint16) error {
	ok, _, err := credDelete.Call(uintptr(unsafe.Pointer(target)), credentialGeneric, 0)
	if ok == 0 && !errors.Is(err, windows.ERROR_NOT_FOUND) {
		return fmt.Errorf("Could not remove the key from Windows Credential Manager: %w", err)
	}
	return nil
}
