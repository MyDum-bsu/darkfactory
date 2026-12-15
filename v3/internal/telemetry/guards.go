package telemetry

import (
	"cmp"
	"df3/internal/book"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	defaultAuthWarnLead = 48 * time.Hour
	defaultAuthCritLead = 6 * time.Hour
	maxAuthFileBytes    = 64 * 1024
)

// AuthWarning reports proactive read-only credential expiry metadata.
// It NEVER carries raw tokens, refresh tokens, emails, or account identifiers.
type AuthWarning struct {
	Provider   string `json:"provider"`
	Severity   string `json:"severity"` // "warn" or "crit"
	Code       string `json:"code"`
	ExpiresAt  int64  `json:"expires_at,omitempty"`
	RemainingS int64  `json:"remaining_s,omitempty"`
	HasRefresh bool   `json:"has_refresh,omitempty"`
	CheckedAt  int64  `json:"checked_at"`
	Message    string `json:"message"`
}

// MemGuard reports host or scheduler memory pressure thresholds.
type MemGuard struct {
	Machine  string `json:"machine"`
	Severity string `json:"severity"` // "warn" or "crit"
	Code     string `json:"code"`
	FreeMiB  int64  `json:"free_mib"`
	TotalMiB int64  `json:"total_mib,omitempty"`
	SlotMiB  int    `json:"slot_mib,omitempty"`
	NeedMiB  int    `json:"need_mib,omitempty"`
	At       int64  `json:"at"`
	Message  string `json:"message"`
}

// AuthProbePaths configures local read-only OAuth metadata file locations.
type AuthProbePaths struct {
	CodexAuth string
	AgyAuth   string
	PiAuth    string
	WarnLead  time.Duration
	CritLead  time.Duration
}

// DefaultAuthProbePaths returns standard Darkfactory host auth file paths.
func DefaultAuthProbePaths() AuthProbePaths {
	home, _ := os.UserHomeDir()
	return AuthProbePaths{
		CodexAuth: filepath.Join(home, ".codex", "auth.json"),
		AgyAuth:   filepath.Join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
		PiAuth:    filepath.Join(home, ".pi", "agent", "auth.json"),
		WarnLead:  defaultAuthWarnLead,
		CritLead:  defaultAuthCritLead,
	}
}

// ProbeLocalAuth inspects local OAuth metadata timestamps (read-only, zero secrets).
func ProbeLocalAuth(now time.Time) []AuthWarning {
	return ProbeAuthPaths(DefaultAuthProbePaths(), now)
}

// ProbeAuthPaths inspects configured auth metadata paths and returns active warn/crit items.
func ProbeAuthPaths(cfg AuthProbePaths, now time.Time) []AuthWarning {
	if now.IsZero() {
		now = time.Now()
	}
	warnLead := cfg.WarnLead
	if warnLead <= 0 {
		warnLead = defaultAuthWarnLead
	}
	critLead := cfg.CritLead
	if critLead <= 0 {
		critLead = defaultAuthCritLead
	}
	var out []AuthWarning
	if cfg.CodexAuth != "" {
		if w, ok := probeCodexAuth(cfg.CodexAuth, now, warnLead, critLead); ok {
			out = append(out, w)
		}
	}
	if cfg.AgyAuth != "" {
		if w, ok := probeAgyAuth(cfg.AgyAuth, now, warnLead, critLead); ok {
			out = append(out, w)
		}
	}
	if cfg.PiAuth != "" {
		if w, ok := probePiOpenAIAuth(cfg.PiAuth, now, warnLead, critLead); ok {
			out = append(out, w)
		}
	}
	slices.SortFunc(out, func(a, b AuthWarning) int {
		return cmp.Or(severityRank(a.Severity)-severityRank(b.Severity), cmp.Compare(a.Provider, b.Provider))
	})
	return out
}

func severityRank(sev string) int {
	if sev == "crit" {
		return 0
	}
	if sev == "warn" {
		return 1
	}
	return 2
}

func readBoundedFile(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxAuthFileBytes {
		return nil, book.ErrDenied
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxAuthFileBytes+1))
	if err != nil || len(raw) > maxAuthFileBytes {
		return nil, book.ErrDenied
	}
	return raw, nil
}

