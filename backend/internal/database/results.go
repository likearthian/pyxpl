package database

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"time"
)

const batchRows = 1000

type resultSource struct {
	total     int64
	columns   []Column
	fetch     func(context.Context, int64, int) (Preview, error)
	close     func()
	ctx       context.Context
	cancel    context.CancelFunc
	exporting context.CancelFunc
	progress  int64
}

func (q *Queries) keep(result SQLResult, s *resultSource) SQLResult {
	s.total, s.columns = result.Total, result.Columns
	if result.Total <= int64(len(result.Rows)) {
		if s.close != nil {
			s.close()
		}
		return result
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped {
		if s.close != nil {
			s.close()
		}
		return result
	}
	if q.results == nil {
		q.results = make(map[string]*resultSource)
	}
	s.ctx, s.cancel = context.WithCancel(context.Background())
	result.ResultID = rand.Text()
	q.results[result.ResultID] = s
	return result
}

func (s *resultSource) release() {
	s.cancel()
	if s.close != nil {
		s.close()
	}
}
func (q *Queries) CloseResult(id string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if s := q.results[id]; s != nil {
		delete(q.results, id)
		s.release()
	}
}

var expired = errors.New("result is no longer available")

func (q *Queries) ResultPage(id string, start int64, count int) (Preview, error) {
	q.mu.Lock()
	s := q.results[id]
	q.mu.Unlock()
	if s == nil {
		return Preview{}, expired
	}
	if start < 0 || start >= s.total || count < 1 || count > batchRows {
		return Preview{}, errors.New("invalid result page")
	}
	ctx, cancel := context.WithTimeout(s.ctx, time.Minute)
	defer cancel()
	return s.fetch(ctx, start, min(count, int(s.total-start)))
}

func (q *Queries) CancelExport(id string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if s := q.results[id]; s != nil && s.exporting != nil {
		s.exporting()
	}
}
func (q *Queries) ExportProgress(id string) int64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	if s := q.results[id]; s != nil {
		return s.progress
	}
	return 0
}

// StreamCSV exports an existing result without executing SQL.
func StreamCSV(q *Queries, id string, dst io.Writer) error {
	return streamExport(context.Background(), q, id, dst, "csv")
}

func streamExport(parent context.Context, q *Queries, id string, dst io.Writer, format string) error {
	q.mu.Lock()
	s := q.results[id]
	if s == nil {
		q.mu.Unlock()
		return expired
	}
	if s.exporting != nil {
		q.mu.Unlock()
		return errors.New("export already in progress")
	}
	ctx, cancel := context.WithCancel(s.ctx)
	stop := context.AfterFunc(parent, cancel)
	defer stop()
	s.exporting, s.progress = cancel, 0
	q.mu.Unlock()
	defer func() { cancel(); q.mu.Lock(); s.exporting = nil; q.mu.Unlock() }()

	err := writeQueryExport(ctx, dst, format, s.columns, func(visit func([]*string) error) error {
		for start := int64(0); start < s.total; {
			if err := ctx.Err(); err != nil {
				return err
			}
			count := min(batchRows, int(s.total-start))
			batch, err := s.fetch(ctx, start, count)
			if err != nil {
				return err
			}
			if len(batch.Rows) == 0 {
				return io.ErrUnexpectedEOF
			}
			if len(batch.Rows) > count {
				return errors.New("query page exceeded its row count")
			}
			if err := visitExportPage(batch, len(s.columns), visit); err != nil {
				return err
			}
			start += int64(len(batch.Rows))
			q.mu.Lock()
			s.progress = start
			q.mu.Unlock()
		}
		return nil
	})
	return errors.Join(ctx.Err(), err)
}

func visitExportPage(page Preview, width int, visit func([]*string) error) error {
	nulls := make(map[int]struct{}, len(page.Nulls))
	for _, index := range page.Nulls {
		nulls[index] = struct{}{}
	}
	row := make([]*string, width)
	for i, values := range page.Rows {
		if len(values) != width {
			return errors.New("query row does not match its columns")
		}
		for j := range values {
			_, missing := nulls[i*width+j]
			if missing {
				row[j] = nil
			} else {
				row[j] = &values[j]
			}
		}
		if err := visit(row); err != nil {
			return err
		}
	}
	return nil
}

// ExecuteExport runs the selection once and exports all rows from its read-only result.
func (q *Queries) ExecuteExport(ctx context.Context, id string, c Connection, billing, sql, format string, dst io.Writer) error {
	if id == "" || strings.TrimSpace(sql) == "" {
		return errors.New("enter a SQL statement")
	}
	if _, err := ExportExtension(format); err != nil {
		return err
	}
	ctx, done, err := q.startQuery(ctx, id)
	if err != nil {
		return err
	}
	defer done()
	queryCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	result, err := q.runSQL(queryCtx, c, billing, sql, "read")
	cancel()
	if err != nil {
		return positionedQueryError(sql, err)
	}
	if result.ResultID != "" {
		defer q.CloseResult(result.ResultID)
		return streamExport(ctx, q, result.ResultID, dst, format)
	}
	err = writeQueryExport(ctx, dst, format, result.Columns, func(visit func([]*string) error) error {
		return visitExportPage(result.Preview, len(result.Columns), visit)
	})
	return errors.Join(ctx.Err(), err)
}

// PostgreSQL streams once. A sparse index bounds random access to one block
// of skipped records, without retaining a transaction for pinned results.
type resultFile struct {
	file    *os.File
	writer  *bufio.Writer
	offsets []int64
	size    int64
}

const blockRows = 100

func (f *resultFile) close() {
	f.file.Close()
	os.Remove(f.file.Name())
}
func (f *resultFile) appendRow(index int64, row []*string) error {
	if index%blockRows == 0 {
		f.offsets = append(f.offsets, f.size)
	}
	data, err := json.Marshal(row)
	if err != nil {
		return err
	}
	n, err := f.writer.Write(append(data, '\n'))
	f.size += int64(n)
	return err
}
func (f *resultFile) fetch(ctx context.Context, start int64, n int) (Preview, error) {
	offset := f.offsets[start/blockRows]
	dec := json.NewDecoder(io.NewSectionReader(f.file, offset, f.size-offset))
	var p Preview
	for i := start - start%blockRows; i < start+int64(n); i++ {
		if err := ctx.Err(); err != nil {
			return Preview{}, err
		}
		var row []*string
		if err := dec.Decode(&row); err != nil {
			return Preview{}, err
		}
		if i >= start {
			appendRecord(&p, row)
		}
	}
	return p, nil
}

func appendRecord(p *Preview, row []*string) {
	values := make([]string, len(row))
	for i, v := range row {
		if v == nil {
			p.Nulls = append(p.Nulls, len(p.Rows)*len(row)+i)
			values[i] = "NULL"
		} else {
			values[i] = *v
		}
	}
	p.Rows = append(p.Rows, values)
}
