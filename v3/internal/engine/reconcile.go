package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"maps"
	"path/filepath"
	"slices"
	"time"
)

// Select the original immutable worker receipt deterministically even when
// more than one attempt submitted the same SHA.
func latestCompletedWorker(s book.State, t book.Task) book.Run {
	var worker book.Run
	for _, r := range s.Runs {
		if r.Task != t.ID || r.SHA != t.SHA || r.Role != "worker" || r.Status != "ok" || r.Verdict != "DONE" || r.End == 0 {
			continue
		}
		if r.End > worker.End || r.End == worker.End && r.ID > worker.ID {
			worker = r
		}
	}
	return worker
}

// A live tab retains its writer fence even after the controller disappears.
// An interrupted pipeline never infers release authority from a tab's exit code.
func (e *Engine) Reconcile(spool string) error {
	return e.B.Change(0, "reconcile", func(x *book.Tx) error {
		for _, id := range slices.Sorted(maps.Keys(x.Leases)) {
			l := x.Leases[id]
			_, active := e.active.Load(l.Token)
			if active || l.Token == "" || l.Project != e.Project {
				continue
			}
			t := x.Tasks[id]
			runIDs := slices.Clone(l.Runs)
			if l.Run != "" && !slices.Contains(runIDs, l.Run) {
				runIDs = append(runIDs, l.Run)
			}
			type openRun struct {
				run book.Run
				out runtime.Result
				err error
			}
			var open []openRun
			anyLive := false
			anyMissingReceipt := false
			for _, rid := range runIDs {
				r := x.Runs[rid]
				if r.ID == "" || r.End != 0 {
					continue
				}
				out, err := runtime.Receipt(filepath.Join(spool, r.ID))
				if err != nil {
					if runtime.Live(spool, r.ID) {
						anyLive = true
					}
					anyMissingReceipt = true
				}
				open = append(open, openRun{run: r, out: out, err: err})
			}
			if anyLive {
				l.Until = x.At + 30000
				x.Put(l)
				continue
			}
			if (len(open) == 0 || anyMissingReceipt) && l.Until > time.Now().UnixMilli() {
				continue
			}
			checksOnly := t.Status == "checking" && len(open) > 0 && t.SHA != ""
			for _, item := range open {
				r := item.run
				checksOnly = checksOnly && r.Role == "check" && r.Task == t.ID
				r.End = x.At
				r.Status = "stopped"
				r.Exit = 1
				if item.err == nil && item.out.ID == r.ID && runtime.Clean(t.Worktree, item.out.SHA) {
					r.SHA = item.out.SHA
					r.Error = "receipt retained"
					if r.Role == "worker" {
						t.SHA = item.out.SHA
						x.Put(t)
					}
				}
				x.Put(r)
			}
			l.Token = ""
			x.Put(l)
			if checksOnly && latestCompletedWorker(x.State, t).ID != "" && runtime.Clean(t.Worktree, t.SHA) {
				t.ResumeCheckSHA = t.SHA
				t.Status = "queued"
				x.Put(t)
				continue
			}
			if err := x.Ask(t, "red_stop", "Сеанс прерван. Сверить квитанцию перед продолжением?", false); err != nil {
				return err
			}
		}
		return nil
	})
}
