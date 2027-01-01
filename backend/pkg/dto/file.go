package dto

type FilePreview struct {
	Path      string     `json:"path"`
	Name      string     `json:"name"`
	Text      string     `json:"text"`
	Rows      [][]string `json:"rows"`
	Types     []string   `json:"types,omitempty"`
	TotalRows int64      `json:"totalRows,omitempty"`
	Truncated bool       `json:"truncated"`
}
