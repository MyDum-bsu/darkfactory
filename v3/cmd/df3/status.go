package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/release"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// status must not initialize, migrate or acquire a write transaction on a Book.
// Fold only operational facts from one read-only WAL snapshot, checking every
// link in the ledger without returning words, paths, leases or provider data.
func status(ctx context.Context, file string, out io.Writer) error {
	abs, err := filepath.Abs(file)
	if err != nil {
		return fault.New("STATUS_PATH", "Supply an existing --book path")
	}
	fi, err := os.Lstat(abs)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm() != 0600 {
		return fault.New("STATUS_BOOK", "Select an existing 0600 Book")
	}
	uri := url.URL{Scheme: "file", Path: abs, RawQuery: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return fault.New("STATUS_OPEN", "Cannot open Book read-only")
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, "SELECT seq,ts,entity_type,entity_id,event_kind,payload_json,sha256_prev,sha256 FROM book_events ORDER BY seq")
	if err != nil {
		return fault.New("STATUS_READ", "Check ledger schema and WAL access")
	}
	defer rows.Close()
	var s book.State
	var head string
	var queue book.Queue
	bad := fault.New("STATUS_CHAIN", "The Book event chain is incomplete or corrupt")
	for rows.Next() {
		var seq int
		var at int64
		var typ, id, kind, prev, hash string
		var payload []byte
		if rows.Scan(&seq, &at, &typ, &id, &kind, &payload, &prev, &hash) != nil || prev != head || seq != s.Seq+1 || at <= s.Last {
			return bad
		}
		h := sha256.New()
		fmt.Fprintf(h, "%d:%d:%q:%q:%q:%s:", seq, at, typ, id, kind, prev)
		h.Write(payload)
		if hash != fmt.Sprintf("%x", h.Sum(nil)) {
			return bad
		}
		s.Seq = seq
		s.Last = at
		head = hash
		// Ignore sample bodies, including in transactions that also change
		// project facts. An explicit field takes priority over the embedding.
		delta := struct {
			*book.State
			Samples struct{}
		}{State: &s}
		if json.Unmarshal(payload, &delta) != nil {
			return bad
		}
		for _, q := range s.Queues {
			if q.At > queue.At {
				queue = q
			}
		}
		s.Queues = nil
	}
	if rows.Err() != nil {
		return bad
	}
	projects := []any{}
	tasks := []any{}
	requests := []any{}
	questions := []any{}
	runs := []any{}
	proofs := []any{}
	for _, id := range slices.Sorted(maps.Keys(s.Projects)) {
		p := s.Projects[id]
		projects = append(projects, map[string]any{"id": p.ID, "rank": p.Rank, "slots": p.Slots, "publish": p.Push, "heartbeat_ms": s.Signals["pulse:"+id].At})
	}
	for _, id := range slices.Sorted(maps.Keys(s.Requests)) {
		r := s.Requests[id]
		requests = append(requests, map[string]any{"id": r.ID, "project": r.Project, "profile": book.EffectiveProfile(r.Profile), "status": r.Status, "title": fault.Summary(r.Title, 100)})
	}
	for _, id := range slices.Sorted(maps.Keys(s.Tasks)) {
		t := s.Tasks[id]
		tasks = append(tasks, map[string]any{"id": id, "project": t.Project, "request": t.Request, "profile": book.EffectiveProfile(t.Profile), "title": fault.Summary(t.Title, 140), "role": t.Role, "status": t.Status, "sha": t.SHA, "release": t.Release, "priority": t.Priority, "rework": t.Rework, "deps": t.Deps})
	}
	for _, id := range slices.Sorted(maps.Keys(s.Questions)) {
		q := s.Questions[id]
		if q.Status == "open" {
			questions = append(questions, map[string]any{"id": q.ID, "task": q.Task, "project": q.Project, "kind": q.Kind, "text": fault.Summary(q.Text, 320), "sha": q.SHA, "auto_ms": q.Auto})
		}
	}
	for _, id := range slices.Sorted(maps.Keys(s.Runs)) {
		r := s.Runs[id]
		if r.End == 0 || time.Since(time.UnixMilli(r.End)) < 24*time.Hour {
			runs = append(runs, map[string]any{"id": r.ID, "task": r.Task, "role": r.Role, "provider": r.Provider, "family": r.Family, "status": r.Status, "verdict": r.Verdict, "sha": r.SHA, "detail": fault.Summary(r.Error, 360)})
		}
	}
	for _, id := range slices.Sorted(maps.Keys(s.Proofs)) {
		p := s.Proofs[id]
		proofs = append(proofs, map[string]any{"id": id, "task": p.Task, "sha": p.SHA, "accepted": release.Green(s, p), "published": release.Verified(s, p), "checks": p.Files, "l2": p.L2})
	}
	probes := map[string]any{}
	for id, v := range s.Signals {
		if strings.HasPrefix(id, "probe:") {
			probes[strings.TrimPrefix(id, "probe:")] = map[string]any{"at_ms": v.At, "state": v.Ref}
		}
	}
	return json.NewEncoder(out).Encode(map[string]any{"seq": s.Seq, "at_ms": s.Last, "head": head, "projects": projects, "requests": requests, "tasks": tasks, "runs": runs, "open_questions": questions, "proofs": proofs, "queue": queue.Rows, "slots": queue.Slots, "free_mib": queue.Free, "quota": queue.Quota, "probes": probes})
}
