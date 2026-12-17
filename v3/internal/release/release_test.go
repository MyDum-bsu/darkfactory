package release

import (
	"df3/internal/book"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func seedDualState(t *testing.T) (book.State, book.Proof) {
	t.Helper()
	sha := strings.Repeat("a", 40)
	mainSHA := strings.Repeat("b", 40)
	manifest := strings.Repeat("c", 64)
	att := "att-01"

	s := book.State{
		Projects: map[string]book.Project{
			"demo": {ID: "demo", Name: "Demo", Push: true, Slots: 2},
		},
		SpecReviews: map[string]book.SpecReview{
			"SR1": {
				ID:             "SR1",
				Project:        "demo",
				CaseID:         "case-1",
				Round:          1,
				SpecPath:       "docs/spec.md",
				Profile:        book.ProfileFeature,
				ManifestSHA256: manifest,
				Status:         "pass",
				OpenFindings:   0,
				At:             100,
			},
		},
		Tasks: map[string]book.Task{
			"T01": {
				ID:                "T01",
				Request:           "R1",
				Project:           "demo",
				Profile:           book.ProfileFeature,
				Role:              "release",
				Status:            "releasing",
				SHA:               sha,
				Release:           "unverified",
				Stage3Required:    true,
				RequireSpecReview: true,
				SpecPath:          "docs/spec.md",
				SpecReviewID:      "SR1",
			},
		},
		Runs: map[string]book.Run{
			"W1": {
				ID: "W1", Task: "T01", Role: "worker", Provider: "agy", Family: "google", Model: "gemini-4-neon",
				Status: "ok", Verdict: "DONE", SHA: sha, Start: 1000, End: 1100,
				AttemptID: att, ManifestSHA256: manifest,
			},
			"C1": {
				ID: "C1", Task: "T01", Role: "check", Provider: "local", Model: "go",
				Status: "ok", Verdict: "DONE", SHA: sha, Start: 1100, End: 1200,
				AttemptID: att, ManifestSHA256: manifest,
			},
			"L2B": {
				ID: "L2B", Task: "T01", Role: "critic", Provider: "codex", Family: "openai", Model: "gpt-6.3-astra",
				Status: "ok", Verdict: "APPROVE", SHA: sha, Start: 1200, End: 1300,
				AttemptID: att, ManifestSHA256: manifest,
			},
			"L2A": {
				ID: "L2A", Task: "T01", Role: "spec_critic", Provider: "devin", Family: "devin", Model: "swe-2.1",
				Status: "ok", Verdict: "APPROVE", SHA: sha, Start: 1205, End: 1310,
				AttemptID: att, ManifestSHA256: manifest,
			},
		},
		Checks: map[string]book.Check{
			"C1": {ID: "C1", Run: "C1", Path: "l1_cmd", SHA: sha, Passed: 1, Failed: 0, Exit: 0},
		},
	}
	p := book.Proof{
		ID:             "P1",
		Task:           "T01",
		Branch:         "main",
		Main:           mainSHA,
		Base:           mainSHA,
		SHA:            sha,
		Worker:         "W1",
		L1:             "C1",
		L2:             "L2B",
		L2Spec:         "L2A",
		Hygiene:        sha,
		Files:          1,
		At:             1400,
		AttemptID:      att,
		ManifestSHA256: manifest,
	}
	return s, p
}

func TestGreenDualReviewBindingAndRejections(t *testing.T) {
	s, p := seedDualState(t)
	if !Green(s, p) {
		t.Fatalf("expected valid dual-review proof to be green")
	}

	// Missing AttemptID on post-cutover task MUST fail.
	pNoAtt := p
	pNoAtt.AttemptID = ""
	if Green(s, pNoAtt) {
		t.Fatalf("expected missing AttemptID on post-cutover proof to be rejected")
	}

	// Cross-attempt L1 check (same SHA, different AttemptID) MUST fail.
	sBadCheck := s
	sBadCheck.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sBadCheck.Runs[k] = v
	}
	c1 := sBadCheck.Runs["C1"]
	c1.AttemptID = "att-old"
	sBadCheck.Runs["C1"] = c1
	if Green(sBadCheck, p) {
		t.Fatalf("expected cross-attempt L1 check to be rejected")
	}

	// Cross-attempt L2Spec MUST fail.
	sBadSpecAtt := s
	sBadSpecAtt.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sBadSpecAtt.Runs[k] = v
	}
	l2a := sBadSpecAtt.Runs["L2A"]
	l2a.AttemptID = "att-old"
	sBadSpecAtt.Runs["L2A"] = l2a
	if Green(sBadSpecAtt, p) {
		t.Fatalf("expected cross-attempt L2Spec to be rejected")
	}

	// ManifestSHA256 mismatch on proof or spec_critic MUST fail.
	pBadManifest := p
	pBadManifest.ManifestSHA256 = strings.Repeat("d", 64)
	if Green(s, pBadManifest) {
		t.Fatalf("expected mismatched Proof.ManifestSHA256 to be rejected")
	}
	sBadManifest := s
	sBadManifest.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sBadManifest.Runs[k] = v
	}
	l2a = sBadManifest.Runs["L2A"]
	l2a.ManifestSHA256 = strings.Repeat("e", 64)
	sBadManifest.Runs["L2A"] = l2a
	if Green(sBadManifest, p) {
		t.Fatalf("expected mismatched L2Spec.ManifestSHA256 to be rejected")
	}

	// Missing L2Spec when RequireSpecCritic is true MUST fail.
	pNoSpec := p
	pNoSpec.L2Spec = ""
	if Green(s, pNoSpec) {
		t.Fatalf("expected missing L2Spec on dual-review task to be rejected")
	}

	// Self-review on L2Spec (same family as worker) MUST fail.
	sSelfSpec := s
	sSelfSpec.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sSelfSpec.Runs[k] = v
	}
	l2a = sSelfSpec.Runs["L2A"]
	l2a.Provider, l2a.Family, l2a.Model = "agy", "google", "gemini-4-neon"
	sSelfSpec.Runs["L2A"] = l2a
	if Green(sSelfSpec, p) {
		t.Fatalf("expected self-review L2Spec (worker family) to be rejected")
	}

	// SharedCriticFamily must match (L2Spec.Family == L2.Family) exactly.
	pFalseShared := p
	pFalseShared.SharedCriticFamily = true
	if Green(s, pFalseShared) {
		t.Fatalf("expected SharedCriticFamily=true with distinct families to be rejected")
	}
	sSameFam := s
	sSameFam.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sSameFam.Runs[k] = v
	}
	l2a = sSameFam.Runs["L2A"]
	l2a.Provider, l2a.Family, l2a.Model = "codex", "openai", "gpt-6.3-astra"
	sSameFam.Runs["L2A"] = l2a
	if Green(sSameFam, p) {
		t.Fatalf("expected SharedCriticFamily=false when L2 and L2Spec share a family to be rejected")
	}
	pShared := p
	pShared.SharedCriticFamily = true
	if !Green(sSameFam, pShared) {
		t.Fatalf("expected SharedCriticFamily=true when L2 and L2Spec share one non-worker family to pass")
	}

	// Post-cutover L2Skipped MUST fail even on quick non-publish project.
	sSkip := s
	sSkip.Projects = map[string]book.Project{"demo": {ID: "demo", Push: false}}
	sSkip.Tasks = map[string]book.Task{"T01": {
		ID: "T01", Project: "demo", Profile: book.ProfileQuick, Role: "worker", SHA: p.SHA,
		Stage3Required: true, FastTrack: true,
	}}
	pSkip := p
	pSkip.L2Skipped = true
	pSkip.L2 = ""
	pSkip.L2Spec = ""
	pSkip.ManifestSHA256 = ""
	if Green(sSkip, pSkip) {
		t.Fatalf("expected post-cutover L2Skipped to be rejected")
	}
}

