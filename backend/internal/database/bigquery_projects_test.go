package database

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	bq "google.golang.org/api/bigquery/v2"
	"google.golang.org/api/option"
)

func TestBigQueryProjectDiscovery(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/projects" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("pageToken") {
		case "":
			fmt.Fprint(w, `{"projects":[{"projectReference":{"projectId":"zeta-demo"}},{}],"nextPageToken":"second"}`)
		case "second":
			fmt.Fprint(w, `{"projects":[{"projectReference":{"projectId":"alpha-demo"}},{"projectReference":{"projectId":"zeta-demo"}}]}`)
		default:
			t.Error("unexpected page token")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	client, err := bq.NewService(t.Context(), option.WithEndpoint(server.URL+"/"), option.WithoutAuthentication())
	if err != nil {
		t.Fatal(err)
	}
	got, err := listBigQueryProjects(t.Context(), client)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []string{"alpha-demo", "zeta-demo"}) {
		t.Fatalf("projects = %v", got)
	}
}
