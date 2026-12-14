// Package meter contains only the lightweight Linux sampler and its wire format.
package meter

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func Sign(key string, b []byte) string {
	h := hmac.New(sha256.New, []byte(key))
	h.Write(b)
	return hex.EncodeToString(h.Sum(nil))
}

var errSample = errors.New("invalid sample")

type Usage struct {
	CPU float64
	MiB int64
}
type Sample struct {
	ID, Machine, Role          string
	At, Heartbeat, Total, Free int64
	Online                     bool
	CPU, Load, Disk, Other     float64
	Runs                       map[string]Usage
}

func Endpoint(raw string) bool {
	p := strings.TrimSuffix(strings.TrimPrefix(raw, "http://127.0.0.1:"), "/api/sample")
	port, err := strconv.Atoi(p)
	return err == nil && port > 0 && port <= 65535 && raw == "http://127.0.0.1:"+strconv.Itoa(port)+"/api/sample"
}
func Send(ctx context.Context, endpoint, key string, v Sample) error {
	if !Endpoint(endpoint) || len(key) < 32 {
		return errSample
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// Avoid reflection and DNS on the memory-constrained agent. Only ASCII identifiers cross this wire.
	idOK := func(v string) bool {
		return len(v) > 0 && len(v) <= 64 && strings.Trim(v, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == ""
	}
	if !idOK(v.Machine) || !idOK(v.Role) {
		return errSample
	}
	integer := func(n int64) string { return strconv.FormatInt(n, 10) }
	decimal := func(n float64) string { return strconv.FormatFloat(n, 'f', 5, 64) }
	b := []byte(`{"Machine":"` + v.Machine + `","Role":"` + v.Role + `","At":` + integer(v.At) + `,"Heartbeat":` + integer(v.Heartbeat) + `,"Online":` + strconv.FormatBool(v.Online) + `,"Total":` + integer(v.Total) + `,"Free":` + integer(v.Free) + `,"CPU":` + decimal(v.CPU) + `,"Load":` + decimal(v.Load) + `,"Disk":` + decimal(v.Disk) + `,"Other":` + decimal(v.Other) + `,"Runs":{`)
	for id, u := range v.Runs {
		if !idOK(id) {
			return errSample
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
			return errSample
		}
		n += k
	}
	if !bytes.Equal(status[:], []byte("HTTP/1.1 204 ")) {
		return errSample
	}
	return nil
}

// Proc files report size zero. Read the short counters without ReadFile's
// repeated buffer growth. Keep an unbounded path for large child lists.
func read(p string) string {
	if strings.HasSuffix(p, "/children") {
		b, _ := os.ReadFile(p)
		return strings.TrimSpace(string(b))
	}
	fd, e := syscall.Open(p, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if e != nil {
		return ""
	}
	defer syscall.Close(fd)
	var buf [1024]byte
	n, e := syscall.Read(fd, buf[:])
	if e != nil {
		return ""
	}
	return strings.TrimSpace(string(buf[:n]))
}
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
			if total != 0 {
				return
			}
		}
	}
	return
}

type Sampler struct {
	total, idle int64
	ticks       map[string]int64
}

func ValidSpools(dirs []string) bool {
	seen := map[string]bool{}
	for _, dir := range dirs {
		real, e := filepath.EvalSymlinks(dir)
		if e != nil || real != dir || !filepath.IsAbs(dir) || seen[dir] {
			return false
		}
		st, e := os.Lstat(dir)
		if e != nil || !st.IsDir() {
			return false
		}
		seen[dir] = true
	}
	return len(dirs) > 0
}
func (s *Sampler) Scan(host, role, dir string, heartbeat int64) (Sample, bool) {
	v, ok := s.ScanSpools(host, role, []string{dir})
	v.Heartbeat = max(heartbeat, v.Heartbeat)
	return v, ok
}
func (s *Sampler) ScanSpools(host, role string, dirs []string) (Sample, bool) {
	v := Sample{Machine: host, Role: role, Online: true, Runs: map[string]Usage{}}
	if !ValidSpools(dirs) {
		return v, false
	}
	roots := map[string]string{}
	ids := map[string]bool{}
	for _, path := range dirs {
		if info, e := os.Lstat(filepath.Join(path, "heartbeat")); e == nil && info.Mode().IsRegular() {
			v.Heartbeat = max(v.Heartbeat, info.ModTime().UnixMilli())
		}
		if !readRoots(path, roots, ids) {
			return v, false
		}
	}
	v.At = time.Now().UnixMilli()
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
	if len(stat) < 9 || len(load) < 1 || syscall.Statfs(dirs[0], &disk) != nil || disk.Blocks == 0 || v.Total == 0 {
		return v, false
	}
	v.Load, _ = strconv.ParseFloat(load[0], 64)
	v.Disk = max(0, min(100, 100-100*float64(disk.Bavail)/float64(disk.Blocks)))
	total := int64(0)
	for _, str := range stat[1:9] {
		total += number(str)
	}
	idle := number(stat[4]) + number(stat[5])
	dt := total - s.total
	ready := s.total > 0 && dt > 0
	if ready {
		v.CPU = max(0, min(100, 100-100*float64(idle-s.idle)/float64(dt)))
	}
	s.total = total
	s.idle = idle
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

// Never descend into a checkout or follow a PID-file link. Nested process
// roots are partitioned by the shared roots map, not counted per spool.
func readRoots(path string, roots map[string]string, ids map[string]bool) bool {
	dir, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
	if e != nil {
		return false
	}
	defer dir.Close()
	for {
		files, e := dir.ReadDir(64)
		if e == io.EOF {
			return true
		}
		if e != nil {
			return false
		}
		for _, f := range files {
			if !f.Type().IsRegular() || !strings.HasSuffix(f.Name(), ".pid") {
				continue
			}
			id := strings.TrimSuffix(f.Name(), ".pid")
			pid := read(filepath.Join(path, f.Name()))
			if pid == "" {
				continue
			}
			if id == "" || ids[id] || roots[pid] != "" || number(pid) <= 0 || strconv.FormatInt(number(pid), 10) != pid {
				return false
			}
			roots[pid] = id
			ids[id] = true
		}
	}
}
