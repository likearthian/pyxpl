package database

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// A discovery pass reuses a single connection. Interactive lookups use a
// separate reader so a slow background table cannot block the Inspector.
type metadataReader struct {
	connection Connection
	db         *sql.DB
	pg         *pgx.Conn
	cleanup    func()
	openErr    error
}

func (r *metadataReader) close() {
	if r.pg != nil {
		r.pg.Close(context.Background())
	}
	if r.db != nil && r.connection.Preset != "duckdb" {
		r.db.Close()
	}
	if r.cleanup != nil {
		r.cleanup()
	}
}

func (r *metadataReader) table(parent context.Context, schema, table string) (Metadata, error) {
	c := r.connection
	if schema == "" || table == "" || strings.ContainsRune(schema+table, 0) {
		return Metadata{}, errors.New("choose a table or view")
	}
	limit := 30 * time.Second
	if c.adobe() {
		limit = 2 * time.Minute
	}
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	if c.Preset == "bigquery" {
		p, err := bigQueryPreview(ctx, c, schema, table, false)
		return Metadata{Columns: p.Columns, Description: p.Description, EstimatedRows: p.EstimatedRows, PartitionCount: p.PartitionCount, Partitioning: p.Partitioning, Clustering: p.Clustering}, err
	}
	if r.db == nil && r.pg == nil {
		switch c.Preset {
		case "sqlite":
			r.db, r.openErr = openSQLiteDB(ctx, c.Path, true)
		case "duckdb":
			r.db, r.cleanup, r.openErr = openDuckDB(ctx, c.Path)
		case "mysql":
			r.db, r.cleanup, r.openErr = openMySQLDB(ctx, c)
		default:
			r.pg, r.cleanup, r.openErr = connect(ctx, c)
		}
		if r.openErr != nil {
			return Metadata{}, r.openErr
		}
	}
	if r.pg != nil {
		if r.pg.IsClosed() {
			r.openErr = errors.New("catalog connection closed")
			return Metadata{}, r.openErr
		}
		if c.adobe() {
			return adobeMetadata(ctx, r.pg, schema, table)
		}
		return postgresMetadata(ctx, r.pg, schema, table)
	}
	return sqlMetadata(ctx, r.db, c.Preset, schema, table)
}

func adobeMetadata(ctx context.Context, conn *pgx.Conn, schema, table string) (Metadata, error) {
	rows, err := conn.Query(ctx, "SELECT * FROM "+pgx.Identifier{schema, table}.Sanitize()+" WHERE 1=0")
	if err != nil {
		return Metadata{}, err
	}
	preview := rowSchema(conn, rows)
	rows.Close()
	if rows.Err() != nil {
		return Metadata{}, rows.Err()
	}
	expandAdobeColumns(ctx, conn, schema, table, &preview)
	m := Metadata{Columns: preview.Columns}
	for _, col := range m.Columns {
		if col.Parent == "" && col.NativeType == "" {
			m.Note = "Spark types partially or entirely unavailable. Showing available column metadata."
			break
		}
	}
	return m, nil
}

// Retain a previous Spark hierarchy only when the ordered wire schema matches.
func preserveAdobeTypes(m *Metadata, old Metadata) {
	var roots []Column
	for _, c := range old.Columns {
		if c.Parent == "" {
			roots = append(roots, c)
		}
	}
	i := 0
	for _, c := range m.Columns {
		if c.Parent != "" {
			continue
		}
		if i >= len(roots) || roots[i].Name != c.Name || roots[i].NativeType != c.Type || c.NativeType != "" {
			return
		}
		i++
	}
	if i > 0 && i == len(roots) {
		m.Columns = old.Columns
		m.Note = "Spark type lookup unavailable. Showing previously cached types."
	}
}

func postgresMetadata(ctx context.Context, conn *pgx.Conn, schema, table string) (Metadata, error) {
	var m Metadata
	const columns = `SELECT a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod),
 CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END,coalesce(pg_get_expr(d.adbin,d.adrelid),''),
 EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=a.attrelid AND k.contype='p' AND a.attnum=ANY(k.conkey)),
 EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=a.attrelid AND k.contype='f' AND a.attnum=ANY(k.conkey)),
 coalesce(col_description(a.attrelid,a.attnum),'')
 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
 WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`
	ref := pgx.Identifier{schema, table}.Sanitize()
	rows, err := conn.Query(ctx, columns, ref)
	if err != nil {
		basic, e := conn.Query(ctx, "SELECT * FROM "+ref+" WHERE 1=0")
		if e != nil {
			return m, err
		}
		m.Columns = rowSchema(conn, basic).Columns
		basic.Close()
		m.Note = "Extended PostgreSQL catalog details unavailable."
		return m, basic.Err()
	}
	defer rows.Close()
	for rows.Next() {
		var c Column
		if err := rows.Scan(&c.Name, &c.Type, &c.Nullable, &c.Default, &c.PrimaryKey, &c.ForeignKey, &c.Description); err != nil {
			return m, err
		}
		m.Columns = append(m.Columns, c)
	}
	if rows.Err() != nil {
		return m, rows.Err()
	}
	if len(m.Columns) == 0 {
		return m, errors.New("table not found or has no visible columns")
	}
	var estimate int64
	var kind string
	err = conn.QueryRow(ctx, `SELECT reltuples::bigint,relkind::text,coalesce(obj_description(oid,'pg_class'),''),
 ARRAY(SELECT pg_get_indexdef(indexrelid) FROM pg_index WHERE indrelid=c.oid),
 ARRAY(SELECT pg_get_constraintdef(k.oid,true) FROM pg_constraint k WHERE k.conrelid=c.oid)
 FROM pg_class c WHERE c.oid=to_regclass($1)`, ref).Scan(&estimate, &kind, &m.Description, &m.Indexes, &m.Constraints)
	if err != nil {
		m.Note = "Extended table properties unavailable."
		return m, nil
	}
	if estimate >= 0 {
		n := uint64(estimate)
		m.EstimatedRows = &n
	}
	if kind == "v" || kind == "m" {
		var definition string
		if conn.QueryRow(ctx, "SELECT pg_get_viewdef(to_regclass($1),true)", ref).Scan(&definition) == nil {
			prefix := "CREATE VIEW "
			if kind == "m" {
				prefix = "CREATE MATERIALIZED VIEW "
			}
			m.DDL = prefix + ref + " AS\n" + definition
		}
	}
	return m, nil
}

