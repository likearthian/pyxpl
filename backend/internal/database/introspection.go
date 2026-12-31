package database

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// DibiEx schema snapshot limits. Only catalog and schema data belong here.
const cacheVersion = 1
const cacheTTL = 30 * 24 * time.Hour
const maxCacheBytes = 32 << 20
const maxCachedTables = 256

type SchemaRequest struct {
	Profile    string     `json:"profile"`
	Connection Connection `json:"connection"`
	Kind       string     `json:"kind"`
	Schema     string     `json:"schema"`
	Table      string     `json:"table"`
	Refresh    bool       `json:"refresh"`
	Discover   bool       `json:"discover"`
}

type Metadata struct {
	Datasets       []string  `json:"datasets,omitempty"`
	Tables         []Table   `json:"tables,omitempty"`
	Columns        []Column  `json:"columns,omitempty"`
	DDL            string    `json:"ddl,omitempty"`
	Description    string    `json:"description,omitempty"`
	EstimatedRows  *uint64   `json:"estimatedRows,omitempty"`
	PartitionCount *int64    `json:"partitionCount,omitempty"`
	Indexes        []string  `json:"indexes,omitempty"`
	Constraints    []string  `json:"constraints,omitempty"`
	Clustering     []string  `json:"clustering,omitempty"`
	Partitioning   string    `json:"partitioning,omitempty"`
	FetchedAt      time.Time `json:"fetchedAt"`
	FromCache      bool      `json:"fromCache,omitempty"`
	Note           string    `json:"note,omitempty"`
	Warning        string    `json:"warning,omitempty"`
}

type schemaSnapshot struct {
	Version int
	Key     string
	Entries map[string]Metadata
}

type schemaFlight struct {
	done  chan struct{}
	value Metadata
	err   error
}

// Introspector owns one cancellable generation per profile. No network I/O
// runs under the registry lock or the per-profile snapshot lock.
type Introspector struct {
	mu       sync.Mutex
	dir      string
	profiles map[string]*schemaCache
	closed   bool
	workers  sync.WaitGroup
}
type schemaCache struct {
	mu          sync.Mutex
	snapshot    schemaSnapshot
	path        string
	warning     string
	ctx         context.Context
	cancel      context.CancelFunc
	pending     map[string]*schemaFlight
	discovering bool
	dirty       bool
}

func NewIntrospector(dir string) *Introspector {
	return &Introspector{dir: dir, profiles: make(map[string]*schemaCache)}
}

func schemaIdentity(c Connection) string {
	c.Password, c.Project, c.Dataset, c.AutoJSON = "", "", "", false
	if c.Tunnel != nil {
		t := *c.Tunnel
		t.SSHPassword, t.SSHPassphrase = "", ""
		if u, err := url.Parse(t.ProxyURL); err == nil {
			u.User = nil
			t.ProxyURL = u.String()
		}
		c.Tunnel = &t
	}
	if c.Path != "" {
		if path, err := filepath.Abs(c.Path); err == nil {
			c.Path = path
		}
	}
	b, _ := json.Marshal(c)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func (p *Introspector) cachePath(id string) string {
	if p.dir == "" {
		return ""
	}
	return filepath.Join(p.dir, fmt.Sprintf("%x.json", sha256.Sum256([]byte(id))))
}

func (p *Introspector) cache(r SchemaRequest) (*schemaCache, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, context.Canceled
	}
	key := schemaIdentity(r.Connection)
	if old := p.profiles[r.Profile]; old != nil {
		if old.snapshot.Key == key {
			return old, nil
		}
		old.stop()
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &schemaCache{ctx: ctx, cancel: cancel, path: p.cachePath(r.Profile), pending: map[string]*schemaFlight{},
		snapshot: schemaSnapshot{cacheVersion, key, make(map[string]Metadata)}}
	if r.Connection.Path == ":memory:" {
		s.path = ""
	}
	s.read()
	p.profiles[r.Profile] = s
	return s, nil
}

func fresh(at time.Time) bool {
	age := time.Since(at)
	return age >= 0 && age < cacheTTL
}

func (s *schemaCache) read() {
	if s.path == "" {
		return
	}
	f, err := os.Open(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil {
		s.warning = "Schema cache unavailable"
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxCacheBytes+1))
	var snap schemaSnapshot
	if err != nil || len(data) > maxCacheBytes || json.Unmarshal(data, &snap) != nil || len(snap.Entries) > maxCachedTables {
		s.warning = "Invalid schema cache. Rebuilding from live metadata."
		return
	}
	if snap.Key != s.snapshot.Key || snap.Version != cacheVersion {
		return
	}
	for k, v := range snap.Entries {
		if fresh(v.FetchedAt) && len(v.Tables) <= 10000 && len(v.Columns) <= 100000 {
			s.snapshot.Entries[k] = v
		}
	}
}

func (s *schemaCache) evictOldest() {
	var oldest string
	for k, v := range s.snapshot.Entries {
		// Keep the catalog that seeds discovery when evicting table details.
		candidate := s.snapshot.Entries[oldest]
		if oldest == "" || len(v.Columns) > 0 && len(candidate.Columns) == 0 ||
			(len(v.Columns) > 0) == (len(candidate.Columns) > 0) && v.FetchedAt.Before(candidate.FetchedAt) {
			oldest = k
		}
	}
	delete(s.snapshot.Entries, oldest)
}

// Caller holds s.mu. Batch discovery writes instead of rewriting the file for every table.
func (s *schemaCache) save() {
	if !s.dirty || s.path == "" || s.ctx.Err() != nil {
		return
	}
	data, err := json.Marshal(s.snapshot)
	for len(data) > maxCacheBytes && len(s.snapshot.Entries) > 0 {
		for range max(1, len(s.snapshot.Entries)/4) {
			s.evictOldest()
		}
		data, err = json.Marshal(s.snapshot)
	}
	if err == nil {
		err = writeSchemaCache(s.path, data)
	}
	if err != nil {
		s.warning = "Unable to save schema cache: " + err.Error()
		return
	}
	s.dirty = false
}

func (s *schemaCache) stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.save()
	s.cancel()
}

