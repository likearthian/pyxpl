package wsl

import (
	"encoding/binary"
	"slices"
	"testing"
	"unicode/utf16"
)

func TestWorkspacePaths(t *testing.T) {
	for _, path := range []string{
		`\\wsl.localhost\Ubuntu\home\me\My Project`,
		`\\wsl$\Ubuntu\home\me\My Project`,
		`\\?\UNC\wsl.localhost\Ubuntu\home\me\My Project`,
	} {
		got, ok := ParseUNC(path)
		if !ok || got != (Location{Distro: "Ubuntu", Path: "/home/me/My Project"}) {
			t.Fatalf("ParseUNC(%q) = %+v, %v", path, got, ok)
		}
	}
	if got, err := Folder("Ubuntu", "/home/me/My Project"); err != nil || got != `\\wsl.localhost\Ubuntu\home\me\My Project` {
		t.Fatalf("Folder returned %q, %v", got, err)
	}
	if _, err := Folder("Ubuntu", `C:\project`); err == nil {
		t.Fatal("accepted a Windows folder as a Linux path")
	}
	if _, ok := ParseUNC(`\\files\Ubuntu\project`); ok {
		t.Fatal("recognized an ordinary UNC share as WSL")
	}
}

func TestDistroNamesDecodesWSLOutput(t *testing.T) {
	expected := []string{"Ubuntu", "开发环境"}
	var wide []byte
	for _, unit := range utf16.Encode([]rune("\ufeffUbuntu\r\n开发环境\r\n")) {
		wide = binary.LittleEndian.AppendUint16(wide, unit)
	}
	for _, text := range [][]byte{wide, []byte("Ubuntu\r\n开发环境\r\n")} {
		if got := distroNames(text); !slices.Equal(got, expected) {
			t.Fatalf("distroNames = %q, want %q", got, expected)
		}
	}
}
