package database

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/go-sql-driver/mysql"
	_ "modernc.org/sqlite"
)

func quoteDouble(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

func quoteBacktick(name string) string {
	return "`" + strings.ReplaceAll(name, "`", "``") + "`"
}

func quoteTableRef(preset, schema, table string) string {
	if preset == "mysql" {
		if schema != "" {
			return quoteBacktick(schema) + "." + quoteBacktick(table)
		}
		return quoteBacktick(table)
	}
	if schema != "" {
		return quoteDouble(schema) + "." + quoteDouble(table)
	}
	return quoteDouble(table)
}

func mysqlBinaryType(name string) bool {
	switch strings.ToUpper(name) {
	case "BLOB", "TINYBLOB", "MEDIUMBLOB", "LONGBLOB", "BINARY", "VARBINARY", "GEOMETRY", "BIT":
		return true
	}
	return false
}

func formatSQLValue(preset, typeName string, value any) *string {
	if value == nil {
		return nil
	}
	var text string
	switch v := value.(type) {
	case []byte:
		if preset == "mysql" && mysqlBinaryType(typeName) {
			text = fmt.Sprintf("[%d bytes]", len(v))
		} else if preset == "sqlite" && strings.Contains(strings.ToUpper(typeName), "BLOB") {
			text = fmt.Sprintf("[%d bytes]", len(v))
		} else {
			text = strings.ToValidUTF8(string(v), "")
		}
	case string:
		text = strings.ToValidUTF8(v, "")
	default:
		text = strings.ToValidUTF8(fmt.Sprint(v), "")
	}
	return &text
}

func readSQLPreview(preset string, rows *sql.Rows, maxRows int) (Preview, error) {
	defer rows.Close()
	preview, err := sqlRowSchema(rows)
	if err != nil {
		return Preview{}, err
	}
	const maxBytes = 2 << 20
	bytes := 0
	scan := make([]any, len(preview.Columns))
	dest := make([]any, len(preview.Columns))
	for i := range scan {
		dest[i] = &scan[i]
	}
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return Preview{}, err
		}
		if len(preview.Rows) == maxRows || bytes > maxBytes {
			preview.Limited = true
			break
		}
		record := make([]string, len(preview.Columns))
		for i, col := range preview.Columns {
			v := formatSQLValue(preset, col.Type, scan[i])
			if v == nil {
				bytes += 1
				preview.Nulls = append(preview.Nulls, len(preview.Rows)*len(preview.Columns)+i)
				record[i] = "NULL"
			} else {
				bytes += len(*v) + 1
				record[i] = *v
			}
		}
		preview.Rows = append(preview.Rows, record)
	}
	return preview, rows.Err()
}

func sqlRowSchema(rows *sql.Rows) (Preview, error) {
	types, err := rows.ColumnTypes()
	if err != nil {
		return Preview{}, err
	}
	preview := Preview{Rows: [][]string{}, Columns: make([]Column, 0, len(types))}
	for _, ct := range types {
		preview.Columns = append(preview.Columns, Column{Name: ct.Name(), Type: ct.DatabaseTypeName()})
	}
	return preview, nil
}

func (q *Queries) collectSQLResult(preset string, rows *sql.Rows) (SQLResult, error) {
	defer rows.Close()
	schema, err := sqlRowSchema(rows)
	if err != nil {
		return SQLResult{}, err
	}
	result := SQLResult{Preview: schema}
	var first [][]*string
	var disk *resultFile
	defer func() {
		if disk != nil {
			disk.close()
		}
	}()
	scan := make([]any, len(schema.Columns))
	dest := make([]any, len(schema.Columns))
	for i := range scan {
		dest[i] = &scan[i]
	}
	size := 0
	for rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return SQLResult{}, err
		}
		row := make([]*string, len(schema.Columns))
		for i, col := range schema.Columns {
			v := formatSQLValue(preset, col.Type, scan[i])
			if v == nil {
				size += 1
			} else {
				size += len(*v) + 1
			}
			row[i] = v
		}
		if disk == nil && (len(first) >= batchRows || size > 2<<20 && len(first) >= blockRows) {
			file, err := os.CreateTemp("", "pyxpl-result-*")
			if err != nil {
				return SQLResult{}, err
			}
			disk = &resultFile{file: file, writer: bufio.NewWriter(file)}
			for i, r := range first {
				if err := disk.appendRow(int64(i), r); err != nil {
					return SQLResult{}, err
				}
			}
			first = first[:blockRows]
		}
		if disk != nil {
			if err := disk.appendRow(result.Total, row); err != nil {
				return SQLResult{}, err
			}
		} else {
			first = append(first, row)
		}
		result.Total++
	}
	if err := rows.Err(); err != nil {
		return SQLResult{}, err
	}
	for _, row := range first {
		appendRecord(&result.Preview, row)
	}
	result.Message = fmt.Sprintf("SELECT %d", result.Total)
	if disk == nil {
		return result, nil
	}
	if err := disk.writer.Flush(); err != nil {
		return SQLResult{}, err
	}
	source := &resultSource{fetch: disk.fetch, close: disk.close}
	disk = nil
	return q.keep(result, source), nil
}

