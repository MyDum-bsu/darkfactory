// Package book stores atomic sets of facts. All projections use the same reducer.
package book

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"df3/internal/telemetry/meter"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	_ "modernc.org/sqlite"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type Project struct {
	ID, Name, Space, Channel, Base string
	DefaultProfile                 string `json:",omitempty"`
	Rank, Slots                    int
	Push                           bool
}
type Request struct {
	ID, Project, Title, Outcome, Raw, Status, Source string
	Profile                                          string `json:",omitempty"`
	Priority                                         int
	Created, Closed                                  int64
}
type Task struct {
	Preferred                                                                                                             string
	Profile                                                                                                               string `json:",omitempty"`
	ID, Request, Project, Parent, Title, Role, Effort, Status, Release, Worktree, Branch, SHA, Verified, Source, Feedback string
	Deps                                                                                                                  []string
	Priority, Rework, Max                                                                                                 int
	Created, Returned                                                                                                     int64
}
type Word struct {
	ID, Request, Task, Decision, Text string
	At                                int64
}
type Option struct {
	Text        string
	Recommended bool
}
type Question struct {
	ID, Task, Project, Kind, Text, SHA, Status string
	Options                                    []Option
	Reversible                                 bool
	Auto                                       *int64
	At                                         int64
}
type Decision struct {
	ID, Task, Question, SHA, Reason, Actor, Failure string
	Choice                                          int
	At                                              int64
}
type Run struct {
	Reserved                                                                           int
	ID, Task, Role, Provider, Model, Family, Machine, Tab, Status, Error, SHA, Verdict string
	Attempt, Exit, TokensIn, TokensOut, CostMicro                                      int
	Start, End                                                                         int64
	Rework, Limit                                                                      bool
}
type Check struct {
	ID, Run, Path, Failure, SHA   string
	Passed, Failed, Skipped, Exit int
	Duration, CPU, MiB            int64
}
type Usage = meter.Usage
type Sample = meter.Sample
type Candidate struct {
	ID, Boost, Blocked string
	Priority, Rank     int
	Recovery           bool
	Needs              []string
}
type Queue struct {
	ID, Chosen, Expected string
	At                   int64
	Rows                 []Candidate
	Slots, Free, SlotMiB int
	Killed               bool
	Quota                map[string]int
}
type Lease struct {
	ID, Token, Branch, Project, Run string
	Until                           int64
}
type Proof struct {
	Branch                                                                                                        string
	ID, Task, SHA, Main, Base, Worker, L1, L2, Arbiter, Hygiene, Merge, Push, CI, Deploy, Smoke, Rollback, Failed string
	L2Skipped                                                                                                     bool `json:",omitempty"`
	Files                                                                                                         int
	At                                                                                                            int64
}
type Signal struct {
	ID, Kind, Ref string
	At            int64
}
type Mark struct {
	At       int64
	Kind, ID string
}
type Transition struct {
	ID, Status string
	At         int64
}
type State struct {
	Seq       int   `json:"-"`
	Last      int64 `json:"-"`
	transient bool
	Changes   []Transition        `json:"-"`
	Projects  map[string]Project  `json:",omitempty"`
	Requests  map[string]Request  `json:",omitempty"`
	Tasks     map[string]Task     `json:",omitempty"`
	Words     map[string]Word     `json:",omitempty"`
	Questions map[string]Question `json:",omitempty"`
	Decisions map[string]Decision `json:",omitempty"`
	Runs      map[string]Run      `json:",omitempty"`
	Checks    map[string]Check    `json:",omitempty"`
	Samples   map[string]Sample   `json:",omitempty"`
	Queues    map[string]Queue    `json:",omitempty"`
	Leases    map[string]Lease    `json:",omitempty"`
	Proofs    map[string]Proof    `json:",omitempty"`
	Signals   map[string]Signal   `json:",omitempty"`
	History   []Mark              `json:",omitempty"`
}
type Book struct {
	db     *sql.DB
	mu     sync.Mutex
	live   State
	head   string
	schema int
}
type Tx struct {
	State
	At      int64
	patch   State
	typ, id string
	invalid bool
}

