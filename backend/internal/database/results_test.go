package database

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	bq "google.golang.org/api/bigquery/v2"
	"google.golang.org/api/option"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestBigQueryPagesAndExportReuseJob(t *testing.T) {
	var jobs atomic.Int32
	const total = 2345
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/projects/p/jobs":
			var job bq.Job
			if err := json.NewDecoder(r.Body).Decode(&job); err != nil {
				t.Error(err)
				return
			}
			if job.Configuration.DryRun {
				fmt.Fprint(w, `{"statistics":{"query":{"statementType":"SELECT"}}}`)
				return
			}
			jobs.Add(1)
			fmt.Fprint(w, `{"jobReference":{"jobId":"job","location":"EU"}}`)
		case "/projects/p/queries/job":
			params := r.URL.Query()
			if params.Get("location") != "EU" {
				t.Error("lost location")
			}
			start, _ := strconv.Atoi(params.Get("startIndex"))
			count, _ := strconv.Atoi(params.Get("maxResults"))
			// Simulate response byte limits splitting even a single grid page.
			fmt.Fprintf(w, `{"jobComplete":true,"totalRows":"%d","schema":{"fields":[{"name":"id","type":"INTEGER"}]},"rows":[`, total)
			for i := start; i < min(total, start+count, start+71); i++ {
				if i > start {
					fmt.Fprint(w, ",")
				}
				fmt.Fprintf(w, `{"f":[{"v":"%d"}]}`, i)
			}
			fmt.Fprint(w, "]}")
		default:
			t.Error(r.URL)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	client, err := bq.NewService(t.Context(), option.WithEndpoint(server.URL+"/"), option.WithoutAuthentication())
	if err != nil {
		t.Fatal(err)
	}
	var q Queries
	ctx, cancel := context.WithCancel(t.Context())
	result, err := q.runBigQuery(ctx, client, Connection{}, "p", "SELECT id", "read")
	cancel()
	if err != nil || len(result.Rows) != 100 || result.Total != total {
		t.Fatal(err, result.Total, len(result.Rows))
	}
	id := result.ResultID
	last, err := q.ResultPage(id, 2300, 100)
	if err != nil || len(last.Rows) != 45 || last.Rows[44][0] != "2344" {
		t.Fatal(err, last)
	}
	var out bytes.Buffer
	if err := StreamCSV(&q, id, &out); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(&out).ReadAll()
	if err != nil || len(rows) != total+1 || jobs.Load() != 1 || rows[0][0] != "id" {
		t.Fatal(err, len(rows), jobs.Load())
	}
	for i, row := range rows[1:] {
		if row[0] != strconv.Itoa(i) {
			t.Fatal(i, row)
		}
	}
	q.CloseResult(id)
	if _, err := q.ResultPage(id, 0, 100); err == nil {
		t.Fatal("read closed result")
	}
}

func TestCancelExportKeepsResultAvailable(t *testing.T) {
	var q Queries
	defer q.StopQueries()
	started := make(chan struct{})
	source := &resultSource{fetch: func(ctx context.Context, start int64, count int) (Preview, error) {
		if count == 1 {
			return Preview{Rows: [][]string{{"first"}}}, nil
		}
		close(started)
		<-ctx.Done()
		return Preview{}, ctx.Err()
	}}
	id := q.keep(SQLResult{Total: 2000, Preview: Preview{Columns: []Column{{Name: "value"}}}}, source).ResultID
	done := make(chan error, 1)
	go func() { done <- StreamCSV(&q, id, io.Discard) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("export never started")
	}
	q.CancelExport(id)
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("export did not stop")
	}
	if _, err := q.ResultPage(id, 0, 1); err != nil {
		t.Fatal(err)
	}
}

func TestDiskPagesNullsAndCleanup(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "result")
	if err != nil {
		t.Fatal(err)
	}
	f := &resultFile{file: file, writer: bufio.NewWriter(file)}
	var q Queries
	defer q.StopQueries()
	for i := range 1234 {
		v := fmt.Sprintf("row %d,\nquoted \"text\"", i)
		if err := f.appendRow(int64(i), []*string{&v, nil}); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.writer.Flush(); err != nil {
		t.Fatal(err)
	}
	id := q.keep(SQLResult{Total: 1234, Preview: Preview{Columns: []Column{{Name: "value"}, {Name: "empty"}}}}, &resultSource{fetch: f.fetch, close: f.close}).ResultID
	p, err := q.ResultPage(id, 997, 25)
	if err != nil || len(p.Rows) != 25 || p.Rows[3][0] != "row 1000,\nquoted \"text\"" || p.Nulls[3] != 7 {
		t.Fatal(err, p)
	}
	var out bytes.Buffer
	if err := StreamCSV(&q, id, &out); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(&out).ReadAll()
	if err != nil || len(rows) != 1235 || rows[1001][1] != "" || rows[1001][0] != p.Rows[3][0] {
		t.Fatal(err, len(rows))
	}
	q.CloseResult(id)
	if _, err := os.Stat(file.Name()); !os.IsNotExist(err) {
		t.Fatal("result file still exists")
	}
}
