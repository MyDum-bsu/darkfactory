package meter

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestMultiSpool(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	cmd := exec.CommandContext(t.Context(), "sleep", "5")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	put := func(dir, name, text string) {
		if e := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
	}
	put(a, "a.pid", strconv.Itoa(os.Getpid()))
	put(b, "b.pid", strconv.Itoa(cmd.Process.Pid))
	put(b, "heartbeat", "pulse")
	if e := os.Symlink(filepath.Join(a, "a.pid"), filepath.Join(b, "link.pid")); e != nil {
		t.Fatal(e)
	}
	if ValidSpools([]string{a, b, a}) {
		t.Fatal("duplicate spool")
	}
	var s Sampler
	scan := func() (Sample, bool) { return s.ScanSpools("lab", "worker", []string{a, b}) }
	scan()
	time.Sleep(80 * time.Millisecond)
	v, ok := scan()
	if !ok || len(v.Runs) != 2 || v.Heartbeat == 0 || v.Runs["a"].MiB < 1 || v.Runs["b"].MiB < 1 {
		t.Fatal(v, ok)
	}
	put(a, "b.pid", "2")
	if _, ok = scan(); ok {
		t.Fatal("duplicate run")
	}
}
