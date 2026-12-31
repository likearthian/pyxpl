package database

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
	bq "google.golang.org/api/bigquery/v2"
	"google.golang.org/api/option"
)

func bigQueryCredentials(ctx context.Context, c Connection) (*google.Credentials, error) {
	switch c.Auth {
	case "", "adc":
		credentials, err := google.FindDefaultCredentials(ctx, bq.BigqueryScope)
		if err != nil {
			return nil, errors.New("application default credentials unavailable; configure Google ADC or choose a service account key")
		}
		return credentials, nil
	case "service-account":
		file, err := os.Open(c.CredentialFile)
		if err != nil {
			return nil, errors.New("cannot open the service account key file")
		}
		defer file.Close()
		const maxKeyBytes = 1 << 20
		data, err := io.ReadAll(io.LimitReader(file, maxKeyBytes+1))
		if err != nil || len(data) > maxKeyBytes {
			return nil, errors.New("service account key is unreadable or exceeds 1 MiB")
		}
		var header struct {
			Type    string `json:"type"`
			Project string `json:"project_id"`
		}
		if json.Unmarshal(data, &header) != nil || header.Type != "service_account" {
			return nil, errors.New("choose a valid service account JSON key")
		}
		key, err := google.JWTConfigFromJSON(data, bq.BigqueryScope)
		if err != nil || key.TokenURL != google.JWTTokenURL || key.Email == "" || len(key.PrivateKey) == 0 {
			return nil, errors.New("invalid Google service account key")
		}
		return &google.Credentials{ProjectID: header.Project, TokenSource: key.TokenSource(ctx)}, nil
	default:
		return nil, errors.New("choose a BigQuery authentication method")
	}
}

func authenticatedBigQuery(ctx context.Context, c Connection) (*bq.Service, string, error) {
	ctx = context.WithValue(ctx, oauth2.HTTPClient, &http.Client{Timeout: 15 * time.Second})
	credentials, err := bigQueryCredentials(ctx, c)
	if err != nil {
		return nil, "", err
	}
	client, err := bq.NewService(ctx, option.WithTokenSource(credentials.TokenSource))
	return client, credentials.ProjectID, err
}

func bigQueryClient(ctx context.Context, c Connection) (*bq.Service, string, error) {
	client, defaultProject, err := authenticatedBigQuery(ctx, c)
	if err != nil {
		return nil, "", err
	}
	project := strings.TrimSpace(c.Project)
	if project == "" {
		project = defaultProject
	}
	if project == "" {
		return nil, "", errors.New("browse projects and select at least one Google Cloud project")
	}
	return client, project, nil
}

