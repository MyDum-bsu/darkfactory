package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"df3/internal/strict"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

func key(s runtime.Seat) string { return s.Provider + "/" + s.Model }

var d88KeywordRe = regexp.MustCompile(`(?i)red-team|prompt-injection|exploit|ssrf|privilege-escalation|secret-exfiltration|cve|sandbox-escape`)

var securitySurfaceRoots = []string{
	"ops/bin/pi-codex",
	"v3/internal/runtime/sandbox",
	"v3/internal/runtime/bwrap",
	"v3/internal/bridge",
	"internal/sync",
	"scripts/landlock",
}

func isSecuritySurfacePath(p string) bool {
	c := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(p)), "./")
	switch {
	case c == "ops/bin/pi-codex" || strings.HasPrefix(c, "ops/bin/pi-codex/"):
		return true
	case strings.HasPrefix(c, "v3/internal/runtime/sandbox"):
		return true
	case strings.HasPrefix(c, "v3/internal/runtime/bwrap"):
		return true
	case c == "v3/internal/bridge" || strings.HasPrefix(c, "v3/internal/bridge/"):
		return true
	case c == "internal/sync" || strings.HasPrefix(c, "internal/sync/"):
		return true
	case strings.HasPrefix(c, "scripts/landlock"):
		return true
	default:
		return false
	}
}

func allowedPathTouchesSecuritySurface(p string) bool {
	if isSecuritySurfacePath(p) {
		return true
	}
	raw := filepath.ToSlash(strings.TrimSpace(p))
	if raw == "" || !strings.HasSuffix(raw, "/") {
		return false
	}
	cleaned := path.Clean(raw)
	if cleaned == "." || cleaned == "/" {
		return true
	}
	prefix := strings.TrimPrefix(cleaned, "./") + "/"
	for _, root := range securitySurfaceRoots {
		if strings.HasPrefix(root, prefix) {
			return true
		}
	}
	return false
}

func cleanGitDiffPath(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.IndexByte(s, '\t'); idx >= 0 {
		s = s[:idx]
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if unq, err := strconv.Unquote(s); err == nil {
			s = unq
		} else {
			s = s[1 : len(s)-1]
		}
	}
	if s == "" || s == "/dev/null" {
		return ""
	}
	s = filepath.ToSlash(s)
	s = strings.TrimPrefix(s, "a/")
	s = strings.TrimPrefix(s, "b/")
	return strings.TrimPrefix(s, "./")
}

func parseDiffGitHeader(rest string) (string, string) {
	rest = strings.TrimSpace(rest)
	if rest == "" {
		return "", ""
	}
	// Quoted paths: diff --git "a/foo bar" "b/foo bar"
	if rest[0] == '"' {
		first, rem, ok := splitQuotedToken(rest)
		if ok {
			second, _, _ := splitQuotedToken(strings.TrimSpace(rem))
			return cleanGitDiffPath(first), cleanGitDiffPath(second)
		}
	}
	// Standard git diff --git a/<path> b/<path>
	if idx := strings.Index(rest, " b/"); idx >= 0 {
		return cleanGitDiffPath(rest[:idx]), cleanGitDiffPath(rest[idx+1:])
	}
	parts := strings.Fields(rest)
	if len(parts) >= 2 {
		return cleanGitDiffPath(parts[0]), cleanGitDiffPath(parts[1])
	}
	if len(parts) == 1 {
		return cleanGitDiffPath(parts[0]), ""
	}
	return "", ""
}

func splitQuotedToken(s string) (token, rest string, ok bool) {
	if s == "" {
		return "", "", false
	}
	if s[0] != '"' {
		fields := strings.Fields(s)
		if len(fields) == 0 {
			return "", "", false
		}
		tok := fields[0]
		return tok, strings.TrimSpace(s[len(tok):]), true
	}
	escaped := false
	for i := 1; i < len(s); i++ {
		if escaped {
			escaped = false
			continue
		}
		if s[i] == '\\' {
			escaped = true
			continue
		}
		if s[i] == '"' {
			return s[:i+1], s[i+1:], true
		}
	}
	return s, "", true
}

