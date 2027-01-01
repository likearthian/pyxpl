package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
)

const maxAISidecarSize = 16 << 20

type AISidecarMessage struct {
	ID                 string          `json:"id"`
	Role               string          `json:"role"`
	Content            string          `json:"content"`
	OpenUI             string          `json:"openui,omitempty"`
	Error              bool            `json:"error,omitempty"`
	Timestamp          string          `json:"timestamp,omitempty"`
	CellProposal       *AICellProposal `json:"cellProposal,omitempty"`
	CellProposalStatus string          `json:"cellProposalStatus,omitempty"`
}

type AICellProposal struct {
	Fingerprint string         `json:"fingerprint"`
	Changes     []AICellChange `json:"changes"`
}

type AICellChange struct {
	Index  int     `json:"index"`
	Before *string `json:"before"`
	After  string  `json:"after"`
	Type   string  `json:"type"`
}

type AISidecarDashboard struct {
	Title         string                     `json:"title,omitempty"`
	OpenUI        string                     `json:"openui"`
	CachedResults map[string]json.RawMessage `json:"cachedResults,omitempty"`
}

type AIChat struct {
	Title     string             `json:"title,omitempty"`
	Messages  []AISidecarMessage `json:"messages"`
	Dashboard AISidecarDashboard `json:"dashboard"`
}

type AISidecar struct {
	Title      string             `json:"title,omitempty"`
	OtherChats []AIChat           `json:"otherChats,omitempty"`
	Version    int                `json:"version"`
	Notebook   string             `json:"notebook"`
	UpdatedAt  string             `json:"updatedAt,omitempty"`
	Messages   []AISidecarMessage `json:"messages"`
	Dashboard  AISidecarDashboard `json:"dashboard"`
}

type AISidecarFile struct {
	Path         string          `json:"path"`
	NotebookPath string          `json:"notebookPath"`
	NotebookName string          `json:"notebookName"`
	Exists       bool            `json:"exists"`
	Revision     string          `json:"revision"`
	Sidecar      json.RawMessage `json:"sidecar"`
}

func AISidecarPath(notebookPath string) string {
	ext := filepath.Ext(notebookPath)
	if strings.EqualFold(ext, ".ipynb") {
		return strings.TrimSuffix(notebookPath, ext) + ".ai.json"
	}
	if strings.HasSuffix(strings.ToLower(notebookPath), ".ai.json") {
		return notebookPath
	}
	return notebookPath + ".ai.json"
}

func NotebookPathFromSidecar(sidecarPath string) string {
	lower := strings.ToLower(sidecarPath)
	if strings.HasSuffix(lower, ".ai.json") {
		return sidecarPath[:len(sidecarPath)-len(".ai.json")] + ".ipynb"
	}
	return sidecarPath
}

func defaultAISidecar(notebookPath string) ([]byte, error) {
	sidecar := AISidecar{
		Version:  1,
		Notebook: filepath.Base(notebookPath),
		Messages: []AISidecarMessage{},
		Dashboard: AISidecarDashboard{
			OpenUI:        "",
			CachedResults: map[string]json.RawMessage{},
		},
	}
	return json.MarshalIndent(sidecar, "", "  ")
}

func validateAISidecar(data []byte) error {
	if len(data) > maxAISidecarSize {
		return errors.New("AI sidecar exceeds 16 MB")
	}
	var sidecar AISidecar
	if err := json.Unmarshal(data, &sidecar); err != nil {
		return fmt.Errorf("Invalid AI sidecar JSON: %w", err)
	}
	if sidecar.Version != 1 {
		return errors.New("Unsupported AI sidecar version")
	}
	if sidecar.Messages == nil {
		return errors.New("AI sidecar messages must be an array")
	}
	return nil
}

