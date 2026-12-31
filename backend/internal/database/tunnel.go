package database

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
	"golang.org/x/net/proxy"
)

// TunnelConfig configures an optional SSH tunnel or proxy for server database connections.
type TunnelConfig struct {
	Mode          string `json:"mode,omitempty"` // "", "direct", "ssh", "proxy"
	SSHHost       string `json:"sshHost,omitempty"`
	SSHPort       int    `json:"sshPort,omitempty"`
	SSHUser       string `json:"sshUser,omitempty"`
	SSHAuth       string `json:"sshAuth,omitempty"`       // "password", "key"
	SSHPassword   string `json:"sshPassword,omitempty"`   // in-memory only
	SSHKeyFile    string `json:"sshKeyFile,omitempty"`    // path to private key
	SSHPassphrase string `json:"sshPassphrase,omitempty"` // in-memory only
	ProxyURL      string `json:"proxyUrl,omitempty"`      // socks5:// or http://
}

func (t *TunnelConfig) active() bool {
	return t != nil && (t.Mode == "ssh" || t.Mode == "proxy")
}

func (t *TunnelConfig) validate() error {
	if t == nil || t.Mode == "" || t.Mode == "direct" {
		return nil
	}
	switch t.Mode {
	case "ssh":
		if strings.TrimSpace(t.SSHHost) == "" || strings.TrimSpace(t.SSHUser) == "" {
			return errors.New("enter an SSH host and user")
		}
		port := t.SSHPort
		if port == 0 {
			port = 22
		}
		if port < 1 || port > 65535 {
			return errors.New("enter an SSH port between 1 and 65535")
		}
		switch t.SSHAuth {
		case "", "password":
			if t.SSHPassword == "" {
				return errors.New("enter the SSH password")
			}
		case "key":
			if strings.TrimSpace(t.SSHKeyFile) == "" {
				return errors.New("choose an SSH private key file")
			}
		default:
			return errors.New("choose an SSH authentication method")
		}
		return nil
	case "proxy":
		u, err := parseProxyURL(t.ProxyURL)
		if err != nil {
			return err
		}
		_ = u
		return nil
	default:
		return errors.New("choose a valid tunnel mode")
	}
}

func parseProxyURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("enter a proxy URL (socks5:// or http://)")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, errors.New("enter a valid proxy URL, e.g. socks5://127.0.0.1:1080 or http://proxy:8080")
	}
	switch strings.ToLower(u.Scheme) {
	case "socks5", "socks5h", "http", "https":
		return u, nil
	default:
		return nil, errors.New("proxy URL must start with socks5:// or http://")
	}
}

type dialContextFunc func(ctx context.Context, network, addr string) (net.Conn, error)

func openTunnelDialer(ctx context.Context, cfg *TunnelConfig) (dialContextFunc, func(), error) {
	if !cfg.active() {
		return nil, func() {}, nil
	}
	if err := cfg.validate(); err != nil {
		return nil, func() {}, err
	}
	if cfg.Mode == "proxy" {
		dial, err := buildProxyDialer(cfg.ProxyURL)
		if err != nil {
			return nil, func() {}, err
		}
		return dial, func() {}, nil
	}
	return openSSHDialer(ctx, cfg)
}

func buildProxyDialer(raw string) (dialContextFunc, error) {
	u, err := parseProxyURL(raw)
	if err != nil {
		return nil, err
	}
	switch strings.ToLower(u.Scheme) {
	case "socks5", "socks5h":
		var auth *proxy.Auth
		if u.User != nil {
			pass, _ := u.User.Password()
			auth = &proxy.Auth{User: u.User.Username(), Password: pass}
		}
		dialer, err := proxy.SOCKS5("tcp", u.Host, auth, proxy.Direct)
		if err != nil {
			return nil, fmt.Errorf("configure SOCKS5 proxy: %w", err)
		}
		if cd, ok := dialer.(proxy.ContextDialer); ok {
			return cd.DialContext, nil
		}
		return func(_ context.Context, network, addr string) (net.Conn, error) {
			return dialer.Dial(network, addr)
		}, nil
	case "http", "https":
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			var d net.Dialer
			conn, err := d.DialContext(ctx, "tcp", u.Host)
			if err != nil {
				return nil, fmt.Errorf("connect to proxy %s: %w", u.Host, err)
			}
			req := &http.Request{
				Method: http.MethodConnect,
				URL:    &url.URL{Opaque: addr},
				Host:   addr,
				Header: make(http.Header),
			}
			if u.User != nil {
				pass, _ := u.User.Password()
				creds := base64.StdEncoding.EncodeToString([]byte(u.User.Username() + ":" + pass))
				req.Header.Set("Proxy-Authorization", "Basic "+creds)
			}
			if deadline, ok := ctx.Deadline(); ok {
				_ = conn.SetDeadline(deadline)
				defer conn.SetDeadline(time.Time{})
			}
			if err := req.Write(conn); err != nil {
				conn.Close()
				return nil, fmt.Errorf("proxy CONNECT write: %w", err)
			}
			resp, err := http.ReadResponse(bufio.NewReader(conn), req)
			if err != nil {
				conn.Close()
				return nil, fmt.Errorf("proxy CONNECT response: %w", err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				conn.Close()
				return nil, fmt.Errorf("proxy refused tunnel: %s", resp.Status)
			}
			return conn, nil
		}, nil
	default:
		return nil, errors.New("unsupported proxy scheme")
	}
}

