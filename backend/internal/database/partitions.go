package database

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	bq "google.golang.org/api/bigquery/v2"
)

var projectID = regexp.MustCompile("^[A-Za-z0-9_:-][A-Za-z0-9_.:-]*$")
var datasetID = regexp.MustCompile("^[A-Za-z0-9_]+$")

// BigQueryPartitions runs only when the user opens a partition branch.
func (Service) BigQueryPartitions(ctx context.Context, c Connection, billing, dataset, name string) ([]string, error) {
	if c.Preset != "bigquery" || !projectID.MatchString(c.Project) || !projectID.MatchString(billing) || !datasetID.MatchString(dataset) || name == "" {
		return nil, errors.New("choose a valid BigQuery project, dataset and table")
	}
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	client, _, err := bigQueryClient(ctx, c)
	if err != nil {
		return nil, err
	}
	return queryPartitions(ctx, client, billing, c.Project, dataset, name)
}

func queryPartitions(ctx context.Context, client *bq.Service, billing, project, dataset, name string) ([]string, error) {
	standardSQL := false
	request := &bq.QueryRequest{
		Query:        fmt.Sprintf("SELECT partition_id, storage_tier FROM %s WHERE table_name = @name AND partition_id IS NOT NULL ORDER BY partition_id, storage_tier", "`"+project+"."+dataset+".INFORMATION_SCHEMA.PARTITIONS`"),
		UseLegacySql: &standardSQL, MaximumBytesBilled: 1 << 30, JobTimeoutMs: 30000, TimeoutMs: 10000,
		ParameterMode:   "NAMED",
		QueryParameters: []*bq.QueryParameter{{Name: "name", ParameterType: &bq.QueryParameterType{Type: "STRING"}, ParameterValue: &bq.QueryParameterValue{Value: name}}},
	}
	result, err := client.Jobs.Query(billing, request).Context(ctx).Do()
	if err != nil {
		return nil, err
	}
	job := result.JobReference
	rows, complete, token := result.Rows, result.JobComplete, result.PageToken
	partitions := []string{}
	for {
		for _, row := range rows {
			if row == nil || len(row.F) != 2 || row.F[0] == nil || row.F[1] == nil {
				return nil, errors.New("unexpected BigQuery partition result")
			}
			id, ok := row.F[0].V.(string)
			if !ok {
				return nil, errors.New("missing BigQuery partition ID")
			}
			if tier, _ := row.F[1].V.(string); tier != "" {
				id += " · " + tier
			}
			partitions = append(partitions, id)
		}
		if complete && token == "" {
			return partitions, nil
		}
		if job == nil || job.JobId == "" {
			return nil, errors.New("missing BigQuery job reference")
		}
		page, err := client.Jobs.GetQueryResults(billing, job.JobId).Location(job.Location).PageToken(token).Context(ctx).Do()
		if err != nil {
			return nil, err
		}
		rows, complete, token = page.Rows, page.JobComplete, page.PageToken
	}
}