func (w *Workspace) OpenAISidecar(notebookOrSidecarPath string) (AISidecarFile, error) {
	if strings.TrimSpace(notebookOrSidecarPath) == "" {
		return AISidecarFile{}, errors.New("Save the notebook first to pair an AI tab")
	}
	absPath, err := filepath.Abs(notebookOrSidecarPath)
	if err != nil {
		return AISidecarFile{}, err
	}
	var notebookPath, sidecarPath string
	if strings.HasSuffix(strings.ToLower(absPath), ".ai.json") {
		sidecarPath = absPath
		notebookPath = NotebookPathFromSidecar(absPath)
	} else {
		notebookPath = absPath
		sidecarPath = AISidecarPath(absPath)
	}

	data, err := readLimited(sidecarPath, maxAISidecarSize+1)
	if errors.Is(err, os.ErrNotExist) {
		def, merr := defaultAISidecar(notebookPath)
		if merr != nil {
			return AISidecarFile{}, merr
		}
		return AISidecarFile{
			Path:         sidecarPath,
			NotebookPath: notebookPath,
			NotebookName: filepath.Base(notebookPath),
			Exists:       false,
			Revision:     "",
			Sidecar:      def,
		}, nil
	}
	if err != nil {
		return AISidecarFile{}, err
	}
	if err := validateAISidecar(data); err != nil {
		return AISidecarFile{}, err
	}
	return AISidecarFile{
		Path:         sidecarPath,
		NotebookPath: notebookPath,
		NotebookName: filepath.Base(notebookPath),
		Exists:       true,
		Revision:     revision(data),
		Sidecar:      data,
	}, nil
}

func (w *Workspace) SaveAISidecar(notebookOrSidecarPath, expected, source string) (AISidecarFile, error) {
	if strings.TrimSpace(notebookOrSidecarPath) == "" {
		return AISidecarFile{}, errors.New("Save the notebook first to save its paired AI tab")
	}
	data := []byte(source)
	if err := validateAISidecar(data); err != nil {
		return AISidecarFile{}, err
	}
	absPath, err := filepath.Abs(notebookOrSidecarPath)
	if err != nil {
		return AISidecarFile{}, err
	}
	var notebookPath, sidecarPath string
	if strings.HasSuffix(strings.ToLower(absPath), ".ai.json") {
		sidecarPath = absPath
		notebookPath = NotebookPathFromSidecar(absPath)
	} else {
		notebookPath = absPath
		sidecarPath = AISidecarPath(absPath)
	}

	w.fileMu.Lock()
	defer w.fileMu.Unlock()

	old, err := readLimited(sidecarPath, maxAISidecarSize+1)
	exists := false
	if err == nil {
		exists = true
		if expected != "" && revision(old) != expected {
			return AISidecarFile{}, errors.New("The AI sidecar changed on disk. Reopen the AI tab to avoid overwriting external edits.")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return AISidecarFile{}, err
	}

	file, err := os.CreateTemp(filepath.Dir(sidecarPath), ".pyxpl-ai-*.tmp")
	if err != nil {
		return AISidecarFile{}, err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return AISidecarFile{}, err
	}
	if location, inWSL := wsl.ParseUNC(sidecarPath); inWSL {
		err = wsl.CommitFile(location, filepath.Base(file.Name()), exists)
	} else {
		err = os.Rename(file.Name(), sidecarPath)
	}
	if err != nil {
		return AISidecarFile{}, err
	}
	if location, inWSL := wsl.ParseUNC(sidecarPath); inWSL {
		if canonical, cerr := filepath.EvalSymlinks(sidecarPath); cerr == nil {
			if resolved, ok := wsl.ParseUNC(canonical); ok {
				location = resolved
			}
		}
		sidecarPath, _ = wsl.Folder(location.Distro, location.Path)
	}
	return AISidecarFile{
		Path:         sidecarPath,
		NotebookPath: notebookPath,
		NotebookName: filepath.Base(notebookPath),
		Exists:       true,
		Revision:     revision(data),
		Sidecar:      data,
	}, nil
}
