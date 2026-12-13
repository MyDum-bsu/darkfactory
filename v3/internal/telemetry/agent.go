package telemetry

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"df3/internal/book"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

func Sign(key string, b []byte) string {
	h := hmac.New(sha256.New, []byte(key))
	h.Write(b)
	return hex.EncodeToString(h.Sum(nil))
}

var validID = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`) })

func Accept(b *book.Book, keys map[string]string, body []byte, sig string, now int64) error {
	var v book.Sample
	if json.Unmarshal(body, &v) != nil {
		return book.Denied
	}
	key := keys[v.Machine]
	pct := func(n float64) bool { return n >= 0 && n <= 100 }
	if len(key) < 32 || !hmac.Equal([]byte(sig), []byte(Sign(key, body))) || !validID().MatchString(v.Machine) || !validID().MatchString(v.Role) || v.At < now-30000 || v.At > now || v.Total <= 0 || v.Heartbeat < 0 || v.Other > v.CPU || v.Heartbeat > now || !pct(v.CPU) || !pct(v.Disk) || !pct(v.Other) || v.Free < 0 || v.Free > v.Total || v.Load < 0 {
		return book.Denied
	}
	return b.Change(0, "sample", func(x *book.Tx) error {
		for _, p := range x.Samples {
			if p.Machine == v.Machine && p.At >= v.At {
				return book.Denied
			}
		}
		for id, u := range v.Runs {
			r := x.Runs[id]
			if r.Machine != v.Machine || r.Start > v.At || r.End != 0 && r.End <= v.At || !pct(u.CPU) || u.MiB < 0 {
				return book.Denied
			}
		}
		v.ID = fmt.Sprintf("%s:%d", v.Machine, v.At)
		x.Put(v)
		return nil
	})
}
func Endpoint(raw string) bool {
	u, e := url.Parse(raw)
	if e != nil {
		return false
	}
	port, err := strconv.Atoi(u.Port())
	return err == nil && port > 0 && port <= 65535 && u.Scheme == "http" && u.Hostname() == "127.0.0.1" && u.Port() != "" && u.User == nil && u.RequestURI() == "/api/sample" && u.Fragment == ""
}
func Send(ctx context.Context, endpoint, key string, v book.Sample) error {
	if !Endpoint(endpoint) || len(key) < 32 {
		return book.Denied
	}
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	u, _ := url.Parse(endpoint)
	dialer := net.Dialer{Timeout: 3 * time.Second}
	conn, e := dialer.DialContext(ctx, "tcp4", u.Host)
	if e != nil {
		return e
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, e = fmt.Fprintf(conn, "POST /api/sample HTTP/1.1\r\nHost: %s\r\nConnection: close\r\nContent-Type: application/json\r\nX-Signature: %s\r\nContent-Length: %d\r\n\r\n%s", u.Host, Sign(key, b), len(b), b)
	if e != nil {
		return e
	}
	status, e := bufio.NewReader(io.LimitReader(conn, 1024)).ReadString('\n')
	if e != nil || !strings.HasPrefix(status, "HTTP/1.1 204 ") {
		return book.Denied
	}
	return nil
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
func read(p string) string  { b, _ := os.ReadFile(p); return strings.TrimSpace(string(b)) }
func number(s string) int64 { n, _ := strconv.ParseInt(s, 10, 64); return n }
func Memory() (total, free int64) {
	for line := range strings.SplitSeq(read("/proc/meminfo"), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "MemTotal:":
			total = number(f[1]) / 1024
		case "MemAvailable:":
			free = number(f[1]) / 1024
		}
	}
	return
}

type Sampler struct {
	total, idle int64
	ticks       map[string]int64
}

func (s *Sampler) Scan(host, role, dir string, heartbeat int64) (book.Sample, bool) {
	v := book.Sample{Machine: host, Role: role, Online: true, Heartbeat: heartbeat, At: time.Now().UnixMilli(), Runs: map[string]book.Usage{}}
	v.Total, v.Free = Memory()
	stat := strings.Fields(read("/proc/stat"))
	load := strings.Fields(read("/proc/loadavg"))
	var disk syscall.Statfs_t
	if len(stat) < 9 || len(load) < 1 || syscall.Statfs(dir, &disk) != nil || disk.Blocks == 0 || v.Total == 0 {
		return v, false
	}
	v.Load, _ = strconv.ParseFloat(load[0], 64)
	v.Disk = 100 - 100*float64(disk.Bavail)/float64(disk.Blocks)
	total := int64(0)
	for _, str := range stat[1:9] {
		total += number(str)
	}
	idle := number(stat[4]) + number(stat[5])
	dt := total - s.total
	ready := s.total > 0 && dt > 0
	if ready {
		v.CPU = 100 - 100*float64(idle-s.idle)/float64(dt)
	}
	s.total = total
	s.idle = idle
	roots := map[string]string{}
	files, _ := filepath.Glob(filepath.Join(dir, "*.pid"))
	for _, path := range files {
		roots[read(path)] = strings.TrimSuffix(filepath.Base(path), ".pid")
	}
	ticks := map[string]int64{}
	if len(roots) > 0 {
		procs, _ := filepath.Glob("/proc/[0-9]*/stat")
		proc := map[string][]string{}
		for _, path := range procs {
			raw := read(path)
			f := strings.Fields(raw[strings.LastIndex(raw, ")")+1:])
			if len(f) >= 22 {
				proc[filepath.Base(filepath.Dir(path))] = f
			}
		}
		for pid, f := range proc {
			key := pid + ":" + f[19]
			ticks[key] = number(f[11]) + number(f[12])
			for range 128 {
				if id := roots[pid]; id != "" {
					u := v.Runs[id]
					if prev, ok := s.ticks[key]; ready && ok {
						u.CPU += 100 * float64(ticks[key]-prev) / float64(dt)
					}
					u.MiB += number(f[21]) * int64(os.Getpagesize()) >> 20
					v.Runs[id] = u
					break
				}
				p := proc[pid]
				if p == nil {
					break
				}
				pid = p[1]
			}
		}
	}
	s.ticks = ticks
	v.Other = v.CPU
	for _, u := range v.Runs {
		v.Other = max(0, v.Other-u.CPU)
	}
	return v, ready
}
