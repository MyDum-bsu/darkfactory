# Darkfactory v2 — spend context on evidence

**[CODE ONLY — NOT ENABLED LIVE]** · Baseline `ad6235f3a28871c2df2d403569221393da01f9e4`

## Коротко для оператора

- Основной расход виден в истории чтений. В 127 разборах Devin инструменты вернули **6 885 095** токенов. В 126 из них сам текст задания, подтверждённый хешем, занял **574 537**. В 36 из 41 повторной проверки критик открыл обе версии патча.
- 233 из 467 записей содержат доработки. На них приходится 79,5% измеренного времени. Мутации съедают минуты без вызовов модели. Экономию минут и токенов считаем отдельно.
- На шести задачах получено **4 375 592 → 437 275 входных токенов с историей (10,006×)**. С текстом результатов ролей и его повторениями выходит **4 579 701 → 641 306 (7,141×)**. Если к этому добавить ещё два последовательных чтения на критика, останется 4,414×. Однократная передача входов сокращена в 2,412 раза. Самая короткая задача даёт 1,37×.
- В журнале нет ни одного численного счётчика воркера. Эффект на входном контексте воспроизводится офлайн. Коэффициент по полному счёту провайдера можно установить только после разрешённого запуска с раздельным учётом ролей.
- Оставляем Board, Herdr Core, проверку точного SHA, scope fence, обязательные доказательства и независимые семейства. Убираем повторную передачу одних и тех же данных. Неясный результат внешнего действия требует сверки до любого повтора.

## Phase 3 · Board 0.78, Herdr OS and Tool Radar

**Для оператора.** Проверены две версии Board. В 9 из 17 неопределённых исходов неизвестно, прошла ли запись в Board. Причина не всегда связана с замком. После потери ответа сверяем эпоху и точный результат. Статусы исполнителя, критика, арбитра и лида передаются в Herdr отдельно от текста задачи. Автообновление теперь показывает пропущенные минорные версии 0.x. Рабочий парк не менялся.

**Engineering summary.** [Board and Herdr qualification](DARKFACTORY_V2_BOARD078_HERDR_PLAN.md) covers the two real SDKs, the local server tests, a synthetic storage restore, role-bound OSC 7501 and opt-in 7577. The [radar](../ops/tool-capability-radar.mjs) records a sanitized delta and a triage proposal, including Codex. [Astra](../board_pipeline/astra-responses.mjs) defaults to 6.3 medium with a Responses guard, a retirement gate and a [locked nine-slot migration](../ops/local/migrate-fleet-policies-v2.mjs). The [Control Room port](CONTROL_ROOM_TELEGRAM_PORT.md) binds owner answers, intake, cutover requests and receipt reads on the server. Live activation and independent approval remain separate.

## Сводка переключения v1.2 → v2

**Код `1af52a45` проверен частично. Парк не переключён.** Бенчмарк прошёл 9/9, повторный JSON совпал побайтно. В `npm test` прошла 3 401 из 3 402 проверок, пропусков нет. На загруженном хосте проверка пустого разреженного массива в `deploy-runner.test.mjs` заняла 81 мс при лимите 50 мс. Ожидание свободного CPU остановлено до запуска TLC и полного набора из 194 файлов на этом SHA.

