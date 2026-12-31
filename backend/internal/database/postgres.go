package database

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type Service struct{}

type Connection struct {
	Preset         string        `json:"preset"`
	Path           string        `json:"path,omitempty"`
	Host           string        `json:"host"`
	Port           int           `json:"port"`
	Database       string        `json:"database"`
	User           string        `json:"user"`
	Password       string        `json:"password"`
	SSLMode        string        `json:"sslMode"`
	AutoJSON       bool          `json:"autoJSON"`
	Project        string        `json:"project"`
	Dataset        string        `json:"dataset"`
	Auth           string        `json:"auth"`
	CredentialFile string        `json:"credentialFile"`
	Tunnel         *TunnelConfig `json:"tunnel,omitempty"`
}

type Table struct {
	Schema string `json:"schema"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
}

type Column struct {
	NativeType  string `json:"nativeType,omitempty"`
	Nullable    string `json:"nullable,omitempty"`
	Default     string `json:"default,omitempty"`
	PrimaryKey  bool   `json:"primaryKey,omitempty"`
	ForeignKey  bool   `json:"foreignKey,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Description string `json:"description,omitempty"`
	Parent      string `json:"parent,omitempty"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Repeated    bool   `json:"repeated,omitempty"`
}

type Preview struct {
	Partitioning   string     `json:"partitioning,omitempty"`
	Clustering     []string   `json:"clustering,omitempty"`
	DDL            string     `json:"ddl,omitempty"`
	EstimatedRows  *uint64    `json:"estimatedRows,omitempty"`
	Description    string     `json:"description,omitempty"`
	Nulls          []int      `json:"nulls,omitempty"`
	PartitionCount *int64     `json:"partitionCount,omitempty"`
	Columns        []Column   `json:"columns"`
	Rows           [][]string `json:"rows"`
	Limited        bool       `json:"limited"`
}

func (c Connection) adobe() bool {
	return c.Preset == "adobe" || strings.HasSuffix(strings.ToLower(c.Host), ".platform-query.adobe.io")
}

func (c Connection) config() (*pgx.ConnConfig, error) {
	c.Host = strings.TrimSpace(c.Host)
	if c.Preset != "postgres" && c.Preset != "adobe" {
		return nil, fmt.Errorf("choose a connection preset")
	}
	if c.Host == "" || strings.TrimSpace(c.Database) == "" || strings.TrimSpace(c.User) == "" {
		return nil, fmt.Errorf("enter a host, database, and user")
	}
	if c.Port < 1 || c.Port > 65535 {
		return nil, fmt.Errorf("enter a port between 1 and 65535")
	}
	switch c.SSLMode {
	case "require", "verify-ca", "verify-full":
	case "disable", "prefer":
		if c.adobe() {
			return nil, fmt.Errorf("Adobe Query Service requires SSL")
		}
	default:
		return nil, fmt.Errorf("choose an SSL mode")
	}
	endpoint := url.URL{
		Scheme: "postgres", Host: net.JoinHostPort(c.Host, strconv.Itoa(c.Port)),
		Path: "/" + c.Database, User: url.UserPassword(c.User, c.Password),
		RawQuery: url.Values{"sslmode": {c.SSLMode}, "application_name": {"PyXPL"}}.Encode(),
	}
	config, err := pgx.ParseConfig(endpoint.String())
	if err != nil {
		return nil, fmt.Errorf("invalid PostgreSQL connection settings")
	}
	config.DefaultQueryExecMode = pgx.QueryExecModeExec
	config.RuntimeParams["standard_conforming_strings"] = "on"
	return config, nil
}

func connect(ctx context.Context, c Connection) (*pgx.Conn, func(), error) {
	config, err := c.config()
	if err != nil {
		return nil, func() {}, err
	}
	dial, closeTunnel, err := openTunnelDialer(ctx, c.Tunnel)
	if err != nil {
		return nil, func() {}, err
	}
	if dial != nil {
		config.DialFunc = func(dialCtx context.Context, network, addr string) (net.Conn, error) {
			return dial(dialCtx, network, addr)
		}
	}
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		closeTunnel()
		// Connection errors can contain values supplied as credentials.
		return nil, func() {}, fmt.Errorf("connection failed; check the endpoint, credentials, and SSL mode")
	}
	return conn, closeTunnel, nil
}

func (Service) TestDatabaseConnection(ctx context.Context, c Connection) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	if c.Preset == "bigquery" {
		_, err := listBigQueryDatasets(ctx, c, true)
		return err
	}
	if c.Preset == "sqlite" {
		db, err := openSQLiteDB(ctx, c.Path, true)
		if err != nil {
			return err
		}
		return db.Close()
	}
	if c.Preset == "mysql" {
		db, closeTunnel, err := openMySQLDB(ctx, c)
		if err != nil {
			return err
		}
		defer closeTunnel()
		return db.Close()
	}
	if c.Preset == "duckdb" {
		_, closeDB, err := openDuckDB(ctx, c.Path)
		if err != nil {
			return err
		}
		closeDB()
		return nil
	}
	conn, closeTunnel, err := connect(ctx, c)
	if err != nil {
		return err
	}
	defer closeTunnel()
	return conn.Close(ctx)
}

func (Service) DatabaseTables(ctx context.Context, c Connection) ([]Table, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	switch c.Preset {
	case "sqlite":
		return sqliteTables(ctx, c)
	case "mysql":
		return mysqlTables(ctx, c)
	case "duckdb":
		return duckdbTables(ctx, c)
	}
	conn, closeTunnel, err := connect(ctx, c)
	if err != nil {
		return nil, err
	}
	defer closeTunnel()
	defer conn.Close(ctx)
	rows, err := conn.Query(ctx, `SELECT n.nspname, c.relname, c.relkind::text
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'
ORDER BY n.nspname, c.relname LIMIT 10001`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tables := []Table{}
	for rows.Next() {
		if len(tables) == 10000 {
			return nil, fmt.Errorf("catalog exceeds the 10,000 table and view display limit")
		}
		var table Table
		if err := rows.Scan(&table.Schema, &table.Name, &table.Kind); err != nil {
			return nil, err
		}
		tables = append(tables, table)
	}
	return tables, rows.Err()
}

func (Service) DatabasePreview(ctx context.Context, c Connection, schema, table string, includeRows bool) (Preview, error) {
	if schema == "" || table == "" || strings.ContainsRune(schema+table, 0) {
		return Preview{}, fmt.Errorf("choose a table or view")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	switch c.Preset {
	case "bigquery":
		return bigQueryPreview(ctx, c, schema, table, includeRows)
	case "sqlite":
		return sqlitePreview(ctx, c, schema, table, includeRows)
	case "mysql":
		return mysqlPreview(ctx, c, schema, table, includeRows)
	case "duckdb":
		return duckdbPreview(ctx, c, schema, table, includeRows)
	}
	conn, closeTunnel, err := connect(ctx, c)
	if err != nil {
		return Preview{}, err
	}
	defer closeTunnel()
	defer conn.Close(ctx)
	if includeRows && c.adobe() && c.AutoJSON {
		if _, err := conn.Exec(ctx, "SET auto_to_json = true"); err != nil {
			return Preview{}, err
		}
	}
	const maxRows = 50
	query := "SELECT * FROM " + (pgx.Identifier{schema, table}).Sanitize()
	if includeRows {
		query += " LIMIT " + strconv.Itoa(maxRows+1)
	} else {
		query += " WHERE 1=0"
	}
	rows, err := conn.Query(ctx, query)
	if err != nil {
		return Preview{}, err
	}
	preview, err := readRows(conn, rows, maxRows)
	if err != nil {
		return Preview{}, err
	}
	if !includeRows && c.adobe() {
		expandAdobeColumns(ctx, conn, schema, table, &preview)
	}
	return preview, nil
}

func readRows(conn *pgx.Conn, rows pgx.Rows, maxRows int) (Preview, error) {
	defer rows.Close()
	preview := rowSchema(conn, rows)
	const maxBytes = 2 << 20
	bytes := 0
	for rows.Next() {
		values := rows.RawValues()
		for _, value := range values {
			bytes += len(value) + 1
		}
		if len(preview.Rows) == maxRows || bytes > maxBytes {
			preview.Limited = true
			break
		}
		record := make([]string, len(values))
		for i, value := range values {
			if value == nil {
				preview.Nulls = append(preview.Nulls, len(preview.Rows)*len(values)+i)
				record[i] = "NULL"
			} else {
				record[i] = strings.ToValidUTF8(string(value), "�")
			}
		}
		preview.Rows = append(preview.Rows, record)
	}
	return preview, rows.Err()
}
func rowSchema(conn *pgx.Conn, rows pgx.Rows) Preview {
	preview := Preview{Rows: [][]string{}, Columns: []Column{}}
	for _, field := range rows.FieldDescriptions() {
		dataType := fmt.Sprintf("OID %d", field.DataTypeOID)
		if typ, ok := conn.TypeMap().TypeForOID(field.DataTypeOID); ok {
			dataType = typ.Name
		}
		preview.Columns = append(preview.Columns, Column{Name: field.Name, Type: dataType})
	}
	return preview
}
