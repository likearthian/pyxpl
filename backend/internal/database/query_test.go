package database

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	bq "google.golang.org/api/bigquery/v2"
	"google.golang.org/api/option"
)

func TestBigQuerySQLModes(t *testing.T) {
	var jobs atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/projects/billing/jobs":
			var job bq.Job
			if err := json.NewDecoder(r.Body).Decode(&job); err != nil {
				t.Error(err)
				w.WriteHeader(400)
				return
			}
			q := job.Configuration.Query
			if q.MaximumBytesBilled != 1<<30 || q.UseLegacySql == nil || *q.UseLegacySql || q.DefaultDataset.ProjectId != "data" {
				t.Error("missing query defaults")
			}
			if job.Configuration.DryRun {
				kind := "SELECT"
				if q.Query == "DROP TABLE x" {
					kind = "DROP_TABLE"
				}
				fmt.Fprintf(w, `{"statistics":{"query":{"statementType":"%s"},"totalBytesProcessed":"123"}}`, kind)
				return
			}
			jobs.Add(1)
			fmt.Fprint(w, `{"jobReference":{"jobId":"id","location":"US"}}`)
		case "/projects/billing/queries/id":
			if r.URL.Query().Get("location") != "US" {
				t.Error("missing location")
			}
			fmt.Fprint(w, `{"jobComplete":true,"schema":{"fields":[{"name":"id","type":"INTEGER"}]},"rows":[{"f":[{"v":"42"}]}],"totalBytesProcessed":"123"}`)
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
	run := func(sql, mode string) (SQLResult, error) {
		return new(Queries).runBigQuery(t.Context(), client, Connection{Project: "data", Dataset: "sales"}, "billing", sql, mode)
	}
	if _, err := run("DROP TABLE x", "read"); err == nil {
		t.Fatal("read accepted write")
	}
	if r, err := run("SELECT 42", "estimate"); err != nil || r.Bytes != 123 || jobs.Load() != 0 {
		t.Fatalf("estimate: %+v %v jobs=%d", r, err, jobs.Load())
	}
	if r, err := run("SELECT 42", "read"); err != nil || len(r.Rows) != 1 || r.Rows[0][0] != "42" || jobs.Load() != 1 {
		t.Fatalf("query: %+v %v", r, err)
	}
	if _, err := run("DROP TABLE x", "write"); err != nil || jobs.Load() != 2 {
		t.Fatalf("write: %v", err)
	}
}
