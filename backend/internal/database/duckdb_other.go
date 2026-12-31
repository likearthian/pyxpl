//go:build !windows

package database

import (
	"context"
	"database/sql"
	"errors"
)

func openDuckDB(context.Context, string) (*sql.DB, func(), error) {
	return nil, nil, errors.New("DuckDB is available on Windows ARM64 and x64")
}
