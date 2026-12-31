package database

import (
	"context"
	"io"
	"net"
	"testing"
)

func TestTunnelValidationAndLocalForward(t *testing.T) {
	if err := (&TunnelConfig{Mode: "direct"}).validate(); err != nil {
		t.Fatalf("direct should be valid: %v", err)
	}
	if err := (&TunnelConfig{Mode: "ssh", SSHHost: "bastion", SSHUser: "ops", SSHAuth: "password"}).validate(); err == nil {
		t.Fatal("expected missing SSH password error")
	}
	if err := (&TunnelConfig{Mode: "ssh", SSHHost: "bastion", SSHUser: "ops", SSHAuth: "key", SSHKeyFile: "id_ed25519"}).validate(); err != nil {
		t.Fatalf("ssh key config should be valid: %v", err)
	}
	if _, err := parseProxyURL("ftp://proxy:21"); err == nil {
		t.Fatal("expected unsupported proxy scheme error")
	}
	if _, err := parseProxyURL("socks5://127.0.0.1:1080"); err != nil {
		t.Fatalf("socks5 proxy should be valid: %v", err)
	}
	if _, err := parseProxyURL("http://user:pass@proxy:8080"); err != nil {
		t.Fatalf("http proxy should be valid: %v", err)
	}

	// Echo server behind openLocalForward
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		conn, err := echo.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}()

	var d net.Dialer
	localAddr, closeForward, err := openLocalForward(context.Background(), d.DialContext, echo.Addr().String())
	if err != nil {
		t.Fatalf("openLocalForward: %v", err)
	}
	defer closeForward()

	client, err := net.Dial("tcp", localAddr)
	if err != nil {
		t.Fatalf("dial local forward: %v", err)
	}
	defer client.Close()
	if _, err := client.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4)
	if _, err := io.ReadFull(client, buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != "ping" {
		t.Fatalf("got %q, want ping", string(buf))
	}
}
