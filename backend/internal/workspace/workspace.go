package workspace

import (
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/likearthian/pyxpl/backend/internal/wsl"
	"github.com/likearthian/pyxpl/backend/pkg/dto"
)

type Workspace struct {
	fileMu         sync.Mutex
	previewParquet func(dto.FilePreview) (dto.FilePreview, error)
}

func NewWorkspace(previewParquet func(dto.FilePreview) (dto.FilePreview, error)) *Workspace {
	return &Workspace{previewParquet: previewParquet}
}

type FileEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Dir  bool   `json:"dir"`
}

type NotebookFile struct {
	Path     string          `json:"path"`
	Name     string          `json:"name"`
	Folder   string          `json:"folder"`
	Revision string          `json:"revision"`
	Notebook json.RawMessage `json:"notebook"`
}

type TextFile struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	Folder   string `json:"folder"`
	Revision string `json:"revision"`
	Content  string `json:"content"`
}

func (w *Workspace) Files(folder string) ([]FileEntry, error) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, err
	}
	files := make([]FileEntry, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if HideExplorerEntry(name) {
			continue
		}
		files = append(files, FileEntry{Name: name, Path: filepath.Join(folder, name), Dir: entry.IsDir()})
	}
	sort.SliceStable(files, func(i, j int) bool { return files[i].Dir && !files[j].Dir })
	return files, nil
}

func (w *Workspace) CreateFolder(parent, name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`+"\x00") || filepath.Base(name) != name {
		return "", errors.New("Enter a valid folder name")
	}
	parent, err := filepath.Abs(parent)
	if err != nil {
		return "", err
	}
	w.fileMu.Lock()
	defer w.fileMu.Unlock()
	info, err := os.Stat(parent)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("Parent path is not a folder")
	}
	target := filepath.Join(parent, name)
	if err := os.Mkdir(target, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", errors.New("A file or folder with that name already exists")
		}
		return "", err
	}
	return target, nil
}

func HideExplorerEntry(name string) bool {
	return strings.HasPrefix(name, ".") || name == "__pycache__" || name == "node_modules"
}

const maxNotebookSize = 32 << 20
const maxTextFileSize = 4 << 20

func canonicalFilePath(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if location, inWSL := wsl.ParseUNC(path); inWSL {
		if canonical, ok := wsl.ParseUNC(resolved); err == nil && ok {
			location = canonical
		}
		path, _ = wsl.Folder(location.Distro, location.Path)
		return path, nil
	}
	if err != nil {
		return "", err
	}
	return resolved, nil
}

func (w *Workspace) CreatePythonFile(parent, name string) (TextFile, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`+"\x00") || filepath.Base(name) != name {
		return TextFile{}, errors.New("Enter a valid file name")
	}
	if !strings.EqualFold(filepath.Ext(name), ".py") {
		name += ".py"
	}
	parent, err := filepath.Abs(parent)
	if err != nil {
		return TextFile{}, err
	}
	info, err := os.Stat(parent)
	if err != nil {
		return TextFile{}, err
	}
	if !info.IsDir() {
		return TextFile{}, errors.New("Parent path is not a folder")
	}
	return w.SaveTextFile(filepath.Join(parent, name), "", "")
}

func (w *Workspace) OpenTextFile(path string) (TextFile, error) {
	path, err := canonicalFilePath(path)
	if err != nil {
		return TextFile{}, err
	}
	data, err := readLimited(path, maxTextFileSize+1)
	if err != nil {
		return TextFile{}, err
	}
	if len(data) > maxTextFileSize {
		return TextFile{}, errors.New("File exceeds 4 MB")
	}
	if !utf8.Valid(data) {
		return TextFile{}, errors.New("Editing requires UTF-8 text")
	}
	return TextFile{
		Path:     path,
		Name:     filepath.Base(path),
		Folder:   filepath.Dir(path),
		Revision: revision(data),
		Content:  strings.TrimPrefix(string(data), "\ufeff"),
	}, nil
}

