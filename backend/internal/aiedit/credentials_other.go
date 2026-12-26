//go:build !windows

package aiedit

const credentialStorageAvailable = false

func readOpenCodeGoKey() (string, error) { return "", nil }
func writeOpenCodeGoKey(string) error    { return errCredentialStorageUnavailable }
func deleteOpenCodeGoKey() error         { return errCredentialStorageUnavailable }
