package database

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDiscoveryPersistsOnlySchema(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	file := filepath.Join(root, "test.db")
	db, err := openSQLiteDB(ctx, file, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{"CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'unknown')", "CREATE INDEX by_name ON items(name)", "INSERT INTO items(name) VALUES ('private-row')"} {
		if _, err = db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	r := SchemaRequest{Profile: "profile", Connection: Connection{Preset: "sqlite", Path: file, Password: "private-password", Tunnel: &TunnelConfig{SSHPassword: "private-key"}}, Kind: "tables", Discover: true}
	p := NewIntrospector(root)
	defer StopIntrospection(p)
	v, err := p.InspectDatabase(ctx, r)
	if err != nil || len(v.Tables) != 1 {
		t.Fatal(v, err)
	}
	p.workers.Wait()
	path := p.cachePath(r.Profile)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"private-row", "private-key", "private-password", file} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("data leaked to schema cache")
		}
	}
	if err = p.ReleaseCatalog(r.Profile, false); err != nil {
		t.Fatal(err)
	}
	r.Kind, r.Schema, r.Table = "columns", "main", "items"
	m, err := p.InspectDatabase(ctx, r)
	if err != nil || !m.FromCache || len(m.Columns) != 2 || !m.Columns[0].PrimaryKey || m.Columns[1].Nullable != "NO" || len(m.Indexes) != 1 || !strings.Contains(m.DDL, "CREATE TABLE") {
		t.Fatal(m, err)
	}
	db, err = openSQLiteDB(ctx, file, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "ALTER TABLE items ADD COLUMN price REAL"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	r.Refresh = true
	m, err = p.InspectDatabase(ctx, r)
	if err != nil || m.FromCache || len(m.Columns) != 3 {
		t.Fatal(m, err)
	}
	if err = p.ReleaseCatalog(r.Profile, true); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("snapshot still on disk")
	}
}

func TestCatalogCancellationAndExpiry(t *testing.T) {
	p := NewIntrospector(t.TempDir())
	defer StopIntrospection(p)
	r := SchemaRequest{Profile: "example", Kind: "columns"}
	s, err := p.cache(r)
	if err != nil {
		t.Fatal(err)
	}
	s.snapshot.Entries[r.key()] = Metadata{FetchedAt: time.Now().Add(-cacheTTL)}
	started := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := s.lookup(t.Context(), r, func(ctx context.Context) (Metadata, error) {
			close(started)
			<-ctx.Done()
			return Metadata{}, ctx.Err()
		}, true)
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("expired entry returned")
	}
	if err = p.ReleaseCatalog(r.Profile, true); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(<-done, context.Canceled) {
		t.Fatal("discovery wasn't cancelled")
	}
	if _, err = os.Stat(s.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("late result recreated cache")
	}
}

func TestAdobeTypesSurviveUnavailableLookup(t *testing.T) {
	m := Metadata{Columns: []Column{{Name: "a", Type: "text"}}}
	old := Metadata{Columns: []Column{{Name: "a", Type: "STRUCT", NativeType: "text"}, {Name: "a.b", Parent: "a", Type: "INT"}}}
	preserveAdobeTypes(&m, old)
	if len(m.Columns) != 2 {
		t.Fatal(m)
	}
	m.Columns = []Column{{Name: "renamed", Type: "text"}}
	preserveAdobeTypes(&m, old)
	if len(m.Columns) != 1 {
		t.Fatal("stale schema reused")
	}
}

func TestCatalogBoundAndRecovery(t *testing.T) {
	p := NewIntrospector(t.TempDir())
	defer StopIntrospection(p)
	r := SchemaRequest{Profile: "bounded", Kind: "tables"}
	if err := os.WriteFile(p.cachePath(r.Profile), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := p.cache(r)
	if err != nil || s.warning == "" {
		t.Fatal("damaged snapshot should fall back to live metadata")
	}
	catalog := r.key()
	s.snapshot.Entries[catalog] = Metadata{FetchedAt: time.Now().Add(-time.Hour), Tables: []Table{{Name: "first"}}}
	r.Kind = "columns"
	for i := range maxCachedTables + 4 {
		r.Table = time.Unix(int64(i), 0).String()
		_, err = s.lookup(t.Context(), r, func(context.Context) (Metadata, error) {
			return Metadata{Columns: []Column{{Name: "id"}}}, nil
		}, true)
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(s.snapshot.Entries) != maxCachedTables || len(s.snapshot.Entries[catalog].Tables) != 1 {
		t.Fatal("catalog was evicted or snapshot grew past its limit")
	}
	if err := p.ReleaseCatalog(r.Profile, false); err != nil {
		t.Fatal(err)
	}
	s, err = p.cache(r)
	if err != nil || s.warning != "" || len(s.snapshot.Entries) != maxCachedTables {
		t.Fatal("snapshot did not recover")
	}
	r.Connection.User = "other-user"
	s, err = p.cache(r)
	if err != nil || len(s.snapshot.Entries) != 0 {
		t.Fatal("shared metadata across accounts")
	}
}