func diffTouchesSecuritySurface(diff string) bool {
	if diff == "" {
		return false
	}
	for _, line := range strings.Split(diff, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "diff --git "):
			p1, p2 := parseDiffGitHeader(strings.TrimPrefix(line, "diff --git "))
			if isSecuritySurfacePath(p1) || isSecuritySurfacePath(p2) {
				return true
			}
		case strings.HasPrefix(line, "+++ "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "+++ "))) {
				return true
			}
		case strings.HasPrefix(line, "--- "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "--- "))) {
				return true
			}
		case strings.HasPrefix(line, "rename from "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "rename from "))) {
				return true
			}
		case strings.HasPrefix(line, "rename to "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "rename to "))) {
				return true
			}
		case strings.HasPrefix(line, "copy from "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "copy from "))) {
				return true
			}
		case strings.HasPrefix(line, "copy to "):
			if isSecuritySurfacePath(cleanGitDiffPath(strings.TrimPrefix(line, "copy to "))) {
				return true
			}
		case line[0] == '+' || line[0] == '-' || line[0] == ' ' || line[0] == '@' || line[0] == '\\':
			// Unified diff hunk/body line; keywords are checked on full diff body.
		case strings.HasPrefix(line, "index ") ||
			strings.HasPrefix(line, "old mode ") ||
			strings.HasPrefix(line, "new mode ") ||
			strings.HasPrefix(line, "deleted file mode ") ||
			strings.HasPrefix(line, "new file mode ") ||
			strings.HasPrefix(line, "similarity index ") ||
			strings.HasPrefix(line, "dissimilarity index ") ||
			strings.HasPrefix(line, "Binary files "):
			// Git diff metadata header without repo-relative path prefix.
		default:
			// Also support plain file lists (e.g. git diff --name-only output).
			if isSecuritySurfacePath(line) {
				return true
			}
		}
	}
	return false
}

// IsSecurityAudit runs the deterministic all-stage D-88 classifier over a task
// and optional candidate diff (unified diff or changed file paths), returning
// true whenever OpenAI family seats must be unconditionally excluded (spec §2.4).
func IsSecurityAudit(t book.Task, diff string) bool {
	if t.SecurityAudit {
		return true
	}
	if book.EffectiveProfile(t.Profile) == book.ProfileHardened {
		return true
	}
	for _, p := range t.AllowedPaths {
		if allowedPathTouchesSecuritySurface(p) {
			return true
		}
	}
	if d88KeywordRe.MatchString(t.Title) || d88KeywordRe.MatchString(t.DoD) {
		return true
	}
	if diff != "" {
		if d88KeywordRe.MatchString(diff) || diffTouchesSecuritySurface(diff) {
			return true
		}
	}
	return false
}

func d88ExcludedFamilies(t book.Task, diff string, excluded []string) []string {
	out := slices.Clone(excluded)
	if IsSecurityAudit(t, diff) && !slices.Contains(out, "openai") {
		out = append(out, "openai")
	}
	return out
}

// Use the same pair selection at admission and execution. A preferred
// worker can be the only available independent critic for another worker.
func (e *Engine) routeWorker(id string, q map[string]int, excluded []string) (runtime.Seat, error) {
	critics := e.pool("critic")
	for _, worker := range preferred(e.pool("worker"), id) {
		if _, err := runtime.Route([]runtime.Seat{worker}, q, excluded...); err != nil {
			continue
		}
		criticExcluded := append(slices.Clone(excluded), worker.Family)
		if _, err := runtime.Route(critics, q, criticExcluded...); err == nil {
			return worker, nil
		}
	}
	return runtime.Seat{}, errQuota
}

func (e *Engine) hasWorkerSeat(id string) bool {
	if id == "" {
		return false
	}
	for _, s := range e.pool("worker") {
		if strings.EqualFold(key(s), id) {
			return true
		}
	}
	return false
}

