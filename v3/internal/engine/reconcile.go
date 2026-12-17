package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"maps"
	"path/filepath"
	"slices"
	"time"
)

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
			for _, item := range open {
				r := item.run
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
			if err := x.Ask(t, "red_stop", "Сеанс прерван. Сверить квитанцию перед продолжением?", false); err != nil {
				return err
			}
		}
		return nil
	})
}
