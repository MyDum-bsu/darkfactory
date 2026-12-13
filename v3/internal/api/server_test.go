package api

import (
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/demo"
	"df3/internal/htmlsnap"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestReplayEveryView(t *testing.T) {
	b, e := book.Open(filepath.Join(t.TempDir(), "store", "book.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if e = demo.Seed(b); e != nil {
		t.Fatal(e)
	}
	live, e := b.View(0)
	if e != nil {
		t.Fatal(e)
	}
	if len(live.Tasks) != 14 || len(live.History) != 37 {
		t.Fatal("seed")
	}
	for n, m := range live.History {
		view := func() Snapshot {
			s, e := b.View(m.At)
			if e != nil {
				t.Fatal(e)
			}
			return Project(s, m.At, m.At-86400000, true, false)
		}
		a := view()
		if len(a.History) != n+1 || !reflect.DeepEqual(a.History, live.History[:n+1]) || !reflect.DeepEqual(a, view()) {
			t.Fatalf("prefix %d", n)
		}
		for _, r := range a.Runs {
			if r.Start > m.At || r.End > m.At {
				t.Fatal("future run")
			}
		}
		for _, p := range a.Proofs {
			if p.At > m.At {
				t.Fatal("future proof")
			}
		}
		for _, h := range a.Hosts {
			if h != nil && h.At > m.At {
				t.Fatal("future sample")
			}
		}
		if a.Diagnostics.Work+a.Diagnostics.Check+a.Diagnostics.Both+a.Diagnostics.Rework+a.Diagnostics.Wait > m.At-live.History[0].At {
			t.Fatal("overlap")
		}
		if n < 30 && a.Tasks["T11"].Verified != "" {
			t.Fatal("future release")
		}
	}
}
func TestIngress(t *testing.T) {
	b, e := book.Open(filepath.Join(t.TempDir(), "store", "book.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if e = demo.Seed(b); e != nil {
		t.Fatal(e)
	}
	app := Server{Host: "127.0.0.1:7313", Demo: b, Live: b, Write: true, Secret: rand.Text() + rand.Text()}
	body := `{"Project":"sound","Text":"demo","Outcome":"ready"}`
	for _, v := range []struct {
		path, body, origin string
		auth               bool
		code               int
	}{{"/api/state?mode=live", "", "", false, 403}, {"/api/request", body, "", false, 403}, {"/api/request", body, "https://invalid", true, 403}, {"/api/request?mode=mistake", body, "", true, 403}, {"/api/request?at=", body, "", true, 403}, {"/api/request", body + "{}", "", true, 403}, {"/api/request", body + strings.Repeat(" ", 65536), "", true, 403}, {"/api/request", `{"Text":"1","text":"2","Project":"sound","Outcome":"ok"}`, "", true, 403}, {"/miniapp/api/request", body, "", true, 403}, {"/api/request", body, "", true, 204}, {"/api/state?at=bad", "", "", true, 403}, {"/api/state", "", "", false, 200}} {
		method := http.MethodGet
		if v.body != "" {
			method = "POST"
		}
		r := httptest.NewRequest(method, v.path, strings.NewReader(v.body))
		r.Host = app.Host
		r.Header.Set("Content-Type", "application/json")
		if v.auth {
			r.Header.Set("Authorization", "Bearer "+app.Secret)
		}
		r.Header.Set("Origin", v.origin)
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		if w.Code != v.code || !strings.Contains(w.Header().Get("Content-Security-Policy"), "script-src 'self'; style-src 'self'") {
			t.Fatal(v.path, w.Code)
		}
		if strings.Contains(w.Body.String(), app.Secret) || strings.Contains(w.Body.String(), "Leases") {
			t.Fatal("leak")
		}
	}
	s, _ := b.View(0)
	if s.History[len(s.History)-1].At-s.History[0].At != 2160001 {
		t.Fatal("virtual clock")
	}
	app.MiniOnly = true
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/api/state", nil)
	r.Host = app.Host
	app.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("router escape")
	}
}
func TestOffline(t *testing.T) {
	s := book.State{Tasks: map[string]book.Task{"a": {Title: "<script>alert(1)</script>"}, "b": {Title: "https://example.invalid"}, "c": {Title: "token=" + rand.Text()}, "d": {Title: "javascript:alert(1)"}}}
	var b strings.Builder
	if e := htmlsnap.Render(&b, s, time.Now().UnixMilli()); e != nil {
		t.Fatal(e)
	}
	for _, x := range []string{"<script", "token=", "https:", "javascript:"} {
		if strings.Contains(b.String(), x) {
			t.Fatal("unsafe snapshot")
		}
	}
	if !strings.Contains(b.String(), "&lt;script&gt;") {
		t.Fatal("escaping")
	}
}
