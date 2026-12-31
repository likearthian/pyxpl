package database

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestSQLiteLifecycle(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "sample.sqlite")
	var svc Service

	if err := svc.CreateSQLite(ctx, path); err != nil {
		t.Fatalf("CreateSQLite: %v", err)
	}
	if err := svc.CreateSQLite(ctx, path); err == nil {
		t.Fatal("expected CreateSQLite to refuse overwriting an existing file")
	}

	conn := Connection{Preset: "sqlite", Path: path}
	if err := svc.TestDatabaseConnection(ctx, conn); err != nil {
		t.Fatalf("TestDatabaseConnection: %v", err)
	}

	var queries Queries
	defer queries.StopQueries()

	if _, err := queries.RunSQL(ctx, "tab-1", conn, "", "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)", "write"); err != nil {
		t.Fatalf("create table: %v", err)
	}
	if _, err := queries.RunSQL(ctx, "tab-1", conn, "", "INSERT INTO items (id, name) VALUES (1, 'alpha'), (2, 'beta')", "write"); err != nil {
		t.Fatalf("insert rows: %v", err)
	}

	tables, err := svc.DatabaseTables(ctx, conn)
	if err != nil {
		t.Fatalf("DatabaseTables: %v", err)
	}
	if len(tables) != 1 || tables[0].Schema != "main" || tables[0].Name != "items" || tables[0].Kind != "r" {
		t.Fatalf("unexpected tables: %+v", tables)
	}

	preview, err := svc.DatabasePreview(ctx, conn, "main", "items", true)
	if err != nil {
		t.Fatalf("DatabasePreview: %v", err)
	}
	if len(preview.Columns) != 2 || len(preview.Rows) != 2 {
		t.Fatalf("unexpected preview: %+v", preview)
	}

	var csv bytes.Buffer
	if err := queries.ExecuteExport(ctx, "tab-1", conn, "", "SELECT id, name FROM items ORDER BY id", "csv", &csv); err != nil {
		t.Fatalf("ExecuteExport csv: %v", err)
	}
	if !strings.Contains(csv.String(), "1,alpha") || !strings.Contains(csv.String(), "2,beta") {
		t.Fatalf("unexpected CSV output: %q", csv.String())
	}
}

func TestMySQLConfigAndQuoting(t *testing.T) {
	conf, err := mysqlConfig(Connection{
		Preset:   "mysql",
		Host:     "localhost",
		Port:     3306,
		Database: "analytics",
		User:     "reader",
		Password: "secret",
		SSLMode:  "verify-full",
	})
	if err != nil {
		t.Fatalf("mysqlConfig: %v", err)
	}
	if conf.TLSConfig != "true" || !conf.MultiStatements {
		t.Fatalf("unexpected mysql config: tls=%q multi=%v", conf.TLSConfig, conf.MultiStatements)
	}

	if got := quoteTableRef("mysql", "app`db", "user`data"); got != "`app``db`.`user``data`" {
		t.Fatalf("unexpected MySQL quoting: %s", got)
	}
	if got := quoteTableRef("sqlite", "main", `my"table`); got != `"main"."my""table"` {
		t.Fatalf("unexpected SQLite quoting: %s", got)
	}
	if !mysqlBinaryType("VARBINARY") || mysqlBinaryType("TEXT") {
		t.Fatal("mysqlBinaryType classification mismatch")
	}
}
