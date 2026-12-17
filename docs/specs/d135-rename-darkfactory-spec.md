# D-135 Specification: Update Remaining `MyDum-bsu` GitHub Owner References to `amidrent` in `darkfactory`

Status: active
Owner Decision: `D-135` (GitHub account renamed `MyDum-bsu` -> `amidrent`).
Overnight Guardrail: Local `book.Proof` + `ff-only` local `main` integration + `0-PII / 0-secret` hygiene verification ONLY; **NO `git push` overnight** and **NO live daemon/config edits**.

## 1. Objective & Strict Boundaries

Replace the remaining active GitHub owner references `MyDum-bsu` -> `amidrent` across the 6 designated files in `darkfactory`:
1. `ops/cloud-build/setup-triggers.mjs` (line 47: `github: { owner: 'MyDum-bsu', ... }` -> `owner: 'amidrent'`).
2. `ops/cloud-build/setup-triggers.test.mjs` (line 16: `assert.deepEqual(trigger.github, { owner: 'MyDum-bsu', ... })` -> `owner: 'amidrent'`).
3. `cloudbuild.yaml` (line 1 comment: `MyDum-bsu/darkfactory` -> `amidrent/darkfactory`).
4. `docs/ARCHITECTURE.md` (line 82: `git@github.com:MyDum-bsu/<repo>` -> `git@github.com:amidrent/<repo>`).
5. `docs/DARKFACTORY_V3_LIVE_OPS_ADDENDUM.md` (line 27: `MyDum-bsu/armwrestling-world-model` -> `amidrent/armwrestling-world-model`).
6. `docs/cloud-build-ci.md` (line 10: `MyDum-bsu/Optimization` -> `amidrent/Optimization`).

### Explicit Exclusions (MUST NOT BE MODIFIED)
- `ops/df-auto-promote.test.mjs:146` (`'git@github.com:MyDum-bsu/darkfactory.git'` is an intentional negative regression test verifying the old owner remote is rejected).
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
- **Post-Proof Local Check (`D-118`):**
  - Integrate `book.Proof` `ff-only` onto local `main`, verify `dfc hygiene-check` -> `0 hits`, and hold `git push` for explicit Owner daytime sign-off (staged locally as `[CODE ONLY — NOT PUSHED]`).