func sqlMetadata(ctx context.Context, db *sql.DB, engine, schema, table string) (Metadata, error) {
	var m Metadata
	var rows *sql.Rows
	var err error
	switch engine {
	case "sqlite":
		rows, err = db.QueryContext(ctx, `SELECT name,type,CASE WHEN [notnull] OR pk THEN 'NO' ELSE 'YES' END,coalesce(dflt_value,''),pk>0,
  EXISTS(SELECT 1 FROM pragma_foreign_key_list(?,?) f WHERE f.[from]=x.name)
  FROM pragma_table_xinfo(?,?) x WHERE hidden<>1 ORDER BY cid`, table, schema, table, schema)
	case "mysql":
		rows, err = db.QueryContext(ctx, `SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,coalesce(COLUMN_DEFAULT,''),COLUMN_KEY='PRI',
  EXISTS(SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA=c.TABLE_SCHEMA AND k.TABLE_NAME=c.TABLE_NAME AND k.COLUMN_NAME=c.COLUMN_NAME AND k.REFERENCED_TABLE_NAME IS NOT NULL)
  FROM information_schema.COLUMNS c WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`, schema, table)
	case "duckdb":
		// The native DuckDB adapter accepts SQL text without bound arguments.
		literal := func(v string) string { return "'" + strings.ReplaceAll(v, "'", "''") + "'" }
		filter := "database_name=current_database() AND schema_name=" + literal(schema)
		rows, err = db.QueryContext(ctx, "SELECT sql FROM duckdb_tables() WHERE "+filter+" AND table_name="+literal(table)+" UNION ALL SELECT sql FROM duckdb_views() WHERE "+filter+" AND view_name="+literal(table))
		if err == nil {
			if rows.Next() {
				_ = rows.Scan(&m.DDL)
			}
			rows.Close()
		}
		rows, err = db.QueryContext(ctx, "SELECT * FROM "+quoteTableRef(engine, schema, table)+" WHERE 1=0")
		if err != nil {
			return m, err
		}
		defer rows.Close()
		basic, e := sqlRowSchema(rows)
		m.Columns = basic.Columns
		return m, e
	default:
		return m, fmt.Errorf("unknown schema provider %q", engine)
	}
	if err != nil {
		return m, err
	}
	defer rows.Close()
	for rows.Next() {
		var c Column
		if err := rows.Scan(&c.Name, &c.Type, &c.Nullable, &c.Default, &c.PrimaryKey, &c.ForeignKey); err != nil {
			return m, err
		}
		m.Columns = append(m.Columns, c)
	}
	if err := rows.Err(); err != nil {
		return m, err
	}
	if len(m.Columns) == 0 {
		return m, errors.New("table not found or has no visible columns")
	}
	if engine == "sqlite" {
		_ = db.QueryRowContext(ctx, "SELECT sql FROM "+quoteDouble(schema)+".sqlite_schema WHERE name=? AND type IN ('table','view')", table).Scan(&m.DDL)
		idx, e := db.QueryContext(ctx, "SELECT name FROM pragma_index_list(?,?) ORDER BY name", table, schema)
		if e == nil {
			defer idx.Close()
			for idx.Next() {
				var name string
				if idx.Scan(&name) == nil {
					m.Indexes = append(m.Indexes, name)
				}
			}
		}
	} else {
		_ = db.QueryRowContext(ctx, "SELECT TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?", schema, table).Scan(&m.EstimatedRows, &m.Description)
		ddl, e := db.QueryContext(ctx, "SHOW CREATE TABLE "+quoteTableRef(engine, schema, table))
		if e == nil {
			defer ddl.Close()
			names, _ := ddl.Columns()
			if len(names) >= 2 && ddl.Next() {
				dest := make([]any, len(names))
				for i := range dest {
					dest[i] = new(any)
				}
				dest[1] = &m.DDL
				_ = ddl.Scan(dest...)
			}
		}
	}
	return m, nil
}
