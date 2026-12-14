package book

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestProfilesDeclarativeAndFailClosed(t *testing.T) {
	if !slices.Equal(AllProfiles(), []string{"quick", "feature", "hardened", "research"}) {
		t.Fatalf("unexpected profiles: %v", AllProfiles())
	}
	if EffectiveProfile("") != ProfileFeature {
		t.Fatalf("legacy empty profile must default to feature, got %q", EffectiveProfile(""))
	}
	if p, err := NormalizeProfile(""); err != nil || p != ProfileFeature {
		t.Fatalf("NormalizeProfile('') = (%q, %v)", p, err)
	}
	for _, bad := range []string{"fast", "FEATURE", "quick ", "admin", "default"} {
		if ValidProfile(bad) || EffectiveProfile(bad) != "" {
			t.Errorf("accepted invalid profile %q", bad)
		}
		if _, err := NormalizeProfile(bad); err != ErrDenied {
			t.Errorf("NormalizeProfile(%q) err=%v, want ErrDenied", bad, err)
		}
		if _, ok := LookupProfile(bad); ok {
			t.Errorf("LookupProfile(%q) succeeded", bad)
		}
	}

	quick, ok := LookupProfile(ProfileQuick)
	if !ok || !quick.SkipPlan || !quick.L2OptionalForTrivial || quick.MaxRework != 1 {
		t.Fatalf("bad quick spec: %+v", quick)
	}
	feat, ok := LookupProfile(ProfileFeature)
	if !ok || feat.SkipPlan || feat.L2OptionalForTrivial || feat.MaxRework != 2 || feat.CriticEffort != "medium" || feat.PreferredCritic != "codex/gpt-6.3-astra" {
		t.Fatalf("bad feature spec: %+v", feat)
	}
	hard, ok := LookupProfile(ProfileHardened)
	if !ok || !hard.RequireOwnerConfirmBeforeRelease || !hard.StrictScope || hard.MaxRework != 3 || hard.WorkerEffort != "persistent" {
		t.Fatalf("bad hardened spec: %+v", hard)
	}
	res, ok := LookupProfile(ProfileResearch)
	if !ok || !res.RequireDeliverables || res.WorkerEffort != "persistent" || res.MaxWaves <= feat.MaxWaves || res.WallBudgetSeconds <= feat.WallBudgetSeconds {
		t.Fatalf("bad research spec: %+v", res)
	}
}

func TestProfileMigrationAndReleaseConfirm(t *testing.T) {
	b, err := Open(filepath.Join(t.TempDir(), "priv", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()

	sha := strings.Repeat("a", 40)
	err = b.Change(1000, "seed", func(x *Tx) error {
		x.Put(Project{ID: "demo", Name: "Demo", Rank: 1, Slots: 1, Push: true})
		// Legacy request without Profile field.
		rLegacy, err := x.Intake("demo", "Legacy request", "Tests pass", "", 3)
		if err != nil || rLegacy.Profile != "" || EffectiveProfile(rLegacy.Profile) != ProfileFeature {
			t.Fatalf("legacy intake mismatch: %+v err=%v", rLegacy, err)
		}
		// Invalid profile fails closed.
		if _, err := x.IntakeWithProfile("demo", "Bad", "Outcome", "", "turbo", 3); err != ErrDenied {
			t.Fatalf("invalid profile err=%v, want ErrDenied", err)
		}
		// Valid explicit profile persists.
		rHard, err := x.IntakeWithProfile("demo", "Hardened change", "Verified", "", ProfileHardened, 2)
		if err != nil || rHard.Profile != ProfileHardened {
			t.Fatalf("hardened intake mismatch: %+v err=%v", rHard, err)
		}
		x.Put(Task{ID: "T01", Project: "demo", Request: rHard.ID, Profile: ProfileHardened, Role: "release", Status: "running", SHA: sha})
		return x.Ask(x.Tasks["T01"], "release_confirm", "HARDENED_RELEASE · confirm push", false)
	})
	if err != nil {
		t.Fatal(err)
	}

	s, err := b.View(0)
	if err != nil {
		t.Fatal(err)
	}
	q := s.Questions["Q1"]
	if q.Kind != "release_confirm" || q.Reversible || q.Auto != nil || len(q.Options) != 2 {
		t.Fatalf("unexpected release_confirm question: %+v", q)
	}
	// Wrong SHA fails closed; auto-accept fails closed.
	if err := b.Change(2000, "bad_sha", func(x *Tx) error {
		return x.Answer("Q1", strings.Repeat("b", 40), 0, "ok", false)
	}); err != ErrDenied {
		t.Fatalf("wrong sha accepted: %v", err)
	}
	if err := b.Change(2001, "auto", func(x *Tx) error {
		return x.Answer("Q1", sha, 0, "auto", true)
	}); err != ErrDenied {
		t.Fatalf("auto-accept allowed on release_confirm: %v", err)
	}
	// Owner confirmation requeues task cleanly.
	if err := b.Change(2002, "confirm", func(x *Tx) error {
		return x.Answer("Q1", sha, 0, "Owner approved push and deploy", false)
	}); err != nil {
		t.Fatal(err)
	}
	s, _ = b.View(0)
	if s.Tasks["T01"].Status != "queued" || s.Questions["Q1"].Status != "answered" {
		t.Fatalf("unexpected state after confirm: task=%+v q=%+v", s.Tasks["T01"], s.Questions["Q1"])
	}
}

func TestResolveProfileAndProjectDefaults(t *testing.T) {
	if got, err := ResolveProfile("", ""); err != nil || got != ProfileFeature {
		t.Fatalf("ResolveProfile('', '') = (%q, %v), want feature", got, err)
	}
	if got, err := ResolveProfile("", ProfileHardened); err != nil || got != ProfileHardened {
		t.Fatalf("ResolveProfile('', hardened) = (%q, %v), want hardened", got, err)
	}
	if got, err := ResolveProfile(ProfileQuick, ProfileHardened); err != nil || got != ProfileQuick {
		t.Fatalf("ResolveProfile(quick, hardened) = (%q, %v), want quick", got, err)
	}
	if _, err := ResolveProfile("bogus", ProfileHardened); err != ErrDenied {
		t.Fatalf("ResolveProfile(bogus, hardened) err=%v, want ErrDenied", err)
	}
	if _, err := ResolveProfile("", "bogus"); err != ErrDenied {
		t.Fatalf("ResolveProfile('', bogus) err=%v, want ErrDenied", err)
	}

	b, err := Open(filepath.Join(t.TempDir(), "priv", "book.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := b.Change(1000, "seed", func(x *Tx) error {
		x.Put(Project{ID: "hilbert-agent", Name: "Hilbert", DefaultProfile: ProfileHardened, Rank: 1, Slots: 2})
		x.Put(Project{ID: "legacy", Name: "Legacy", Rank: 2, Slots: 1})
		r1, err := x.Intake("hilbert-agent", "Harden auth", "Tests pass", "", 2)
		if err != nil || r1.Profile != ProfileHardened {
			t.Fatalf("project default intake got %+v err=%v", r1, err)
		}
		r2, err := x.Intake("legacy", "Legacy task", "Tests pass", "", 3)
		if err != nil || r2.Profile != "" || EffectiveProfile(r2.Profile) != ProfileFeature {
			t.Fatalf("legacy project intake got %+v err=%v", r2, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
