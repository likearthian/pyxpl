package aiedit

import (
	"errors"
	"os"
	"strings"
)

const maxCredentialBytes = 2560

var errCredentialStorageUnavailable = errors.New("Saving an OpenCode Go API key is available on Windows. Set OPENCODE_API_KEY on this platform")

type KeyStatus struct {
	CanSave     bool `json:"canSave"`
	Saved       bool `json:"saved"`
	Environment bool `json:"environment"`
}

func OpenCodeGoKeyStatus() (KeyStatus, error) {
	key, err := readOpenCodeGoKey()
	return KeyStatus{
		CanSave:     credentialStorageAvailable,
		Saved:       key != "",
		Environment: strings.TrimSpace(os.Getenv("OPENCODE_API_KEY")) != "",
	}, err
}

func SaveOpenCodeGoKey(key string) error {
	key = strings.TrimSpace(key)
	if key == "" || len(key) > maxCredentialBytes || strings.ContainsFunc(key, func(r rune) bool {
		return r < 0x21 || r > 0x7e
	}) {
		return errors.New("Enter a valid OpenCode Go API key")
	}
	return writeOpenCodeGoKey(key)
}

func RemoveOpenCodeGoKey() error {
	return deleteOpenCodeGoKey()
}