func put[T any](m *map[string]T, id string, v T) {
	if *m == nil {
		*m = map[string]T{}
	}
	(*m)[id] = v
}
func (x *Tx) Put(value any) {
	switch v := value.(type) {
	case Decision:
		x.invalid = x.invalid || x.Decisions[v.ID].ID != ""
	case Word:
		x.invalid = x.invalid || x.Words[v.ID].ID != ""
	case Proof:
		x.invalid = x.invalid || x.Proofs[v.ID].ID != ""
	case Check:
		x.invalid = x.invalid || x.Checks[v.ID].ID != ""
	case Run:
		x.invalid = x.invalid || x.Runs[v.ID].End != 0
	}
	for _, s := range []*State{&x.State, &x.patch} {
		switch v := value.(type) {
		case Project:
			put(&s.Projects, v.ID, v)
			x.id = v.ID
		case Request:
			put(&s.Requests, v.ID, v)
			x.id = v.ID
		case Task:
			put(&s.Tasks, v.ID, v)
			x.id = v.ID
		case Word:
			put(&s.Words, v.ID, v)
			x.id = v.ID
		case Question:
			put(&s.Questions, v.ID, v)
			x.id = v.ID
		case Decision:
			put(&s.Decisions, v.ID, v)
			x.id = v.ID
		case Run:
			put(&s.Runs, v.ID, v)
			x.id = v.ID
		case Check:
			put(&s.Checks, v.ID, v)
			x.id = v.ID
		case Sample:
			put(&s.Samples, v.ID, v)
			x.id = v.ID
		case Queue:
			put(&s.Queues, v.ID, v)
			x.id = v.ID
		case Lease:
			put(&s.Leases, v.ID, v)
			x.id = v.ID
		case Proof:
			put(&s.Proofs, v.ID, v)
			x.id = v.ID
		case Signal:
			put(&s.Signals, v.ID, v)
			x.id = v.ID
		default:
			panic("unknown fact")
		}
	}
	x.typ = fmt.Sprintf("%T", value)
	if _, ok := value.(Sample); ok {
		x.typ = "book.Sample"
	}
}
func Open(path string) (*Book, error) {
	abs, e := filepath.Abs(path)
	if e != nil {
		return nil, e
	}
	dir := filepath.Dir(abs)
	if e = os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	info, e := os.Lstat(dir)
	if e != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return nil, errors.New("private book directory required")
	}
	if f, err := os.Lstat(abs); err == nil && (!f.Mode().IsRegular() || f.Mode().Perm() != 0600) {
		return nil, errors.New("unsafe database")
	}
	f, e := os.OpenFile(abs, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	f.Close()
	uri := url.URL{Scheme: "file", Path: abs, RawQuery: "_txlock=immediate&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)"}
	db, e := sql.Open("sqlite", uri.String())
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	_, e = db.Exec(`CREATE TABLE IF NOT EXISTS book_events(seq INTEGER PRIMARY KEY,ts INTEGER NOT NULL UNIQUE,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,event_kind TEXT NOT NULL,payload_json BLOB NOT NULL,sha256_prev TEXT NOT NULL,sha256 TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS wake ON book_events(seq) WHERE event_kind NOT IN ('dispatch','heartbeat','sample','cursor','delivery');
 CREATE TRIGGER IF NOT EXISTS sequential BEFORE INSERT ON book_events WHEN NEW.seq != COALESCE((SELECT max(seq)+1 FROM book_events),1) OR NEW.ts<=COALESCE((SELECT max(ts) FROM book_events),0) OR NEW.sha256_prev!=COALESCE((SELECT sha256 FROM book_events ORDER BY seq DESC LIMIT 1),'') BEGIN SELECT RAISE(ABORT,'non-sequential'); END;
 CREATE TRIGGER IF NOT EXISTS immutable BEFORE UPDATE ON book_events BEGIN SELECT RAISE(ABORT,'immutable'); END;
 CREATE TRIGGER IF NOT EXISTS permanent BEFORE DELETE ON book_events BEGIN SELECT RAISE(ABORT,'immutable'); END;`)
	if e != nil {
		db.Close()
		return nil, e
	}
	for view, key := range map[string]string{"runs": "Runs", "check_files": "Checks", "machine_samples": "Samples", "queue_snapshots": "Queues"} {
		if _, e = db.Exec(fmt.Sprintf(`CREATE VIEW IF NOT EXISTS %s AS SELECT seq,ts,j.key AS id,j.value AS fact FROM book_events,json_each(CAST(payload_json AS TEXT),'$.%s') j`, view, key)); e != nil {
			db.Close()
			return nil, e
		}
	}
	_, e = db.Exec(`CREATE VIEW IF NOT EXISTS queue_deviations AS SELECT * FROM queue_snapshots WHERE fact->>'Chosen' != fact->>'Expected'`)
	if e != nil {
		db.Close()
		return nil, e
	}
	return &Book{db: db}, nil
}
func (b *Book) Close() { b.db.Close() }

