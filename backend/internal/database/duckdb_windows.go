package database

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/ebitengine/purego"
	pduckdb "github.com/fpt/go-pduckdb"
	"golang.org/x/sys/windows"
)

const duckDBVersion = "v2.0.1"

var (
	duckDBOpenMu    sync.Mutex
	duckDBInstallMu sync.Mutex
)

func duckDBAvailable() bool {
	return runtime.GOARCH == "arm64" || runtime.GOARCH == "amd64"
}

func duckDBLibrary(ctx context.Context, cacheDir string, transport *http.Client) (string, error) {
	const maxArchive = 32 << 20
	const maxDLL = 128 << 20
	digest := "8b5a2b23f78f96bcf8b22204629f02f6b49e08383717338c6b5f951874d1f09e"
	if runtime.GOARCH == "amd64" {
		digest = "d51f23831423b82418ee1d9c53bfd64f9fbe4a2c2424fa5b6be3392453c62ce"
	}
	dir, err := filepath.Abs(filepath.Join(cacheDir, "duckdb", duckDBVersion, "windows-"+runtime.GOARCH))
	if err != nil {
		return "", err
	}
	dll := filepath.Join(dir, "duckdb.dll")

	duckDBInstallMu.Lock()
	defer duckDBInstallMu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if info, err := os.Stat(dll); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
		return dll, nil
	} else if err != nil && !os.IsNotExist(err) {
		return "", err
	}

	url := "https://github.com/duckdb/duckdb/releases/download/" + duckDBVersion + "/duckdb-shared-libs-windows-" + runtime.GOARCH + ".tar.gz"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	resp, err := transport.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("DuckDB release download returned HTTP %d", resp.StatusCode)
	}
	archive, err := io.ReadAll(io.LimitReader(resp.Body, maxArchive+1))
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256(archive)
	if len(archive) > maxArchive || hex.EncodeToString(hash[:]) != digest {
		return "", errors.New("DuckDB release archive failed SHA-256 verification")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	if err := extractDuckDBDLL(archive, dll, maxDLL); err != nil {
		return "", err
	}
	return dll, nil
}

func extractDuckDBDLL(archive []byte, destination string, maxSize int64) error {
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		entry, err := tr.Next()
		if err == io.EOF {
			return errors.New("DuckDB release archive is missing duckdb.dll")
		}
		if err != nil {
			return err
		}
		if entry.Name != "duckdb.dll" {
			continue
		}
		if entry.Typeflag != tar.TypeReg || entry.Size <= 0 || entry.Size > maxSize {
			return errors.New("invalid DuckDB DLL in release archive")
		}
		tmp, err := os.CreateTemp(filepath.Dir(destination), ".duckdb-*.tmp")
		if err != nil {
			return err
		}
		defer os.Remove(tmp.Name())
		_, copyErr := io.Copy(tmp, tr)
		closeErr := tmp.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if err := os.Rename(tmp.Name(), destination); err != nil {
			if info, statErr := os.Stat(destination); statErr != nil || !info.Mode().IsRegular() || info.Size() != entry.Size {
				return err
			}
		}
		return nil
	}
}

func openDuckDB(ctx context.Context, path string) (*sql.DB, func(), error) {
	if !duckDBAvailable() {
		return nil, nil, errors.New("DuckDB is available on Windows ARM64 and x64")
	}
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, nil, errors.New("choose a DuckDB file or enter :memory:")
	}
	if path != ":memory:" {
		abs, err := filepath.Abs(path)
		if err != nil {
			return nil, nil, err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return nil, nil, fmt.Errorf("open DuckDB file: %w", err)
		}
		if !info.Mode().IsRegular() {
			return nil, nil, errors.New("choose a regular DuckDB database file")
		}
		path = abs
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return nil, nil, err
	}
	dll, err := duckDBLibrary(ctx, filepath.Join(cache, "dibiex"), http.DefaultClient)
	if err != nil {
		return nil, nil, fmt.Errorf("install DuckDB %s: %w", duckDBVersion, err)
	}
	native, err := loadDuckDB(ctx, dll, path)
	if err != nil {
		return nil, nil, err
	}
	connector, err := newDuckDBConnector(native, dll)
	if err != nil {
		return nil, nil, err
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		connector.close()
		return nil, nil, err
	}
	return db, func() {
		db.Close()
		connector.close()
	}, nil
}