func (q *Queries) execSQLDB(ctx context.Context, db *sql.DB, preset, sqlText, mode string) (SQLResult, error) {
	if mode == "read" && preset != "duckdb" {
		tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return SQLResult{}, err
		}
		defer tx.Rollback()
		rows, err := tx.QueryContext(ctx, sqlText)
		if err != nil {
			return SQLResult{}, err
		}
		return q.collectSQLResult(preset, rows)
	}
	if mode == "write" {
		res, err := db.ExecContext(ctx, sqlText)
		if err != nil {
			return SQLResult{}, err
		}
		affected, _ := res.RowsAffected()
		return SQLResult{
			Preview: Preview{Columns: []Column{}, Rows: [][]string{}},
			Message: fmt.Sprintf("%d rows affected", affected),
		}, nil
	}
	rows, err := db.QueryContext(ctx, sqlText)
	if err != nil {
		return SQLResult{}, err
	}
	return q.collectSQLResult(preset, rows)
}

func openSQLiteDB(ctx context.Context, path string, requireExists bool) (*sql.DB, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, errors.New("choose a SQLite database file")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("database path: %w", err)
	}
	if requireExists {
		info, err := os.Stat(abs)
		if err != nil {
			return nil, fmt.Errorf("open SQLite file: %w", err)
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("choose a regular SQLite database file")
		}
	}
	db, err := sql.Open("sqlite", abs)
	if err != nil {
		return nil, fmt.Errorf("open SQLite: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("open SQLite: %w", err)
	}
	_, _ = db.ExecContext(ctx, "PRAGMA busy_timeout = 5000")
	return db, nil
}

// CreateSQLite creates an empty, initialized SQLite database and never replaces an existing file.
func (Service) CreateSQLite(ctx context.Context, path string) (err error) {
	if err = ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(path) == "" {
		return errors.New("choose a filename for the new SQLite database")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("database path: %w", err)
	}
	file, err := os.OpenFile(abs, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if os.IsExist(err) {
		return errors.New("a file already exists at this path; use Browse to open it or choose a different name")
	}
	if err != nil {
		return fmt.Errorf("create SQLite file: %w", err)
	}
	created, statErr := file.Stat()
	defer func() {
		if err == nil || statErr != nil {
			return
		}
		if current, e := os.Stat(abs); e == nil && os.SameFile(created, current) {
			_ = os.Remove(abs)
		}
	}()
	if err = file.Close(); err != nil {
		return fmt.Errorf("close new SQLite file: %w", err)
	}
	if statErr != nil {
		return fmt.Errorf("inspect new SQLite file: %w", statErr)
	}
	db, err := openSQLiteDB(ctx, abs, false)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx, "PRAGMA user_version = 0")
	closeErr := db.Close()
	if err != nil {
		return fmt.Errorf("initialize SQLite database: %w", err)
	}
	if closeErr != nil {
		return fmt.Errorf("close SQLite database: %w", closeErr)
	}
	return nil
}