// jwtExpSeconds extracts ONLY the numeric `exp` claim from a JWT payload without
// retaining or exposing the token or any identity fields.
func jwtExpSeconds(raw string) (int64, bool) {
	parts := strings.Split(strings.TrimSpace(raw), ".")
	if len(parts) != 3 || parts[1] == "" {
		return 0, false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return 0, false
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if json.Unmarshal(decoded, &claims) != nil || claims.Exp <= 0 {
		return 0, false
	}
	return claims.Exp, true
}

func formatLead(sec int64) string {
	if sec <= 0 {
		return "0 мин"
	}
	if sec < 3600 {
		return fmt.Sprintf("%d мин", max(int64(1), sec/60))
	}
	if sec < 48*3600 {
		return fmt.Sprintf("%d ч", sec/3600)
	}
	return fmt.Sprintf("%d д %d ч", sec/86400, (sec%86400)/3600)
}

func probeCodexAuth(path string, now time.Time, warnLead, critLead time.Duration) (AuthWarning, bool) {
	checked := now.UnixMilli()
	raw, err := readBoundedFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return AuthWarning{
				Provider: "codex", Severity: "crit", Code: "AUTH_MISSING", CheckedAt: checked,
				Message: "Codex auth.json отсутствует — требуется вход",
			}, true
		}
		return AuthWarning{
			Provider: "codex", Severity: "crit", Code: "AUTH_UNREADABLE", CheckedAt: checked,
			Message: "Codex auth.json недоступен для чтения",
		}, true
	}
	var doc struct {
		APIKey *string `json:"OPENAI_API_KEY"`
		Tokens struct {
			AccessToken  string `json:"access_token"`
			IDToken      string `json:"id_token"`
			RefreshToken string `json:"refresh_token"`
		} `json:"tokens"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return AuthWarning{
			Provider: "codex", Severity: "crit", Code: "AUTH_UNREADABLE", CheckedAt: checked,
			Message: "Codex auth.json содержит некорректный JSON",
		}, true
	}
	if doc.APIKey != nil && strings.TrimSpace(*doc.APIKey) != "" {
		return AuthWarning{}, false
	}
	expSec, ok := jwtExpSeconds(doc.Tokens.AccessToken)
	if !ok {
		expSec, ok = jwtExpSeconds(doc.Tokens.IDToken)
	}
	hasRefresh := strings.TrimSpace(doc.Tokens.RefreshToken) != ""
	if !ok {
		if hasRefresh {
			return AuthWarning{}, false
		}
		return AuthWarning{
			Provider: "codex", Severity: "warn", Code: "AUTH_NO_EXPIRY", CheckedAt: checked,
			Message: "Codex auth.json не содержит метаданных срока действия",
		}, true
	}
	rem := expSec - now.Unix()
	expMs := expSec * 1000
	switch {
	case rem <= 0:
		return AuthWarning{
			Provider: "codex", Severity: "crit", Code: "AUTH_EXPIRED",
			ExpiresAt: expMs, RemainingS: rem, HasRefresh: hasRefresh, CheckedAt: checked,
			Message: "Доступ Codex истёк — требуется переавторизация",
		}, true
	case rem <= int64(critLead.Seconds()):
		return AuthWarning{
			Provider: "codex", Severity: "crit", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, HasRefresh: hasRefresh, CheckedAt: checked,
			Message: fmt.Sprintf("Доступ Codex истекает через %s", formatLead(rem)),
		}, true
	case rem <= int64(warnLead.Seconds()):
		return AuthWarning{
			Provider: "codex", Severity: "warn", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, HasRefresh: hasRefresh, CheckedAt: checked,
			Message: fmt.Sprintf("Доступ Codex истекает через %s", formatLead(rem)),
		}, true
	default:
		return AuthWarning{}, false
	}
}

func probeAgyAuth(path string, now time.Time, warnLead, critLead time.Duration) (AuthWarning, bool) {
	checked := now.UnixMilli()
	raw, err := readBoundedFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return AuthWarning{
				Provider: "agy", Severity: "crit", Code: "AUTH_MISSING", CheckedAt: checked,
				Message: "AGY OAuth токен отсутствует — требуется вход",
			}, true
		}
		return AuthWarning{
			Provider: "agy", Severity: "crit", Code: "AUTH_UNREADABLE", CheckedAt: checked,
			Message: "AGY OAuth токен недоступен для чтения",
		}, true
	}
	var doc struct {
		Token struct {
			RefreshToken string `json:"refresh_token"`
			Expiry       string `json:"expiry"`
		} `json:"token"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return AuthWarning{
			Provider: "agy", Severity: "crit", Code: "AUTH_UNREADABLE", CheckedAt: checked,
			Message: "AGY OAuth файл содержит некорректный JSON",
		}, true
	}
	hasRefresh := strings.TrimSpace(doc.Token.RefreshToken) != ""
	if strings.TrimSpace(doc.Token.Expiry) == "" {
		if hasRefresh {
			return AuthWarning{}, false
		}
		return AuthWarning{
			Provider: "agy", Severity: "warn", Code: "AUTH_NO_EXPIRY", CheckedAt: checked,
			Message: "AGY OAuth не содержит срока действия и refresh-токена",
		}, true
	}
	expTime, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(doc.Token.Expiry))
	if err != nil {
		return AuthWarning{
			Provider: "agy", Severity: "warn", Code: "AUTH_NO_EXPIRY", HasRefresh: hasRefresh, CheckedAt: checked,
			Message: "Не удалось разобрать срок действия AGY OAuth",
		}, true
	}
	rem := int64(expTime.Sub(now).Seconds())
	expMs := expTime.UnixMilli()
	if hasRefresh {
		// Consumer AGY OAuth rotates 1h access tokens automatically via refresh_token;
		// only alert if expiry is stale far in the past (refresh loop stalled).
		switch {
		case rem <= -72*3600:
			return AuthWarning{
				Provider: "agy", Severity: "crit", Code: "AUTH_STALE_REFRESH",
				ExpiresAt: expMs, RemainingS: rem, HasRefresh: true, CheckedAt: checked,
				Message: "AGY OAuth не обновлялся >72 ч — проверьте авторизацию",
			}, true
		case rem <= -24*3600:
			return AuthWarning{
				Provider: "agy", Severity: "warn", Code: "AUTH_STALE_REFRESH",
				ExpiresAt: expMs, RemainingS: rem, HasRefresh: true, CheckedAt: checked,
				Message: "AGY OAuth не обновлялся >24 ч",
			}, true
		default:
			return AuthWarning{}, false
		}
	}
	switch {
	case rem <= 0:
		return AuthWarning{
			Provider: "agy", Severity: "crit", Code: "AUTH_EXPIRED",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: "Доступ AGY истёк (нет refresh-токена)",
		}, true
	case rem <= int64(critLead.Seconds()):
		return AuthWarning{
			Provider: "agy", Severity: "crit", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: fmt.Sprintf("Доступ AGY истекает через %s", formatLead(rem)),
		}, true
	case rem <= int64(warnLead.Seconds()):
		return AuthWarning{
			Provider: "agy", Severity: "warn", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: fmt.Sprintf("Доступ AGY истекает через %s", formatLead(rem)),
		}, true
	default:
		return AuthWarning{}, false
	}
}

