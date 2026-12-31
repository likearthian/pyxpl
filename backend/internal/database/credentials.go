package database

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

const (
	SavePasswordSession = "session"
	SavePasswordForever = "forever"
	SavePasswordNever   = "never"
)

type SavedCredential struct {
	User          string `json:"user,omitempty"`
	Password      string `json:"password,omitempty"`
	SSHPassword   string `json:"sshPassword,omitempty"`
	SSHPassphrase string `json:"sshPassphrase,omitempty"`
	SaveMode      string `json:"saveMode,omitempty"`
}

var credentialsMu sync.Mutex

func credentialFilePath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "PyXPL", "credentials.json"), nil
}

func readCredentialBlobs(path string) (map[string][]byte, error) {
	blobs := map[string][]byte{}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return blobs, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &blobs); err != nil {
		return map[string][]byte{}, err
	}
	if blobs == nil {
		blobs = map[string][]byte{}
	}
	return blobs, nil
}

func loadCredentialsAt(path string) (map[string]SavedCredential, error) {
	blobs, err := readCredentialBlobs(path)
	if err != nil {
		return nil, err
	}
	out := make(map[string]SavedCredential, len(blobs))
	for id, blob := range blobs {
		plain, err := unprotectCredential(blob)
		if err != nil {
			continue // Credentials from another OS account require a new login.
		}
		var cred SavedCredential
		if json.Unmarshal(plain, &cred) == nil {
			cred.SaveMode = SavePasswordForever
			out[id] = cred
		}
	}
	return out, nil
}

func saveCredentialAt(path, id string, cred SavedCredential) error {
	if id == "" {
		return errors.New("missing connection ID")
	}
	credentialsMu.Lock()
	defer credentialsMu.Unlock()
	blobs, err := readCredentialBlobs(path)
	if err != nil {
		return err
	}
	delete(blobs, id)
	if cred.SaveMode == SavePasswordForever {
		plain, err := json.Marshal(SavedCredential{
			User:          cred.User,
			Password:      cred.Password,
			SSHPassword:   cred.SSHPassword,
			SSHPassphrase: cred.SSHPassphrase,
		})
		if err != nil {
			return err
		}
		blob, err := protectCredential(plain)
		if err != nil {
			return err
		}
		blobs[id] = blob
	}
	return writeCredentialBlobs(path, blobs)
}

func writeCredentialBlobs(path string, blobs map[string][]byte) error {
	data, err := json.Marshal(blobs)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "credentials-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0600); err == nil {
		_, err = tmp.Write(data)
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), path)
}

// LoadDatabaseCredentials returns all saved DPAPI-encrypted credentials for the current OS user.
func (Service) LoadDatabaseCredentials() (map[string]SavedCredential, error) {
	path, err := credentialFilePath()
	if err != nil {
		return map[string]SavedCredential{}, err
	}
	credentialsMu.Lock()
	defer credentialsMu.Unlock()
	return loadCredentialsAt(path)
}

// SaveDatabaseCredential persists a credential encrypted with DPAPI when SaveMode is "forever",
// and removes any previously saved credential for "session" or "never".
func (Service) SaveDatabaseCredential(id string, cred SavedCredential) error {
	path, err := credentialFilePath()
	if err != nil {
		return err
	}
	return saveCredentialAt(path, id, cred)
}

// DeleteDatabaseCredential removes any saved credential for the given connection ID.
func (Service) DeleteDatabaseCredential(id string) error {
	path, err := credentialFilePath()
	if err != nil {
		return err
	}
	return saveCredentialAt(path, id, SavedCredential{SaveMode: SavePasswordNever})
}
