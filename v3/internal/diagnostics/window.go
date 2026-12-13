package diagnostics

import (
	"df3/internal/book"
	"slices"
)

type Report struct {
	Work, Check, Both, Rework, Wait, Heartbeat int64
	Limits, Stops, Misses, Repeats, Deviations int
}

// Partition every occupied millisecond exactly once. Rework wins over concurrent work.
func Window(s book.State, from, to int64) (r Report) {
	type counts [4]int
	events := map[int64]counts{}
	var times []int64
	edge := func(t int64, k, n int) {
		v, ok := events[t]
		if !ok {
			times = append(times, t)
		}
		v[k] += n
		events[t] = v
	}
	span := func(a, b int64, k int) {
		if b == 0 {
			b = to
		}
		a = max(from, a)
		b = min(to, b)
		if b > a {
			edge(a, k, 1)
			edge(b, k, -1)
		}
	}
	inside := func(t int64) bool { return t >= from && t < to }
	for _, v := range s.Runs {
		k := 0
		switch v.Role {
		case "critic", "check", "arbiter":
			k = 1
		}
		if v.Rework {
			k = 2
		}
		span(v.Start, v.End, k)
		if inside(v.End) {
			if v.Limit {
				r.Limits++
			}
			if v.Status == "timeout" || v.Status == "stopped" {
				r.Stops++
			}
		}
	}
	wait := map[string]int64{}
	for _, v := range s.Changes {
		if a := wait[v.ID]; a != 0 {
			span(a, v.At, 3)
			delete(wait, v.ID)
		}
		switch v.Status {
		case "queued", "waiting_deps", "waiting_owner", "rework":
			wait[v.ID] = v.At
		}
	}
	for _, a := range wait {
		span(a, to, 3)
	}
	slices.Sort(times)
	var c counts
	last := from
	for _, t := range times {
		dt := t - last
		switch {
		case c[2] > 0:
			r.Rework += dt
		case c[0] > 0 && c[1] > 0:
			r.Both += dt
		case c[0] > 0:
			r.Work += dt
		case c[1] > 0:
			r.Check += dt
		case c[3] > 0:
			r.Wait += dt
		}
		for i, n := range events[t] {
			c[i] += n
		}
		last = t
	}
	for _, q := range s.Queues {
		if q.At <= to {
			r.Heartbeat = max(r.Heartbeat, q.At)
		}
		if inside(q.At) && q.Expected != q.Chosen {
			r.Deviations++
		}
	}
	for _, a := range s.Signals {
		if inside(a.At) {
			switch a.Kind {
			case "miss":
				r.Misses++
			case "repeat":
				r.Repeats++
			}
		}
	}
	return
}
