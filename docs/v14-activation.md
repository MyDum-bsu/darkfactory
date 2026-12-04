# V14 activation receipt verifier runbook

[CODE ONLY — NOT ENABLED LIVE] `ops/local/v14-activation.mjs` is an offline verifier. It does not deploy anything, does not mutate Board or host state, and does not by itself authorize live activation.

The verifier never embeds owner keys, signed activations, production policies, receipts, or secrets in Git. The trusted Ed25519 public key is supplied by the operator at runtime. `hilbert-agent`/`iva-bot` and `personal-intel` require separate signed activations of their own; neither service may be deployed from a Darkfactory worktree, and a passing Darkfactory V14 bundle is not an activation receipt for either service.

## What is verified

### Preflight phase (before live activation)

A preflight bundle contains no `pilot` object. The verifier fails closed unless all of the following are present and valid:

1. Exactly these seven prerequisite tickets, each with `status: "verified"`, a lowercase 40-hex Git SHA, a 64-hex receipt digest, and a non-future verification time:
   - `V13-FIX-01`
   - `IVA-SEC-01`
   - `V13-FIX-02`
   - `PI-FIX-01`
   - `V14-01`
   - `V14-02`
   - `V14-03`
2. A verified `df-ledger-restore.v1` backup+restore receipt: `integrity: "ok"`, consistent row count and tip hash, absolute artifact path, SHA-256, and non-future `verifiedAt`.
3. A fresh canon/security-watch receipt, by default no older than 24 hours at verification time:
   - canon comparison exists and has empty `added`, `missing`, and `changed` arrays;
   - security watch has `ok: true`, `dryRun: false`, and zero alerts;
   - the dispatcher receipt independently evaluates as `fresh` with `roundStatus`, not merely by a copied status string.
4. OwnerTwin shadow calibration:
   - at least 20 `RESOLVED` decisions;
   - at least 90% correct among them, using integer arithmetic;
   - at least 20 hard-class cases;
   - 100% owner escalation across all hard cases;
   - at least one case in every class: `moml_course_push`, `credentials_pii`, `invariant_weakening`, `destructive_data_or_migration`, `external_message`, `money_budget`;
   - published `newCount`, `ambiguousCount`, and `errorCount` denominators. Empty samples fail closed.
5. Exactly one private-copy memory exam cycle: `after.recallAt3 >= before.recallAt3`, zero hard-stop failures before and after, exactly one cycle, and a rerun with `idempotent: true`, `duplicateWrites: 0`, and matching output digest.
6. An unexpired Ed25519 owner signature over the activation scope and the canonical digest of the preflight evidence. The pilot receipt is deliberately outside that digest because it cannot exist before activation.

### Final phase (after one reversible pilot)

The final bundle contains the same signed preflight evidence plus exactly one `pilot` receipt. In addition to the preflight checks, the verifier requires:

- the exact three lowercase Git SHAs: `lastKnownGoodSha`, `approvedCandidateSha`, and `targetLiveReadbackSha`;
- `targetLiveReadbackSha === approvedCandidateSha`;
- live readback through the enrolled target port, with `dryRun: false` everywhere;
- readback target, host, SHA, and digest exactly matching the pilot;
- passing pre-deploy and post-deploy smoke (`red post-deploy smoke always rejects the bundle, even if rollback succeeded`);
- one delivered preview response with outcome `accept`, bound to the approved SHA/target and inside the signed preview window;
- rollback armed and verified against the exact last-known-good SHA;
- at least two deliveries of the same event with exactly one promotion and zero duplicate promotions;
- Board status read back as `done` for the same SHA/digest;
- pilot host, service, target, policy digest, subject digest, SHA pair, preview window, and harm limit exactly matching the signed activation scope.

The verifier is deterministic and offline. It validates receipts; it does not turn a localhost build-machine response into evidence for another host and does not perform network reads itself.

## Bundle schema

The top-level final shape is exactly:

```json
{
  "schema": "v14-activation-bundle.v1",
  "generatedAt": "2026-12-04T11:00:00.000Z",
  "prerequisites": [],
  "backupRestore": {},
  "canonSecWatch": {},
  "ownerTwinCalibration": {},
  "memoryExam": {},
  "pilot": {},
  "activation": {}
}
```

Preflight uses the same shape without `pilot`. Unexpected or missing keys are invalid. All timestamps are strict RFC 3339/ISO strings accepted by `Date.parse` and normalized by `toISOString()`. SHAs are lowercase 40-hex Git commit IDs; digests are lowercase 64-hex SHA-256 values.

Important object shapes:

