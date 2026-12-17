# D-135 Specification: Update Remaining `MyDum-bsu` GitHub Owner References to `amidrent` in `darkfactory`

Status: active
Owner Decision: `D-135` (GitHub account renamed `MyDum-bsu` -> `amidrent`).
Overnight Guardrail: Local `book.Proof` + `ff-only` local `main` integration + explicit hygiene verification ONLY; **NO `git push` overnight** and **NO live daemon/config edits**.

## 1. Objective & Strict Boundaries

Replace the remaining active GitHub owner references `MyDum-bsu` -> `amidrent` across the 6 designated files in `darkfactory`:
1. `ops/cloud-build/setup-triggers.mjs` (line 47: `github: { owner: 'MyDum-bsu', ... }` -> `owner: 'amidrent'`).
2. `ops/cloud-build/setup-triggers.test.mjs` (line 16: `assert.deepEqual(trigger.github, { owner: 'MyDum-bsu', ... })` -> `owner: 'amidrent'`).
3. `cloudbuild.yaml` (line 1 comment: `MyDum-bsu/darkfactory` -> `amidrent/darkfactory`).
4. `docs/ARCHITECTURE.md` (line 82, closes `D135DF-R1-01`): rewrite the allowlisted remote phrase without any `user@host` SSH literal so `HYGIENE_PRIVATE` (`v3/internal/runtime/gates.go`) passes with 0 hits — specifically describe the allowlisted GitHub SSH remotes under `amidrent/<repo>` in prose (e.g. `fail-closed to allowlisted GitHub SSH remotes under \`amidrent/<repo>\` with an explicit blocklist`) without altering any hygiene gate or test fixture.
5. `docs/DARKFACTORY_V3_LIVE_OPS_ADDENDUM.md` (line 27: `MyDum-bsu/armwrestling-world-model` -> `amidrent/armwrestling-world-model`).
6. `docs/cloud-build-ci.md` (line 10: `MyDum-bsu/Optimization` -> `amidrent/Optimization`).

### Explicit Exclusions (MUST NOT BE MODIFIED)
- `ops/df-auto-promote.test.mjs:146` (the intentional negative regression test fixture asserting the legacy `MyDum-bsu/darkfactory.git` SSH remote is rejected).
- Any Tailscale login string (`MyDum-bsu@github`, `serve.env`, `--allowed-login`) or personal email address.
- `ops/cloud-build/cloudbuild-template.yaml` and `TEMPLATE_SHA256` (untouched).

## 2. Ticket Contract (`D135-DF`)

- **Allowed Paths:**
  - `ops/cloud-build/setup-triggers.mjs`
  - `ops/cloud-build/setup-triggers.test.mjs`
  - `cloudbuild.yaml`
  - `docs/ARCHITECTURE.md`
  - `docs/DARKFACTORY_V3_LIVE_OPS_ADDENDUM.md`
  - `docs/cloud-build-ci.md`
- **Verification (L1 + Targeted Offline Checks):**
  1. `node --test ops/cloud-build/setup-triggers.test.mjs ops/df-auto-promote.test.mjs` passes 100%.
  2. `grep -rn 'MyDum-bsu' ops/cloud-build/setup-triggers.mjs ops/cloud-build/setup-triggers.test.mjs cloudbuild.yaml docs/ARCHITECTURE.md docs/DARKFACTORY_V3_LIVE_OPS_ADDENDUM.md docs/cloud-build-ci.md` returns 0 matches.
  3. `ops/df-auto-promote.test.mjs` remains completely untouched in `git diff`.
  4. `cd v3 && go vet ./... && go test -race -count=1 ./...` passes (Docker L1).
- **Post-Proof Local Check (`D-118`, closes `D135DF-R1-02`):**
  1. Integrate the `book.Proof` SHA `ff-only` onto local `main`.
  2. Require **`0 hits`** on the recorded ticket commit range via:
     `dfc hygiene-check --repo . --range <ticket_base_sha>..<proof_sha> --json`
  3. Separately run and report the full unpublished range `dfc hygiene-check --repo . --range 9020d72f..HEAD --json` (transparently documenting the 2 false-positive `user@host` doc strings from intermediate spec commit `e67a7eb6` already cleaned on `HEAD` in `fd60f554`), and keep `git push` blocked pending explicit Owner daytime approval & disposition of the historical findings (`[CODE ONLY — NOT PUSHED]`).