type query interface {
	Query(string, ...any) (*sql.Rows, error)
}

func digest(seq int, m Mark, typ, prev string, p []byte) string {
	h := sha256.New()
	fmt.Fprintf(h, "%d:%d:%q:%q:%q:%s:", seq, m.At, typ, m.ID, m.Kind, prev)
	h.Write(p)
	return fmt.Sprintf("%x", h.Sum(nil))
}
func (b *Book) replay(db query, at int64) (s State, head string, err error) {
	var last int64
	if at == 0 {
		r, e := db.Query(`PRAGMA schema_version`)
		if e != nil {
			return s, "", e
		}
		var schema int
		if !r.Next() || r.Scan(&schema) != nil {
			r.Close()
			return s, "", ErrDenied
		}
		r.Close()
		if b.schema == schema {
			s = b.live
			head = b.head
		}
		b.schema = schema
		b.live = State{}
		b.head = ""
		last = s.Last
	}
	rows, e := db.Query(`SELECT * FROM book_events WHERE seq>? AND (?=0 OR ts<=?) ORDER BY seq`, s.Seq, at, at)
	if e != nil {
		return s, "", e
	}
	defer rows.Close()
	for rows.Next() {
		var seq int
		var m Mark
		var typ, prev, hash string
		var p []byte
		if e = rows.Scan(&seq, &m.At, &typ, &m.ID, &m.Kind, &p, &prev, &hash); e != nil {
			return s, "", e
		}
		if seq != s.Seq+1 || m.At <= last || prev != head || digest(seq, m, typ, prev, p) != hash {
			return s, "", errors.New("broken book chain")
		}
		var delta struct{ Tasks map[string]Task }
		if bytes.Contains(p, []byte(`"Tasks":`)) {
			if e = json.Unmarshal(p, &delta); e != nil {
				return s, "", e
			}
		}
		for _, id := range slices.Sorted(maps.Keys(delta.Tasks)) {
			t := delta.Tasks[id]
			if s.Tasks[id].Status != t.Status {
				s.Changes = append(s.Changes, Transition{id, t.Status, m.At})
			}
		}
		if e = json.Unmarshal(p, &s); e != nil {
			return s, "", e
		}
		// History is the scrubber index, not the event count. Keep the first and
		// latest instant and semantic changes, not every idle poll or heartbeat.
		if s.transient && len(s.History) > 1 {
			s.History = s.History[:len(s.History)-1]
		}
		s.transient = false
		if typ == "book.Sample" || typ == "book.Queue" && m.Kind == "dispatch" || m.Kind == "heartbeat" || m.Kind == "cursor" || m.Kind == "delivery" {
			var groups map[string]json.RawMessage
			if e = json.Unmarshal(p, &groups); e != nil {
				return s, "", e
			}
			if len(groups) == 1 {
				for k := range groups {
					s.transient = k == "Samples" || k == "Queues" || k == "Signals" || k == "Leases"
				}
			}
		}
		s.Seq = seq
		s.Last = m.At
		s.History = append(s.History, m)
		last = m.At
		head = hash
		if seq%256 == 0 {
			trim(s, last)
		}
	}
	if rows.Err() != nil {
		return State{}, "", rows.Err()
	}
	trim(s, last)
	if at == 0 {
		b.live = s
		b.head = head
		s.Projects = maps.Clone(s.Projects)
		s.Tasks = maps.Clone(s.Tasks)
		s.Requests = maps.Clone(s.Requests)
		s.Words = maps.Clone(s.Words)
		s.Questions = maps.Clone(s.Questions)
		s.Decisions = maps.Clone(s.Decisions)
		s.Runs = maps.Clone(s.Runs)
		s.Checks = maps.Clone(s.Checks)
		s.Samples = maps.Clone(s.Samples)
		s.Queues = maps.Clone(s.Queues)
		s.Leases = maps.Clone(s.Leases)
		s.Proofs = maps.Clone(s.Proofs)
		s.Signals = maps.Clone(s.Signals)
		s.History = slices.Clone(s.History)
		s.Changes = slices.Clone(s.Changes)
		for k, t := range s.Tasks {
			t.Deps = slices.Clone(t.Deps)
			s.Tasks[k] = t
		}
		for k, q := range s.Questions {
			q.Options = slices.Clone(q.Options)
			if q.Auto != nil {
				a := *q.Auto
				q.Auto = &a
			}
			s.Questions[k] = q
		}
		for k, v := range s.Samples {
			v.Runs = maps.Clone(v.Runs)
			s.Samples[k] = v
		}
		for k, q := range s.Queues {
			q.Quota = maps.Clone(q.Quota)
			q.Rows = slices.Clone(q.Rows)
			for i := range q.Rows {
				q.Rows[i].Needs = slices.Clone(q.Rows[i].Needs)
			}
			s.Queues[k] = q
		}
	}
	return s, head, nil
}
func trim(s State, last int64) {
	hosts := map[string]int64{}
	for _, v := range s.Samples {
		hosts[v.Machine] = max(hosts[v.Machine], v.At)
	}
	for id, v := range s.Samples {
		if v.At < last-600000 && v.At < hosts[v.Machine] {
			delete(s.Samples, id)
		}
	}
	var latest int64
	for _, q := range s.Queues {
		latest = max(latest, q.At)
	}
	for id, q := range s.Queues {
		if q.At < latest && q.Expected == q.Chosen {
			delete(s.Queues, id)
		}
	}
}
func (b *Book) Watermark() (int, error) {
	var n int
	err := b.db.QueryRow(`SELECT coalesce(max(seq),0) FROM book_events WHERE event_kind NOT IN ('dispatch','heartbeat','sample','cursor','delivery')`).Scan(&n)
	return n, err
}
func (b *Book) Count() (int, error) {
	var n int
	e := b.db.QueryRow("SELECT coalesce(max(seq),0) FROM book_events").Scan(&n)
	return n, e
}
func (b *Book) View(at int64) (State, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	s, _, e := b.replay(b.db, at)
	return s, e
}
func (b *Book) Change(at int64, kind string, fn func(*Tx) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	tx, e := b.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	s, prev, e := b.replay(tx, 0)
	if e != nil {
		return e
	}
	n := s.Seq
	if at == 0 {
		at = time.Now().UnixMilli()
	}
	if n > 0 {
		at = max(at, s.Last+1)
	}
	x := &Tx{State: s, At: at}
	if e = fn(x); e != nil || x.typ == "" {
		return e
	}
	if x.invalid {
		return ErrDenied
	}
	p, e := json.Marshal(x.patch)
	if e != nil {
		return e
	}
	m := Mark{at, kind, x.id}
	_, e = tx.Exec(`INSERT INTO book_events VALUES(?,?,?,?,?,?,?,?)`, n+1, at, x.typ, x.id, kind, p, prev, digest(n+1, m, x.typ, prev, p))
	if e != nil {
		return e
	}
	return tx.Commit()
}