func (w *Workspace) SaveTextFile(path, expected, source string) (TextFile, error) {
	data := []byte(source)
	if len(data) > maxTextFileSize {
		return TextFile{}, errors.New("File exceeds 4 MB")
	}
	if !utf8.Valid(data) {
		return TextFile{}, errors.New("File content must be valid UTF-8")
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return TextFile{}, err
	}
	if filepath.Ext(path) == "" {
		path += ".py"
	}
	w.fileMu.Lock()
	defer w.fileMu.Unlock()
	old, err := readLimited(path, maxTextFileSize+1)
	if err == nil {
		if expected == "" || revision(old) != expected {
			return TextFile{}, errors.New("The destination already exists or changed on disk. Save under a new name or reopen the file.")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return TextFile{}, err
	} else if expected != "" {
		return TextFile{}, errors.New("The file was removed. Use Save As to choose a destination.")
	}

	file, err := os.CreateTemp(filepath.Dir(path), ".pyxpl-*.tmp")
	if err != nil {
		return TextFile{}, err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return TextFile{}, err
	}
	if location, inWSL := wsl.ParseUNC(path); inWSL {
		err = wsl.CommitFile(location, filepath.Base(file.Name()), expected != "")
	} else if expected == "" {
		err = os.Link(file.Name(), path)
	} else {
		err = os.Rename(file.Name(), path)
	}
	if err != nil {
		return TextFile{}, err
	}
	if canonical, err := canonicalFilePath(path); err == nil {
		path = canonical
	}
	return TextFile{Path: path, Name: filepath.Base(path), Folder: filepath.Dir(path), Revision: revision(data), Content: source}, nil
}

func validateNotebook(data []byte) error {
	if len(data) > maxNotebookSize {
		return errors.New("Notebook exceeds 32 MB")
	}
	var book struct {
		Format int               `json:"nbformat"`
		Cells  []json.RawMessage `json:"cells"`
	}
	if err := json.Unmarshal(data, &book); err != nil {
		return fmt.Errorf("Invalid notebook JSON: %w", err)
	}
	if book.Format != 4 || book.Cells == nil {
		return errors.New("PyXPL supports Jupyter notebook format 4")
	}
	for _, raw := range book.Cells {
		var cell struct {
			Kind string          `json:"cell_type"`
			Src  json.RawMessage `json:"source"`
		}
		if json.Unmarshal(raw, &cell) != nil || cell.Kind == "" || len(cell.Src) == 0 {
			return errors.New("Notebook contains a malformed cell")
		}
		var single string
		var lines []string
		if json.Unmarshal(cell.Src, &single) != nil && json.Unmarshal(cell.Src, &lines) != nil {
			return errors.New("Notebook cell source must be text")
		}
	}
	return nil
}

func revision(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func readLimited(path string, limit int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Select a regular file")
	}
	return io.ReadAll(io.LimitReader(file, limit))
}

func (w *Workspace) Open(path string) (NotebookFile, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return NotebookFile{}, err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if location, inWSL := wsl.ParseUNC(path); inWSL {
		if canonical, ok := wsl.ParseUNC(resolved); err == nil && ok {
			location = canonical
		}
		path, _ = wsl.Folder(location.Distro, location.Path)
	} else if err != nil {
		return NotebookFile{}, err
	} else {
		path = resolved
	}
	data, err := readLimited(path, maxNotebookSize+1)
	if err != nil {
		return NotebookFile{}, err
	}
	if err := validateNotebook(data); err != nil {
		return NotebookFile{}, err
	}
	return NotebookFile{Path: path, Name: filepath.Base(path), Folder: filepath.Dir(path), Revision: revision(data), Notebook: data}, nil
}

func (w *Workspace) Save(path, expected, source string) (NotebookFile, error) {
	data := []byte(source)
	if err := validateNotebook(data); err != nil {
		return NotebookFile{}, err
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return NotebookFile{}, err
	}
	if !strings.EqualFold(filepath.Ext(path), ".ipynb") {
		path += ".ipynb"
	}
	w.fileMu.Lock()
	defer w.fileMu.Unlock()
	old, err := readLimited(path, maxNotebookSize+1)
	if err == nil {
		if expected == "" || revision(old) != expected {
			return NotebookFile{}, errors.New("The destination already exists or changed on disk. Save under a new name or reopen the file.")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return NotebookFile{}, err
	} else if expected != "" {
		return NotebookFile{}, errors.New("The notebook was removed. Use Save As to choose a destination.")
	}

	file, err := os.CreateTemp(filepath.Dir(path), ".pyxpl-*.tmp")
	if err != nil {
		return NotebookFile{}, err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return NotebookFile{}, err
	}
	if location, inWSL := wsl.ParseUNC(path); inWSL {
		err = wsl.CommitFile(location, filepath.Base(file.Name()), expected != "")
	} else if expected == "" {
		err = os.Link(file.Name(), path)
	} else {
		err = os.Rename(file.Name(), path)
	}
	if err != nil {
		return NotebookFile{}, err
	}
	canonical, err := filepath.EvalSymlinks(path)
	if location, inWSL := wsl.ParseUNC(path); inWSL {
		if resolved, ok := wsl.ParseUNC(canonical); err == nil && ok {
			location = resolved
		}
		path, _ = wsl.Folder(location.Distro, location.Path)
	} else if err == nil {
		path = canonical
	}
	return NotebookFile{Path: path, Name: filepath.Base(path), Folder: filepath.Dir(path), Revision: revision(data)}, nil
}

func (w *Workspace) Preview(path string) (dto.FilePreview, error) {
	preview := dto.FilePreview{Name: filepath.Base(path), Path: path}
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".parquet":
		return w.previewParquet(preview)
	case ".csv", ".tsv", ".py", ".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".sql", ".log":
	default:
		return preview, errors.New("Preview is available for Parquet, CSV, TSV, and common text files")
	}
	const limit = 256 << 10
	data, err := readLimited(path, limit+1)
	if err != nil {
		return preview, err
	}
	preview.Truncated = len(data) > limit
	if preview.Truncated {
		cut := strings.LastIndexByte(string(data[:limit]), '\n')
		if cut > 0 {
			data = data[:cut]
		} else {
			data = data[:limit]
		}
	}
	if !utf8.Valid(data) {
		return preview, errors.New("Preview requires UTF-8 text")
	}
	source := strings.TrimPrefix(string(data), "\ufeff")
	if ext != ".csv" && ext != ".tsv" {
		preview.Text = source
		return preview, nil
	}
	reader := csv.NewReader(strings.NewReader(source))
	reader.FieldsPerRecord = -1
	if ext == ".tsv" {
		reader.Comma = '\t'
	}
	preview.Rows = [][]string{}
	for {
		row, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return preview, err
		}
		if len(preview.Rows) == 101 {
			preview.Truncated = true
			break
		}
		preview.Rows = append(preview.Rows, row)
	}
	return preview, nil
}
