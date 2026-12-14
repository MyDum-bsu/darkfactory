package runtime

import (
	"bytes"
	"context"
	"df3/internal/book"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNativeDriver(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	if e := os.WriteFile("module", []byte("test"), 0600); e != nil {
		t.Fatal(e)
	}
	socket := filepath.Join(dir, "provider")
	l, e := net.Listen("unix", socket)
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	j := Job{
		ID: "r", SHA: strings.Repeat("a", 40), Role: "critic", Seat: pool[1], Scope: []string{"module"}, ReadOnly: true,
		Feedback: "PRIOR_WORKER_FEEDBACK_CANARY",
		Pool:     []Seat{pool[0], pool[1]},
		AgyMode:  AgyModeInteractivePersist,
		VerifyCmd: "go test ./...",
		Deliverables: []string{"report.md"},
		WaveTimeoutSeconds: 1800,
		MaxWaves: 8,
		WallBudgetSeconds: 7200,
		MaxContinuations: 5,
	}
	encoded := commandData(j)
	for _, leak := range []string{"PRIOR_WORKER_FEEDBACK_CANARY", pool[0].Model, pool[1].Model, AgyModeInteractivePersist, "report.md"} {
		if strings.Contains(string(encoded), leak) {
			t.Fatalf("commandData leaked %q into batch review payload: %s", leak, encoded)
		}
	}
	var sentBody string
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-DF3-Max-Cost-Micro") != "0" || r.Header.Get("X-DF3-Provider") != "agy" {
			http.Error(w, "", http.StatusForbidden)
			return
		}
		var reqObj struct {
			Model    string              `json:"model"`
			Messages []map[string]string `json:"messages"`
		}
		if json.NewDecoder(r.Body).Decode(&reqObj) == nil && len(reqObj.Messages) > 0 {
			sentBody = reqObj.Messages[len(reqObj.Messages)-1]["content"]
		}
		w.Header().Set("X-Codex-Secondary-Used-Percent", "98")
		payload, _ := json.Marshal(Result{ID: j.ID, SHA: j.SHA, Verdict: "APPROVE"})
		fmt.Fprintf(w, `{"model":%q,"choices":[{"message":{"content":%q}}]}`, j.Seat.Model, string(payload))
	})}
	go srv.Serve(l)
	defer srv.Close()
	var out bytes.Buffer
	if e = DriverWithSeat(context.Background(), j.Seat, bytes.NewReader(encoded), &out, socket); e != nil {
		t.Fatal(e)
	}
	for _, leak := range []string{"PRIOR_WORKER_FEEDBACK_CANARY", pool[0].Model, AgyModeInteractivePersist, "report.md"} {
		if strings.Contains(sentBody, leak) {
			t.Fatalf("driver leaked %q into review LLM prompt: %s", leak, sentBody)
		}
	}
	var r Result
	if json.Unmarshal(out.Bytes(), &r) != nil || !r.QuotaKnown || r.Remaining != 2 || r.Verdict != "APPROVE" {
		t.Fatal("driver")
	}
	if _, ok := QuotaHeader(map[string]string{"minutes": "2"}); ok {
		t.Fatal("VM usage not quota")
	}
	if _, e = source(Job{Scope: []string{"../bad"}}); e != book.ErrDenied {
		t.Fatal("scope")
	}
}
