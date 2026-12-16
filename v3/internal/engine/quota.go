package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/strict"
	"maps"
	"os"
	"strconv"
	"strings"
	"time"
)

func key(s runtime.Seat) string { return s.Provider + "/" + s.Model }

// Use the same pair selection at admission and execution. A preferred
// worker can be the only available independent critic for another worker.
func (e *Engine) routeWorker(id string, q map[string]int, excluded []string) (runtime.Seat, error) {
	critics := e.pool("critic")
	for _, worker := range preferred(e.pool("worker"), id) {
		if _, err := runtime.Route([]runtime.Seat{worker}, q, excluded...); err != nil {
			continue
		}
		if _, err := runtime.Route(critics, q, append(excluded, worker.Family)...); err == nil {
			return worker, nil
		}
	}
	return runtime.Seat{}, errQuota
}

func (e *Engine) hasWorkerSeat(id string) bool {
	if id == "" {
		return false
	}
	for _, s := range e.pool("worker") {
		if strings.EqualFold(key(s), id) {
			return true
		}
	}
	return false
}

func (e *Engine) routeWorkerForTask(t book.Task, q map[string]int, excluded []string) (runtime.Seat, error) {
	spec, ok := book.LookupProfile(t.Profile)
	if !ok {
		return runtime.Seat{}, errQuota
	}
	pref := t.Preferred
	if pref == "" && spec.PreferredWorker != "" && e.hasWorkerSeat(spec.PreferredWorker) {
		pref = spec.PreferredWorker
	}
	if seat, err := e.routeWorker(pref, q, excluded); err == nil {
		return seat, nil
	}
	if spec.L2OptionalForTrivial && !e.Publish && !e.isPostCutover(t) {
		return runtime.Route(preferred(e.pool("worker"), pref), q, excluded...)
	}
	return runtime.Seat{}, errQuota
}

func (e *Engine) quota() map[string]int {
	now := time.Now().UnixMilli()
	q := maps.Clone(e.Limits.Quota)
	var stamp int64
	if e.QuotaFile != "" {
		var src struct {
			At        int64
			Remaining map[string]int
			Headers   map[string]map[string]string
		}
		q = nil
		if raw, err := os.ReadFile(e.QuotaFile); err == nil && len(raw) <= 1<<20 && strict.Decode(raw, &src) == nil && src.At > now-300000 && src.At <= now {
			stamp = src.At
			q = src.Remaining
			if q == nil {
				q = map[string]int{}
			}
			for id, h := range src.Headers {
				if pct, ok := runtime.QuotaHeader(h); ok {
					q[id] = pct
				}
			}
		}
	}
	s, err := e.B.View(0)
	if err != nil {
		return nil
	}
	out := map[string]int{}
	for _, seat := range e.Seats {
		id := key(seat)
		pct, known := q[id]
		observed := stamp
		m := s.Signals["subscription:"+id]
		if m.At > now-quotaGrace.Milliseconds() && (!known || m.At > observed) {
			pct, err = strconv.Atoi(m.Ref)
			known = err == nil
			observed = m.At
		}
		v := s.Signals["quota:"+id]
		// A direct rate-limit receipt wins even if the authorizing client
		// immediately echoes an older, nonzero cached subscription window.
		if (v.At > observed || v.Ref == "0") && v.At > now-300000 {
			pct, err = strconv.Atoi(v.Ref)
			known = err == nil
		}
		if known && pct >= 0 && pct <= 100 {
			out[id] = pct
		}
	}
	return out
}
func (e *Engine) reserve(x *book.Tx, t book.Task, j runtime.Job) error {
	remaining := e.CapMicro
	for _, r := range x.Runs {
		if x.Tasks[r.Task].Request != t.Request {
			continue
		}
		n := r.CostMicro
		if r.Status != "ok" {
			n = max(n, r.Reserved)
		}
		if n < 0 || n > remaining {
			return book.ErrDenied
		}
		remaining -= n
	}
	if j.MaxCostMicro < 0 || j.MaxCostMicro > remaining {
		return book.ErrDenied
	}
	return nil
}
func preferred(seats []runtime.Seat, id string) []runtime.Seat {
	if id == "" {
		return seats
	}
	for i, s := range seats {
		if strings.EqualFold(key(s), id) {
			out := []runtime.Seat{s}
			out = append(out, seats[:i]...)
			return append(out, seats[i+1:]...)
		}
	}
	return nil
}
