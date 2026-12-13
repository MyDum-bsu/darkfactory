package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

// A live tab retains its writer fence even after the controller disappears.
// An interrupted pipeline never infers release authority from a tab's exit code.
func (e *Engine) Reconcile(spool string) error {
	return e.B.Change(0, "reconcile", func(x *book.Tx) error {
		for id, l := range x.Leases {
			if l.Token == "" || l.Project != e.Project {
				continue
			}
			t := x.Tasks[id]
			r := x.Runs[l.Run]
			path := filepath.Join(spool, l.Run)
			out, err := runtime.Receipt(path)
			if err != nil {
				if raw, readErr := os.ReadFile(path + ".pid"); readErr == nil {
					pid, parseErr := strconv.Atoi(string(raw))
					if parseErr != nil || pid < 1 {
						return book.Denied
					}
					if syscall.Kill(pid, 0) == nil {
						l.Until = x.At + 30000
						x.Put(l)
						continue
					}
				}
				if l.Until > time.Now().UnixMilli() {
					continue
				}
			}
			if r.ID != "" && r.End == 0 {
				r.End = x.At
				r.Status = "stopped"
				r.Exit = 1
				if err == nil && out.ID == r.ID && runtime.Clean(t.Worktree, out.SHA) {
					r.SHA = out.SHA
					r.Error = "receipt retained"
					if r.Role == "worker" {
						t.SHA = out.SHA
						x.Put(t)
					}
				}
				x.Put(r)
			}
			l.Token = ""
			x.Put(l)
			if err = x.Ask(t, "red_stop", "Сеанс прерван. Сверить квитанцию перед продолжением?", false); err != nil {
				return err
			}
		}
		return nil
	})
}
