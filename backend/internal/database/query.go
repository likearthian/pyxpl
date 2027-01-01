package database

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	bq "google.golang.org/api/bigquery/v2"
)

type Queries struct {
	mu      sync.Mutex
	results map[string]*resultSource
	stopped bool
	running map[string]context.CancelFunc
}

// Adobe Query Service does not support PostgreSQL read-only transactions.
// Route ambiguous statements through the explicit write confirmation.
var adobeMutation = regexp.MustCompile(`(?i)\b(insert|into|update|delete|merge|truncate|create|alter|drop|grant|revoke|copy|call|execute)\b`)

type SQLResult struct {
	Preview
	ResultID string `json:"resultId,omitempty"`
	Total    int64  `json:"total"`
	Message  string `json:"message"`
	Bytes    int64  `json:"bytes"`
}

func (q *Queries) CancelSQL(id string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if cancel := q.running[id]; cancel != nil {
		cancel()
	}
}

func (q *Queries) StopQueries() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.stopped = true
	for id, s := range q.results {
		s.release()
		delete(q.results, id)
	}
	for _, cancel := range q.running {
		cancel()
	}
}

func (q *Queries) RunSQL(ctx context.Context, id string, c Connection, billing, sql, mode string) (SQLResult, error) {
	if id == "" || strings.TrimSpace(sql) == "" {
		return SQLResult{}, errors.New("enter a SQL statement")
	}
	if mode != "read" && mode != "write" && mode != "estimate" {
		return SQLResult{}, errors.New("choose an execution mode")
	}
	deadline, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	ctx, done, err := q.startQuery(deadline, id)
	if err != nil {
		return SQLResult{}, err
	}
	defer done()
	result, err := q.runSQL(ctx, c, billing, sql, mode)
	return result, positionedQueryError(sql, err)
}

func positionedQueryError(sql string, err error) error {
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Position <= 0 {
		return err
	}
	line, column, remaining := 1, 1, pg.Position-1
	for _, r := range sql {
		if remaining == 0 {
			break
		}
		remaining--
		if r == '\n' {
			line, column = line+1, 1
		} else {
			column++
		}
	}
	return fmt.Errorf("%w [%d:%d]", err, line, column)
}

func (q *Queries) startQuery(ctx context.Context, id string) (context.Context, func(), error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped {
		return nil, nil, errors.New("query service is closed")
	}
	if q.running[id] != nil {
		return nil, nil, errors.New("a query is already running in this tab")
	}
	if q.running == nil {
		q.running = make(map[string]context.CancelFunc)
	}
	ctx, cancel := context.WithCancel(ctx)
	q.running[id] = cancel
	return ctx, func() {
		cancel()
		q.mu.Lock()
		delete(q.running, id)
		q.mu.Unlock()
	}, nil
}