1. На свободном хосте закрыть [проверки](#offline-qualification), независимый L2 и обязательные проверки ветки для точного SHA. До допуска оставить запись закрытой.
2. Сохранить резервные копии и контрольную точку входной очереди, остановить новые захваты, сверить незавершённые записи. Для [девяти политик](#nine-slot-policy-cutover) проверить план, применить с подтверждённым хешем, повторить предварительный просмотр до `changed=0`. Сверить метки Board.
3. Переключать [Board и Herdr](DARKFACTORY_V2_BOARD078_HERDR_PLAN.md) на одном проекте с единственным писателем. Проверить роли, квитанции и отсутствие дублей. Проверить доставку предложений радара в дайджест. Включать [Control Room](CONTROL_ROOM_TELEGRAM_PORT.md) отдельно после проверки токена и выключателя.
4. Расширять парк после сравнения затрат на завершённую карточку и проверки P0. При расхождении закрыть приём, сверить все новые записи и выполнить [откат](#backout-and-remaining-design-work).

## 1. Evidence and denominators

The accounting unit matters. A Board card may have several attempts. An attempt may emit several summaries, perform many rounds, and hire several seats. A seat can make dozens of inference calls. A byte on disk, an input token seen once, a token repeated in model history, a cache hit, and a billed token are five different quantities.

### Attempt summaries

Read-only cut at 2026-12-12 03:22:51 UTC. Eleven fleet journals, 467 `attempt_summary` rows from 2026-11-28 06:32:59.409 to 2026-12-12 01:58:21.797 UTC. **445** distinct nonempty attempt IDs, **304** identifiable cards by `(repo_id, task_id)` and 295 partial summaries. Eighteen partial rows, including six done, have no repository, task or attempt ID. A null ID is never a card. Counts below are per **row** unless specified. To reproduce the quantiles, drop missing values, sort finite observations ascending and take zero-based rank `floor(n × q)`. No imputation. Aggregated durations can overlap across slots.

| Measured field | Observations | Total ms | p50 ms | p95 ms | Max ms |
|---|---:|---:|---:|---:|---:|
| Spawn | 174 | 18,297 | 68 | 294 | 446 |
| Worker | 156 | 239,640,339 | 1,240,199 | 3,485,325 | 9,728,148 |
| L1 local | 438 | 55,654,487 | 48,439 | 470,405 | 3,067,557 |
| Mandatory proof | 0 | — | — | — | — |
| Tamper | 359 | 36,072 | 62 | 296 | 1,218 |
| L3 visual | 0 | — | — | — | — |
| L2 critic | 323 | 127,905,169 | 259,440 | 1,377,760 | 2,635,816 |
| Arbiter | 0 | — | — | — | — |
| Total | 457 | 772,842,976 | 743,796 | 5,988,741 | 16,575,914 |

The worker mix was 210 Devin, 184 AGY and 73 Pi summaries. The local timer excludes mandatory proof at this revision. Different coverage and overlapping clocks preclude subtracting columns to infer "unaccounted model time". Observed median writer time is 20.67 minutes, median critic time 4.32 minutes and p95 total 99.81 minutes. A missing writer clock on slow or interrupted tasks can move any of these numbers.

| Cohort | Rows | Done | Recorded elapsed ms | Reported critic input |
|---|---:|---:|---:|---:|
| Zero rework | 234 | 123 | 158,277,192 | 36,839,821 |
| One or more reworks | 233 | 118 | 614,565,784 | 124,561,010 |
| All | 467 | 241 | 772,842,976 | 161,400,831 |

421 reworks, of which 200 were attributed to L2, 82 to tamper, 61 to L1, 2 to the fence and 76 were unattributed. Rework rows account for 79.52% of observed time and 77.17% of reported critic input. That association includes task difficulty. Preventing a retry cannot be credited with the entire cost of its parent.

Outcomes were 241 done, 198 hold, 17 uncertain, 6 lease lost, 5 working. A done row need not be a first-pass success. Frequent failure labels include finished without a new handoff (17), L2 rework limit (15), transient incomplete panel (12), invalid/stale submission (11), worker idle timeout (9), invalid notes (9), unproved reclaim (9) and incomplete critic turn (8). These failures need different responses. A provider outage cannot be repaired by asking the writer for a new commit.

### Where accounting breaks

| Journal source label | Rows | Input | Output | Cached | Cached > input |
|---|---:|---:|---:|---:|---:|
| AGY stream | 135 | 23,906,752 | 3,023,224 | 146,744,520 | 131 |
| Devin export | 61 | 116,057,442 | 2,343,950 | 130,283,593 | 34 |
| Pi stream | 57 | 21,436,637 | 582,526 | 43,441,421 | 51 |
| Raw critic fields | 253 | 161,400,831 | 5,949,700 | 320,469,534 | 216 |

The `summaries.rawCriticBySource` table selects rows with a numeric critic input and groups the two other raw fields under the same source. None of those rows fell outside the three named adapters. The old panel puts a sum under the primary source. These labels do not identify the individual providers in a bill. A Pi stream can report cache reads separately from fresh input. A Devin export can include cached input inside prompt totals. Subtracting cache globally would produce **negative** fresh input. Adding it globally double counts. Critic input median 170,143 and maximum 9,536,250 describe only the 253 populated rows. Worker coverage is **0/467** numeric (180 explicitly unavailable, 287 null). There are no numeric arbiter summaries. Neither zero tokens nor a historical end-to-end ratio can be inferred.

### Direct evidence from retained artifacts

Separate retention census through the same cut, by artifact modification time. This is a *wider sample* than the telemetry rows. Never divide these totals by 467. Scanned 839 WALs, 557 review seat references and 550 resolvable transcripts with matching SHA-256. Missing references remain missing. 612 retained critic transcripts include unlinked material. Only aggregate measurements and synthetic fixtures belong in Git.

For text counts use UTF-8 byte length and the `o200k_base` BPE per recovered message or tool result. It is a common yardstick, independent of the provider counters. The full transcript JSON envelope also contains tool metadata and output. Measuring its byte length as input would count unrelated data. The table uses extracted text.

| Artifact or part | Count | Bytes | BPE tokens | p50 tokens | p95 tokens |
|---|---:|---:|---:|---:|---:|
| Worker launch, including fresh rework | 656 | 11,505,944 | 2,731,675 | 4,253 | 6,004 |
| Feedback delivery | 404 | 1,236,745 | 337,039 | 594 | 1,854 |
| Devin request matched by request digest | 126 | 2,398,600 | 574,537 | 4,510 | 6,190 |
| Devin tool observations | 127 | 23,246,772 | 6,885,095 | 49,077 | 114,871 |
| Pi critic request | 180 | 3,316,911 | 799,473 | 4,321 | 5,692 |
| Pi tool observations | 169 | 11,615,123 | 3,039,106 | 14,061 | 49,269 |
| Arbiter request | 4 | 85,112 | 20,526 | 5,434 | 6,128 |

The Pi request sample covers 180 sessions. Only 169 have retained tool-result events. The other 11 contribute no measured tool text. Including empty streams at zero would give a median of 12,780 tokens per session. The table and the audit CLI restrict that row to observed results. Neither treatment changes the recovered total.

543 initial launches consumed 2,456,544 tokens (p50 4,525). 113 fresh rework launches consumed 275,131 (p50 2,319). Detected sections include 647,495 tokens of brief in 543 messages, 460,035 of skills in 480, 405,451 of taste in 222, 56,459 of writing plan in 222, 54,254 of code map in 71. Sections vary by route. These are diagnostics, not independent amounts to sum or permission to delete operator rules.

| Evidence | Devin | Pi |
|---|---:|---:|
| Assistant turns (p50 per seat) | 1,959 (12) | 1,553 (7) |
| Full patch observations | 1,630,242 | 740,206 |
| Round patch observations | 320,085 | 618,490 |
| Source observations | 3,518,537 | 1,670,141 |
| Search output | 1,276,209 | 2,054 |
| Inventory | 65,152 | 0 |
| Other tool output | 74,870 | 8,215 |
| Provider input field | 145,695,915 | 4,743,089 |
| Provider cache field | 129,624,054 | 28,084,864 |
| Provider output field | 1,965,043 | 207,544 |

The 305 AGY receipts retain request hashes. They show 4,759 reads, 1,547 repeated paths, 754 full-patch reads, 85 round-patch reads and 237 inventory reads. Some repeated paths are pagination. An unavailable request body is not a zero-length prompt. Devin rechecks opened **both** patches in 36 of 41 explicitly identified rechecks. Pi did so in 22 of 100. Removing even all 126 measured Devin user prompts would leave the much larger source, search and diff streams. A shorter rubric alone cannot meet this target.

### Reconstructing the input seen on successive calls

Count the request plus all preceding tool results at each assistant turn. On the 126 digest-matched Devin sessions this yields **99,680,053** logical input tokens over 1,906 turns from just 574,537 request and 6,807,368 tool tokens seen once. Provider totals on this subset are 140,898,115 input and 124,973,430 cached. On the 180 Pi sessions the same replay gives **30,787,330** tokens. Pi cache here combines reads and writes. Assistant messages, system instructions, protocol framing, compaction and any hidden state explain why replay and provider counters can differ. Replay measures an input mechanism. Cache prices and costs require provider-specific accounting.

### Deterministic proof costs

316 proof journal results covered 198 affected-suite and 118 full-suite plans. 296 classified high risk. 251 recorded CRAP outcomes (189 pass, 62 fail). 183 recorded mutation outcomes (149 pass, 34 fail, including two with no applicable mutants). 21,249 mutants, 16,449 killed. Median 81 mutants, p95 336, maximum 754. A pooled kill rate across tasks has no acceptance meaning. Apply the threshold per subject.

There were 27,131 check logs totalling 114,184,353 bytes. 21,679 files were referenced from proof artifacts (21,430 mutation and 249 CRAP). For 181 mutation runs with timestamped files the interval between first and last evidence write had a median of 739.35 s, p95 2,874.29 s and maximum 3,322.40 s. These are elapsed spans between writes. They exclude setup and can include queueing. They are neither process timers nor paid tokens. Feeding 114 MB of logs back into prompts would be an avoidable new cost.

One counterfactual is exact **given the recorded completion order**. In 32 red, nonempty runs with 9,301 mutants planned, stopping the serial schedule immediately when the 80% threshold becomes impossible would skip 5,070 tests (23.86% of all 21,249). Allowing one or three more completions per such run leaves 5,038 or 4,974. To reproduce this from `proof.redSchedule`, drop the initial passing baseline. Count only exit 0 as a survivor in the remaining evidence, which is appended in completion order. Reconcile with the reported kill total and exclude incomplete runs. All 32 reconcile. A nonzero exit alone does not certify a kill. Wall time saved depends on worker count, which mutants finish first and their duration. The v2 implementation never cancels an in-flight failure or uses a partial sample for green.

### Reproduce the private census

From a checkout with the development dependencies, point this explicitly at an authorized **read-only** snapshot. The application does not need access to this directory to run the public replay.

```sh
npm run audit:tokens -- --root "$SNAPSHOT" --until 2026-12-12T03:22:51Z
```

[Audit reader](../ops/token-bench/audit.mjs) aggregates current and rotated journals and top-level artifacts. It skips links, prints no prompts, filenames or identifiers and signals malformed inputs and receipt mismatches. A retained file can disappear or change mtime after rotation. Preserve the cut with the measurements. Numeric schedules in [reads.json](../ops/token-bench/reads.json) carry neither original tool output nor repository paths.

For each provider, compare `reviews.<provider>.packedSeat.sum` with its `n`. This counts observed use, not eligibility. On seats opening a prepared packet, `distinctParts` counts unique packet files. `readsAbovePlan` counts the remaining read events, including repeats. `turnsAbovePlan` is max(0, observed assistant turns − distinct parts − 1 final decision). It captures net additional calls after batching. Pi records read attempts. The host receipts retain verified operations. AGY has no comparable turn trace and reports `n = 0` for that metric. Candidate files with the same basename cannot count as packet adoption. These are diagnostics only. Match transcript hashes, subtract failed and incomplete coverage separately and never use these counters as review evidence.

## 2. Postmortem

### Reachability and ownership

Run `node ops/df-map.mjs` for the census or pass `--write-doc` to regenerate the inventory. [The generated map](ARCHITECTURE.generated.md) records roots, dependencies, large files and exceptions. Counts exclude tests and the development-only replay. An edge proves a possible import. Neither an import nor a service template proves a running service.

| Source and analyzer | Production files | Roots | Reached | Unreached | Edges | >700 lines |
|---|---:|---:|---:|---:|---:|---:|
| v1.2, original analyzer | 243 | 34 | 141 | 101 | 534 | 37 |
| v1.2, same new analyzer | 243 | 48 | 200 | 42 | 558 | 37 |
| v2 after Phase 2 | 247 | 48 | 205 | 41 | 575 | 38 |
| v2 after Phase 3 | 266 | 53 | 225 | 40 | 652 | 38 |

The scan also counts `specs/tla/trace-validate.mjs`. The unreached column covers only `board_pipeline/` and `ops/`, which explains the one-file difference. All four reported zero reverse leaks. The 59-file change on identical input is a measurement bug in the old dead-code argument. Literal late imports, URL references, CLI roots, deployment templates and guards matter. Of 113 pipeline files in v1.2, 13 looked orphaned. After correcting the walk only `submit.mjs` and `teamlead-triage.mjs` were unconnected. The former offered an alternate write/acceptance surface. The latter is currently a tested parser without a production caller.

| Concentration of responsibility | Lines in v1.2 | Lines in v2 | Failure mode and disposition |
|---|---:|---:|---|
| `board_pipeline/run-isolated.mjs` | 1,992 | 2,048 | Composes the real ports, owns recovery, chooses policy and renders user data. Moved decisions to pure preflight, evidence and usage helpers. Wiring still needs a separate lifecycle adapter. |
| `controller.mjs` | 2,105 | 2,130 | An awaited effect can succeed before its acknowledgement is written. Persist claim and relaunch identity before the effect. Keep one transition owner. |
| `acceptance.mjs` | 2,110 | 2,115 | Reads binding, proof, tamper and release evidence. Prevent a fast route from authorizing its own gate exemptions. |
| `review-runner.mjs` | 1,859 | 1,657 | Mixed isolated execution, evidence creation, parsers, policy and arbitration. Git packing and navigation now shared. Keep independent transport parsers. |
| `review-panel.mjs` / `review-policy.mjs` | 290 / 564 | 290 / 578 | Fallback enrollment and prompt assembly differed by seat. Single planner for HC and one text contract. |
| `worker-runtime.mjs` / `worker-selector.mjs` | 1,101 / 1,070 | 1,215 / 1,066 | Runtime identity, provider capability and model family can diverge. Separate historical recognition from eligibility to run today. |
| `daemon.mjs` | 330 | 219 | Duplicated the scope lock registry. Keep the cross-process implementation in `scope-lock.mjs`. |
| `mandatory-proof.mjs` | 290 | 290 | Risk, graph selection and proof had separate scans. Reuse the measured subject for the panel. |
| `ops/factory-run.mjs` / `factory-dispatch.mjs` | 174 / 527 | 180 / 505 | Bad routing could burn a worker before failing. A dispatcher could churn an ambiguous slot. Preflight enrollment and quarantine per project. |
| `ops/df-map.mjs` | 611 | 469 | Parallel path-resolution grammar led to inconsistent impact and deletion decisions. Share import extraction. |

The redesign shrinks some adapters and **adds** explicit checks and measurements. It has not finished decomposing the three main stateful files. Counting lines removed would reward moving the recovery obligations into a less visible script.

### Finding register

| Boundary | v1.2 failure or wasted work | v2 control and remaining exposure |
|---|---|---|
| Intake | A brief, rendered skills, taste, plan, project hints, decisions, memory and lessons travel on different paths. A moving task ID, SHA or absolute path ahead of a stable rubric destroys common-prefix reuse. A new worker can miss applicable rules. | Put stable role and project instructions first, then one task envelope. Read pinned inputs. A cold replacement pays for the current rules again. Project changes invalidate the prefix deliberately. |
| Context discovery | Three import resolvers disagree about Python relatives, indexes and late imports. Walking the tree repeatedly to render a plan and assess risk is expensive. A missing edge can make a test selection optimistic. | A single bounded intake index, a common resolver and a one-hop projection. Incomplete scans escalate. Imports alone cannot prove semantic completeness for reflection or dynamic configuration. |
| Worker instructions | The same proof requirements are rendered by policy and the plan. A detailed initial prompt can coexist with a rework message that cuts off the actual blocking finding. | Compact bundled skills, one canonical proof hint, deduplicated feedback, exact blocking input/expected/actual. Preserve raw proof artifacts privately. Do not strip a hard rule to hit a cap. |
| L1 | Repeated checkouts, AST parsing, container setup and all remaining mutants after certain failure. The broad local clock excluded much of this. | Share immutable evidence within a job only. Keep clean processes, all green obligations and a separate proof clock. A red result can short-circuit remaining work. |
| L2 | Three providers parse different prompt wrappers, inventory lists, station rubrics and diff instructions. Full plus incremental reads amplify the exploration cost every turn. | One evidence builder and policy renderer. Review the whole active change once per independent seat. Give the model exact file names, an adjacent contract and a caller when discoverable. Keep wider evidence accessible on demand. |
| Rereview | Reviewing the entire old patch again wastes history. Reviewing only a claimed fix can hide unrelated new behavior. | Bind both SHAs, the subject, previous blockers and the complete delta from the verified earlier candidate. Preserve full diff and source. Missing lineage or unusable evidence cannot authorize a narrower PASS. |
| Verdict | Separate prompt schemas can drift. Invalid or missing evidence can be confused with PASS. Parallel critics can report one flaw twice. | One format per verdict type, independent readers, structured evidence gates, deterministic severity and deduplication before arbitration. Missing evidence is an incomplete review. A read receipt cannot certify comprehension. |
| Arbiter | The provider shells duplicated instructions. Truncating serialized evidence can remove the dissent that justified the call. A seat aggregate obscures the provider cost. | A shared decision contract, bounded complete evidence and an independently metered call. Unknown decisions, malformed splits and over-budget evidence cannot resolve disagreement as PASS. |
| Devin transport | A slow export poll could race the idle deadline. A late callback could arm another timer after close. | Check the regular export again at the idle deadline. Ignore superseded polls. Keep the wall timer independent. The controlled deadline test fails on the previous implementation. |
| Scheduling | A preselected model family can collide with a secondary, sidekick or fallback. A legacy supported model can enter the live plan via an implicit reserve. | Validate full panel width and the actual enrolled alternatives before consumption. A configured role still needs a working subscription and provider probe at cutover. |
| Claim | A queue scan, a durable target and an acknowledged claim were indistinguishable after a crash. Catch-all retry can create a second writer. | Record the intended target before native claim. Reconcile the exact lease and receipt. Treat only a proved conflict as such. |
| Feedback and replacement | A later turn can belong to a different message. An HC name can refer to a different PTY after a restart. Rerunning a fresh launch can retire the new writer. | Require bound identity and the exact feedback header, or the fresh launch nonce. Re-probe once after a short delay. Never use a higher turn alone as an acknowledgement. |
| Stop and cleanup | Successful process exit, a mutable terminal name and actual quiescence can be conflated. A single false positive permits destructive cleanup. | Check owner, executor and address. Kill only a verified live PTY when authorized. Read back after stop, even on a lost reply. Require positive proof before cleanup. Unowned observations cannot signal a replacement shell. |
| Scope and pinning | Optional queue labels, a legacy static digest and a divergent CSV parser let scheduling, approval and verification see different work. Arrays containing a comma could silently add grants. | Use one parser, reject ambiguous paths, bind digest to exact spec bytes and compare the rest of the contract before work, on wake and before acceptance. Scope growth needs an audited approval for the exact checkpoint. |
| Card digest | The managed planner omitted resolved review settings and selected and reserve skill bytes. The migration utility still computed v1 for v2 enrollment. A long-lived feed could compare a changed policy with the dispatcher's newly reloaded bytes and publish using an old object. | [One ordered input reader](../board_pipeline/config-compiler.mjs) for the controller, enqueue, planning, migration and role switch. A fresh subscription can re-enroll without waiting for a card. Verify the original bytes before invoking a lead and before POST. Preserve the separate WAL pin even when the card digest is role-independent. |
| Acceptance | Greenfield, capability flags and an adaptive fast path are unsafe if any of them can waive independent trust checks. | Keep owner-selected gates mandatory. High/disputed changes and subsequent rounds carry full tamper obligations. Require configured UI evidence. Keep integration and release separate. |
| Telemetry | A recorder captured by the previous queue task, raw PTY output, unbound totals, cumulative sessions and mixed-provider sums can each manufacture numbers. | Resolve the current recorder on every call. Separate prepared bytes, phase timings and provider observations. Meter before panel reduction. Count monotone increments only. Keep unknown coverage visible. |
| State and operations | Terminal tails, session identifiers, stale BB watermarks and old export files can accumulate. A dispatcher can spend resources spinning on a terminal WAL. | Bound observation maps, retain a minimal checkpoint, remove consumed private exports, check stale slots read-only and back off per project. Hard crashes can leave private exports to reconcile. |
| Resource Steward | A command substring and PPID 1 are insufficient proof that a process belongs to the factory. In the isolated suite a shell matching the old test pattern was killed after 60 seconds. | CLI observations are diagnostic for unowned processes. Explicit supervisor authority is required for reaping. Never publish raw process arguments. |

### What “uncertain” actually meant

All 17 uncertain rows fit the following groups. Correct handling depends on the **last possibly successful external effect**.

| Count | Ambiguity | Required observation before any further write |
|---:|---|---|
| 4 | Feedback delivery unconfirmed | Bound PTY and exact feedback receipt. Otherwise retain the intent. |
| 2 | Launch outcome unknown | Deterministic runtime ID, task, attempt and executor. An empty read by itself does not prove failure to start. |
| 1 | Fresh rework unconfirmed | Same binding plus the nonce persisted before replacement. |
| 1 | Verification interrupted | Re-establish the clean subject, live lease and proof lineage. Never manufacture a receipt. |
| 3 | Authentication or sign-in failure followed by failed block | Check whether the Board transition landed. Restore the capability before new work. |
| 4 | Board did not answer | Three blocks and one completion. Read outcome and epoch before retry. |
| 2 | Changed operator inputs followed by failed block | Check the Board effect, then re-enroll new inputs. Never silently rewrite the pin. |

The other 198 holds are separate. A retryable transport error, deterministic red gate, product fork, lack of permission and irreconcilable write need different owners. `failure-taxonomy.mjs` and `transient-recovery.mjs` cover bounded recovery. The disconnected lead classifier treated lease loss and unknown launch as retryable. The dispatcher classifier treated `completed_sha_not_confirmed` as editable and matched exhausted or unauthorized recovery via `transient_*`. V2 enumerates retryable outcomes, routes the offline reader back to the controller and lets a terminal phase override any nested transient reason. Re-reading a receipt is safe. Replaying an effect requires proof it never landed or a matching idempotency contract.

### Delete, simplify or isolate

| Decision | Concrete surface | Reason and exit criterion |
|---|---|---|
| Deleted | `board_pipeline/submit.mjs` and its native BB review verifier | A second route to acceptance could omit controller pins. Migrate every manual caller to the controller. Pure injected acceptance tests can remain. |
| Deleted | Unused spawn builder in `run-transport.mjs`, parallel daemon lock registry, host-specific copies of Git packing, duplicate arbiter body and import scanner in `ops/df-map.mjs` | One implementation per decision, preserving separate transport attestation. |
| Deleted from the HC route | Implicit historical role reserves, same-family escape, unconditional inventory and full-plus-round rereads, blind repeats after lost delivery | A model table, task text or tool echo grants no authority. |
| Removed retry authority | Disconnected `teamlead-triage.mjs` advisory and rollup helpers | Keep the read-only parser off the launch path. It is the one unreached pipeline module. Remove the parser if the triage experiment is retired. |
| Simplify next | `bb-stage-adapter.mjs`, `bb-reconcile.mjs`, BB prompt assembly, subprocess mode, BB-era names in canonical subjects | Keep compatibility for old WALs, stage readers and archived receipts until a versioned reader migrates them. Stop creating new BB-only entry points. Never rewrite an already signed digest. |
| Isolate behind an explicit profile | `ab-pilot.mjs`, foreman, holdouts, field-mode experiments, `model-registry.mjs`, scorecards, owner-twin, taste distillation, model proxy | Experiments must not change seats, permissions, proof, owner answers or review width on an admitted task. Disable outcome-driven changes on incomplete usage. |
| Keep off the admission path | `ops/control-room/`, `ops/herdr/` mods, `ops/telegram-bridge/`, voice ASR, `ops/{security-watch,ecosystem-watch}/`, cloud-build, benchmark and pilot CLIs | Observability, UI roots and separate operator jobs. Their loaders may be outside the import graph. They must not become a second scheduler. |
| Keep independent | `release-*`, `merge-queue.mjs`, `deploy-runner.mjs`, `ci-healer.mjs` | Board receipts and completed reviews cannot authorize an external side effect. Heal incidents through existing owner-approved flows only. |

[Status](STATUS.md) describes Owner Twin auto-answers, certain field modes, optional visual/performance checks, CI healing, registry fallback and event-driven Teamlead as **[CODE ONLY]**. This checkout proves no activation of those systems. A visible card, a service file and a passing unit test are all weaker than an observed deployed receipt. Conversely, deleting a Herdr mod because the scanner cannot see its host loader would damage operator autonomy.

## 3. Normal factory v2

### The data flow

```text
Owner request or approved card
    -> optional managed lead in HC -> validated DAG -> Board batch receipt
    -> dispatcher reads capacity, project quarantine, durable slot state
    -> controller writes claim intent, claims and renews exact Board lease
    -> admission resolves operator pins, family plan, scope lock and base
    -> HC writer receives stable instructions plus one bounded task envelope
    -> handoff names one immutable, clean candidate
    -> inspect + fence -> trusted local gates -> mandatory proof -> tamper -> required L3
    -> exact active patch + read-only snapshot per independent L2 seat
    -> deterministic severity merge -> eligible dispute only -> independent arbiter
    -> REWORK with a new candidate, explicit hold, or bound acceptance receipt
    -> guarded Board completion -> verify writer stopped -> release scope and slot

Private measurement observes each edge. It authorizes none of them.
```

| Owner of the decision | Input | Output or invariant |
|---|---|---|
| [Teamlead](../board_pipeline/teamlead-runner.mjs), [spec contract](../board_pipeline/spec-audit.mjs) | Authenticated root or bound SPLIT, owner fence, approved decisions, memory, code map | Topologically ordered cards, exactly one valid invariant across the pinned brief and card. Preserve the verbatim request. Reject the entire DAG before posting a bad card. Replayed batch receipt suppresses another call. |
| [Dispatcher](../board_pipeline/dispatcher.mjs), [launch CLI](../ops/factory-run.mjs) | Trusted project enrollment, resources, ready hint or WAL | A free isolated slot, never a claim made from an event payload. Delays scoped per project. |
| [Controller](../board_pipeline/controller.mjs), [native adapter](../board_pipeline/native-board.mjs) | Board identity, attempt, epoch, pinned inputs and previous durable intent | Exactly one authoritative state transition. The controller remains the sole owner of attempt recovery. |
| [Runtime](../board_pipeline/worker-runtime.mjs), [transport](../board_pipeline/run-transport.mjs) | Bound project/space, role, task and PTY identity | Launch, observation, delivery, checkpoint and stopped evidence. No alternate writer, shell or controller in the fast path. |
| [Index](../board_pipeline/source-index.mjs), [blast analysis](../board_pipeline/blast-radius.mjs), [prompt](../board_pipeline/intake-prompt.mjs) | Enrolled scope at intake, exact candidate at proof | Compact orientation for a human-like reader and complete reverse reachability over known edges for checks. Two projections, distinct trust. |
| [Proof](../board_pipeline/mandatory-proof.mjs), [acceptance](../board_pipeline/acceptance.mjs) | Trusted profile, base, candidate and evidence digests | Gates authenticated to the subject. No worker-provided executable, result or substitute test list. |
| [Review evidence](../board_pipeline/review-evidence.mjs), [focus](../board_pipeline/review-focus.mjs), [policy](../board_pipeline/review-policy.mjs) | Actual Git diff, prior subject, approved context, seat capabilities | Lossless patch packet plus optional bounded source hints. One digest-bound instruction and one response contract. |
| [Panel](../board_pipeline/review-panel.mjs), [runner](../board_pipeline/review-runner.mjs), [Pi transcript](../board_pipeline/pi-transcript.mjs) | Independent enrollments and private snapshots | Attested votes, evidence-carrying objections and a single bound outcome. |
| [Usage](../board_pipeline/usage-accounting.mjs), [telemetry](../board_pipeline/telemetry.mjs), [session meter](../board_pipeline/worker-session-usage.mjs) | Actual per-call provider receipts plus observer timings | Separate raw counts, cache semantics, completeness, prepared bytes, durations and intake totals. No raw PTY, prompt or provider session ID in summary records. |

### Intake, memory and cache discipline

1. Validate the fleet role enrollment before a new claim. Keep the model, effort, policy and skill order stable within a route. Validate the actual selected triad, including reserves, before launch. Reject family overlap including sidekicks. Never spend a worker hoping a legal second seat will appear.
2. The managed lead uses a tool-less, project-bound HC invocation. Its static instructions precede the request, context and approved fence. Read the actual Pi completion stream and refuse substituted models, incomplete turns or tools. A valid operator brief supplying the invariant suppresses duplicate generation. Otherwise format the structured card fields deterministically. Check the same composite the writer will parse, then hash the exact card including the owner quote.
3. Form the worker prefix from the stable model guidance, station skills, enrolled taste and project inputs. Keep request text, attempt data, absolute paths, SHA, feedback ID, task plan and commit-specific evidence in the changing portion. Never hide them from the verifier. If a stable input changes its digest, re-pin on a new attempt. Never use a semantic cache to reuse a verdict.
4. Use the one-hop map for navigation. Index at most 2,000 files, 512 KiB per eligible source and 64 MiB total source. Do not follow links or index private audit/state directories. Record truncation. The mandatory proof pass walks the **complete reverse closure** of resolvable edges with cycle detection, including static references, supported literal lazy imports and package/script Python roots. Widen if a changed path has no entry, including deletions. A missing code map cannot narrow a gate.
5. Pass the approved memory slice, decision excerpts, current scoped lessons and relevant taste. No database access for writers. Keep the ledger independent of candidate code. Reuse the pinned plan for fresh rework, never derive it from a dirty checkout. In a continuing session send one feedback envelope and only new evidence. Do not forward positive check logs, private session data, a second JSON copy or a clipped list of blockers.
6. Measure the longest token-identical prefix only within one project, provider and model. In the replay across the three factory cards it rose from 10 to 1,491 tokens for Devin writers, 12 to 1,429 for AGY writers and 8 to 1,422 for the primary critic. Mixed writer routes shared zero tokens on both sides. The additional constant-model probes are excluded from the cost ledger. No cache savings are credited.

### When to pin a skill and when to switch models

The [budget helpers](../ops/token-bench/budget.mjs) use the same units for lost cache, input, output, latency and quality penalties after explicit conversion. The benchmark supplies **illustrative** prices in uncached input-token equivalents, visible under `sensitivity`. These are routing thresholds, with no discount in the measured ledger. Calibrate them per project, role, provider, model and cache retention window before automated economic routing.

**Five-Minute Rule.** Keeping a skill resident has a recurring cost on every turn. Let `S` be its measured tokens, `T` the expected number of inferences sharing the prefix, `c` the cached price fraction and `L` the incremental cost of loading it on demand, including the tool call, bytes and subsequent history. For one cold call and `T−1` hits, the average residence cost per turn is `S × (1 + (T−1)c) / T`. At use probability `p` per turn, keep an optional skill resident only when `pL` exceeds that cost. If a loaded skill persists, charge the expected number of distinct loads per turn and the actual remaining history. Avoid charging the same retention twice. For intermittent cache hits replace `c` by `1 − hitRate × (1−c)`.

For the measured 136-token sample, ten turns, a 0.10 cached price fraction and a 236-token-equivalent fetch, residence costs 25.84 per turn. The break-even frequency is **10.95%** or about one use per 9.13 turns. At 10% use the catalog costs 23.6 per turn. At 20% pin the skill. With no hits the threshold rises to 57.63%. The name of the rule sets no literal timer. Never defer required safety, role isolation, invariant, scope or review skills. Decide before building the static prefix. No skill reshuffle within the session.

**Ski Rental.** Replacing a model can invalidate the KV cache once. Let `B` include the cost of rebuilding context, reattestation and safe handoff. Let `D` be expected savings per remaining inference after quality-adjusted rework. Only consider a switch at a drained boundary when `D > 0` and expected remaining calls strictly exceed `B / D`. For uncertain horizons accumulate observed excess cost and reassess at the threshold, without claiming an optimal stochastic policy. The replay's minimum same-model worker prefix is 1,429 tokens. Losing a 90% discount on just that prefix costs 1,286.1. At 100 saved per turn the optimistic threshold is **12.861 turns**. Stay for five. Thirteen is the first candidate for a switch before additional handoff costs. The measured mixed-model common prefix is zero.

**Routing order.** Reject retired, unapproved or conflicting families first. A forced provider failure follows the independently approved fallback and recovery policy. Never override a hard gate to preserve cache. Prefer a same-model effort change after a proven failure. Within a continued Responses input keep the initial request effort and append a positional `configuration_update` after the new input. Preserve previous such items. Finish pending tools first. A fork or compaction resets the prefix history. The [adapter](../board_pipeline/astra-responses.mjs) preserves a supported native update. Enable `DF_ASTRA_CONFIGURATION_UPDATE=1` only for an endpoint qualified to accept synthesized items. Unsupported changes fail closed. See the [Responses request reference](https://developers.openai.com/api/reference/resources/responses/methods/create).

Routine direct Astra workers and critics use `gpt-6.3-astra` with `medium` over Responses. An opaque provider alias cannot attest its internal HTTP protocol. Choose the directly guarded route when that proof is required. Experimental persistent reasoning is separate. The explicit API helper requires a clock tool and a 24-hour deadline, rejects a mixed `reasoning.effort`, and is disabled in routine calls. Long-running roles must re-read missing files, metrics and SHAs from disk or rerun verification after compaction. A summary alone cannot supply evidence.

### The decision table

| Trusted condition | L1 and tamper | L2 |
|---|---|---|
| Unpinned scope/spec, malformed invariant, stale base, unsupported seat or missing proof | Reject before the relevant side effect. Retain state on uncertainty. | No paid attempt to repair deployment or authorization. |
| Ordinary indexed change, complete graph and applicable tests | Intersect the affected set with the approved tests. Include safe changed tests. Fall back to the full approved set if the intersection is empty. Existing adaptive policy can schedule optional checks. | One independent primary when the trusted panel mode permits. Explicit panel mode keeps its enrolled width. |
| Binary, truncated, sensitive path, schema/migration, controller, authorization, security, RLS, DSP, high blast radius or over 300 changed lines | Full synchronous local policy for high risk. Use full proof suite on opaque, unindexed, truncated or sensitive paths. CRAP on supported changes, mutation on high-risk eligible JS/TS, trusted TLC on changed models, mandatory visual evidence where configured. | Expand independent panel. An unsatisfiable width is a denial. Maintain read-only isolation per seat. |
| Disputed or reopened | Keep full tamper. Inspect previous blockers, complete new delta and effects on the contract. | Disputes and prior P0/P1 blockers force a panel. Re-evaluate against the current candidate. An earlier PASS has no authority for a later SHA. |
| Existing low-risk exemption | Only if explicitly allowed by the trusted field or base approval policy. No exemption on high risk, a dispute, approved scope expansion or rereview. | A policy-only decision remains visible. The benchmark takes **no** such shortcut. |
| P0 or high-impact evidence | Retain hard constraints, harm and DoD evidence. | A genuine P0 forces rework. Never average severity or outvote a P0. An eligible mixed P1/PASS panel can call an independent arbiter. Preserve hold, split and escalation semantics. |

The graph threshold is over ten changed paths or at least eight known dependents. The one-hop prompt map never drives a waiver. [Review risk](../board_pipeline/review-evidence.mjs) unpacks the specific candidate and feeds both proof planning and panel routing. Reuse is local to one decision and requires an exact base, candidate and worktree match. The active rework patch does not reduce the risk measured across the whole change.

[CRAP](../board_pipeline/crap-gate.mjs) and [mutation](../board_pipeline/mutation-gate.mjs) share a validated read-only tree and parsed edits. Coverage, mutation baseline and variants still have independent execution. For N eligible mutants and S confirmed survivors the best remaining kill fraction is (N − S) / N. Red is certain iff 5S > N. Equality can still pass. Stop assigning new variants only after crossing this boundary, drain outstanding runs and propagate invalid evidence. Record planned, executed, killed and skipped separately. The early-red rate is unknown. No sampled green, credit for unrun tests, softened timeout rule or cross-SHA reuse.

### The review packet

* Generate Git evidence with full object IDs, literal paths and hardened Git configuration. Keep the base-to-candidate patch. On a validated later round, designate the previous-to-current patch as active. All adapters receive byte-identical active content.
* The optional `review.pack` starts with the **verbatim active patch**. Append up to 4 KiB of uncovered enclosing function ranges and nearby code. Use the JS/TS parser or Python indentation hints. No evaluation of candidate code. Index at most eight changed sources of at most 256 KiB each, on patches up to 96 KiB. Bound caller discovery to supported sibling imports, at most sixteen candidate callers of at most 32 KiB each. This is a navigation aid, never a substitute for inspecting a missing dependency.
* Split a supported packet into at most 32 consecutive named parts, each at most 16 KiB and 300 lines. Require complete reads of every part for an effective PASS. A partial range, truncated tool output or the previous full diff cannot satisfy multipart coverage. Unsupported shapes fail before the paid critic with `review_packet_requires_split`. Keep `candidate/`, the full patch and required captures accessible. Read further when needed and escalate when correctness cannot be established.
* The host adapters publish a staged read-only snapshot. Pi uses its isolated mount. Keep independent tool restrictions, transcript validation, digest binding and snapshot-integrity checks. The three providers share data and instructions, never a vote or a writable workspace.
* Merge only equal witnesses in a fixed five-line location bucket. Different inputs or different expected/actual values survive even on the same line. Keep maximum harm and DoD flags on duplicates. A soft sidecar never erases a hard finding. Keep the complete conflict for the arbiter and the exact blockers for the next writer.

### Recovery and operator attention

A healthy dispatcher can run without a laptop. It keeps reconciling active work during a low-disk preflight while refusing new writers. On terminal uncertainty it emits a bounded, non-secret reason and backs off that project from 10 to 300 seconds. It checks again for a changed durable state. Other projects continue. A recoverable launch, answer or delivery must be tied to the right task and lease. A checkpoint probe carries no command, token usage or new turn. A scope lock is released only after stopped evidence. A reset is never a repair for an unconfirmed remote write.

A blocked product fork needs the exact pending decision, observed evidence, available bounded actions and consequences. Use an approved decision only when it applies unambiguously. Never infer approval from silence. Hard security gates, new access, cost or irreversible actions remain with the owner. Resubmitting a provider outage as a new coding task wastes both the reviewer and the worker.

### Accounting contract

* [Managed intake](../board_pipeline/teamlead-runner.mjs) runs once per new request or authenticated split. Read its tool-less Pi transcript in the private scratch directory and remove it afterwards. Write an `intake_summary` to `intake.jsonl` beside the slot journal. One invocation can plan several cards. A complete model response does not imply Board publication. Do not multiply it by the size of the DAG.
* [The worker meter](../board_pipeline/worker-session-usage.mjs) binds a fresh Devin export or a Pi session to the actual HC runtime, labels and launcher arguments. Read only bounded regular files. A known AGY conversation can yield usage. A new AGY terminal without usable provider metadata is **unavailable**. Do not find “the newest session” or trust JSON echoed by a shell.
* [The observer](../board_pipeline/run-transport.mjs) counts the positive monotone difference of a cumulative snapshot within a session. Duplicate reads and stale decreasing snapshots cannot add usage. Keys are private and confer no resume capability. This deduplication is process-local. After a restart flag partial windows and reconcile provider sessions before treating totals as final. A crash can strand a private export. Avoid unbounded retention.
* Count the actual reviewer invocation before severity normalization and panel reduction, including retries and arbiter calls. Keep role, provider, model, source, elapsed time, samples and missing counts. A failed call without counters is missing. A recorded duration includes transport and setup, and concurrent calls may overlap.
* Devin's inclusive input already contains cache hits. A Pi stream's logical input is fresh + read + write. A Pi session receipt that combined cache reads and writes must first separate them. An impossible inclusive ratio or unknown basis prevents a derived cache fraction. For mixed sources sum only like-for-like normalized fields. Keep incomplete output, cost or cache coverage explicit. Never assign one provider's price to another provider's tokens.
* `prepared` counts message bytes for each kind. It measures actual prompt assembly. Usage is a distinct provider observation. There is no free discount for prepared but unacknowledged output, self-reported caching, short shell logs or a zero-dollar subscription.

[Journal coverage](../board_pipeline/usage-accounting.mjs) reports a ratio over the **supplied window** only. Charge every measured attempt, including holds, and every managed planning call once. Divide the sum of logical input and output by distinct `(repo_id, task_id)` pairs with a closed `done` outcome. A Board completion is not a Git merge. The legacy JSON field `scorecard.merged` still counts done rows for compatibility. The new denominator is `coverage.done_cards`.

`coverage.tokens_per_done_card` stays null on corrupt, unreadable, unsupported, partial, open, repeated, unidentified, unprepared or incompletely metered rows. The recorder matches counts of assembled launches, feedback, seats and arbitrations against actual samples. Per-turn gaps propagate even when a later call supplies all fields. On the cut above, 235 distinct identified cards have a done record. **0/467** rows qualify for the ratio. The first blocking reason per row is 18 unidentified, 4 repeated attempts, 5 open, 272 partial and 168 missing preparation records. Partial raw sums stay visible for debugging. A filter, an absent journal or a crash before append can still omit whole invocations. Reconcile the window with Board and provider records before using it for a rollout decision.

## 4. Quantified budget and reproducible proof

### Reproduce

From this checkout use the pinned Node development dependencies and a local Git object for `ad6235f3a28871c2df2d403569221393da01f9e4`. A shallow clone missing that object must be populated before this test. The replay does not fetch history or use provider credentials.

```sh
git rev-parse --verify 'ad6235f3a28871c2df2d403569221393da01f9e4^{commit}'
npm ci --ignore-scripts
npm run bench:tokens
node ops/bench-token-efficiency.mjs --json
npm run test:tokens
```

[Benchmark entry point](../ops/bench-token-efficiency.mjs) extracts the pinned tree with `git archive` into temporary local scratch and loads **both** implementations. [Runners](../ops/token-bench/runners.mjs) use the actual project skills, context builders, launch and feedback messages, isolated review adapters, panel, parser and arbitration path. The two v1 prompt composition expressions private to the old executor are transcribed next to their call. Replace process-boundary provider responses and inventory execution with deterministic data. No paid inference, fleet state, account, live Board write or provider-dashboard estimate enters these numbers.

[Fixtures](../ops/token-bench/fixtures.mjs) create real Git history for a controller, an experiment pipeline and an intelligence feed. Sources, requirements, test cases, policy examples and identifiers are synthetic. Read sequences, byte caps and grouping by turn are derived from retained Darkfactory, Autoresearcher and Personal-Intel traces. Use the same candidate, base, approved paths, writer and reader families and arbitration opportunities on each side. Reject a mismatched full or incremental patch. An equality-boundary oracle distinguishes an intentionally wrong implementation from its fix, including three cases where the focused tests alone miss the defect. Scripted P1 votes exercise the conflict and rework path. They establish wiring and coverage of the evidence, **not** the probability that a live model notices the bug.

### What is measured

[Replay ledger](../ops/token-bench/replay.mjs) counts UTF-8 bytes and the `o200k_base` BPE with `gpt-tokenizer@4.1.2` per message. Normalize the random inbox root and the synthetic transcript hash derived from the temporary working directory. Preserve full-length SHAs, schemas, commands, prompts and actual file contents. No bytes divided by an assumed characters-per-token ratio.

* In **one copy**, count every presented user message and tool result once. In **with history**, a message first visible at inference i in a session of T calls contributes its actual token count times (T − i + 1), using one-based i. Simultaneous reads appear together. An idle poll, container run and another seat's turns add nothing. Fresh rework starts a new session. The same formula applies to bytes.
* The baseline uses recorded read groups. `D`, `R`, `I`, `S`, `G` and `O` denote full patch, round patch, inventory, source, search and unknown. Numbers bound returned bytes. `|` separates turns. Clamp to actual synthetic files or hits. Never pad source. Unknown results contribute zero text. Partition repeated patch reads into disjoint ranges and ensure complete active evidence. Preserve both the external contract and an independent caller on each side.
* The old AGY receipts cannot attest how many bytes of a large file reached the model per read. Use a single active read plus the two probes for that baseline. V2 pays one call per actual named part, including AGY. The replay refuses a missing dependency, missing caller, altered delta, malformed schedule or oversized part. It assumes a critic follows the prepared read plan. It cannot force a live critic to stop exploring.
* The population is **six cards**, nine review rounds, 18 independent seat invocations, three arbitrations, two continuing and two cold repairs. Critic inference turns fall from **158 to 48**. Teamlead, worker source reads, test receipts, approved context, feedback and rehydration are included. The dispatcher and deterministic state machine themselves perform no inference. Their prompt-visible data is charged to its receiving role. The input ledger excludes assistant output, hidden provider prompts, protocol framing, provider compaction, cost conversion and implicit cache credit. A separate stress test adds the visible work products.

### Per-component input budget

The last two columns are with-history totals divided by six. Round only for display. The total ratio is the ratio of sums.

| Component | v1 once | v2 once | v1 with history | v2 with history | v1 per card | v2 per card |
|---|---:|---:|---:|---:|---:|---:|
| Teamlead, decisions and map | 6,987 | 3,252 | 6,987 | 3,252 | 1,164.5 | 542.0 |
| Worker, rules, task and memory | 24,154 | 16,803 | 87,160 | 61,709 | 14,526.7 | 10,284.8 |
| Worker source hydration | 20,856 | 20,856 | 48,786 | 48,786 | 8,131.0 | 8,131.0 |
| Test receipts | 114 | 114 | 156 | 156 | 26.0 | 26.0 |
| Continuing feedback | 859 | 540 | 1,718 | 1,080 | 286.3 | 180.0 |
| Fresh rework | 2,666 | 5,508 | 7,998 | 16,524 | 1,333.0 | 2,754.0 |
| L2 instructions | 52,408 | 43,116 | 455,628 | 114,814 | 75,938.0 | 19,135.7 |
| L2 evidence and tools | 382,076 | 109,150 | 3,758,923 | 183,650 | 626,487.2 | 30,608.3 |
| Arbiter | 8,236 | 7,304 | 8,236 | 7,304 | 1,372.7 | 1,217.3 |
| **Total** | **498,356** | **206,643** | **4,375,592** | **437,275** | **729,265.3** | **72,879.2** |

The measured saving is 3,938,317 replayed input tokens. Removing the repeated reader history is the dominant mechanism. Fresh launches cost **more** in v2 because the necessary context is restored. Worker source and test reads are held constant. No savings come from skipping a critical vote, inventing a cheap model, extrapolating from lines deleted or billing deterministic tests as tokens.

### Work products and their history

The second gate charges the replies themselves once, then charges them again as input to each subsequent turn of that session. Render a Teamlead card in each version's wire format. Include **both complete approved files** at every edit, even a one-character correction, then the SHA-bearing handoff after the check. Charge the actual scripted verdicts and arbiter responses consumed by the transports. Reuse the initial work in the history of a continuing writer. Start over on a fresh launch. Never carry a vote into another seat's history.

| Role | v1 output | v2 output | Subsequent input on each side |
|---|---:|---:|---:|
| Teamlead | 3,403 | 3,325 | 0 |
| Writer edits | 78,759 | 78,759 | 119,311 |
| Handoff | 576 | 576 | 224 |
| Critic verdicts | 1,612 | 1,612 | 0 |
| Arbiter decisions | 224 | 224 | 0 |
| **Total** | **84,574** | **84,496** | **119,535** |

This adds 204,109 and 204,031 tokens to the respective input totals. The resulting **4,579,701 → 641,306** gives **763,283.5 → 106,884.3 per card**. The test charges generated files, cards, handoffs and scripted verdicts. It excludes hidden reasoning, tool syntax and unobserved interactions.

### Per-case paired results

| Shape | Active patch bytes by round | v1 / v2 once, tokens | v1 / v2 with history, tokens | v1 / v2 with history, bytes | Token ratio |
|---|---:|---:|---:|---:|---:|
| Darkfactory first pass | 13,534 | 35,624 / 19,231 | 184,423 / 31,345 | 710,347 / 134,724 | 5.88× |
| Darkfactory rework | 40,335 + 17,744 | 159,657 / 56,255 | 1,361,561 / 139,841 | 4,908,535 / 533,474 | 9.74× |
| Autoresearcher rework | 24,242 + 5,036 | 123,803 / 37,701 | 1,926,484 / 79,756 | 7,686,027 / 330,791 | 24.15× |
| Personal-Intel first pass | 19,238 | 50,368 / 22,690 | 355,930 / 50,021 | 1,332,269 / 202,202 | 7.12× |
| Personal-Intel rework | 14,730 + 8,733 | 83,820 / 40,441 | 452,768 / 67,523 | 1,672,751 / 285,233 | 6.71× |
| Darkfactory short review and red mutation | 17,974 | 45,084 / 30,325 | 94,426 / 68,789 | 364,989 / 274,309 | 1.37× |

The mutation control executes real variants with the default parallelism of two. The weak suite killed 3 of 9 and failed on v1. Two confirmed survivors cap the best possible outcome at 7 of 9. V2 stops scheduling and drains the outstanding job, failing after **3 of 9 executions** with no extrapolated rate. The stronger suite executes and kills **9 of 9** on both revisions. This saves six red-path executions. The benchmark assigns no token or wall-time credit to them.

[Mutation tests](../board_pipeline/mutation-gate.test.mjs) also enumerate all kill patterns for one to ten variants at widths one through four. The full-score oracle agrees on **8,184** schedules, including 200 exactly on the 80% boundary. All 400 passing schedules execute every variant. Separate checks inject invalid results while work is in flight.

### What would disprove the claim

| Condition | v1 tokens | v2 tokens | Ratio | v1 bytes | v2 bytes | Ratio |
|---|---:|---:|---:|---:|---:|---:|
| One copy, no history | 498,356 | 206,643 | 2.412× | 1,892,032 | 792,269 | 2.388× |
| **With history, packed reads** | **4,375,592** | **437,275** | **10.006×** | **16,674,918** | **1,760,733** | **9.470×** |
| Preserve every prior read and turn | 4,375,592 | 4,271,542 | 1.024× | 16,674,918 | 16,236,583 | 1.027× |
| Preserve every prior observation in a single batch, hypothetical | 4,375,592 | 607,119 | 7.207× | 16,674,918 | 2,413,586 | 6.909× |
| Two additional sequential source reads per seat | 4,375,592 | 833,433 | 5.250× | 16,674,918 | 3,263,595 | 5.109× |
| **Input + work products and their history** | **4,579,701** | **641,306** | **7.141×** | **17,319,077** | **2,404,718** | **7.202×** |
| Both stresses together | 4,579,701 | 1,037,464 | **4.414×** | 17,319,077 | 3,907,580 | **4.432×** |

The integer gate compares totals before rounding. 4,375,592 ≥ 5 × 437,275 = 2,186,375. Also 16,674,918 ≥ 5 × 1,760,733 = 8,803,665. Drop the largest baseline case and the remaining traffic yields 6.850× tokens and 6.286× bytes. [Tests](../ops/bench-token-efficiency.test.mjs) enforce both units, the no-outlier control, the product scenario, two extra reads, batched evidence, no regression with unchanged reads, prefix reuse opportunities, complete evidence and identical red/green outcomes. One short case reaches only 1.37×. The paired fixtures deliberately include review-heavy work. They are neither a random fleet sample nor a forecast for short cards.

The end-to-end constraint for omitted traffic is `before + old_extra ≥ 5 × (after + new_extra)`. For identical extra traffic the six-card input reserve in tokens is (4,375,592 − 5 × 437,275) / 4 = **547,304.25**, about **91,217 per card**. With work products included the reserve falls to (4,579,701 − 5 × 641,306) / 4 = **343,292.75**, about **57,215 per card**. Adding two sequential source reads per critic to this second test exceeds that reserve. Compare the private census of `readsAbovePlan` and `turnsAbovePlan` with the canary’s measured logical input per done card. Improve packet selection when relevant dependencies are missing. Never forbid an independent read to preserve a ratio.

An unchanged long writer session, a different compaction strategy, extra model outputs or many missing dependencies can erase the margin. No historical data supports filling those cells with zero. Verify provider-side savings separately.

## Cutover

**Status remains [CODE ONLY — NOT ENABLED LIVE].** This worktree has no deployment role. Keep the installed v1.2 controller, its state and account configuration independent of the build. Operator approval, a cross-family review of the exact clean SHA and the project's required branch checks precede any live change.

### Offline qualification

Use a disposable clone with both Git revisions, Node 22, the pinned packages, an isolated Board SDK, the approved container images, Java and the trusted TLA+ tools. Use an isolated writable temporary directory and no live credentials. The default npm script is a subset. The second command enumerates all tracked offline Node test files, including integration, benchmark and hosted-provider doubles.

```sh
npm test
node --test --test-concurrency=1 $(git ls-files '*.test.mjs' ':!*.live.test.mjs')
npm run test:tla
npm run test:tokens
node ops/bench-token-efficiency.mjs --json
node ops/df-map.mjs
```

The offline full run requires `TLA_TOOLS_JAR` and a locally built, pinned `TLA_NODE_TEST_IMAGE`. Check that the TAP totals have zero skips. Keep the base models green, the **exact** invariant violation for each mutant, the trace suite and the 30-second TLC limit. CPU contention can fail that last condition independently. Do not count a timed-out run as a pass. The three live review cases require approved provider sessions and external service access. Keep them separate from an offline build.

This branch was qualified locally with Node 22.23.5, the isolated Board SDK, rootless Docker, Java 17 and the TLA+ tools 1.7.4 release. The parent test namespace has no network or live credentials. A local Java class-data archive built from the installed jar and `-XX:TieredStopAtLevel=1` reduce startup cost. No JVM, image or cached verification result is included in Git.

[The formal harness](../specs/tla/check.mjs) dispatches six bases and 29 negative controls through one CPU- and memory-bounded queue. Each still has its own JVM, configuration, state and extraction directory. The executable drains active jobs after failure. [The integration suite](../specs/tla/trace-validate.test.mjs) can overlap its independent container and Board fixtures. A standalone run caught all 29 at the expected invariant in **23.8 s**, followed by **10/10** trace and image tests in **22.9 s**. During concurrent host load earlier runs exceeded the hard deadline, including a 45.0 s run with all faults detected. Those failed. Timing is hardware-dependent. No time limit was raised.

Use fast local scratch for the disposable Docker and Board fixtures. A separate run under severe filesystem contention timed out during container and local Board startup. Retain the network and teardown checks. A signal or a missing service URL is a failed test.

The reference SHA-256 of the complete JSON replay, including the trailing newline, is `6c61c902ca35bb71debea21cb8e42e403980e8e9db17073446e2f6bfcdf70199`. A mismatch calls for rechecking the raw per-role and paired-case counts. Verify the exact checkout separately with `git rev-parse HEAD` and `git status --short`.

### Nine-slot policy cutover

Run [the fleet migration](../ops/local/migrate-fleet-policies-v2.mjs) with the exact deployed compiler inputs, dispatcher YAML and controller lock registry. Use absolute paths. The [shared enrollment parser](../ops/fleet-registration.mjs) binds exactly nine policies to their registered repositories, channels, checkouts and state directories. It handles `<key>-op/policy.json` and `daemon-state-fleet-<id>` without assuming the two names match. Use a private canonical root containing the policies. Keep the YAML byte-for-byte stable, including formatting, and use the same registry through preview, apply and rollback. Protect reports, manifests, credentials and backups outside Git.

For a deployment without dispatcher enrollment, use **one** alternative layout. With no layout flag the helper discovers `<id>/policy.json` or `<id>/operator/policy.json` and `<id>/state/`. Use `--state-root "$STATES"` to discover separate `daemon-state-fleet-<id>` directories, or `--manifest "$MANIFEST"` to give exactly nine unique `{id, policy, state}` records as a JSON array. These layouts lack the dispatcher YAML cross-check.

```sh
node ops/local/migrate-fleet-policies-v2.mjs --root "$FLEET" --fleet-config "$FLEET_CONFIG" --registry "$LOCKS" --dry-run
node ops/local/migrate-fleet-policies-v2.mjs --root "$FLEET" --fleet-config "$FLEET_CONFIG" --registry "$LOCKS" --apply --expect "$REVIEWED_PLAN_SHA256"
node ops/local/migrate-fleet-policies-v2.mjs --root "$FLEET" --fleet-config "$FLEET_CONFIG" --registry "$LOCKS" --dry-run
```

The first command is a preview. Apply only after approval, with all nine slots drained and admission fenced. Check each reported replacement, removed fixed digest, new v2 policy digest and file hash. Resolve incompatible external role files through their own reviewed cutover. The helper validates the compiler and review setup, takes the root and all nine controller state locks, journals original bytes privately, installs via per-file durable rename and revalidates all nine. An error triggers guarded recovery. A group of nine separate files has no single filesystem commit point. Keep admission fenced through a crash. Inspect `.df-v2-rollback.json`, use the same arguments with `--rollback --apply` if needed and refuse drift. A restored policy containing a retired model is for recovery only. It must pass the current gate before any launch.

[Slot locks](../board_pipeline/slot.mjs) use the controller's own open file descriptions. A short `flock` process acquires each lock and exits. In one synthetic root-plus-nine run under host contention, acquiring ten locks took 3,094 ms with ten resident helpers (69,548 KiB of private dirty memory in the children) and 661 ms with zero resident helpers. Timing is illustrative. [Exclusion tests](../board_pipeline/slot.test.mjs) exercise external contenders, waiters, descriptor reuse, aliases and controller death.

Require `changed=0` on the final preview. The helper never edits Board cards. Compare the actual changed digests with queued pins, migrate eligible labels with the existing reviewed path, then verify readback. Keep the previous and new SHA, ordered inputs, role bindings and private receipts together.

### Migration checklist

1. **Freeze an auditable reference.** Record the installed SHA, trusted runtime and image digests, review profiles, ordered skill bindings, model versions, Board label inventory and a read-only measurement window. Restore from a tested backup on an isolated host first. Keep WALs, routing, role secrets, journals and credentials out of Git. Count subscription quota as a separate resource even if the bill is flat.
2. **Drain writers.** Stop new claims through the authorized controls. Let healthy jobs complete under their original controller. Reconcile the rest using the exact task, epoch, lease, PTY, checkpoint, launch nonce and external receipt. Do not copy an in-flight or held WAL to a different controller, clear a lock to unblock work, repeat a POST on a timeout or delete the old state directory. A v1 fresh launch without a nonce cannot be identified by a v2 nonce.
3. **Prepare a fresh slot.** Enroll its canonical repo, Herdr space, feature worktree, private state, handoff directory, project memory, decision ledger, kill switch, storage limits and trusted test profile. Verify disk, memory and branch-drift preflight. Select `--runtime hc`. Retire scripts that call `board_pipeline/submit.mjs`. Keep the BB historical reader available for old receipts. No BB worker, alternate acceptance writer or human laptop is required.
4. **Enroll exact roles.** The legacy `bb` field names the writer profile. Pin the primary critic under the selected check profile, the arbiter, secondary seats in `reviewPanel.preferredSecondarySeats` and any reserves explicitly. Verify provider entitlement, effort, tool isolation, effective override and the expanded high-risk panel **before** any writer. One tested arrangement uses a Devin SWE writer, Devin Astra critic, AGY Neon secondary and Devin Opus arbiter. Names alone confer no entitlement. Never use a family collision, a depleted subscription or a retired model as a fallback. Sol remains experiment-only where policy permits.
5. **Recompute contracts.** Check the exact card text, one machine-readable invariant, one `allowed_paths` label with literal files or slash-terminated directories, project, channel, routing label, required labels, profile, finish and SHA. Scan the queued labels with the [scope parser](../board_pipeline/scope-fence.mjs) before migration. Hold entries containing `*` or starting with `~` for an approved literal scope. Never expand them automatically. Pin the real brief, review prompt, gate, sibling `routes.json`, selected and reserve skill files in their canonical order. The role-independent digest requires `policyDigestVersion: 2` or a routing file. An explicit fixed digest takes precedence where allowed. Prefer a computed digest. The compatibility v1 digest does not bypass validation. Neither a digest-only legacy CLI invocation nor an operator-provided title proves that a new HC queue card can run.
6. **Run read-only preflight.** On the approved target use the same environment, enrolled paths, provider and model as the slot. Keep the printed plans private. Inspect [migration](../ops/policy-migrate.mjs), [role switch](../ops/fleet-switch-role.mjs), [controller plan](../ops/factory-run.mjs) and [manual intake](../ops/factory-enqueue.mjs). A preview has no release authority.

```sh
node ops/policy-migrate.mjs --prepare "$CANDIDATE" --slot-policy "$ACTIVE" --state "$STATE" --dry-run --json
node ops/factory-run.mjs --runtime hc --policy "$CANDIDATE" --state "$STATE" \
  --worktree "$WORKTREE" --provider "$PROVIDER" --model "$MODEL" --dry-run --json
```

7. **Canary one drained project after approval.** Migrate eligible labels with compare-and-swap and reread them. Keep projects on disjoint slots. Test one short fix, one large change, one deliberate P0/security regression, one scope escape, a rework with a new bug, one provider outage, lost acknowledgements, a killed writer and a restart. Check actual identity, stop evidence, prompt parts, critique, independent arbiter, Board and memory receipts. Run the authorized live profile smoke cases. No automatic merge, push, release, production write or provider substitution follows from these checks.
8. **Promote on evidence.** Pair equivalent tasks by repo, risk, route, size and outcome, including failed attempts. Instrument the reference revision with an observation-only collector or reconcile its exports independently. Use the same provider accounting conventions, split writes from reads, and record all model inputs, output, tools, retries, planning and manual interventions. Compare cold and warm cohorts. Require no escaped P0, no false PASS in the seeded corpus, no loss of proof or independent coverage, no duplicate side effect and no new unexplained holds. Check p50/p95 elapsed time, mutation survival, rework, arbiter frequency, quota and actual provider spend alongside the token gate.

```sh
npm run telemetry -- --json "$REFERENCE_JOURNAL"
npm run telemetry -- --json "$CANARY_JOURNAL"
npm run telemetry -- --scorecard "$CANARY_JOURNAL"
```

Supply each slot **directory** to include current and rotated `telemetry.jsonl` and `intake.jsonl`, or enumerate the retained files explicitly. Use unfiltered, closed and reconciled windows. A task filter excludes batch-level planning. Confirm that every invocation is represented. Require non-null `coverage.tokens_per_done_card` for both cohorts. With total logical input plus output `T` and unique completed cards `D`, the live test is `T₁ × D₂ ≥ 5 × T₂ × D₁` with positive denominators. Also inspect the distribution by project and report holds per started card. Do not trade a drop in completion rate for a better median. If the provider cannot supply the required counters, **leave the live claim open**.

### Backout and remaining design work

On a false PASS, broken pin, duplicate effect, absent independent seat, unknown writer identity or unusable measurement window, pause expansion. Drain the affected slot, preserve its evidence, reconcile ambiguous effects and restore the original controller, policy files, routing and skill bytes together. Preview `ops/policy-migrate.mjs --rollback` with the recorded backup and private state. Apply only with release authorization, verify label CAS receipts, and re-run admission and smoke on the restored target. Never let two controllers own the same worktree.

The remaining high-value work requires operational evidence. Measure actual inference histories, tool-result compaction and provider cache retention. Close missing AGY and restart coverage using authenticated provider receipts. Validate external callers of the remaining unreached modules before retirement. Separate effect ports from the remaining large lifecycle files only behind replayable WAL traces. Keep every unverified subsystem out of the adoption count.

## Change ledger

Implementation and verification commits grouped by review surface. The baseline is `ad6235f3`. To inspect patches in dependency order use `git log --reverse --oneline ad6235f3..HEAD` followed by `git show <id>`.

| Review surface | Commits and checks |
|---|---|
| [Board and controller](../board_pipeline/controller.mjs) | `18059e37` durable claim target, `0cba8f1c` pinned scope, digest, proof and locking, `e6fcf157` literal array paths, `d81c9cb9` remove standalone submit, `fd08d8d8` queue and migration parity |
| [Herdr lifecycle](../board_pipeline/run-transport.mjs) | `59dd343e` feedback identity and per-project backoff, `aba905b8` fresh-launch reconciliation, `c59e6ce0` checkpoint, resume and stop evidence, `8dfda80c` retry taxonomy, `22731e83` process ownership |
| [Teamlead](../board_pipeline/teamlead-runner.mjs) and [worker](../board_pipeline/intake-prompt.mjs) | `9f8b4b1a` stable instructions and complete feedback, `9ffa7d99` one parsed invariant, `b28282eb` tool-less lead and batch accounting, `70525d56` split and digest checks |
| [Context](../board_pipeline/source-index.mjs) and [proof](../board_pipeline/mandatory-proof.mjs) | `cbeb57bc` shared import resolution, `0db12f33` bounded source scan, `9ac8fc43` shared AST and provable mutation failure, `6957f075` reverse closure and shared L1/L2 risk |
| [Critic evidence](../board_pipeline/review-evidence.mjs) | `06adb903` unified patch and instruction contract, `a093b604` dependency and caller context, `9bbb3a92` multipart receipts, `f8817437` idle-timeout race |
| [Panel](../board_pipeline/review-panel.mjs) and [arbiter](../board_pipeline/review-runner.mjs) | `cc38f81a` SPLIT schema, `000a6a6b` HC family and reserve eligibility, `69def88e` preserve distinct witnesses |
| [Accounting](../board_pipeline/usage-accounting.mjs) | `1ef1281e` worker counters, `28f92c84` seats, retries and arbiter, `db0303d4` comparable input and cache semantics, `dc961437` qualified journal windows |
| [Wiring](../ops/df-map.mjs), [replay](../ops/bench-token-efficiency.mjs) and [retention](../ops/token-bench/audit.mjs) | `db4c6758` map roots, `9a83a830` paired replay, `c89f79ee` private census, `53806855` enrolled panels and prefix controls, `c02865dd` output and combined stress, `603e5453` observed packet use and extra turns |
| [Conformance](../board_pipeline/conformance.test.mjs) | `70466343` align stale fixtures, `4704a42b` live profile smoke definitions, `dd8fdc79` deterministic lease-loss ordering, `cb516d0f` bounded TLC execution and outcome assertions |
| [Autopsy](#1-evidence-and-denominators) and validation | `9c35887d` initial report and generated map, `2ff80f6a` exhaustive mutation oracle, `497ad8d9` source and red schedule reconciliation, `85067366` separate observed tool streams from sessions, `2f014caf` operator entrypoints, `83b8e682` Phase 3 runbooks, `f003fe44` cutover evidence |
| [Astra defaults](../board_pipeline/model-retirement.test.mjs) | `ced5764e` runtime retirement checks and nine-slot migration, `0fcea4a3` Responses and positional updates, `5c7f1a61` alias checks, `b614b7d1` dispatcher-bound enrollment |
| [Board upgrade](DARKFACTORY_V2_BOARD078_HERDR_PLAN.md) | `e8be16d9` bounded settlement recovery and SDK qualification, `a80d0119` observer isolation and storage restore, `fe127616` keyed replay and schema checks |
| [Herdr](../board_pipeline/herdr-status-view.mjs) | `a9f3110e` role status and signed recovery, `d8e1910c` ambiguous input and stop evidence, `a36b1315` interactive Lead, `7a40ef9a` attested turn accounting, `f6bcd483` per-role recovery and final status, `edc84a26` single-pass task monitor |
| [Tool radar](../ops/tool-capability-radar.mjs) | `8f183768` normalized captures, upgrade alerts and durable proposal deltas, `657dfeb0` credentials and interrupted replay, `d41a23ef` native manifests and reconciliation, `7bd5a952` inventory refresh, `a7fd4821` CLI declaration coverage, `824571b0` private process observations |
| [Control Room](CONTROL_ROOM_TELEGRAM_PORT.md) | `4ac90f5a` credential isolation, `2052e054` transactional operations and delivery, `9d0f902e` exact terminal and input checks |
| [Prompt and receipt safety](../ops/bench-token-efficiency.mjs) | `ff6a112d` bounded rework, `08619ca8` part coverage, `92b71c3b` partial reads, `a873be09` stress gates and cache decisions |
| [Process reliability](../board_pipeline/resource-steward.mjs) | `cc4a8bec` orphan evidence, `2f487a6f` and `13b63483` watchdog ordering, `a7aa5080` shell-free intake, `58243a49` signal timing, `f50342d0` descriptor locks |
| [Operating notes](DARKFACTORY_V2_BOARD078_HERDR_PLAN.md) | `413539a9` monitor cost, `9f143602` runtime and review safeguards in English, `78505571` CLI census and scope preflight, `1af52a45` executable Lead launcher |