func loadDuckDB(ctx context.Context, dll, path string) (*pduckdb.DuckDB, error) {
	duckDBOpenMu.Lock()
	defer duckDBOpenMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	const key = "DUCKDB_LIBRARY_PATH"
	previous, set := os.LookupEnv(key)
	if err := os.Setenv(key, dll); err != nil {
		return nil, err
	}
	defer func() {
		if set {
			_ = os.Setenv(key, previous)
		} else {
			_ = os.Unsetenv(key)
		}
	}()
	module, err := windows.LoadLibraryEx(dll, 0, windows.LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|windows.LOAD_LIBRARY_SEARCH_DEFAULT_DIRS)
	if err != nil {
		return nil, fmt.Errorf("load DuckDB: %w", err)
	}
	defer windows.FreeLibrary(module)
	native, err := pduckdb.NewDuckDB(path)
	if err != nil {
		_ = windows.FreeLibrary(module)
	}
	return native, err
}

type duckDBConnector struct {
	mu          sync.Mutex
	openConn    func() (*duckDBConn, error)
	closeNative func()
	active      int
	closing     bool
}

func (c *duckDBConnector) Driver() driver.Driver { return disabledDuckDBDriver{} }

type disabledDuckDBDriver struct{}

func (disabledDuckDBDriver) Open(string) (driver.Conn, error) {
	return nil, errors.New("open DuckDB through its workspace connector")
}

func newDuckDBConnector(native *pduckdb.DuckDB, dll string) (*duckDBConnector, error) {
	name, err := windows.UTF16PtrFromString(dll)
	if err != nil {
		native.Close()
		return nil, err
	}
	var module windows.Handle
	err = windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, name, &module)
	if err != nil {
		native.Close()
		return nil, err
	}
	closeNative := func() {
		native.Close()
		_ = windows.FreeLibrary(module)
	}
	probe, err := native.Connect()
	if err != nil {
		closeNative()
		return nil, err
	}
	sample, err := probe.Query("SELECT version()")
	if err != nil {
		probe.Close()
		closeNative()
		return nil, err
	}
	db := sample.Db
	sample.Close()
	probe.Close()
	connector := &duckDBConnector{closeNative: closeNative}
	open := duckDBNativeConnector(db.Lib, db.Handle, db.Connect, db.Disconnect, db.Query)
	connector.openConn = func() (*duckDBConn, error) {
		query, disconnect, err := open()
		if err != nil {
			return nil, err
		}
		return &duckDBConn{
			close: disconnect,
			query: func(ctx context.Context, statement string) (*duckDBRows, error) {
				result := newDuckDBResult(sample)
				result.Db = db
				if err := query(ctx, statement, &result.Raw); err != nil {
					result.Close()
					return nil, err
				}
				names := result.ColumnNames()
				types := make([]string, len(names))
				for index := range names {
					column := int64(index)
					types[index] = result.ColumnAlias(column)
					if types[index] == "" {
						types[index] = result.ColumnType(column).String()
					}
				}
				return &duckDBRows{
					names: names, types: types, count: result.RowCount(),
					changed: result.RowsChanged(), decode: result.ValueNested,
					close: result.Close,
				}, nil
			},
		}, nil
	}
	return connector, nil
}

func newDuckDBResult[R any](*R) *R { return new(R) }

