package book

import (
	"context"
	"database/sql"
	"df3/internal/notify"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
)

type queryContext interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// EventsSince verifies the full SHA-256 hash chain from genesis (seq=1) through
// head_seq, projects transactions via internal/notify using point-in-time state
// at each seq, validates (afterSeq, afterIdx) against head_seq and len(projected(afterSeq)),
// and returns a <=64 KiB canonical notify.Response.
func (b *Book) EventsSince(afterSeq int64, afterIdx int, limit int) (notify.Response, error) {
	if b == nil || b.db == nil {
		return notify.Response{}, ErrDenied
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return eventsSinceQuery(context.Background(), b.db, afterSeq, afterIdx, limit)
}

// EventsSinceFile opens an existing regular 0600 SQLite WAL Book in read-only
// query_only mode and executes EventsSince without mutating or creating files.
func EventsSinceFile(ctx context.Context, path string, afterSeq int64, afterIdx int, limit int) (notify.Response, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return notify.Response{}, err
	}
	fi, err := os.Lstat(abs)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm() != 0600 {
		return notify.Response{}, errors.New("unsafe database")
	}
	uri := url.URL{Scheme: "file", Path: abs, RawQuery: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return notify.Response{}, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	return eventsSinceQuery(ctx, db, afterSeq, afterIdx, limit)
}

// InspectCursor verifies the full SHA-256 chain from genesis through head_seq,
// validates (seq, idx) against head_seq and len(projected(seq)), and returns
// head_seq together with the current bootstrap cursor.
func (b *Book) InspectCursor(seq int64, idx int) (headSeq int64, bootstrap notify.Cursor, err error) {
	if b == nil || b.db == nil {
		return 0, notify.Cursor{}, ErrDenied
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return inspectCursorQuery(context.Background(), b.db, seq, idx)
}

func toTaskFact(key string, t Task) notify.TaskFact {
	id := t.ID
	if id == "" {
		id = key
	}
	return notify.TaskFact{
		ID:           id,
		Project:      t.Project,
		Request:      t.Request,
		SpecReviewID: t.SpecReviewID,
		SHA:          t.SHA,
		Status:       t.Status,
		Title:        t.Title,
		Feedback:     t.Feedback,
		FastTrack:    t.FastTrack,
	}
}

func toQuestionFact(key string, q Question) notify.QuestionFact {
	id := q.ID
	if id == "" {
		id = key
	}
	return notify.QuestionFact{
		ID:      id,
		Task:    q.Task,
		Project: q.Project,
		Kind:    q.Kind,
		Text:    q.Text,
		SHA:     q.SHA,
		Status:  q.Status,
	}
}

func toSpecReviewFact(key string, sr SpecReview) notify.SpecReviewFact {
	id := sr.ID
	if id == "" {
		id = key
	}
	return notify.SpecReviewFact{
		ID:      id,
		CaseID:  sr.CaseID,
		Project: sr.Project,
		Round:   sr.Round,
		Status:  sr.Status,
		Summary: sr.Summary,
	}
}

func buildTxInput(seq int64, atMs int64, prevExisted map[string]bool, prevStatus map[string]string, stateAtSeq State, patch State) notify.TxInput {
	in := notify.TxInput{
		Seq:             seq,
		AtMs:            atMs,
		PrevTaskExisted: prevExisted,
		PrevTaskStatus:  prevStatus,
	}
	if len(patch.Tasks) > 0 {
		in.DeltaTasks = make(map[string]notify.TaskFact, len(patch.Tasks))
		for k, t := range patch.Tasks {
			in.DeltaTasks[k] = toTaskFact(k, t)
		}
	}
	if len(patch.Questions) > 0 {
		in.DeltaQuestions = make(map[string]notify.QuestionFact, len(patch.Questions))
		in.StateTasks = make(map[string]notify.TaskFact, len(patch.Questions))
		for k, q := range patch.Questions {
			in.DeltaQuestions[k] = toQuestionFact(k, q)
			if q.Task != "" {
				if t, ok := stateAtSeq.Tasks[q.Task]; ok {
					in.StateTasks[q.Task] = toTaskFact(q.Task, t)
				}
			}
		}
	}
	if len(patch.SpecReviews) > 0 {
		in.DeltaSpecReviews = make(map[string]notify.SpecReviewFact, len(patch.SpecReviews))
		for k, sr := range patch.SpecReviews {
			in.DeltaSpecReviews[k] = toSpecReviewFact(k, sr)
		}
	}
	return in
}

func eventsSinceQuery(ctx context.Context, db queryContext, afterSeq int64, afterIdx int, limit int) (notify.Response, error) {
	if limit <= 0 {
		return notify.Response{}, notify.ErrInvalidLimit
	}
	if limit > notify.MaxLimit {
		limit = notify.MaxLimit
	}
	if afterSeq < 0 || afterIdx < 0 || (afterSeq == 0 && afterIdx != 0) {
		return notify.Response{}, notify.ErrInvalidCursor
	}
	isBootstrap := afterSeq == 0 && afterIdx == 0
	recentCap := min(limit, notify.MaxRecentEvents)

	rows, err := db.QueryContext(ctx, `SELECT seq,ts,entity_type,entity_id,event_kind,payload_json,sha256_prev,sha256 FROM book_events ORDER BY seq`)
	if err != nil {
		return notify.Response{}, err
	}
	defer rows.Close()

	var (
		s                 State
		last              int64
		head              string
		headSeqCount      int
		afterSeqCount     int
		recent            []notify.Event
		collected         []notify.Event
		hasMoreAfterLimit bool
	)

	for rows.Next() {
		var seq int
		var m Mark
		var typ, prev, hash string
		var p []byte
		if err := rows.Scan(&seq, &m.At, &typ, &m.ID, &m.Kind, &p, &prev, &hash); err != nil {
			return notify.Response{}, fmt.Errorf("%w: scan: %v", notify.ErrBookCorrupt, err)
		}
		if seq != s.Seq+1 || m.At <= last || prev != head || digest(seq, m, typ, prev, p) != hash {
			return notify.Response{}, fmt.Errorf("%w: broken book chain at seq %d", notify.ErrBookCorrupt, seq)
		}
		_, patch, err := decodePatch(p)
		if err != nil {
			return notify.Response{}, fmt.Errorf("%w: decode seq %d: %v", notify.ErrBookCorrupt, seq, err)
		}

		seq64 := int64(seq)
		hasEventFacts := len(patch.Tasks) > 0 || len(patch.Questions) > 0 || len(patch.SpecReviews) > 0
		needProject := hasEventFacts && (isBootstrap || seq64 == afterSeq || (seq64 > afterSeq && !hasMoreAfterLimit))

		var prevExisted map[string]bool
		var prevStatus map[string]string
		if needProject && len(patch.Tasks) > 0 {
			prevExisted = make(map[string]bool, len(patch.Tasks))
			prevStatus = make(map[string]string, len(patch.Tasks))
			for k, t := range patch.Tasks {
				id := t.ID
				if id == "" {
					id = k
				}
				if old, ok := s.Tasks[id]; ok {
					prevExisted[id] = true
					prevStatus[id] = old.Status
				}
			}
		}

		if err := applyPatch(&s, patch); err != nil {
			return notify.Response{}, fmt.Errorf("%w: apply seq %d: %v", notify.ErrBookCorrupt, seq, err)
		}

		var evts []notify.Event
		if needProject {
			txIn := buildTxInput(seq64, m.At, prevExisted, prevStatus, s, patch)
			evts = notify.ProjectTx(txIn, Sensitive)
		}

		if isBootstrap {
			headSeqCount = len(evts)
			if len(evts) > 0 && recentCap > 0 {
				recent = append(recent, evts...)
				if len(recent) > recentCap {
					trimmed := make([]notify.Event, recentCap)
					copy(trimmed, recent[len(recent)-recentCap:])
					recent = trimmed
				}
			}
		} else if seq64 == afterSeq {
			afterSeqCount = len(evts)
			for _, ev := range evts {
				if ev.Idx > afterIdx {
					if len(collected) < limit {
						collected = append(collected, ev)
					} else {
						hasMoreAfterLimit = true
					}
				}
			}
		} else if seq64 > afterSeq && !hasMoreAfterLimit {
			for _, ev := range evts {
				if len(collected) < limit {
					collected = append(collected, ev)
				} else {
					hasMoreAfterLimit = true
				}
			}
		}

		s.Seq = seq
		s.Last = m.At
		last = m.At
		head = hash
		if seq%256 == 0 {
			trim(s, last)
		}
	}
	if err := rows.Err(); err != nil {
		return notify.Response{}, err
	}

	headSeq := int64(s.Seq)
	if isBootstrap {
		return notify.BuildBootstrapResponse(headSeq, headSeqCount, recent), nil
	}
	afterCur := notify.Cursor{Seq: afterSeq, Idx: afterIdx}
	if !notify.ValidCursorForSeq(afterCur, headSeq, afterSeqCount) {
		return notify.Response{}, notify.ErrInvalidCursor
	}
	return notify.BuildIncrementalResponse(afterCur, headSeq, collected, hasMoreAfterLimit), nil
}

func inspectCursorQuery(ctx context.Context, db queryContext, targetSeq int64, targetIdx int) (int64, notify.Cursor, error) {
	if targetSeq < 0 || targetIdx < 0 || (targetSeq == 0 && targetIdx != 0) {
		return 0, notify.Cursor{}, notify.ErrInvalidCursor
	}
	rows, err := db.QueryContext(ctx, `SELECT seq,ts,entity_type,entity_id,event_kind,payload_json,sha256_prev,sha256 FROM book_events ORDER BY seq`)
	if err != nil {
		return 0, notify.Cursor{}, err
	}
	defer rows.Close()

	var (
		s            State
		last         int64
		head         string
		targetCount  int
		headSeqCount int
	)

	for rows.Next() {
		var seq int
		var m Mark
		var typ, prev, hash string
		var p []byte
		if err := rows.Scan(&seq, &m.At, &typ, &m.ID, &m.Kind, &p, &prev, &hash); err != nil {
			return 0, notify.Cursor{}, fmt.Errorf("%w: scan: %v", notify.ErrBookCorrupt, err)
		}
		if seq != s.Seq+1 || m.At <= last || prev != head || digest(seq, m, typ, prev, p) != hash {
			return 0, notify.Cursor{}, fmt.Errorf("%w: broken book chain at seq %d", notify.ErrBookCorrupt, seq)
		}
		_, patch, err := decodePatch(p)
		if err != nil {
			return 0, notify.Cursor{}, fmt.Errorf("%w: decode seq %d: %v", notify.ErrBookCorrupt, seq, err)
		}

		seq64 := int64(seq)
		hasEventFacts := len(patch.Tasks) > 0 || len(patch.Questions) > 0 || len(patch.SpecReviews) > 0

		var prevExisted map[string]bool
		var prevStatus map[string]string
		if hasEventFacts && len(patch.Tasks) > 0 {
			prevExisted = make(map[string]bool, len(patch.Tasks))
			prevStatus = make(map[string]string, len(patch.Tasks))
			for k, t := range patch.Tasks {
				id := t.ID
				if id == "" {
					id = k
				}
				if old, ok := s.Tasks[id]; ok {
					prevExisted[id] = true
					prevStatus[id] = old.Status
				}
			}
		}

		if err := applyPatch(&s, patch); err != nil {
			return 0, notify.Cursor{}, fmt.Errorf("%w: apply seq %d: %v", notify.ErrBookCorrupt, seq, err)
		}

		var count int
		if hasEventFacts {
			txIn := buildTxInput(seq64, m.At, prevExisted, prevStatus, s, patch)
			count = len(notify.ProjectTx(txIn, Sensitive))
		}
		headSeqCount = count
		if seq64 == targetSeq {
			targetCount = count
		}

		s.Seq = seq
		s.Last = m.At
		last = m.At
		head = hash
		if seq%256 == 0 {
			trim(s, last)
		}
	}
	if err := rows.Err(); err != nil {
		return 0, notify.Cursor{}, err
	}

	headSeq := int64(s.Seq)
	bootstrap := notify.BootstrapCursor(headSeq, headSeqCount)
	if !notify.ValidCursorForSeq(notify.Cursor{Seq: targetSeq, Idx: targetIdx}, headSeq, targetCount) {
		return headSeq, bootstrap, notify.ErrInvalidCursor
	}
	return headSeq, bootstrap, nil
}