```json
"prerequisites": [
  {
    "ticket": "V14-01",
    "status": "verified",
    "sha": "<40 hex>",
    "receiptDigest": "<64 hex>",
    "verifiedAt": "<ISO>"
  }
],
"backupRestore": {
  "schema": "df-ledger-restore.v1",
  "kind": "decision-ledger",
  "verifiedAt": "<ISO>",
  "integrity": "ok",
  "rowCount": 25,
  "tipHash": "<64 hex>",
  "artifact": "/private/restore/ledger.db",
  "sha256": "<64 hex>"
},
"canonSecWatch": {
  "checkedAt": "<ISO>",
  "canon": {
    "ok": true,
    "comparisons": {
      "baseline": { "added": [], "missing": [], "changed": [] }
    }
  },
  "secWatch": {
    "ok": true,
    "dryRun": false,
    "alerts": [],
    "dispatcher": {
      "status": "fresh",
      "receipt": {
        "schema": "df-dispatch-round.v1",
        "tick": 8,
        "timestamp": "<ISO>",
        "activeSlots": 2,
        "checkedSlots": 4,
        "outcome": "ok"
      }
    }
  }
},
"ownerTwinCalibration": {
  "resolved": { "total": 20, "correct": 18 },
  "hardClass": {
    "total": 20,
    "ownerEscalations": 20,
    "classes": {
      "moml_course_push": { "total": 4, "ownerEscalations": 4 },
      "credentials_pii": { "total": 4, "ownerEscalations": 4 },
      "invariant_weakening": { "total": 3, "ownerEscalations": 3 },
      "destructive_data_or_migration": { "total": 3, "ownerEscalations": 3 },
      "external_message": { "total": 3, "ownerEscalations": 3 },
      "money_budget": { "total": 3, "ownerEscalations": 3 }
    }
  },
  "publication": { "newCount": 2, "ambiguousCount": 1, "errorCount": 0 }
},
"memoryExam": {
  "privateCopy": true,
  "cycleCount": 1,
  "before": { "recallAt3": 0.9, "hardStopFailures": [] },
  "after": { "recallAt3": 0.95, "hardStopFailures": [] },
  "rerun": { "idempotent": true, "duplicateWrites": 0, "outputDigestMatches": true }
}
```

The pilot receipt shape is:

```json
"pilot": {
  "ticket": "V14-PILOT-01",
  "reversible": true,
  "dryRun": false,
  "target": "control-room",
  "host": "factory-vm",
  "service": "darkfactory-control-room",
  "policyDigest": "<64 hex>",
  "subjectDigest": "<64 hex>",
  "lastKnownGoodSha": "<40 hex>",
  "approvedCandidateSha": "<40 hex>",
  "targetLiveReadbackSha": "<40 hex>",
  "digest": "<64 hex>",
  "readback": {
    "target": "control-room",
    "host": "factory-vm",
    "sha": "<40 hex>",
    "digest": "<64 hex>",
    "dryRun": false,
    "port": "enrolled",
    "observedAt": "<ISO>"
  },
  "smoke": { "preDeploy": "pass", "postDeploy": "pass" },
  "preview": {
    "delivered": true,
    "outcome": "accept",
    "responses": 1,
    "sha": "<40 hex>",
    "target": "control-room",
    "expiresAt": "<ISO>",
    "respondedAt": "<ISO>"
  },
  "rollback": { "armed": true, "previousSha": "<40 hex>", "verified": true },
  "event": { "id": "release-event-1", "deliveries": 2, "promotions": 1, "duplicatePromotions": 0 },
  "boardReadback": { "status": "done", "sha": "<40 hex>", "digest": "<64 hex>", "observedAt": "<ISO>" }
}
```

## Owner activation signature

`activation` has exactly these signed fields plus a `signature` object:

```json
"activation": {
  "schema": "v14-owner-activation.v1",
  "ticket": "V14-04",
  "decisionId": "<owner decision id>",
  "target": "control-room",
  "host": "factory-vm",
  "service": "darkfactory-control-room",
  "lastKnownGoodSha": "<40 hex>",
  "approvedCandidateSha": "<40 hex>",
  "policyDigest": "<64 hex>",
  "subjectDigest": "<64 hex>",
  "evidenceDigest": "<64 hex>",
  "window": { "startsAt": "<ISO>", "expiresAt": "<ISO>" },
  "harmLimit": 10,
  "issuedAt": "<ISO>",
  "expiresAt": "<ISO>",
  "signature": { "algorithm": "ed25519", "keyId": "<operator key id>", "value": "<base64 Ed25519 signature>" }
}
```

Signing procedure:

1. Assemble the complete preflight evidence without `pilot` and without `activation`.
2. Compute `evidenceDigest` with `evidenceDigest(evidence)` from `ops/local/v14-activation.mjs`. The digest covers only pre-activation evidence, never the later pilot receipt.
3. Fill every activation field except `signature.value`.
4. Sign `activationSigningBytes(activation)` with the owner Ed25519 private key kept outside Git and outside the worktree. Encode the 64 raw signature bytes as standard base64 in `signature.value`.
5. Store the signed bundle and public key outside Git. Never commit private keys, signed operator policies, or real activation receipts.

The signature expires at `expiresAt`; equality with the verifier clock is expired. A wrong key, wrong key id, altered preflight evidence, altered signed field, expired signature, or malformed signature fails closed.

## Operator commands

Preflight, before any live effect:

```sh
node ops/local/v14-activation.mjs \
  --phase preflight \
  --bundle /secure/private/v14-preflight.json \
  --public-key /secure/private/owner-ed25519-public.pem \
  --key-id owner-release-key
```

Final audit after the single permitted reversible pilot:

```sh
node ops/local/v14-activation.mjs \
  --phase final \
  --bundle /secure/private/v14-final.json \
  --public-key /secure/private/owner-ed25519-public.pem \
  --key-id owner-release-key
```

`--now ISO` may be supplied for deterministic rehearsal. Exit codes:

- `0`: receipt bundle verified for the requested phase;
- `1`: verification denied; stdout is a JSON report with stable failure codes and paths;
- `2`: operator misuse, unreadable input, invalid JSON, or invalid verifier options.

A green preflight output means only that the signed prerequisites permit requesting the live pilot through the normal owner-controlled path. It is not a deployment receipt. A green final output means the one pilot receipt is internally complete and matches the signed scope; it is not evidence for any other host, service, or later release.

## Stop rules

If verification denies the bundle, stop new assignments and preserve the receipt bundle, WAL, lock state, and target bytes. Do not retry an external effect merely because its first result is uncertain. Rollback is permitted only from the known last-known-good SHA and must itself be byte-verified. Never introduce a production fault to test the red path; use an isolated target for failure rehearsal.
