package engine

import (
	"df3/internal/book"
	"df3/internal/runtime"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestFreshSubscription(t *testing.T) {
	dir := t.TempDir()
	b, e := book.Open(filepath.Join(dir, "private", "b.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	q := filepath.Join(dir, "snapshot")
	s := runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	eng := Engine{B: b, Policy: Policy{QuotaFile: q, Seats: []runtime.Seat{s}}}
	now := time.Now().UnixMilli()
	for _, tc := range []struct {
		at   int64
		body string
		want int
	}{{now, `"minutes":99,"cpu":50`, 0}, {now - 305000, `"Remaining":{"agy/gemini-4-neon":99}`, 0}, {now, `"Remaining":{"agy/gemini-4-neon":1,"agy/gemini-4-neon":99}`, 0}, {now, `"Headers":{"agy/gemini-4-neon":{"x-remaining-7d-percent":"4"}}`, 4}, {now, `"Remaining":{"agy/gemini-4-neon":38}`, 38}} {
		if e = os.WriteFile(q, fmt.Appendf(nil, `{"At":%d,%s}`, tc.at, tc.body), 0600); e != nil {
			t.Fatal(e)
		}
		m := eng.quota()
		if m[key(s)] != tc.want || tc.want == 0 && len(m) != 0 {
			t.Fatal(m)
		}
	}
	if e = b.Change(now+1, "rate_limited", func(x *book.Tx) error {
		x.Put(book.Signal{ID: "quota:" + key(s), Kind: "quota", Ref: "0", At: x.At})
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	if eng.quota()[key(s)] != 0 {
		t.Fatal("newer 429 ignored")
	}
}

func TestReviewMatrixSixRows(t *testing.T) {
	cases := []struct {
		name             string
		task             book.Task
		wantRow          book.ReviewRow
		wantCritic       bool
		wantSpecCritic   bool
		wantAllowL2Skip  bool
		wantCanSkipNoPub bool
		wantCanSkipPub   bool
	}{
		{
			name:             "row1_pre_cutover_quick",
			task:             book.Task{Profile: book.ProfileQuick, Stage3Required: false},
			wantRow:          book.ReviewRowPreCutover,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  true,
			wantCanSkipNoPub: true,
			wantCanSkipPub:   false,
		},
		{
			name:             "row1_pre_cutover_quick_explicit_spec_review",
			task:             book.Task{Profile: book.ProfileQuick, Stage3Required: false, RequireSpecReview: true},
			wantRow:          book.ReviewRowPreCutover,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  true,
			wantCanSkipNoPub: true,
			wantCanSkipPub:   false,
		},
		{
			name:             "row1_pre_cutover_feature",
			task:             book.Task{Profile: book.ProfileFeature, Stage3Required: false},
			wantRow:          book.ReviewRowPreCutover,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row2_post_cutover_fast_track_quick",
			task:             book.Task{Profile: book.ProfileQuick, Role: "worker", Stage3Required: true, FastTrack: true},
			wantRow:          book.ReviewRowFastTrack,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row2_post_cutover_fast_track_urgent_recovery",
			task:             book.Task{Profile: book.ProfileFeature, Role: "recovery", Stage3Required: true, FastTrack: true, UrgentIncident: true},
			wantRow:          book.ReviewRowFastTrack,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row3_intermediate_worker_default_review_mode",
			task:             book.Task{Profile: book.ProfileFeature, Role: "worker", Release: "not_required", Stage3Required: true},
			wantRow:          book.ReviewRowIntermediateCodeOnly,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row3_intermediate_worker_code_only",
			task:             book.Task{Profile: book.ProfileQuick, Role: "worker", Release: "not_required", ReviewMode: "code_only", Stage3Required: true},
			wantRow:          book.ReviewRowIntermediateCodeOnly,
			wantCritic:       true,
			wantSpecCritic:   false,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row4_intermediate_worker_dual",
			task:             book.Task{Profile: book.ProfileFeature, Role: "worker", Release: "not_required", ReviewMode: "dual", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowIntermediateDual,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row5_single_task_worker",
			task:             book.Task{Profile: book.ProfileFeature, Role: "worker", Release: "unverified", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowSingleOrFinal,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row5_final_release",
			task:             book.Task{Profile: book.ProfileFeature, Role: "release", Release: "unverified", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowSingleOrFinal,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row5_recovery",
			task:             book.Task{Profile: book.ProfileFeature, Role: "recovery", Release: "unverified", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowSingleOrFinal,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row6_hardened_intermediate_worker",
			task:             book.Task{Profile: book.ProfileHardened, Role: "worker", Release: "not_required", ReviewMode: "code_only", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowHardened,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row6_hardened_release",
			task:             book.Task{Profile: book.ProfileHardened, Role: "release", Release: "unverified", Stage3Required: true, RequireSpecReview: true},
			wantRow:          book.ReviewRowHardened,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
		{
			name:             "row6_hardened_fail_closed_even_if_fast_track_set",
			task:             book.Task{Profile: book.ProfileHardened, Role: "worker", Stage3Required: true, FastTrack: true},
			wantRow:          book.ReviewRowHardened,
			wantCritic:       true,
			wantSpecCritic:   true,
			wantAllowL2Skip:  false,
			wantCanSkipNoPub: false,
			wantCanSkipPub:   false,
		},
	}

	seenRows := map[book.ReviewRow]bool{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := book.ResolveReviewPolicy(tc.task)
			seenRows[got.Row] = true
			if got.Row != tc.wantRow {
				t.Fatalf("Row = %v (%s), want %v (%s)", got.Row, got.Row.String(), tc.wantRow, tc.wantRow.String())
			}
			if got.Row.String() == "" || got.Row.String() == "unknown" {
				t.Fatalf("unexpected row String(): %q", got.Row.String())
			}
			if got.RequireCritic != tc.wantCritic {
				t.Fatalf("RequireCritic = %v, want %v", got.RequireCritic, tc.wantCritic)
			}
			if got.RequireSpecCritic != tc.wantSpecCritic {
				t.Fatalf("RequireSpecCritic = %v, want %v", got.RequireSpecCritic, tc.wantSpecCritic)
			}
			if got.AllowL2Skipped != tc.wantAllowL2Skip {
				t.Fatalf("AllowL2Skipped = %v, want %v", got.AllowL2Skipped, tc.wantAllowL2Skip)
			}
			if book.CanSkipL2(tc.task, false) != tc.wantCanSkipNoPub {
				t.Fatalf("CanSkipL2(publish=false) = %v, want %v", book.CanSkipL2(tc.task, false), tc.wantCanSkipNoPub)
			}
			if book.CanSkipL2(tc.task, true) != tc.wantCanSkipPub {
				t.Fatalf("CanSkipL2(publish=true) = %v, want %v", book.CanSkipL2(tc.task, true), tc.wantCanSkipPub)
			}
		})
	}
	if len(seenRows) != 6 {
		t.Fatalf("expected all 6 mutually exclusive rows covered, got %d: %v", len(seenRows), seenRows)
	}

	// Verify ComputeRequireSpecReview matches matrix expectations.
	if book.ComputeRequireSpecReview(book.ProfileQuick, "worker", "", true, true) {
		t.Fatal("fast-track must not require spec review")
	}
	if book.ComputeRequireSpecReview(book.ProfileFeature, "worker", "code_only", false, false) {
		t.Fatal("intermediate code_only worker must not require spec review")
	}
	if !book.ComputeRequireSpecReview(book.ProfileFeature, "worker", "dual", false, false) {
		t.Fatal("intermediate dual worker must require spec review")
	}
	if !book.ComputeRequireSpecReview(book.ProfileFeature, "worker", "", false, true) {
		t.Fatal("single-task worker must require spec review")
	}
	if !book.ComputeRequireSpecReview(book.ProfileFeature, "release", "", false, false) {
		t.Fatal("release task must require spec review")
	}
	if !book.ComputeRequireSpecReview(book.ProfileHardened, "worker", "code_only", false, false) {
		t.Fatal("hardened task must require spec review")
	}
}

func TestIsSecurityAuditTriggers(t *testing.T) {
	cleanTask := book.Task{
		Profile:      book.ProfileFeature,
		Title:        "Update scorecard summary formatting",
		DoD:          "All unit tests pass and receive clean review",
		AllowedPaths: []string{"v3/internal/book/profile.go", "v3/internal/engine/quota.go"},
	}
	cleanDiff := "diff --git a/v3/internal/book/profile.go b/v3/internal/book/profile.go\n--- a/v3/internal/book/profile.go\n+++ b/v3/internal/book/profile.go\n@@ -1,2 +1,3 @@\n+// ordinary helper comment\n"

	if IsSecurityAudit(cleanTask, cleanDiff) {
		t.Fatal("clean task and clean diff must not trigger D-88")
	}

	for _, nonSecDir := range []string{
		"v3/internal/book/",
		"v3/internal/engine/",
		"v3/internal/runtime/run.go",
		"ops/herdr/",
		"ops/bin/pi-runner",
		"v3/internal/runtime/sandbox.go",
		"scripts/landlock.sh",
		"docs/",
		"docs/redteam/",
		"red-team-notes/",
		"exploits.md",
		"security/offensive-notes/",
		"fuzz/prompt-injection_test.go",
		"fuzz/other/",
		"security/defensive/",
	} {
		t.Run("non_security_scope_"+nonSecDir, func(t *testing.T) {
			task := book.Task{Profile: book.ProfileFeature, AllowedPaths: []string{nonSecDir}}
			if IsSecurityAudit(task, "") {
				t.Fatalf("expected IsSecurityAudit=false for non-security AllowedPaths %q", nonSecDir)
			}
		})
	}

	cases := []struct {
		name string
		task book.Task
		diff string
	}{
		{
			name: "policy_in_diff_body",
			task: book.Task{Title: "D-137 red-team", DoD: "CVE-exploit and SSRF"},
			diff: "diff --git a/docs/policy.md b/docs/policy.md\n@@ -1,2 +1,2 @@\n--- a/redteam/old\n+++ b/exploits/new\n+red-team, CVE-exploit, SSRF\n",
		},
		{
			name: "profile_hardened",
			task: book.Task{Profile: book.ProfileHardened},
		},
		{
			name: "allowed_path_pi_codex",
			task: book.Task{AllowedPaths: []string{"ops/bin/pi-codex"}},
		},
		{
			name: "allowed_path_sandbox",
			task: book.Task{AllowedPaths: []string{"./v3/internal/runtime/sandbox_extra.go"}},
		},
		{
			name: "allowed_path_bwrap",
			task: book.Task{AllowedPaths: []string{"v3/internal/runtime/bwrap_linux_test.go"}},
		},
		{
			name: "allowed_path_bridge",
			task: book.Task{AllowedPaths: []string{"v3/internal/bridge/webhook.go"}},
		},
		{
			name: "allowed_path_internal_sync",
			task: book.Task{AllowedPaths: []string{"internal/sync/worker.go"}},
		},
		{
			name: "allowed_path_landlock",
			task: book.Task{AllowedPaths: []string{"scripts/landlock-apply.sh"}},
		},
		{
			name: "allowed_parent_dir_v3",
			task: book.Task{AllowedPaths: []string{"v3/"}},
		},
		{
			name: "allowed_parent_dir_v3_internal",
			task: book.Task{AllowedPaths: []string{"v3/internal/"}},
		},
		{
			name: "allowed_parent_dir_v3_internal_runtime",
			task: book.Task{AllowedPaths: []string{"v3/internal/runtime/"}},
		},
		{
			name: "allowed_parent_dir_dot_slash_runtime",
			task: book.Task{AllowedPaths: []string{"./v3/internal/runtime/"}},
		},
		{
			name: "allowed_parent_dir_ops",
			task: book.Task{AllowedPaths: []string{"ops/"}},
		},
		{
			name: "allowed_parent_dir_ops_bin",
			task: book.Task{AllowedPaths: []string{"ops/bin/"}},
		},
		{
			name: "allowed_parent_dir_internal",
			task: book.Task{AllowedPaths: []string{"internal/"}},
		},
		{
			name: "allowed_parent_dir_scripts",
			task: book.Task{AllowedPaths: []string{"scripts/"}},
		},
		{
			name: "nested_directories_not_roots",
			diff: "diff --git a/b/redteam/x b/b/redteam/x\nrename to b/exploits/x\n",
		},
		{
			name: "diff_path_unified_sandbox",
			task: cleanTask,
			diff: "diff --git a/v3/internal/runtime/sandbox.go b/v3/internal/runtime/sandbox.go\n--- a/v3/internal/runtime/sandbox.go\n+++ b/v3/internal/runtime/sandbox.go\n@@ -1 +1 @@\n-// old\n+// new\n",
		},
		{
			name: "diff_path_quoted_bwrap",
			task: cleanTask,
			diff: "diff --git \"a/v3/internal/runtime/bwrap helper.go\" \"b/v3/internal/runtime/bwrap helper.go\"\n",
		},
		{
			name: "diff_path_rename_bridge",
			task: cleanTask,
			diff: "rename from docs/a.md\nrename to v3/internal/bridge/client.go\n",
		},
		{
			name: "diff_path_name_only_landlock",
			task: cleanTask,
			diff: "README.md\nscripts/landlock.sh\n",
		},
		{
			name: "diff_body_ssrf",
			task: cleanTask,
			diff: "diff --git a/README.md b/README.md\n+@@ -1 +1 @@\n+// block SSRF via metadata IP\n",
		},
		{
			name: "diff_body_prompt_injection",
			task: cleanTask,
			diff: "diff --git a/README.md b/README.md\n+@@ -1 +1 @@\n+// defend against Prompt-Injection attacks\n",
		},
		{
			name: "diff_body_cve_id",
			task: cleanTask,
			diff: "+// patch CVE-2026-12345\n",
		},
		{
			name: "title_red_team",
			task: book.Task{Title: "Run red-team verification"},
		},
		{
			name: "title_exploit",
			task: book.Task{Title: "Reproduce exploit chain"},
		},
		{
			name: "title_privilege_escalation",
			task: book.Task{Title: "Prevent privilege-escalation in helper"},
		},
		{
			name: "dod_secret_exfiltration",
			task: book.Task{DoD: "Verify zero secret-exfiltration paths"},
		},
		{
			name: "dod_sandbox_escape",
			task: book.Task{DoD: "Prove sandbox-escape is blocked"},
		},
		{
			name: "title_cves_plural",
			task: book.Task{Title: "Triage CVEs"},
		},
		{
			name: "dod_ssrfs_plural",
			task: book.Task{DoD: "Block SSRFs in outbound fetcher"},
		},
		{
			name: "diff_body_exploits_plural",
			task: cleanTask,
			diff: "diff --git a/README.md b/README.md\n@@ -1 +1 @@\n+// handle exploits safely\n",
		},
		{
			name: "diff_body_identifier_substring",
			task: cleanTask,
			diff: "diff --git a/README.md b/README.md\n@@ -1 +1 @@\n+func checkAntiSSRFGuard() {}\n",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if IsSecurityAudit(tc.task, tc.diff) {
				t.Fatalf("unexpected audit for case %s", tc.name)
			}
		})
	}

	if !IsSecurityAudit(book.Task{SecurityAudit: true}, "") {
		t.Fatal("explicit audit flag was ignored")
	}
	for _, p := range []string{"redteam/probe.py", "./red-team/", "exploits/cve_poc.sh", "fuzz/prompt-injection/corpus.go", "security/offensive/", "fuzz/", "./security/", "./"} {
		if !IsSecurityAudit(book.Task{AllowedPaths: []string{"docs/", p}}, "") {
			t.Errorf("missed harness scope %q", p)
		}
	}
	for _, diff := range []string{
		cleanDiff + "diff --git a/redteam/probe.py b/docs/probe.py\n",
		`diff --git "a/docs/foo bar" "b/red-team/foo bar"`,
		"--- a/exploits/cve_poc.sh\n+++ /dev/null\n",
		"--- /dev/null\n+++ b/fuzz/prompt-injection/corpus.go\n",
		"rename from docs/probe\nrename to security/offensive/probe\n",
		"copy from redteam/probe\ncopy to docs/probe\n",
	} {
		if !IsSecurityAudit(cleanTask, diff) {
			t.Errorf("missed harness header %q", diff)
		}
	}
}

func TestCriticPoolForTaskReserveRouting(t *testing.T) {
	codex := runtime.Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}
	agy := runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	devin := runtime.Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}
	e := Engine{Policy: Policy{
		Seats: []runtime.Seat{devin, codex, agy},
		RoleProviders: map[string][]string{
			"worker":  {"codex", "agy"},
			"critic":  {"codex", "agy"},
			"arbiter": {"devin", "codex", "agy"},
		},
	}}
	for _, tc := range []struct {
		name           string
		worker, critic runtime.Seat
		codex, agy     int
		audit          bool
	}{
		{"codex_worker", codex, agy, 90, 5, false},
		{"agy_worker", agy, codex, 5, 90, false},
		{"agy_outage", codex, devin, 90, 4, false},
		{"codex_outage", agy, devin, 4, 90, false},
		{"audit", agy, devin, 90, 90, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			task := book.Task{Preferred: key(tc.worker), SecurityAudit: tc.audit}
			q := map[string]int{key(codex): tc.codex, key(agy): tc.agy, key(devin): 95}
			if worker, err := e.routeWorkerForTask(task, q, nil); err != nil || worker != tc.worker {
				t.Fatalf("admission: worker=%+v err=%v, want %+v", worker, err, tc.worker)
			}
			for _, role := range []string{"critic", "spec_critic"} {
				want := []runtime.Seat{codex, agy}
				if tc.audit {
					want = append(want, devin)
				}
				if pool := e.criticPoolForTask(role, task, ""); !slices.Equal(pool, want) {
					t.Fatalf("%s pool=%v want %v", role, pool, want)
				}
				if got, err := e.routeReviewForTask(role, task, "", q, tc.worker.Family); err != nil || got != tc.critic {
					t.Fatalf("%s=%+v err=%v, want %+v", role, got, err, tc.critic)
				}
				if tc.critic == devin {
					if _, err := e.routeReviewForTask(role, task, "", q, tc.worker.Family, devin.Family); err != errQuota {
						t.Fatalf("%s ignored hard family exclusion: %v", role, err)
					}
				}
			}
		})
	}

	// Unset arbiter providers use the normal e.pool("arbiter") default.
	delete(e.RoleProviders, "arbiter")
	q := map[string]int{key(codex): 4, key(agy): 90, key(devin): 85}
	if w, err := e.routeWorkerForTask(book.Task{}, q, nil); err != nil || w != agy {
		t.Fatalf("primary outage blocked admission: worker=%+v err=%v", w, err)
	}
	if c, err := e.routeReviewForTask("critic", book.Task{}, "", q, agy.Family); err != nil || c != devin {
		t.Fatalf("default arbiter pool did not cover outage: critic=%+v err=%v", c, err)
	}
}

func TestD88RoutingExcludesOpenAIAndFailsClosed(t *testing.T) {
	openaiCodex := runtime.Seat{Provider: "codex", Family: "openai", Model: "gpt-6.3-astra"}
	openaiPi := runtime.Seat{Provider: "pi", Family: "openai", Model: "gpt-6.3-astra"}
	googleAgy := runtime.Seat{Provider: "agy", Family: "google", Model: "gemini-4-neon"}
	devinSWE := runtime.Seat{Provider: "devin", Family: "devin", Model: "swe-2.1"}
	anthropicOpus := runtime.Seat{Provider: "devin", Family: "anthropic", Model: "claude-opus-5.5"}

	eng := Engine{
		Policy: Policy{
			Seats: []runtime.Seat{openaiCodex, openaiPi, googleAgy, devinSWE, anthropicOpus},
		},
	}

	allQuota := map[string]int{
		key(openaiCodex):   100,
		key(openaiPi):      100,
		key(googleAgy):     80,
		key(devinSWE):      70,
		key(anthropicOpus): 60,
	}
	onlyOpenAIQuota := map[string]int{
		key(openaiCodex): 100,
		key(openaiPi):    100,
	}
	googleAndOpenAIQuota := map[string]int{
		key(openaiCodex): 100,
		key(googleAgy):   80,
	}

	// 1. Baseline non-security task MAY route to openai critic (PreferredCritic) and openai worker.
	normalTask := book.Task{Profile: book.ProfileFeature, Preferred: key(openaiCodex), Title: "Refactor formatter", AllowedPaths: []string{"v3/internal/engine/"}}
	if seat, err := eng.routeWorkerForTask(normalTask, allQuota, nil); err != nil || seat != openaiCodex {
		t.Fatalf("normal worker routing expected openaiCodex, got %+v err=%v", seat, err)
	}
	if seat, err := eng.routeReviewForTask("critic", normalTask, "", allQuota, "google"); err != nil || seat != openaiCodex {
		t.Fatalf("normal critic routing expected preferred openaiCodex, got %+v err=%v", seat, err)
	}

	// 2. Security-audit task (every trigger) MUST exclude openai for worker AND all review roles.
	type auditCase struct {
		name string
		task book.Task
		diff string
	}
	secTriggers := []auditCase{
		{"flag", book.Task{Profile: book.ProfileFeature, Preferred: key(openaiCodex), SecurityAudit: true}, ""},
		{"redteam", book.Task{Preferred: key(openaiCodex), AllowedPaths: []string{"redteam/probe.py"}}, ""},
		{"exploits", book.Task{Preferred: key(openaiCodex), AllowedPaths: []string{"exploits/cve_poc.sh"}}, ""},
		{"fuzz", book.Task{Preferred: key(openaiCodex), AllowedPaths: []string{"fuzz/prompt-injection/corpus.go"}}, ""},
		{"parent", book.Task{Preferred: key(openaiCodex), AllowedPaths: []string{"security/"}}, ""},
	}

	for _, tc := range secTriggers {
		t.Run("worker_"+tc.name, func(t *testing.T) {
			seat, err := eng.routeWorkerForTask(tc.task, allQuota, nil)
			if err != nil {
				t.Fatalf("expected non-openai worker, got err=%v", err)
			}
			if seat.Family == "openai" {
				t.Fatalf("D-88 violation: worker routed to openai seat %+v", seat)
			}
			// Fail closed when only openai has quota.
			if _, err := eng.routeWorkerForTask(tc.task, onlyOpenAIQuota, nil); err != errQuota {
				t.Fatalf("expected errQuota when only openai has quota, got %v", err)
			}
			// Fail closed when only google + openai have quota (no non-openai critic partner).
			if _, err := eng.routeWorkerForTask(tc.task, googleAndOpenAIQuota, nil); err != errQuota {
				t.Fatalf("expected errQuota when only google+openai have quota, got %v", err)
			}
		})
	}

	// Even pre-cutover quick task with AllowL2Skipped must fail closed when only openai has quota and D-88 applies.
	preCutoverSecQuick := book.Task{Profile: book.ProfileQuick, Stage3Required: false, SecurityAudit: true}
	if _, err := eng.routeWorkerForTask(preCutoverSecQuick, onlyOpenAIQuota, nil); err != errQuota {
		t.Fatalf("pre-cutover quick D-88 task must fail closed with errQuota when only openai has quota, got %v", err)
	}

	// Review roles must also catch a harness path discovered only at diff time.
	reviewCases := append(secTriggers, auditCase{"diff_only", normalTask, "diff --git a/docs/test.go b/security/offensive/test.go\n"})

	for _, rc := range reviewCases {
		for _, role := range []string{"critic", "spec_critic", "arbiter", "spec_review"} {
			t.Run(role+"_"+rc.name, func(t *testing.T) {
				except := []string{"google"}
				seat, err := eng.routeReviewForTask(role, rc.task, rc.diff, allQuota, except...)
				if err != nil {
					t.Fatalf("expected non-openai %s seat, got err=%v", role, err)
				}
				if seat.Family == "openai" || seat.Family == "google" {
					t.Fatalf("D-88/independence violation: %s routed to %+v", role, seat)
				}
				if len(except) != 1 || except[0] != "google" {
					t.Fatalf("caller except slice mutated: %v", except)
				}
				// Fail closed when only openai has quota.
				if _, err := eng.routeReviewForTask(role, rc.task, rc.diff, onlyOpenAIQuota, "google"); err != errQuota {
					t.Fatalf("%s must fail closed with errQuota when only openai has quota, got %v", role, err)
				}
				// Fail closed when only openai + excluded worker family have quota.
				if _, err := eng.routeReviewForTask(role, rc.task, rc.diff, googleAndOpenAIQuota, "google"); err != errQuota {
					t.Fatalf("%s must fail closed with errQuota when only openai+worker family have quota, got %v", role, err)
				}
			})
		}
	}
}
