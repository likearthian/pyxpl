package database

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"github.com/parquet-go/parquet-go"
	"github.com/parquet-go/parquet-go/compress/snappy"
)

type exportRows func(func([]*string) error) error

func ExportExtension(format string) (string, error) {
	switch format {
	case "csv", "xlsx", "json", "parquet":
		return format, nil
	default:
		return "", errors.New("choose CSV, XLSX, JSON, or Parquet")
	}
}

func writeQueryExport(ctx context.Context, dst io.Writer, format string, columns []Column, rows exportRows) error {
	if len(columns) == 0 {
		return errors.New("the query did not return columns")
	}
	names := make([]string, len(columns))
	seen := make(map[string]bool, len(columns))
	for i, column := range columns {
		names[i] = column.Name
		if (format == "json" || format == "parquet") && (strings.TrimSpace(column.Name) == "" || seen[column.Name]) {
			return errors.New("this format requires unique, nonempty column names; alias the query columns")
		}
		seen[column.Name] = true
	}
	checked := func(visit func([]*string) error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return rows(func(row []*string) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(row) != len(columns) {
				return errors.New("query row does not match its columns")
			}
			return visit(row)
		})
	}
	switch format {
	case "csv":
		return writeExportCSV(dst, names, checked)
	case "xlsx":
		return writeExportXLSX(dst, names, checked)
	case "json":
		return writeExportJSON(dst, columns, checked)
	case "parquet":
		return writeExportParquet(dst, columns, checked)
	default:
		return errors.New("unsupported export format")
	}
}

func writeExportCSV(dst io.Writer, names []string, rows exportRows) error {
	out := csv.NewWriter(dst)
	if err := out.Write(names); err != nil {
		return err
	}
	values := make([]string, len(names))
	if err := rows(func(row []*string) error {
		clear(values)
		for i, value := range row {
			if value != nil {
				values[i] = *value
			}
		}
		return out.Write(values)
	}); err != nil {
		return err
	}
	out.Flush()
	return out.Error()
}

func exportColumnKind(col Column) string {
	if col.Repeated {
		return "json"
	}
	switch strings.ToUpper(col.Type) {
	case "INT2", "INT4", "INT8", "INT64", "INTEGER", "BIGINT", "SMALLINT":
		return "integer"
	case "FLOAT4", "FLOAT8", "FLOAT", "FLOAT64", "REAL", "DOUBLE PRECISION":
		return "float"
	case "NUMERIC", "BIGNUMERIC", "DECIMAL", "BIGDECIMAL":
		return "decimal"
	case "BOOL", "BOOLEAN":
		return "boolean"
	case "JSON", "JSONB", "RECORD", "STRUCT":
		return "json"
	default:
		return "string"
	}
}

func exportJSONValue(col Column, value *string) any {
	if value == nil {
		return nil
	}
	raw := *value
	switch exportColumnKind(col) {
	case "integer", "float", "decimal":
		if json.Valid([]byte(raw)) && len(raw) != 0 && strings.ContainsRune("-0123456789", rune(raw[0])) {
			return json.Number(raw)
		}
	case "boolean":
		if flag, err := strconv.ParseBool(raw); err == nil {
			return flag
		}
	case "json":
		if json.Valid([]byte(raw)) {
			return json.RawMessage(raw)
		}
	}
	return raw
}

func writeExportJSON(dst io.Writer, columns []Column, rows exportRows) error {
	if _, err := io.WriteString(dst, "["); err != nil {
		return err
	}
	first := true
	if err := rows(func(row []*string) error {
		separator := ",\n"
		if first {
			first, separator = false, "\n"
		}
		if _, err := io.WriteString(dst, separator); err != nil {
			return err
		}
		record := make(map[string]any, len(columns))
		for i, col := range columns {
			record[col.Name] = exportJSONValue(col, row[i])
		}
		data, err := json.Marshal(record)
		if err != nil {
			return err
		}
		_, err = dst.Write(data)
		return err
	}); err != nil {
		return err
	}
	closing := "]\n"
	if !first {
		closing = "\n" + closing
	}
	_, err := io.WriteString(dst, closing)
	return err
}

type orderedParquetFields struct {
	parquet.Group
	fields []parquet.Field
}

func (g orderedParquetFields) Fields() []parquet.Field { return g.fields }

func writeExportParquet(dst io.Writer, columns []Column, rows exportRows) error {
	group := make(parquet.Group, len(columns))
	indexes := make(map[string]int, len(columns))
	kinds := make([]string, len(columns))
	for i, col := range columns {
		indexes[col.Name] = i
		kinds[i] = exportColumnKind(col)
		node := parquet.String()
		switch kinds[i] {
		case "integer":
			node = parquet.Int(64)
		case "float":
			node = parquet.Leaf(parquet.DoubleType)
		case "boolean":
			node = parquet.Leaf(parquet.BooleanType)
		}
		group[col.Name] = parquet.Optional(node)
	}
	fields := make([]parquet.Field, len(columns))
	for _, field := range group.Fields() {
		fields[indexes[field.Name()]] = field
	}
	schema := parquet.NewSchema("results", orderedParquetFields{Group: group, fields: fields})
	writer := parquet.NewWriter(dst, schema, parquet.Compression(&snappy.Codec{}), parquet.MaxRowsPerRowGroup(1000))
	row := make(parquet.Row, len(columns))
	if err := rows(func(values []*string) error {
		for i, value := range values {
			if value == nil {
				row[i] = parquet.NullValue().Level(0, 0, i)
				continue
			}
			cell, err := parquetCell(*value, kinds[i])
			if err != nil {
				return fmt.Errorf("Parquet column %q: %w", columns[i].Name, err)
			}
			row[i] = cell.Level(0, 1, i)
		}
		_, err := writer.WriteRows([]parquet.Row{row})
		return err
	}); err != nil {
		return err
	}
	return writer.Close()
}

func parquetCell(text, kind string) (parquet.Value, error) {
	switch kind {
	case "integer":
		v, err := strconv.ParseInt(text, 10, 64)
		return parquet.Int64Value(v), err
	case "float":
		if strings.EqualFold(text, "nan") {
			return parquet.DoubleValue(math.NaN()), nil
		}
		v, err := strconv.ParseFloat(text, 64)
		return parquet.DoubleValue(v), err
	case "boolean":
		v, err := strconv.ParseBool(text)
		return parquet.BooleanValue(v), err
	default:
		return parquet.ByteArrayValue([]byte(text)), nil
	}
}
