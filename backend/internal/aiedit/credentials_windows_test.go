package aiedit

import (
	"crypto/rand"
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsCredentialRoundTrip(t *testing.T) {
	target := windows.StringToUTF16Ptr("PyXPL/Test/" + rand.Text())
	if err := writeCredential(target, "test-key"); err != nil {
		if errors.Is(err, windows.ERROR_NO_SUCH_LOGON_SESSION) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			t.Skipf("Windows Credential Manager is unavailable in this session: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := deleteCredential(target); err != nil {
			t.Error(err)
		}
	})
	if key, err := readCredential(target); key != "test-key" || err != nil {
		t.Fatalf("read saved credential: %v", err)
	}
	if err := writeCredential(target, "replacement-key"); err != nil {
		t.Fatal(err)
	}
	if key, err := readCredential(target); key != "replacement-key" || err != nil {
		t.Fatalf("read replacement credential: %v", err)
	}
	if err := deleteCredential(target); err != nil {
		t.Fatal(err)
	}
	if key, err := readCredential(target); key != "" || err != nil {
		t.Fatalf("read deleted credential: %v", err)
	}
}