func (p *Introspector) ReleaseCatalog(id string, invalidate bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if s := p.profiles[id]; s != nil {
		s.stop()
		delete(p.profiles, id)
	}
	if path := p.cachePath(id); invalidate && path != "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func StopIntrospection(p *Introspector) {
	p.mu.Lock()
	p.closed = true
	for _, s := range p.profiles {
		s.stop()
	}
	p.mu.Unlock()
	p.workers.Wait()
}

func (r SchemaRequest) key() string {
	b, _ := json.Marshal([]string{r.Kind, r.Connection.Project, r.Schema, r.Table})
	return string(b)
}

func (s *schemaCache) lookup(ctx context.Context, r SchemaRequest, load func(context.Context) (Metadata, error), background bool) (Metadata, error) {
	key := r.key()
	s.mu.Lock()
	if s.ctx.Err() != nil || ctx.Err() != nil {
		s.mu.Unlock()
		return Metadata{}, context.Canceled
	}
	previous, ok := s.snapshot.Entries[key]
	if ok && !r.Refresh && fresh(previous.FetchedAt) && s.pending[key] == nil {
		previous.FromCache = true
		previous.Warning = s.warning
		s.mu.Unlock()
		return previous, nil
	}
	if f := s.pending[key]; f != nil {
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return Metadata{}, ctx.Err()
		case <-s.ctx.Done():
			return Metadata{}, context.Canceled
		case <-f.done:
			if (errors.Is(f.err, context.DeadlineExceeded) || errors.Is(f.err, context.Canceled)) && ctx.Err() == nil && s.ctx.Err() == nil {
				return s.lookup(ctx, r, load, background)
			}
			return f.value, f.err
		}
	}
	f := &schemaFlight{done: make(chan struct{})}
	s.pending[key] = f
	s.mu.Unlock()
	child, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	defer cancel()
	value, err := load(child)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		err = context.Canceled
	}
	if err == nil && child.Err() != nil {
		err = child.Err()
	}
	if err == nil {
		value.FetchedAt = time.Now().UTC()
		if r.Connection.adobe() && value.Note != "" {
			preserveAdobeTypes(&value, previous)
		}
		s.snapshot.Entries[key] = value
		if len(s.snapshot.Entries) > maxCachedTables {
			s.evictOldest()
		}
		s.dirty = true
		if !background {
			s.save()
		}
		value.Warning = s.warning
	}
	f.value, f.err = value, err
	delete(s.pending, key)
	close(f.done)
	return value, err
}

func (p *Introspector) InspectDatabase(ctx context.Context, r SchemaRequest) (Metadata, error) {
	if r.Profile == "" {
		return Metadata{}, errors.New("missing connection profile")
	}
	s, err := p.cache(r)
	if err != nil {
		return Metadata{}, err
	}
	c := r.Connection
	value, err := s.lookup(ctx, r, func(ctx context.Context) (Metadata, error) {
		var m Metadata
		var err error
		switch r.Kind {
		case "datasets":
			m.Datasets, err = Service{}.BigQueryDatasets(ctx, c)
		case "tables":
			if c.Preset == "bigquery" {
				m.Tables, err = Service{}.BigQueryTables(ctx, c, r.Schema)
			} else {
				m.Tables, err = Service{}.DatabaseTables(ctx, c)
			}
		case "columns":
			reader := metadataReader{connection: c}
			defer reader.close()
			return reader.table(ctx, r.Schema, r.Table)
		default:
			err = errors.New("unknown catalog request")
		}
		return m, err
	}, false)
	if err == nil && r.Discover && r.Kind == "tables" && c.Preset != "bigquery" && len(value.Tables) > 0 {
		p.discover(s, r, value.Tables)
	}
	return value, err
}

func (p *Introspector) discover(s *schemaCache, r SchemaRequest, tables []Table) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || s.discovering || s.ctx.Err() != nil {
		return
	}
	s.discovering = true
	p.workers.Add(1)
	go func() {
		defer p.workers.Done()
		defer func() { p.mu.Lock(); s.discovering = false; p.mu.Unlock() }()
		defer func() { s.mu.Lock(); s.save(); s.mu.Unlock() }()
		ctx, cancel := context.WithTimeout(s.ctx, 2*time.Minute)
		defer cancel()
		reader := metadataReader{connection: r.Connection}
		defer reader.close()
		r.Kind, r.Refresh = "columns", false
		for i, t := range tables {
			if ctx.Err() != nil || i >= maxCachedTables-1 {
				break
			}
			r.Schema, r.Table = t.Schema, t.Name
			_, err := s.lookup(ctx, r, func(ctx context.Context) (Metadata, error) { return reader.table(ctx, t.Schema, t.Name) }, true)
			if err != nil && reader.openErr != nil {
				break
			}
		}
	}()
}
func writeSchemaCache(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), "schema-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
