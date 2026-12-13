// Package telemetry authenticates and projects the meter's signed samples.
package telemetry

import (
	"crypto/hmac"
	"df3/internal/book"
	"df3/internal/strict"
	"df3/internal/telemetry/meter"
	"fmt"
	"regexp"
	"sync"
)

type Sampler = meter.Sampler

var Sign = meter.Sign
var Send = meter.Send
var Memory = meter.Memory
var Endpoint = meter.Endpoint
var validID = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`) })

func Accept(b *book.Book, keys map[string]string, body []byte, sig string, now int64) error {
	var v book.Sample
	if strict.Decode(body, &v) != nil {
		return book.ErrDenied
	}
	key := keys[v.Machine]
	pct := func(n float64) bool { return n >= 0 && n <= 100 }
	if len(key) < 32 || !hmac.Equal([]byte(sig), []byte(Sign(key, body))) || !validID().MatchString(v.Machine) || !validID().MatchString(v.Role) || v.At < now-30000 || v.At > now || v.Total <= 0 || v.Heartbeat < 0 || v.Other > v.CPU || v.Heartbeat > now || !pct(v.CPU) || !pct(v.Disk) || !pct(v.Other) || v.Free < 0 || v.Free > v.Total || v.Load < 0 {
		return book.ErrDenied
	}
	return b.Change(0, "sample", func(x *book.Tx) error {
		for _, p := range x.Samples {
			if p.Machine == v.Machine && p.At >= v.At {
				return book.ErrDenied
			}
		}
		for id, u := range v.Runs {
			r := x.Runs[id]
			if r.Machine != v.Machine || r.Start > v.At || r.End != 0 && r.End <= v.At || !pct(u.CPU) || u.MiB < 0 {
				return book.ErrDenied
			}
		}
		v.ID = fmt.Sprintf("%s:%d", v.Machine, v.At)
		x.Put(v)
		return nil
	})
}
func Latest(s book.State, at int64) map[string]*book.Sample {
	out := map[string]*book.Sample{}
	for _, r := range s.Runs {
		out[r.Machine] = nil
	}
	for _, p := range s.Samples {
		if p.At <= at && (out[p.Machine] == nil || out[p.Machine].At < p.At) {
			out[p.Machine] = &p
		}
	}
	for k, v := range out {
		if v != nil && (!v.Online || at-v.At >= 30000) {
			out[k] = nil
		}
	}
	return out
}