func probePiOpenAIAuth(path string, now time.Time, warnLead, critLead time.Duration) (AuthWarning, bool) {
	checked := now.UnixMilli()
	raw, err := readBoundedFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			// Optional provider: absence of ~/.pi/agent/auth.json is not an error.
			return AuthWarning{}, false
		}
		return AuthWarning{
			Provider: "pi-openai", Severity: "warn", Code: "AUTH_UNREADABLE", CheckedAt: checked,
			Message: "Pi auth.json недоступен для чтения",
		}, true
	}
	var doc struct {
		OpenAI *struct {
			Type    string `json:"type"`
			Key     string `json:"key"`
			Access  string `json:"access"`
			Refresh string `json:"refresh"`
			Expires int64  `json:"expires"`
		} `json:"openai"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.OpenAI == nil {
		return AuthWarning{}, false
	}
	if doc.OpenAI.Type == "api_key" && strings.TrimSpace(doc.OpenAI.Key) != "" {
		return AuthWarning{}, false
	}
	hasRefresh := strings.TrimSpace(doc.OpenAI.Refresh) != ""
	var expSec int64
	if doc.OpenAI.Expires > 0 {
		expSec = doc.OpenAI.Expires / 1000
	} else if sec, ok := jwtExpSeconds(doc.OpenAI.Access); ok {
		expSec = sec
	}
	if expSec <= 0 {
		return AuthWarning{}, false
	}
	rem := expSec - now.Unix()
	expMs := expSec * 1000
	if hasRefresh {
		switch {
		case rem <= -96*3600:
			return AuthWarning{
				Provider: "pi-openai", Severity: "crit", Code: "AUTH_STALE_REFRESH",
				ExpiresAt: expMs, RemainingS: rem, HasRefresh: true, CheckedAt: checked,
				Message: "Pi OpenAI OAuth не обновлялся >96 ч — проверьте pi auth",
			}, true
		case rem <= -48*3600:
			return AuthWarning{
				Provider: "pi-openai", Severity: "warn", Code: "AUTH_STALE_REFRESH",
				ExpiresAt: expMs, RemainingS: rem, HasRefresh: true, CheckedAt: checked,
				Message: "Pi OpenAI OAuth не обновлялся >48 ч",
			}, true
		default:
			return AuthWarning{}, false
		}
	}
	switch {
	case rem <= 0:
		return AuthWarning{
			Provider: "pi-openai", Severity: "crit", Code: "AUTH_EXPIRED",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: "Pi OpenAI токен истёк (нет refresh-токена)",
		}, true
	case rem <= int64(critLead.Seconds()):
		return AuthWarning{
			Provider: "pi-openai", Severity: "crit", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: fmt.Sprintf("Pi OpenAI доступ истекает через %s", formatLead(rem)),
		}, true
	case rem <= int64(warnLead.Seconds()):
		return AuthWarning{
			Provider: "pi-openai", Severity: "warn", Code: "AUTH_EXPIRING_SOON",
			ExpiresAt: expMs, RemainingS: rem, CheckedAt: checked,
			Message: fmt.Sprintf("Pi OpenAI доступ истекает через %s", formatLead(rem)),
		}, true
	default:
		return AuthWarning{}, false
	}
}

func isWorkerHost(role string, totalMiB int64) bool {
	r := strings.ToLower(strings.TrimSpace(role))
	switch r {
	case "worker":
		return true
	case "":
		// Backward-compatible default when Role is omitted: treat 8 GiB+ or unknown-total
		// hosts as workers, but never apply worker slot demand to small 1-6 GiB fallback hosts.
		return totalMiB <= 0 || totalMiB >= 8192
	default:
		return false
	}
}

// LocalHostRole infers a safe default host role for local fallback memory probes
// when no fleet sample has arrived yet.
func LocalHostRole(totalMiB int64) string {
	if totalMiB > 0 && totalMiB < 8192 {
		return "control"
	}
	return "worker"
}

func mulPctDiv100(totalMiB, pct int64) int64 {
	if totalMiB <= 0 || pct <= 0 {
		return 0
	}
	return (totalMiB/100)*pct + ((totalMiB%100)*pct)/100
}

func freePctBelow(freeMiB, totalMiB, pct int64) bool {
	if totalMiB <= 0 || pct <= 0 {
		return false
	}
	if freeMiB <= 0 {
		return true
	}
	if freeMiB >= totalMiB {
		return false
	}
	// Overflow-safe check for freeMiB*100 < totalMiB*pct using quotient/remainder.
	threshold := mulPctDiv100(totalMiB, pct)
	if freeMiB < threshold {
		return true
	}
	if freeMiB > threshold {
		return false
	}
	return ((totalMiB%100)*pct)%100 > 0
}

func nonWorkerMemFloors(totalMiB int64) (critFloor, warnFloor int64) {
	if totalMiB <= 0 {
		return 256, 512
	}
	if totalMiB < 512 {
		critFloor = max(int64(1), mulPctDiv100(totalMiB, 10))
		warnFloor = max(critFloor+1, mulPctDiv100(totalMiB, 20))
		return critFloor, warnFloor
	}
	critFloor = min(int64(512), max(int64(128), mulPctDiv100(totalMiB, 10)))
	warnFloor = min(int64(768), max(int64(256), mulPctDiv100(totalMiB, 18)))
	if warnFloor <= critFloor {
		warnFloor = critFloor + 64
	}
	return critFloor, warnFloor
}

// EvaluateMemGuards computes deterministic memory-pressure guard warnings from
// host samples and scheduler slot requirements. Worker hosts are evaluated
// against active slot demand; non-worker control-plane / small auxiliary hosts
// (e.g. hub, brain) are evaluated against host-proportional memory floors so
// worker slot sizing never triggers false-positive critical alerts on 1-4 GiB hosts.
func EvaluateMemGuards(hosts map[string]*book.Sample, activeSlots, slotMiB int, freeFallback int64, at int64) []MemGuard {
	slot := int64(slotMiB)
	if slot <= 0 {
		slot = 1536
	}
	if slot > 1<<20 { // cap single-slot RAM at 1 TiB to prevent overflow
		slot = 1 << 20
	}
	slots := int64(max(0, activeSlots))
	if slots > 1<<16 {
		slots = 1 << 16
	}
	workerNeed := (slots + 1) * slot
	workerWarn := workerNeed + slot

	check := func(machine, role string, freeMiB, totalMiB int64, sampleAt int64) (MemGuard, bool) {
		var sev, code string
		var needMiB int64
		var reportedSlot int
		worker := isWorkerHost(role, totalMiB)
		if worker {
			needMiB = workerNeed
			reportedSlot = int(slot)
			switch {
			case freeMiB < workerNeed || freeMiB < 1024 || freePctBelow(freeMiB, totalMiB, 10):
				sev, code = "crit", "MEM_GUARD_CRIT"
			case freeMiB < workerWarn || freeMiB < 2560 || freePctBelow(freeMiB, totalMiB, 20):
				sev, code = "warn", "MEM_GUARD_WARN"
			default:
				return MemGuard{}, false
			}
		} else {
			critFloor, warnFloor := nonWorkerMemFloors(totalMiB)
			needMiB = critFloor
			reportedSlot = 0
			switch {
			case freeMiB < critFloor || freePctBelow(freeMiB, totalMiB, 10):
				sev, code = "crit", "MEM_GUARD_CRIT"
			case freeMiB < warnFloor || freePctBelow(freeMiB, totalMiB, 18):
				sev, code = "warn", "MEM_GUARD_WARN"
			default:
				return MemGuard{}, false
			}
		}
		if sampleAt == 0 {
			sampleAt = at
		}
		label := "need"
		if !worker {
			label = "floor"
		}
		msg := fmt.Sprintf("mem-guard %s: %s free %d MiB (%s %d MiB)", sev, machine, freeMiB, label, needMiB)
		if totalMiB > 0 {
			msg = fmt.Sprintf("mem-guard %s: %s free %d/%d MiB (%s %d MiB)", sev, machine, freeMiB, totalMiB, label, needMiB)
		}
		needInt := int(min(needMiB, int64(math.MaxInt32)))
		return MemGuard{
			Machine:  machine,
			Severity: sev,
			Code:     code,
			FreeMiB:  freeMiB,
			TotalMiB: totalMiB,
			SlotMiB:  reportedSlot,
			NeedMiB:  needInt,
			At:       sampleAt,
			Message:  msg,
		}, true
	}

	var out []MemGuard
	anyOnline := false
	for _, name := range slices.Sorted(maps.Keys(hosts)) {
		h := hosts[name]
		if h == nil || (!h.Online && h.Total == 0 && h.Free == 0) {
			continue
		}
		anyOnline = true
		if g, ok := check(name, h.Role, h.Free, h.Total, h.At); ok {
			out = append(out, g)
		}
	}
	if !anyOnline && freeFallback > 0 {
		if g, ok := check("scheduler", "worker", freeFallback, 0, at); ok {
			out = append(out, g)
		}
	}
	slices.SortFunc(out, func(a, b MemGuard) int {
		return cmp.Or(severityRank(a.Severity)-severityRank(b.Severity), cmp.Compare(a.Machine, b.Machine))
	})
	return out
}