func (e *Engine) routeWorkerForTask(t book.Task, q map[string]int, excluded []string) (runtime.Seat, error) {
	spec, ok := book.LookupProfile(t.Profile)
	if !ok {
		return runtime.Seat{}, errQuota
	}
	effExcluded := d88ExcludedFamilies(t, "", excluded)
	pref := t.Preferred
	if pref == "" && spec.PreferredWorker != "" && e.hasWorkerSeat(spec.PreferredWorker) {
		pref = spec.PreferredWorker
	}
	if seat, err := e.routeWorker(pref, q, effExcluded); err == nil {
		return seat, nil
	}
	if book.ResolveReviewPolicy(t).AllowL2Skipped && !e.Publish && !e.isPostCutover(t) {
		seat, err := runtime.Route(preferred(e.pool("worker"), pref), q, effExcluded...)
		if err != nil {
			return runtime.Seat{}, errQuota
		}
		return seat, nil
	}
	return runtime.Seat{}, errQuota
}

// routeReviewForTask selects a seat for a review role (critic, spec_critic,
// arbiter, spec_review), unconditionally excluding Family == "openai" whenever
// IsSecurityAudit(t, diff) is true and failing closed with errQuota when no
// eligible seat has quota.
func (e *Engine) routeReviewForTask(role string, t book.Task, diff string, q map[string]int, except ...string) (runtime.Seat, error) {
	spec, ok := book.LookupProfile(t.Profile)
	if !ok {
		return runtime.Seat{}, errQuota
	}
	seats := e.pool(role)
	if role == "spec_critic" && len(seats) == 0 {
		seats = e.pool("critic")
	}
	if role == "critic" && spec.PreferredCritic != "" && slices.ContainsFunc(seats, func(s runtime.Seat) bool { return strings.EqualFold(key(s), spec.PreferredCritic) }) {
		seats = preferred(seats, spec.PreferredCritic)
	}
	effExcept := d88ExcludedFamilies(t, diff, except)
	seat, err := runtime.Route(seats, q, effExcept...)
	if err != nil {
		return runtime.Seat{}, errQuota
	}
	return seat, nil
}

func (e *Engine) quota() map[string]int {
	now := time.Now().UnixMilli()
	q := maps.Clone(e.Limits.Quota)
	var stamp int64
	if e.QuotaFile != "" {
		var src struct {
			At        int64
			Remaining map[string]int
			Headers   map[string]map[string]string
		}
		q = nil
		if raw, err := os.ReadFile(e.QuotaFile); err == nil && len(raw) <= 1<<20 && strict.Decode(raw, &src) == nil && src.At > now-300000 && src.At <= now {
			stamp = src.At
			q = src.Remaining
			if q == nil {
				q = map[string]int{}
			}
			for id, h := range src.Headers {
				if pct, ok := runtime.QuotaHeader(h); ok {
					q[id] = pct
				}
			}
		}
	}
	s, err := e.B.View(0)
	if err != nil {
		return nil
	}
	out := map[string]int{}
	for _, seat := range e.Seats {
		id := key(seat)
		pct, known := q[id]
		observed := stamp
		m := s.Signals["subscription:"+id]
		if m.At > now-quotaGrace.Milliseconds() && (!known || m.At > observed) {
			pct, err = strconv.Atoi(m.Ref)
			known = err == nil
			observed = m.At
		}
		v := s.Signals["quota:"+id]
		// A direct rate-limit receipt wins even if the authorizing client
		// immediately echoes an older, nonzero cached subscription window.
		if (v.At > observed || v.Ref == "0") && v.At > now-300000 {
			pct, err = strconv.Atoi(v.Ref)
			known = err == nil
		}
		if known && pct >= 0 && pct <= 100 {
			out[id] = pct
		}
	}
	return out
}
func (e *Engine) reserve(x *book.Tx, t book.Task, j runtime.Job) error {
	remaining := e.CapMicro
	for _, r := range x.Runs {
		if x.Tasks[r.Task].Request != t.Request {
			continue
		}
		n := r.CostMicro
		if r.Status != "ok" {
			n = max(n, r.Reserved)
		}
		if n < 0 || n > remaining {
			return book.ErrDenied
		}
		remaining -= n
	}
	if j.MaxCostMicro < 0 || j.MaxCostMicro > remaining {
		return book.ErrDenied
	}
	return nil
}
func preferred(seats []runtime.Seat, id string) []runtime.Seat {
	if id == "" {
		return seats
	}
	for i, s := range seats {
		if strings.EqualFold(key(s), id) {
			out := []runtime.Seat{s}
			out = append(out, seats[:i]...)
			return append(out, seats[i+1:]...)
		}
	}
	return nil
}
