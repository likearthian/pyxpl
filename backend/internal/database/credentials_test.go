package database

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCredentialPersistence(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("DPAPI credential encryption is Windows-only")
	}
	path := filepath.Join(t.TempDir(), "credentials.json")
	cred := SavedCredential{
		User:          "analyst",
		Password:      "s3cr3t-pass",
		SSHPassword:   "ssh-pass",
		SSHPassphrase: "key-phrase",
		SaveMode:      SavePasswordForever,
	}
	if err := saveCredentialAt(path, "conn-1", cred); err != nil {
		t.Fatalf("saveCredentialAt forever: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "s3cr3t-pass") || strings.Contains(string(raw), "ssh-pass") {
		t.Fatal("plaintext secret leaked into credentials.json")
	}
	loaded, err := loadCredentialsAt(path)
	if err != nil {
		t.Fatalf("loadCredentialsAt: %v", err)
	}
	got, ok := loaded["conn-1"]
	if !ok || got.Password != "s3cr3t-pass" || got.SSHPassword != "ssh-pass" || got.SSHPassphrase != "key-phrase" || got.SaveMode != SavePasswordForever {
		t.Fatalf("unexpected loaded credential: %+v", got)
	}
	// Switching to session removes persisted secret
	if err := saveCredentialAt(path, "conn-1", SavedCredential{SaveMode: SavePasswordSession}); err != nil {
		t.Fatalf("saveCredentialAt session: %v", err)
	}
	loaded, err = loadCredentialsAt(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := loaded["conn-1"]; exists {
		t.Fatal("expected session save mode to remove encrypted entry")
	}
}