func TestGreenBranchSpecificArbiterTargetRunID(t *testing.T) {
	s, p := seedDualState(t)
	sha := p.SHA
	att := p.AttemptID
	manifest := p.ManifestSHA256

	// Both 5B and 5A DEADLOCK -> each branch gets its own arbiter bound via ArbiterTargetRunID.
	c5b := s.Runs["L2B"]
	c5b.Verdict = "DEADLOCK"
	s.Runs["L2B"] = c5b
	c5a := s.Runs["L2A"]
	c5a.Verdict = "DEADLOCK"
	s.Runs["L2A"] = c5a

	s.Runs["ARB_B"] = book.Run{
		ID: "ARB_B", Task: "T01", Role: "arbiter", Provider: "devin", Family: "anthropic", Model: "claude-opus-5.5",
		Status: "ok", Verdict: "APPROVE", SHA: sha, Start: 1320, End: 1350,
		AttemptID: att, ManifestSHA256: manifest, ArbiterTargetRunID: "L2B",
	}
	s.Runs["ARB_A"] = book.Run{
		ID: "ARB_A", Task: "T01", Role: "arbiter", Provider: "devin", Family: "anthropic", Model: "claude-opus-5.5",
		Status: "ok", Verdict: "APPROVE", SHA: sha, Start: 1325, End: 1360,
		AttemptID: att, ManifestSHA256: manifest, ArbiterTargetRunID: "L2A",
	}
	p.Arbiter = "ARB_B"
	p.SpecArbiter = "ARB_A"

	if !Green(s, p) {
		t.Fatalf("expected valid dual-branch arbitration proof to be green")
	}

	// Reusing 5B's arbiter for 5A MUST fail.
	pReuse := p
	pReuse.SpecArbiter = "ARB_B"
	if Green(s, pReuse) {
		t.Fatalf("expected reusing 5B arbiter for 5A to be rejected")
	}

	// Swapping ArbiterTargetRunID across branches MUST fail.
	sSwap := s
	sSwap.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sSwap.Runs[k] = v
	}
	arbA := sSwap.Runs["ARB_A"]
	arbA.ArbiterTargetRunID = "L2B"
	sSwap.Runs["ARB_A"] = arbA
	if Green(sSwap, p) {
		t.Fatalf("expected SpecArbiter targeting 5B run to be rejected")
	}

	// Empty ArbiterTargetRunID on post-cutover proof MUST fail.
	sEmptyTarget := s
	sEmptyTarget.Runs = make(map[string]book.Run, len(s.Runs))
	for k, v := range s.Runs {
		sEmptyTarget.Runs[k] = v
	}
	arbB := sEmptyTarget.Runs["ARB_B"]
	arbB.ArbiterTargetRunID = ""
	sEmptyTarget.Runs["ARB_B"] = arbB
	if Green(sEmptyTarget, p) {
		t.Fatalf("expected empty ArbiterTargetRunID on post-cutover proof to be rejected")
	}
}

