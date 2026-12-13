package telemetry

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/strict"
	"encoding/hex"
	"fmt"
	"io"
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
func Endpoint(raw string) bool {
	p := strings.TrimSuffix(strings.TrimPrefix(raw, "http://127.0.0.1:"), "/api/sample")
	port, err := strconv.Atoi(p)
	return err == nil && port > 0 && port <= 65535 && raw == "http://127.0.0.1:"+strconv.Itoa(port)+"/api/sample"
}
func Send(ctx context.Context, endpoint, key string, v book.Sample) error {
	if !Endpoint(endpoint) || len(key) < 32 {
		return book.ErrDenied
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// Avoid reflection and DNS on the memory-constrained agent. Only ASCII identifiers cross this wire.
	idOK := func(v string) bool {
		return len(v) > 0 && len(v) <= 64 && strings.Trim(v, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == ""
	}
	if !idOK(v.Machine) || !idOK(v.Role) {
		return book.ErrDenied
	}
	integer := func(n int64) string { return strconv.FormatInt(n, 10) }
	decimal := func(n float64) string { return strconv.FormatFloat(n, 'f', 5, 64) }
	b := []byte(`{"Machine":"` + v.Machine + `","Role":"` + v.Role + `","At":` + integer(v.At) + `,"Heartbeat":` + integer(v.Heartbeat) + `,"Online":` + strconv.FormatBool(v.Online) + `,"Total":` + integer(v.Total) + `,"Free":` + integer(v.Free) + `,"CPU":` + decimal(v.CPU) + `,"Load":` + decimal(v.Load) + `,"Disk":` + decimal(v.Disk) + `,"Other":` + decimal(v.Other) + `,"Runs":{`)
	for id, u := range v.Runs {
		if !idOK(id) {
			return book.ErrDenied
		}
		if b[len(b)-1] != '{' {
			b = append(b, ',')
		}
		b = append(b, `"`+id+`":{"CPU":`+decimal(u.CPU)+`,"MiB":`+integer(u.MiB)+`}`...)
	}
	b = append(b, '}', '}')
	// Single Linux loopback socket. No proxy inheritance, redirects, DNS or transport pool.
	host := strings.TrimSuffix(strings.TrimPrefix(endpoint, "http://"), "/api/sample")
	port, _ := strconv.Atoi(strings.TrimPrefix(host, "127.0.0.1:"))
	fd, e := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if e != nil {
		return e
	}
	defer syscall.Close(fd)
	for _, opt := range []int{syscall.SO_SNDTIMEO, syscall.SO_RCVTIMEO} {
		if e = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, opt, &syscall.Timeval{Sec: 3}); e != nil {
			return e
		}
	}
	if e = syscall.Connect(fd, &syscall.SockaddrInet4{Port: port, Addr: [4]byte{127, 0, 0, 1}}); e != nil {
		return e
	}
	header := "POST /api/sample HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\nContent-Type: application/json\r\nX-Signature: " + Sign(key, b) + "\r\nContent-Length: " + strconv.Itoa(len(b)) + "\r\n\r\n"
	payload := append([]byte(header), b...)
	for len(payload) > 0 {
		n, e := syscall.Write(fd, payload)
		if e != nil {
			return e
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		payload = payload[n:]
	}
	var status [13]byte
	for n := 0; n < len(status); {
		k, e := syscall.Read(fd, status[n:])
		if e != nil || k == 0 {
			return book.ErrDenied
		}
		n += k
	}
	if !bytes.Equal(status[:], []byte("HTTP/1.1 204 ")) {
		return book.ErrDenied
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
	f, err := os.Open("/proc/stat")
	if err != nil {
		return v, false
	}
	var buf [512]byte
	n, _ := f.Read(buf[:])
	f.Close()
	first, _, _ := strings.Cut(string(buf[:n]), "\n")
	stat := strings.Fields(first)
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
	files, _ := os.ReadDir(dir)
	for _, f := range files {
		if f.Type().IsRegular() && strings.HasSuffix(f.Name(), ".pid") {
			roots[read(filepath.Join(dir, f.Name()))] = strings.TrimSuffix(f.Name(), ".pid")
		}
	}
	ticks := map[string]int64{}
	seen := map[string]bool{}
	for root, id := range roots {
		queue := []string{root}
		for len(queue) > 0 {
			pid := queue[0]
			queue = queue[1:]
			if seen[pid] || number(pid) <= 0 || pid != root && roots[pid] != "" {
				continue
			}
			seen[pid] = true
			dir := "/proc/" + pid
			raw := read(dir + "/stat")
			fields := strings.Fields(raw[strings.LastIndex(raw, ")")+1:])
			if len(fields) < 22 {
				continue
			}
			key := pid + ":" + fields[19]
			ticks[key] = number(fields[11]) + number(fields[12])
			u := v.Runs[id]
			if prev, ok := s.ticks[key]; ready && ok {
				u.CPU += 100 * float64(ticks[key]-prev) / float64(dt)
			}
			u.MiB += number(fields[21]) * int64(os.Getpagesize()) >> 20
			v.Runs[id] = u
			threads, _ := os.ReadDir(dir + "/task")
			for _, thread := range threads {
				children := read(dir + "/task/" + thread.Name() + "/children")
				queue = append(queue, strings.Fields(children)...)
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