func duckDBNativeConnector[D, C, R any, S ~int32](
	library uintptr, database D, connect func(D, *C) S, disconnect func(*C),
	query func(C, *byte, *R) S,
) func() (func(context.Context, string, *R) error, func(), error) {
	var interrupt func(C)
	var resultError func(*R) string
	purego.RegisterLibFunc(&interrupt, library, "duckdb_interrupt")
	purego.RegisterLibFunc(&resultError, library, "duckdb_result_error")
	return func() (func(context.Context, string, *R) error, func(), error) {
		var connection C
		if connect(database, &connection) != 0 {
			return nil, nil, errors.New("open DuckDB session")
		}
		run := func(ctx context.Context, statement string, result *R) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if ctx.Done() != nil {
				finished, stopped := make(chan struct{}), make(chan struct{})
				go func() {
					defer close(stopped)
					select {
					case <-finished:
						return
					case <-ctx.Done():
					}
					ticker := time.NewTicker(10 * time.Millisecond)
					defer ticker.Stop()
					for {
						interrupt(connection)
						select {
						case <-finished:
							return
						case <-ticker.C:
						}
					}
				}()
				defer func() {
					close(finished)
					<-stopped
				}()
			}
			sqlBytes := append([]byte(statement), 0)
			status := query(connection, &sqlBytes[0], result)
			if err := ctx.Err(); err != nil {
				return err
			}
			if status != 0 {
				return errors.New(resultError(result))
			}
			return nil
		}
		return run, func() { disconnect(&connection) }, nil
	}
}

func (c *duckDBConnector) Connect(ctx context.Context) (driver.Conn, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.closing {
		return nil, driver.ErrBadConn
	}
	conn, err := c.openConn()
	if err != nil {
		return nil, err
	}
	c.active++
	disconnect := conn.close
	conn.close = func() {
		disconnect()
		c.mu.Lock()
		defer c.mu.Unlock()
		c.active--
		c.closeIfIdle()
	}
	return conn, nil
}

func (c *duckDBConnector) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closing = true
	c.closeIfIdle()
}

func (c *duckDBConnector) closeIfIdle() {
	if c.closing && c.active == 0 && c.closeNative != nil {
		c.closeNative()
		c.closeNative = nil
	}
}

type duckDBConn struct {
	close func()
	query func(context.Context, string) (*duckDBRows, error)
}

func (c *duckDBConn) Close() error {
	c.close()
	return nil
}

func (*duckDBConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("DuckDB workspace queries use SQL statements directly")
}

func (*duckDBConn) Begin() (driver.Tx, error) {
	return nil, errors.New("use BEGIN in the DuckDB SQL editor")
}

func (c *duckDBConn) QueryContext(ctx context.Context, statement string, args []driver.NamedValue) (driver.Rows, error) {
	return c.run(ctx, statement, args)
}

func (c *duckDBConn) ExecContext(ctx context.Context, statement string, args []driver.NamedValue) (driver.Result, error) {
	rows, err := c.run(ctx, statement, args)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return driver.RowsAffected(rows.changed), nil
}

func (c *duckDBConn) run(ctx context.Context, statement string, args []driver.NamedValue) (*duckDBRows, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(args) != 0 || strings.ContainsRune(statement, 0) {
		return nil, errors.New("invalid DuckDB SQL statement")
	}
	rows, err := c.query(ctx, statement)
	if ctx.Err() != nil {
		if rows != nil {
			rows.Close()
		}
		return nil, ctx.Err()
	}
	return rows, err
}

type duckDBRows struct {
	names, types   []string
	count, changed int64
	row            int32
	decode         func(int64, int32) (any, bool)
	close          func()
}

func (r *duckDBRows) Columns() []string { return r.names }

func (r *duckDBRows) ColumnTypeDatabaseTypeName(index int) string { return r.types[index] }

func (r *duckDBRows) Close() error {
	r.close()
	return nil
}

func (r *duckDBRows) Next(dest []driver.Value) error {
	if int64(r.row) >= r.count {
		return io.EOF
	}
	for index := range dest {
		value, ok := r.decode(int64(index), r.row)
		if !ok {
			value = nil
		}
		dest[index] = value
	}
	r.row++
	return nil
}