func sshHostKeyCallback() ssh.HostKeyCallback {
	home, err := os.UserHomeDir()
	if err == nil {
		knownPath := filepath.Join(home, ".ssh", "known_hosts")
		if cb, err := knownhosts.New(knownPath); err == nil {
			return cb
		}
	}
	return ssh.InsecureIgnoreHostKey()
}

func openSSHDialer(ctx context.Context, cfg *TunnelConfig) (dialContextFunc, func(), error) {
	var authMethods []ssh.AuthMethod
	switch cfg.SSHAuth {
	case "", "password":
		authMethods = append(authMethods, ssh.Password(cfg.SSHPassword))
	case "key":
		data, err := os.ReadFile(strings.TrimSpace(cfg.SSHKeyFile))
		if err != nil {
			return nil, func() {}, fmt.Errorf("read SSH key file: %w", err)
		}
		var signer ssh.Signer
		if cfg.SSHPassphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(data, []byte(cfg.SSHPassphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(data)
		}
		if err != nil {
			return nil, func() {}, fmt.Errorf("parse SSH private key: %w", err)
		}
		authMethods = append(authMethods, ssh.PublicKeys(signer))
	}

	port := cfg.SSHPort
	if port == 0 {
		port = 22
	}
	addr := net.JoinHostPort(strings.TrimSpace(cfg.SSHHost), strconv.Itoa(port))
	sshCfg := &ssh.ClientConfig{
		User:            strings.TrimSpace(cfg.SSHUser),
		Auth:            authMethods,
		HostKeyCallback: sshHostKeyCallback(),
		Timeout:         12 * time.Second,
	}

	var d net.Dialer
	rawConn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, func() {}, fmt.Errorf("SSH connection failed to %s", addr)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = rawConn.SetDeadline(deadline)
	}
	c, chans, reqs, err := ssh.NewClientConn(rawConn, addr, sshCfg)
	if err != nil {
		rawConn.Close()
		return nil, func() {}, fmt.Errorf("SSH authentication failed: %w", err)
	}
	_ = rawConn.SetDeadline(time.Time{})
	client := ssh.NewClient(c, chans, reqs)

	dial := func(dialCtx context.Context, network, target string) (net.Conn, error) {
		return client.DialContext(dialCtx, network, target)
	}
	return dial, func() { _ = client.Close() }, nil
}

// openLocalForward starts a loopback listener forwarding to target via dial.
// Used for MySQL and other drivers that take a host:port string.
func openLocalForward(ctx context.Context, dial dialContextFunc, target string) (string, func(), error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", func() {}, fmt.Errorf("start local tunnel listener: %w", err)
	}
	var wg sync.WaitGroup
	done := make(chan struct{})
	closeAll := func() {
		select {
		case <-done:
			return
		default:
			close(done)
		}
		_ = ln.Close()
		wg.Wait()
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			local, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(src net.Conn) {
				defer wg.Done()
				defer src.Close()
				remote, err := dial(ctx, "tcp", target)
				if err != nil {
					return
				}
				defer remote.Close()
				go func() {
					_, _ = io.Copy(remote, src)
					_ = remote.Close()
				}()
				_, _ = io.Copy(src, remote)
			}(local)
		}
	}()
	return ln.Addr().String(), closeAll, nil
}
