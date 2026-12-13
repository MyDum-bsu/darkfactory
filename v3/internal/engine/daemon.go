package engine

import (
	"context"
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/telemetry"
	"fmt"
	"path/filepath"
	"sync"
	"time"
)

// Run owns the scheduling loop, not the worker lifetime. Slow reviews cannot
// block admission, the five-minute decision clock or the dispatcher pulse.
func (e *Engine) Run(ctx context.Context, spool string) error {
	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() { cancel(); wg.Wait() }()
	wake := make(chan struct{}, 1)
	fail := make(chan error, 1)
	launch := func(l book.Lease) {
		e.active.Store(l.Token, true)
		wg.Go(func() {
			defer e.active.Delete(l.Token)
			if err := e.work(ctx, l); err != nil {
				select {
				case fail <- err:
				default:
				}
				return
			}
			select {
			case wake <- struct{}{}:
			default:
			}
		})
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	previous := -1
	var deadline <-chan time.Time
	var last time.Time
	for {
		pulse := time.Since(last) >= 15*time.Second
		n, err := e.B.Watermark()
		if err != nil {
			return err
		}
		if pulse || previous != n {
			if pulse {
				last = time.Now()
				if err = runtime.Atomic(filepath.Join(spool, "heartbeat"), []byte(fmt.Sprint(last.UnixMilli()))); err != nil {
					return err
				}
				if err = e.Reconcile(spool); err != nil {
					return err
				}
				if err = e.B.Change(0, "heartbeat", func(x *book.Tx) error {
					key := "pulse:" + e.Project
					v := x.Signals[key]
					if v.At > 0 && x.At-v.At > 30000 {
						x.Put(book.Signal{ID: fmt.Sprintf("miss:%d", x.At), Kind: "miss", At: x.At, Ref: e.Project})
					}
					x.Put(book.Signal{ID: key, Kind: "pulse", At: x.At})
					return nil
				}); err != nil {
					return err
				}
			}
			_, free := telemetry.Memory()
			if err = e.dispatch(int(free), launch); err != nil {
				return err
			}
			if e.Defaults {
				state, err := e.B.View(0)
				if err != nil {
					return err
				}
				var next int64
				for _, q := range state.Questions {
					if q.Status == "open" && q.Project == e.Project && q.Auto != nil && (next == 0 || *q.Auto < next) {
						next = *q.Auto
					}
				}
				deadline = nil
				if next > 0 {
					deadline = time.After(time.Until(time.UnixMilli(next)))
				}
			}
			// Do not consume concurrent intake that arrived after this pass began.
			previous = n
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-fail:
			return err
		case <-deadline:
			previous = -1
		case <-wake:
			previous = -1
		case <-tick.C:
		}
	}
}