func TestRecordRecoveryFullTenFieldInheritance(t *testing.T) {
	b, err := book.Open(filepath.Join(t.TempDir(), "store", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	s, p := seedDualState(t)
	parent := s.Tasks["T01"]
	parent.Profile = book.ProfileHardened
	parent.SecurityAudit = true
	parent.FastTrack = false
	parent.UrgentIncident = true
	parent.PlanPath = "docs/plan.md"
	parent.AllowedPaths = []string{"v3/internal/release/release.go", "v3/internal/engine/engine.go"}
	s.Tasks["T01"] = parent

	// Simulate failed smoke + verified rollback to base.
	p.ID = ""
	p.At = 0
	p.Merge = p.SHA
	p.Push = p.SHA
	p.CI = p.SHA
	p.Deploy = p.SHA
	p.Failed = "smoke"
	p.Rollback = p.Base

	if err := b.Change(0, "seed", func(x *book.Tx) error {
		x.Put(s.Projects["demo"])
		x.Put(book.Request{ID: "R1", Project: "demo", Title: "Release", Outcome: "Done", Raw: "Release", Status: "active", Profile: book.ProfileHardened, Created: x.At})
		x.Put(s.SpecReviews["SR1"])
		x.Put(parent)
		for _, r := range s.Runs {
			x.Put(r)
		}
		for _, c := range s.Checks {
			x.Put(c)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if err := b.Change(0, "record_failed_release", func(x *book.Tx) error {
		return Record(x, p)
	}); err != nil {
		t.Fatalf("Record failed: %v", err)
	}

	got, err := b.View(0)
	if err != nil {
		t.Fatal(err)
	}
	rec := got.Tasks["T02"]
	if rec.ID != "T02" || rec.Role != "recovery" || rec.Parent != "T01" || rec.Status != "queued" {
		t.Fatalf("expected recovery task T02, got %+v", rec)
	}
	// Verify all 10 inherited fields verbatim.
	if rec.Profile != parent.Profile ||
		rec.Stage3Required != parent.Stage3Required ||
		rec.RequireSpecReview != parent.RequireSpecReview ||
		rec.SecurityAudit != parent.SecurityAudit ||
		rec.FastTrack != parent.FastTrack ||
		rec.UrgentIncident != parent.UrgentIncident ||
		rec.SpecPath != parent.SpecPath ||
		rec.SpecReviewID != parent.SpecReviewID ||
		rec.PlanPath != parent.PlanPath ||
		!slices.Equal(rec.AllowedPaths, parent.AllowedPaths) {
		t.Fatalf("recovery task did not inherit all 10 fields:\ngot:  %+v\nwant: %+v", rec, parent)
	}
}
