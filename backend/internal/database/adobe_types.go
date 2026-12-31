package database

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type sparkTypeNode struct {
	name     string
	value    string
	children []sparkTypeNode
}

type sparkTypeParser struct {
	rest      string
	remaining int
}

func (p *sparkTypeParser) take(prefix string) bool {
	p.rest = strings.TrimSpace(p.rest)
	if rest, ok := strings.CutPrefix(p.rest, prefix); ok {
		p.rest = rest
		return true
	}
	return false
}

func (p *sparkTypeParser) parse(name string) (sparkTypeNode, error) {
	node, err := p.readType(name, 0)
	if err != nil {
		return sparkTypeNode{}, err
	}
	if strings.TrimSpace(p.rest) != "" {
		return sparkTypeNode{}, fmt.Errorf("unexpected text after Spark type")
	}
	return node, nil
}

func (p *sparkTypeParser) readType(name string, depth int) (sparkTypeNode, error) {
	if depth > 32 || p.remaining == 0 {
		return sparkTypeNode{}, fmt.Errorf("Spark type exceeds depth/node limit")
	}
	p.remaining--
	p.rest = strings.TrimSpace(p.rest)
	end := strings.IndexAny(p.rest, "<>,()")
	if end < 0 {
		end = len(p.rest)
	}
	value := strings.TrimSpace(p.rest[:end])
	if value == "" {
		return sparkTypeNode{}, fmt.Errorf("missing Spark type for %s", name)
	}
	node := sparkTypeNode{name: name, value: value}
	p.rest = p.rest[end:]
	if p.take("(") {
		params, rest, found := strings.Cut(p.rest, ")")
		if !found || strings.ContainsAny(params, "<>()") {
			return sparkTypeNode{}, fmt.Errorf("invalid Spark type parameters for %s", name)
		}
		node.value += "(" + params + ")"
		p.rest = rest
		return node, nil
	}
	if !p.take("<") {
		return node, nil
	}
	switch strings.ToLower(value) {
	case "struct":
		if p.take(">") {
			return node, nil
		}
		for {
			field, err := p.readFieldName()
			if err != nil {
				return sparkTypeNode{}, err
			}
			child, err := p.readType(field, depth+1)
			if err != nil {
				return sparkTypeNode{}, err
			}
			node.children = append(node.children, child)
			if !p.take(",") {
				break
			}
		}
	case "array", "map":
		names := []string{"Element"}
		if strings.EqualFold(value, "map") {
			names = []string{"Key", "Value"}
		}
		for i, label := range names {
			if i > 0 && !p.take(",") {
				return sparkTypeNode{}, fmt.Errorf("missing map value type")
			}
			child, err := p.readType(label, depth+1)
			if err != nil {
				return sparkTypeNode{}, err
			}
			node.children = append(node.children, child)
		}
	default:
		return sparkTypeNode{}, fmt.Errorf("unsupported Spark container type %s", value)
	}
	if !p.take(">") {
		return sparkTypeNode{}, fmt.Errorf("unclosed Spark type for %s", name)
	}
	return node, nil
}

func (p *sparkTypeParser) readFieldName() (string, error) {
	if !p.take("`") {
		end := strings.IndexAny(p.rest, ":<>,")
		if end > 0 && p.rest[end] == ':' {
			name := strings.TrimSpace(p.rest[:end])
			p.rest = p.rest[end+1:]
			if name != "" {
				return name, nil
			}
		}
		return "", fmt.Errorf("invalid Spark struct field")
	}
	var name strings.Builder
	for {
		part, rest, found := strings.Cut(p.rest, "`")
		if !found {
			return "", fmt.Errorf("unclosed quoted Spark struct field")
		}
		name.WriteString(part)
		p.rest = rest
		if !strings.HasPrefix(p.rest, "`") {
			break
		}
		name.WriteByte('`')
		p.rest = p.rest[1:]
	}
	if !p.take(":") {
		return "", fmt.Errorf("missing Spark struct field type")
	}
	return name.String(), nil
}

func sparkTypeLabel(node sparkTypeNode) string {
	upper := strings.ToUpper(node.value)
	if upper == "ARRAY" && len(node.children) == 1 {
		return "ARRAY<" + strings.ToUpper(node.children[0].value) + ">"
	}
	return upper
}

func flattenSparkStruct(node sparkTypeNode, prefix string, out *[]Column) {
	switch strings.ToLower(node.value) {
	case "struct":
		for _, child := range node.children {
			full := prefix + child.name
			*out = append(*out, Column{
				Parent: strings.TrimSuffix(prefix, "."),
				Name:   full,
				Type:   sparkTypeLabel(child),
			})
			flattenSparkStruct(child, full+".", out)
		}
	case "array":
		if len(node.children) == 1 && strings.EqualFold(node.children[0].value, "struct") {
			flattenSparkStruct(node.children[0], prefix, out)
		}
	}
}

// expandAdobeColumns inspects Spark runtime types via typeof() on a single row
// and appends nested struct child columns so autocomplete and the explorer tree
// can browse nested Adobe Experience Platform fields.
func expandAdobeColumns(ctx context.Context, conn *pgx.Conn, schema, table string, preview *Preview) {
	count := min(len(preview.Columns), 256)
	if count == 0 {
		return
	}
	exprs := make([]string, count)
	for i, col := range preview.Columns[:count] {
		exprs[i] = "typeof(" + quoteDouble(col.Name) + ") AS " + fmt.Sprintf("type_%d", i)
	}
	query := "SELECT " + strings.Join(exprs, ", ") + " FROM " + (pgx.Identifier{schema, table}).Sanitize() + " LIMIT 1"
	if len(query) > 1<<20 {
		return
	}
	typeCtx, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()
	rows, err := conn.Query(typeCtx, query, pgx.QueryExecModeExec, pgx.QueryResultFormats{pgx.TextFormatCode})
	if err != nil {
		return
	}
	defer rows.Close()
	if !rows.Next() {
		return
	}
	raw := rows.RawValues()
	expanded := make([]Column, 0, len(preview.Columns))
	for i, col := range preview.Columns {
		if i < len(raw) && raw[i] != nil {
			p := sparkTypeParser{rest: strings.TrimSpace(string(raw[i])), remaining: 1024}
			if node, err := p.parse(col.Name); err == nil {
				col.NativeType = col.Type
				col.Type = sparkTypeLabel(node)
				expanded = append(expanded, col)
				flattenSparkStruct(node, col.Name+".", &expanded)
				continue
			}
		}
		expanded = append(expanded, col)
	}
	if rows.Err() == nil {
		preview.Columns = expanded
	}
}