// ConnectBigQuery checks the default dataset or project before saving. ADC
// user credentials may have no project, in which case discovery is still usable.
func (Service) ConnectBigQuery(ctx context.Context, c Connection, billing string) (string, error) {
	if c.Preset != "bigquery" {
		return "", errors.New("choose a BigQuery connection")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	client, detected, err := authenticatedBigQuery(ctx, c)
	if err != nil {
		return "", err
	}
	if billing == "" {
		billing = detected
	}
	project := c.Project
	if project == "" {
		project = billing
	}
	switch {
	case project == "" && c.Dataset != "":
		return "", errors.New("specify a dataset project for this default dataset")
	case project == "":
		_, err = client.Projects.List().MaxResults(1).Context(ctx).Do()
	case c.Dataset != "":
		_, err = client.Datasets.Get(project, c.Dataset).Context(ctx).Do()
	default:
		_, err = client.Datasets.List(project).MaxResults(1).Context(ctx).Do()
	}
	return billing, err
}

func (Service) BigQueryProjects(ctx context.Context, c Connection) ([]string, error) {
	if c.Preset != "bigquery" {
		return nil, errors.New("choose a BigQuery connection")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	client, _, err := authenticatedBigQuery(ctx, c)
	if err != nil {
		return nil, err
	}
	return listBigQueryProjects(ctx, client)
}

func listBigQueryProjects(ctx context.Context, client *bq.Service) ([]string, error) {
	projects := []string{}
	err := client.Projects.List().MaxResults(500).Pages(ctx, func(page *bq.ProjectList) error {
		for _, p := range page.Projects {
			if p != nil && p.ProjectReference != nil && p.ProjectReference.ProjectId != "" {
				projects = append(projects, p.ProjectReference.ProjectId)
			}
			if len(projects) > 10000 {
				return errors.New("more than 10,000 projects found, enter project IDs manually")
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("list BigQuery projects: %w", err)
	}
	slices.Sort(projects)
	return slices.Compact(projects), nil
}

func (Service) BigQueryDatasets(ctx context.Context, c Connection) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return listBigQueryDatasets(ctx, c, false)
}

func listBigQueryDatasets(ctx context.Context, c Connection, test bool) ([]string, error) {
	if c.Preset != "bigquery" {
		return nil, errors.New("choose a BigQuery connection")
	}
	client, project, err := bigQueryClient(ctx, c)
	if err != nil {
		return nil, err
	}
	if dataset := strings.TrimSpace(c.Dataset); dataset != "" {
		_, err := client.Datasets.Get(project, dataset).Context(ctx).Do()
		return []string{dataset}, err
	}
	list := client.Datasets.List(project)
	if test {
		_, err := list.MaxResults(1).Context(ctx).Do()
		return nil, err
	}
	datasets := []string{}
	err = list.MaxResults(500).Pages(ctx, func(page *bq.DatasetList) error {
		for _, dataset := range page.Datasets {
			if len(datasets) == 10000 {
				return errors.New("project exceeds the 10,000 dataset display limit; choose a dataset in the connection settings")
			}
			if dataset.DatasetReference != nil {
				datasets = append(datasets, dataset.DatasetReference.DatasetId)
			}
		}
		return nil
	})
	sort.Strings(datasets)
	return datasets, err
}

func (Service) BigQueryTables(ctx context.Context, c Connection, dataset string) ([]Table, error) {
	if c.Preset != "bigquery" || dataset == "" {
		return nil, errors.New("choose a BigQuery dataset")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	client, project, err := bigQueryClient(ctx, c)
	if err != nil {
		return nil, err
	}
	tables := []Table{}
	err = client.Tables.List(project, dataset).MaxResults(500).Pages(ctx, func(page *bq.TableList) error {
		for _, table := range page.Tables {
			if len(tables) == 10000 {
				return errors.New("dataset exceeds the 10,000 table and view display limit")
			}
			if table.TableReference != nil {
				tables = append(tables, Table{Schema: dataset, Name: table.TableReference.TableId, Kind: table.Type})
			}
		}
		return nil
	})
	sort.Slice(tables, func(i, j int) bool { return tables[i].Name < tables[j].Name })
	return tables, err
}

func bigQueryColumns(fields []*bq.TableFieldSchema, prefix string) []Column {
	columns := make([]Column, 0, len(fields))
	for _, field := range fields {
		kind := field.Type
		if field.Mode == "REPEATED" {
			kind = "ARRAY<" + kind + ">"
		}
		name := prefix + field.Name
		columns = append(columns, Column{Name: name, Type: kind, Parent: strings.TrimSuffix(prefix, "."), Mode: field.Mode, Description: field.Description, Repeated: field.Mode == "REPEATED"})
		columns = append(columns, bigQueryColumns(field.Fields, name+".")...)
	}
	return columns
}

func bigQueryPreview(ctx context.Context, c Connection, dataset, name string, includeRows bool) (Preview, error) {
	client, project, err := bigQueryClient(ctx, c)
	if err != nil {
		return Preview{}, err
	}
	table, err := client.Tables.Get(project, dataset, name).Fields("schema", "type", "timePartitioning", "rangePartitioning", "partitionDefinition", "numPartitions", "numRows", "description", "clustering").Context(ctx).Do()
	if err != nil {
		return Preview{}, err
	}
	preview := Preview{Rows: [][]string{}, Columns: []Column{}}
	if table.Schema == nil {
		return preview, errors.New("BigQuery did not return a schema for this object")
	}
	if !includeRows {
		preview.Columns = bigQueryColumns(table.Schema.Fields, "")
		preview.Description = table.Description
		if table.Clustering != nil {
			preview.Clustering = table.Clustering.Fields
		}
		if tp := table.TimePartitioning; tp != nil {
			preview.Partitioning = strings.TrimSpace(tp.Type + " " + tp.Field)
		} else if rp := table.RangePartitioning; rp != nil {
			preview.Partitioning = "Range " + rp.Field
		}
		if table.Type == "TABLE" {
			preview.EstimatedRows = &table.NumRows
		}
		if table.TimePartitioning != nil || table.RangePartitioning != nil || table.PartitionDefinition != nil {
			preview.PartitionCount = &table.NumPartitions
		}
		return preview, nil
	}
	if table.Type == "VIEW" || table.Type == "MATERIALIZED_VIEW" || table.Type == "EXTERNAL" {
		return preview, errors.New("this object requires a BigQuery SQL job to preview rows")
	}
	for _, field := range table.Schema.Fields {
		preview.Columns = append(preview.Columns, Column{Name: field.Name, Type: field.Type})
	}
	const maxRows = 50
	data, err := client.Tabledata.List(project, dataset, name).MaxResults(maxRows).Context(ctx).Do()
	if err != nil {
		return Preview{}, err
	}
	preview.Limited = data.PageToken != "" || data.TotalRows > int64(len(data.Rows))
	const maxBytes = 2 << 20
	size := 0
	for _, row := range data.Rows {
		record := make([]string, len(preview.Columns))
		for i := range record {
			record[i] = "NULL"
			if i < len(row.F) && row.F[i] != nil {
				record[i] = bigQueryCell(row.F[i].V, table.Schema.Fields[i])
			}
			size += len(record[i])
		}
		if size > maxBytes || len(preview.Rows) == maxRows {
			preview.Limited = true
			break
		}
		preview.Rows = append(preview.Rows, record)
	}
	return preview, nil
}

func bigQueryCell(value any, field *bq.TableFieldSchema) string {
	value = bigQueryValue(value, field, field.Mode == "REPEATED")
	switch value := value.(type) {
	case string:
		return value
	case nil:
		return "NULL"
	default:
		data, err := json.Marshal(value)
		if err != nil {
			return fmt.Sprint(value)
		}
		return string(data)
	}
}

func bigQueryValue(value any, field *bq.TableFieldSchema, repeated bool) any {
	if repeated {
		if items, ok := value.([]any); ok {
			values := make([]any, 0, len(items))
			for _, item := range items {
				wrapper, _ := item.(map[string]any)
				values = append(values, bigQueryValue(wrapper["v"], field, false))
			}
			return values
		}
	} else if len(field.Fields) > 0 {
		if record, ok := value.(map[string]any); ok {
			cells, _ := record["f"].([]any)
			values := make(map[string]any, len(field.Fields))
			for i, child := range field.Fields {
				if i < len(cells) {
					wrapper, _ := cells[i].(map[string]any)
					values[child.Name] = bigQueryValue(wrapper["v"], child, child.Mode == "REPEATED")
				}
			}
			return values
		}
	}
	return value
}