func sqliteTables(ctx context.Context, c Connection) ([]Table, error) {
	db, err := openSQLiteDB(ctx, c.Path, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SELECT 'main', name, CASE type WHEN 'view' THEN 'v' ELSE 'r' END
FROM sqlite_master
WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
ORDER BY name LIMIT 10001`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tables := []Table{}
	for rows.Next() {
		if len(tables) == 10000 {
			return nil, errors.New("catalog exceeds the 10,000 table and view display limit")
		}
		var table Table
		if err := rows.Scan(&table.Schema, &table.Name, &table.Kind); err != nil {
			return nil, err
		}
		tables = append(tables, table)
	}
	return tables, rows.Err()
}

func sqlitePreview(ctx context.Context, c Connection, schema, table string, includeRows bool) (Preview, error) {
	db, err := openSQLiteDB(ctx, c.Path, true)
	if err != nil {
		return Preview{}, err
	}
	defer db.Close()
	const maxRows = 50
	query := "SELECT * FROM " + quoteTableRef("sqlite", schema, table)
	if includeRows {
		query += " LIMIT " + strconv.Itoa(maxRows+1)
	} else {
		query += " WHERE 1=0"
	}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return Preview{}, err
	}
	preview, err := readSQLPreview("sqlite", rows, maxRows)
	if err == nil && !includeRows && schema == "main" {
		_ = db.QueryRowContext(ctx, "SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table','view')", table).Scan(&preview.DDL)
	}
	return preview, err
}

func mysqlConfig(c Connection) (*mysql.Config, error) {
	host := strings.TrimSpace(c.Host)
	if host == "" || strings.TrimSpace(c.Database) == "" || strings.TrimSpace(c.User) == "" {
		return nil, errors.New("enter a host, database, and user")
	}
	if c.Port < 1 || c.Port > 65535 {
		return nil, errors.New("enter a port between 1 and 65535")
	}
	tlsMode := ""
	switch c.SSLMode {
	case "true", "preferred", "skip-verify", "false":
		tlsMode = c.SSLMode
	case "verify-full", "verify-ca":
		tlsMode = "true"
	case "require":
		tlsMode = "skip-verify"
	case "prefer":
		tlsMode = "preferred"
	case "disable":
		tlsMode = "false"
	default:
		return nil, errors.New("choose a MySQL TLS mode")
	}
	conf := mysql.NewConfig()
	conf.User = c.User
	conf.Passwd = c.Password
	conf.Net = "tcp"
	conf.Addr = net.JoinHostPort(host, strconv.Itoa(c.Port))
	conf.DBName = c.Database
	conf.TLSConfig = tlsMode
	conf.MultiStatements = true
	conf.Params = map[string]string{"charset": "utf8mb4"}
	return conf, nil
}

func openMySQLDB(ctx context.Context, c Connection) (*sql.DB, func(), error) {
	conf, err := mysqlConfig(c)
	if err != nil {
		return nil, func() {}, err
	}
	closeAll := func() {}
	if c.Tunnel.active() {
		dial, closeTunnel, err := openTunnelDialer(ctx, c.Tunnel)
		if err != nil {
			return nil, func() {}, err
		}
		localAddr, closeForward, err := openLocalForward(ctx, dial, conf.Addr)
		if err != nil {
			closeTunnel()
			return nil, func() {}, err
		}
		conf.Addr = localAddr
		closeAll = func() {
			closeForward()
			closeTunnel()
		}
	}
	db, err := sql.Open("mysql", conf.FormatDSN())
	if err != nil {
		closeAll()
		return nil, func() {}, fmt.Errorf("open MySQL: %w", err)
	}
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		closeAll()
		return nil, func() {}, errors.New("connection failed; check the endpoint, credentials, and TLS mode")
	}
	return db, closeAll, nil
}

func mysqlTables(ctx context.Context, c Connection) ([]Table, error) {
	db, closeTunnel, err := openMySQLDB(ctx, c)
	if err != nil {
		return nil, err
	}
	defer closeTunnel()
	defer db.Close()
	rows, err := db.QueryContext(ctx, `SELECT table_schema, table_name,
CASE table_type WHEN 'VIEW' THEN 'v' ELSE 'r' END
FROM information_schema.tables
WHERE table_schema NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
ORDER BY table_schema, table_name LIMIT 10001`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tables := []Table{}
	for rows.Next() {
		if len(tables) == 10000 {
			return nil, errors.New("catalog exceeds the 10,000 table and view display limit")
		}
		var table Table
		if err := rows.Scan(&table.Schema, &table.Name, &table.Kind); err != nil {
			return nil, err
		}
		tables = append(tables, table)
	}
	return tables, rows.Err()
}

func mysqlPreview(ctx context.Context, c Connection, schema, table string, includeRows bool) (Preview, error) {
	db, closeTunnel, err := openMySQLDB(ctx, c)
	if err != nil {
		return Preview{}, err
	}
	defer closeTunnel()
	defer db.Close()
	const maxRows = 50
	query := "SELECT * FROM " + quoteTableRef("mysql", schema, table)
	if includeRows {
		query += " LIMIT " + strconv.Itoa(maxRows+1)
	} else {
		query += " WHERE 1=0"
	}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return Preview{}, err
	}
	return readSQLPreview("mysql", rows, maxRows)
}

func duckdbTables(ctx context.Context, c Connection) ([]Table, error) {
	db, closeDB, err := openDuckDB(ctx, c.Path)
	if err != nil {
		return nil, err
	}
	defer closeDB()
	rows, err := db.QueryContext(ctx, `SELECT table_schema, table_name,
CASE table_type WHEN 'VIEW' THEN 'v' ELSE 'r' END
FROM information_schema.tables
WHERE table_catalog = current_database()
ORDER BY table_schema, table_name LIMIT 10001`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tables := []Table{}
	for rows.Next() {
		if len(tables) == 10000 {
			return nil, errors.New("catalog exceeds the 10,000 table and view display limit")
		}
		var table Table
		if err := rows.Scan(&table.Schema, &table.Name, &table.Kind); err != nil {
			return nil, err
		}
		tables = append(tables, table)
	}
	return tables, rows.Err()
}

func duckdbPreview(ctx context.Context, c Connection, schema, table string, includeRows bool) (Preview, error) {
	db, closeDB, err := openDuckDB(ctx, c.Path)
	if err != nil {
		return Preview{}, err
	}
	defer closeDB()
	const maxRows = 50
	query := "SELECT * FROM " + quoteTableRef("duckdb", schema, table)
	if includeRows {
		query += " LIMIT " + strconv.Itoa(maxRows+1)
	} else {
		query += " WHERE 1=0"
	}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return Preview{}, err
	}
	return readSQLPreview("duckdb", rows, maxRows)
}
