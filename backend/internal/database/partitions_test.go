package database

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	bq "google.golang.org/api/bigquery/v2"
	"google.golang.org/api/option"
)

func TestPartitionMetadata(t *testing.T) {
	const name = "logs'2026"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/projects/billing/queries":
			var q bq.QueryRequest
			if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
				t.Error(err)
				w.WriteHeader(400)
				return
			}
			if q.MaximumBytesBilled != 1<<30 || q.UseLegacySql == nil || *q.UseLegacySql || !strings.Contains(q.Query, "source.sales.INFORMATION_SCHEMA.PARTITIONS") || strings.Contains(q.Query, name) || len(q.QueryParameters) != 1 || q.QueryParameters[0].ParameterValue.Value != name {
				t.Errorf("unexpected query: %+v", q)
			}
			fmt.Fprint(w, `{"jobComplete":true,"jobReference":{"jobId":"test","location":"US"},"pageToken":"next","rows":[{"f":[{"v":"20261229"},{"v":"ACTIVE"}]}]}`)
		case "/projects/billing/queries/test":
			if r.URL.Query().Get("pageToken") != "next" || r.URL.Query().Get("location") != "US" {
				t.Error(r.URL)
			}
			fmt.Fprint(w, `{"jobComplete":true,"rows":[{"f":[{"v":"20261230"},{"v":"ACTIVE"}]}]}`)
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
	got, err := queryPartitions(t.Context(), client, "billing", "source", "sales", name)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []string{"20261229 · ACTIVE", "20261230 · ACTIVE"}) {
		t.Error(got)
	}
}