func (q *Queries) runSQL(ctx context.Context, c Connection, billing, sql, mode string) (SQLResult, error) {
	if c.Preset == "bigquery" {
		// The token source must still be able to refresh after RunSQL returns.
		// Each job, page and export supplies its own request context.
		client, detected, err := authenticatedBigQuery(context.WithoutCancel(ctx), c)
		if err != nil {
			return SQLResult{}, err
		}
		if billing == "" {
			billing = detected
		}
		if !projectID.MatchString(billing) {
			return SQLResult{}, errors.New("enter a billing project in the SQL toolbar")
		}
		if c.Project == "" {
			c.Project = billing
		}
		return q.runBigQuery(ctx, client, c, billing, sql, mode)
	}
	if mode == "estimate" {
		return SQLResult{}, errors.New("estimates require BigQuery")
	}
	switch c.Preset {
	case "sqlite":
		db, err := openSQLiteDB(ctx, c.Path, true)
		if err != nil {
			return SQLResult{}, err
		}
		defer db.Close()
		return q.execSQLDB(ctx, db, "sqlite", sql, mode)
	case "mysql":
		db, closeTunnel, err := openMySQLDB(ctx, c)
		if err != nil {
			return SQLResult{}, err
		}
		defer closeTunnel()
		defer db.Close()
		return q.execSQLDB(ctx, db, "mysql", sql, mode)
	case "duckdb":
		db, closeDB, err := openDuckDB(ctx, c.Path)
		if err != nil {
			return SQLResult{}, err
		}
		defer closeDB()
		return q.execSQLDB(ctx, db, "duckdb", sql, mode)
	}
	conn, closeTunnel, err := connect(ctx, c)
	if err != nil {
		return SQLResult{}, err
	}
	defer closeTunnel()
	defer conn.Close(context.Background())
	if c.adobe() && c.AutoJSON {
		if _, err = conn.Exec(ctx, "SET auto_to_json = true"); err != nil {
			return SQLResult{}, err
		}
	}
	query := conn.Query
	if mode == "read" && !c.adobe() {
		tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			return SQLResult{}, err
		}
		defer tx.Rollback(ctx)
		query = tx.Query
	} else if c.adobe() && mode == "read" {
		words := strings.Fields(strings.ToUpper(sql))
		if (words[0] != "SELECT" && words[0] != "WITH" && words[0] != "SHOW") || adobeMutation.MatchString(sql) {
			return SQLResult{}, errors.New("use Execute writes for this statement")
		}
	}
	// Extended protocol accepts one statement, with text results for the grid.
	rows, err := query(ctx, sql, pgx.QueryExecModeExec, pgx.QueryResultFormats{pgx.TextFormatCode})
	if err != nil {
		return SQLResult{}, err
	}
	defer rows.Close()
	result := SQLResult{Preview: rowSchema(conn, rows)}
	var first [][]*string
	var disk *resultFile
	defer func() {
		if disk != nil {
			disk.close()
		}
	}()
	size := 0
	for rows.Next() {
		raw := rows.RawValues()
		row := make([]*string, len(raw))
		for i, v := range raw {
			size += len(v) + 1
			if v != nil {
				value := strings.ToValidUTF8(string(v), "�")
				row[i] = &value
			}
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
	result.Message = rows.CommandTag().String()
	for _, row := range first {
		appendRecord(&result.Preview, row)
	}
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

func (q *Queries) runBigQuery(ctx context.Context, client *bq.Service, c Connection, billing, sql, mode string) (SQLResult, error) {
	legacy := false
	query := &bq.JobConfigurationQuery{Query: sql, UseLegacySql: &legacy, MaximumBytesBilled: 1 << 30}
	if c.Dataset != "" {
		query.DefaultDataset = &bq.DatasetReference{ProjectId: c.Project, DatasetId: c.Dataset}
	}
	config := &bq.JobConfiguration{Query: query, DryRun: true}
	check, err := client.Jobs.Insert(billing, &bq.Job{Configuration: config}).Context(ctx).Do()
	if err != nil {
		return SQLResult{}, err
	}
	if check.Status != nil && check.Status.ErrorResult != nil {
		return SQLResult{}, errors.New(check.Status.ErrorResult.Message)
	}
	if check.Statistics == nil || check.Statistics.Query == nil {
		return SQLResult{}, errors.New("BigQuery did not classify this statement")
	}
	kind := check.Statistics.Query.StatementType
	if mode == "estimate" {
		return SQLResult{Bytes: check.Statistics.TotalBytesProcessed, Message: "Estimated bytes processed"}, nil
	}
	if mode == "read" && kind != "SELECT" {
		return SQLResult{}, errors.New("review this statement and use Execute writes")
	}
	config.DryRun = false
	config.JobTimeoutMs = 120000
	job, err := client.Jobs.Insert(billing, &bq.Job{Configuration: config}).Context(ctx).Do()
	if err != nil {
		return SQLResult{}, err
	}
	ref := job.JobReference
	if ref == nil || ref.JobId == "" {
		return SQLResult{}, errors.New("BigQuery did not return a job ID")
	}
	defer func() {
		if ctx.Err() != nil {
			stop, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = client.Jobs.Cancel(billing, ref.JobId).Location(ref.Location).Context(stop).Do()
		}
	}()
	result := SQLResult{Message: kind, Preview: Preview{Columns: []Column{}, Rows: [][]string{}}}
	var page *bq.GetQueryResultsResponse
	for {
		page, err = client.Jobs.GetQueryResults(billing, ref.JobId).Location(ref.Location).MaxResults(batchRows).TimeoutMs(8000).Context(ctx).Do()
		if err != nil {
			return SQLResult{}, err
		}
		if page.JobComplete {
			break
		}
	}
	result.Bytes = page.TotalBytesProcessed
	if page.NumDmlAffectedRows != 0 {
		result.Message = fmt.Sprintf("%s · %d rows affected", kind, page.NumDmlAffectedRows)
	}
	if page.Schema == nil {
		return result, nil
	}
	fields := page.Schema.Fields
	for _, field := range fields {
		result.Columns = append(result.Columns, Column{Name: field.Name, Type: field.Type, Repeated: field.Mode == "REPEATED"})
	}
	result.Total = max(int64(page.TotalRows), int64(len(page.Rows)))
	// Later reads use the completed job, never the original statement.
	read := func(ctx context.Context, start int64, count int, initial *bq.GetQueryResultsResponse) (Preview, error) {
		p := Preview{Rows: [][]string{}}
		for len(p.Rows) < count {
			batch := initial
			initial = nil
			if batch == nil {
				var err error
				batch, err = client.Jobs.GetQueryResults(billing, ref.JobId).Location(ref.Location).StartIndex(uint64(start) + uint64(len(p.Rows))).MaxResults(int64(count - len(p.Rows))).Context(ctx).Do()
				if err != nil {
					return Preview{}, err
				}
			}
			if len(batch.Rows) == 0 {
				return Preview{}, errors.New("BigQuery result unavailable or expired")
			}
			for _, row := range batch.Rows {
				if row == nil || len(row.F) != len(fields) {
					return Preview{}, errors.New("unexpected BigQuery result shape")
				}
				values := make([]*string, len(fields))
				for i, field := range fields {
					if cell := row.F[i]; cell != nil && cell.V != nil {
						v := bigQueryCell(cell.V, field)
						values[i] = &v
					}
				}
				appendRecord(&p, values)
			}
		}
		return p, nil
	}
	count := min(batchRows, int(result.Total))
	if result.Total > batchRows || len(page.Rows) < count {
		count = min(blockRows, count)
		page.Rows = page.Rows[:min(len(page.Rows), count)]
	}
	preview, err := read(ctx, 0, count, page)
	if err != nil {
		return SQLResult{}, err
	}
	result.Rows, result.Nulls = preview.Rows, preview.Nulls
	return q.keep(result, &resultSource{fetch: func(ctx context.Context, start int64, n int) (Preview, error) { return read(ctx, start, n, nil) }}), nil
}
