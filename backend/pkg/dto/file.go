package dto

type FilePreview struct {
	Path      string     `json:"path"`
	Name      string     `json:"name"`
	Text      string     `json:"text"`
	Rows      [][]string `json:"rows"`
	Truncated bool       `json:"truncated"`
}
