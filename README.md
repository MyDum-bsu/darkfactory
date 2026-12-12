# Darkfactory

**Darkfactory** — автономная фабрика разработки на **Board + Herdr (`--runtime hc`)**, без зависимости от BB. Board хранит очередь задач, зависимости и квитанции; `hc` (Herdr Core) исполняет изолированных воркеров (`devin`, `pi`, `agy`, `zcode`) в отдельных git-worktree; точный Git SHA и детерминированные гейты — L1-проверки в hardened Docker, Tamper Gate, Scope Fence и слепое кросс-семейное L2-ревью с условным арбитром независимого семейства — подтверждают результат до приёмки. Подтверждённый статус и граница проверенного — в [docs/STATUS.md](docs/STATUS.md).

## Производственные показатели (11 декабря 2026, `v1.2.0`)

- **394 задачи завершено** через пайплайн Vercel Board по `8` управляемым репозиториям: `257` darkfactory, `26` optimization/grader, `25` personal-intel, `22` autoresearcher, `22` music-restoration, `19` lh-interview-coach, `18` armwrestling, `5` hilbert-agent.
- **181 файл автоматических тестов** (`node:test`) в детерминированном регрессионном наборе.
- **6 формальных спецификаций TLA+** — `ControllerProtocol.tla`, `CanonDelivery.tla`, `OwnerPreview.tla`, `OwnerTwin.tla`, `RecoveryAudit.tla`, `V14Activation.tla` — с mutant-catching проверками модели, подтверждающими инварианты `SingleLiveWriter`, `NoDuplicateSpawn`, `NoStaleCommit`, `NoWatermarkRegression`, `NoBlindRoundClose` (прогон отдельно через `npm run test:tla`, не на каждом SHA).
- Локальная Vercel Board обслуживает оператора с медианной задержкой `~0.4 с`.

## Архитектура и конвейер приёмки

![Darkfactory — путь карточки и приёмка точного Git SHA](docs/architecture-pipeline.png)

![Darkfactory — протокол контроллера: WAL и формальная модель TLA+](docs/architecture-protocol-tla.png)

<details>
<summary>Текстовая схема пайплайна (Mermaid)</summary>

```mermaid
flowchart TD
    Spec["Spec + Digest Pin (--spec-digest, --policy-digest, allowed_paths)"] --> Board["Board Queue (зависимости, lease + epoch)"]
    Board --> Worker["Изолированный git-worktree (Herdr Core --runtime hc, cooldown + resume через WAL)"]
    Worker -->|"Точный чистый Git SHA"| Gates["Хост-гейты + L1 Hardened Docker (Scope Fence, Tamper Gate, rootless L1)"]
    Gates -->|"has_ui"| L3["L3 visual-квитанция (has_ui)"]
    Gates -->|"без UI"| Policy{"resolveFieldPolicy (политика из base_sha)"}
    L3 --> Policy
    Policy -->|"greenfield fast-track (потолок CHECKED)"| Seal["1) seal (сверка контракта и SHA)"]
    Policy -->|"brownfield + docs/typo/deps (≤10 файлов, ≤400 строк, только раунд 1)"| Seal
    Policy -->|"brownfield"| L2["Слепое кросс-семейное L2-ревью (динамическая панель по риску) + условный арбитр независимого семейства"]
    L2 -->|"PASS"| Seal
    Seal --> MQ["2) Merge Queue (если finish=verified и есть очередь интеграции: CAS + rebase + повторный L1)"]
    MQ --> Done["3) board.complete (квитанция verified; выпуск deployed — отдельно по допуску владельца)"]
    Gates -->|"scope / L1 / tamper fail"| Rework["Rework: feedback в ту же сессию (WAL)"]
    L3 -->|"L3 fail"| Rework
    L2 -->|"P0/P1 замечания"| Rework
    MQ -->|"smoke / конфликт"| Rework
    Rework -->|"в пределах лимита"| Worker
    Rework -->|"L2 ≥ 4 раундов / 3× L1-сигнатура / harm=10"| Hold["hold → владельцу"]
```

</details>

Три облачных узла (деплой, вне кода):

| Узел | Роль |
|---|---|
| `cloud-brain` | Board (очередь, метки, квитанции) и Control Room — read-only агрегатор событий, телеметрии и FinOps |
| `cloud-hub` | CTO/Lead-контур и телеметрия: intake, спеки, вопросы владельцу, проектная память |
| `cloud-worker` | Spot VM с параллельными изолированными слотами `--runtime hc` и Docker-песочницами проверок |

Конвейер одной задачи: готовая карточка Board с закреплёнными digest'ами и `allowed_paths` → изолированный слот и feature-worktree → воркер сдаёт точный чистый SHA → хост-гейты (Scope Fence, Tamper Gate) и L1 на чистом снимке в hardened Docker → при `has_ui` визуальная L3-квитанция → развилка приёмки по `resolveFieldPolicy` и политике из `base_sha` (`greenfield` fast-track с потолком `CHECKED`, `brownfield` auto-approve `docs/typo/deps` при ≤10 файлах / ≤400 строках в 1-м раунде, либо полный `brownfield` через независимое слепое кросс-семейное L2-ревью того же SHA с условным арбитром независимого семейства) → `seal` → Merge Queue (если `finish=verified` и есть очередь интеграции) → `board.complete`. При замечаниях срабатывает ограниченная петля доработки в ту же сессию через WAL (при исчерпании лимитов — 4 раунда L2, 3× одинаковая L1-сигнатура или `harm=10` — карточка уходит в `hold` владельцу); для `finish=deployed` и защищённых веток — отдельно допущенный выпуск.

## Ключевые инженерные гарантии (`v1.2.0`)

Каждый срез помечен явно: `[LIVE]` — работает в эксплуатации флота; `[CODE ONLY / IN ROLLOUT]` — реализовано и покрыто тестами в репозитории, но стадийно выкатывается через integration и не включено по умолчанию на всех флотах.

| Контур | Статус | Что проверяется и гарантируется |
|---|---|---|
| **Hardened Docker L1** | `[LIVE]` | Проверки в изолированном `rootless` Docker-контейнере: `--network=none`, `--read-only` кандидат, `--cap-drop=ALL`, непривилегированный `USER 65534:65534`, `--security-opt=no-new-privileges`, OCI-аттестация `df.l1.profile`; fail-closed профили `node`, `python-node`, `tla-node` |
| **CRAP complexity + mutation-гейты** | `[LIVE]` | CRAP-гейт оценивает сложность в границах diff кандидата; mutation-гейт прогоняет мутантов с ограниченной конкуренцией (`DF_MUTATION_CONCURRENCY=2`) — ослабленная проверка не проходит приёмку |
| **Scope Fence & Tamper Gate** | `[LIVE]` | Сверка diff по `allowed_paths` (`strict` в `brownfield` с `scope_fence_violation`, `warn` в `greenfield`) и статический разбор против удаления тестов, `skip`/`only`, ослабления проверок, подмены runner'а и секретов (в `greenfield` Tamper работает в режиме `secrets_only`: полные проверки целостности тестов действуют в `brownfield`); дополнительно `cmd-guard` и `origin-guard` |
| **Слепое кросс-семейное L2-ревью (динамические панели) + Arbiter** | `[LIVE]` | Проверка точного Git SHA изолированно от среды воркера; динамическая политика по уровню риска: изменение с низким риском проверяет один независимый критик, а расширенный путь — кросс-модельная панель критиков из четырёх независимых модельных семейств; арбитр независимого семейства привлекается условно, по триггеру. Нулевое само-ревью внутри семейства — семейства исполнителя и арбитра исключаются из состава критиков; L2 пропускается для `greenfield` (потолок `CHECKED`) и при auto-approve `docs/typo/deps` |
| **`DF-RESUME-CANDIDATE`** | `[LIVE]` | Кандидат, остановленный инфраструктурным холдом (квота провайдера, сбой инфраструктуры ревью), сохраняет проверенный `candidate_sha` и возобновляется отдельным тредом без сброса воркера на epoch 1; неподходящие причины холда fail-closed не возобновляются |
| **`df-auto-promote.mjs`** | `[LIVE]` | Idle-safe fast-forward продвижение `integration → main` со сканированием секретов в diff, smoke-проверкой с откатом и fail-closed allowlist'ом GitHub-push (по умолчанию `pushAllowed=false`; push в защищённую ветку — только по допуску владельца) |
| **Portable `herdr-core` runtime** | `[LIVE]` | Параллельные слоты Herdr Core (`devin`, `pi`, `agy`, `zcode`), число слотов вычисляет `calculateSlotCapacity` по RAM/CPU/load5; `Scope-Lock Scheduler`, привязка `df-<task>-<hash>`, один писатель на worktree, возобновление прерванной попытки по session id через WAL |
| **Ограниченный Rework Loop & Merge Queue** | `[LIVE]` | Замечания гейтов передаются как feedback в ту же сессию через WAL; потолок 4 L2-раунда и 3× одинаковая L1-сигнатура → `hold` (как и `harm=10`); Merge Queue сверяет ожидаемую вершину ветки и требует повторный L1 после rebase |
| **Формальные инварианты протокола (`TLA+/TLC`)** | `[LIVE]` | 6 спецификаций в [`specs/tla/`](specs/tla/), mutant-catching проверки инвариантов `SingleLiveWriter`, `NoDuplicateSpawn`, `NoStaleCommit`, `NoWatermarkRegression`, `NoBlindRoundClose` и валидация трасс `events.ndjson` (`npm run test:tla`) — проверка инвариантов модели, а не аттестация живого выпуска |
| **Opt-in L3 visual + perf-гейт** | `[CODE ONLY / IN ROLLOUT]` | Детерминированный гейт визуальной проверки с порогом регрессии производительности; реализован и покрыт тестами, выкатывается стадийно через integration, по умолчанию не включён на всех флотах |
| **Dynamic model-registry runtime fallback** | `[CODE ONLY / IN ROLLOUT]` | Динамический реестр моделей с runtime-fallback маршрутизацией; стадийно в integration, не является включённым по умолчанию живым поведением флота |
| **Event-driven Project Teamlead v2** | `[CODE ONLY / IN ROLLOUT]` | Событийный триаж и маршрутизация карточек проектным тимлидом; реализовано и покрыто тестами, выкатывается стадийно, по умолчанию не включено на всех флотах |

## Быстрый старт и проверка

```bash
npm ci --ignore-scripts
npm test            # детерминированный регрессионный набор Darkfactory v1.2.0;
                    # запускать на worker/dev-хосте с достаточной RAM,
                    # не на малом control-plane
npm run test:tla    # инварианты протокола контроллера (нужен TLC и TLA_TOOLS_JAR)
npm run doctor      # read-only диагностика хоста: рантаймы, обвязка, доступность
```

Постановка задачи на Board и запуск фабрики:

```bash
node ops/factory-enqueue.mjs \
  --board-url URL --channel CH --title T \
  --repo-id R --profile P --finish verified \
  --spec-digest HEX64 --policy-digest HEX64 \
  --label allowed_paths=path/one,path/two

node ops/factory-run.mjs \
  --provider P --model M --policy FILE --state DIR \
  --runtime hc --daemon
```

`factory-enqueue` фиксирует входы: `--spec-digest` связывает карточку с проверенной спекой, а метка `allowed_paths` задаёт Scope Fence (в `brownfield` — строгий список путей, которые воркер вправе менять; в `greenfield` — режим `warn`). `factory-run` — единственный допустимый вход исполнения; `--runtime hc` поднимает portable-воркеров Herdr Core в изолированных слотах.

Нужны Node 22.18+ и rootless Docker с образами L1-профилей. Тестовый стенд создаёт временные данные: он не меняет установленную Board, не подключает рабочий маршрут и не запускает сетевые модельные прогоны. `doctor` — отдельная read-only сверка установленной среды, не команда установки.

## Карта репозитория

| Путь | Что это |
|---|---|
| [`board_pipeline/`](board_pipeline/) | Принятый контроллер (`run-isolated.mjs`, `daemon.mjs`), worker runtime `hc`, сдача по SHA, гейты приёмки (L1, CRAP, mutation, Tamper Gate, Scope Fence), кросс-семейное L2-ревью, `Merge Queue`, `Scope-Lock Scheduler`, телеметрия |
| [`ops/control-room/`](ops/control-room/) | Control Room: read-only агрегатор (HTTP/SSE + веб-пульт), терминальный пульт `df-herd`, `Herdr Action Gate`, FinOps, net-health, origin-guard |
| [`ops/local/`](ops/local/) | Исходники операторской обвязки, systemd-шаблоны, cmd-guard-хук, инструкции по явному подключению |
| [`ops/l1-profiles/`](ops/l1-profiles/) | Доверенные Docker-образы L1-профилей проверок (`python-node`, `tla-node`; `node` — профиль по умолчанию) |
| [`docs/`](docs/) | [Стандарт intake лида](docs/lead-intake.md), [план реализации](docs/implementation-plan.md), [статус и границы](docs/STATUS.md) |
| [`.agents/skills/`](.agents/skills/) | Проектные skills: feature-blueprint, owner-decisions, model-prompting-guides |
| [`specs/tla/`](specs/tla/) | 6 TLA+-спецификаций протокола и контуров владельца, mutant-catching проверки инвариантов и валидатор трасс |

Сборка репозитория не меняет живой режим: слоты, daemon, модельные проверки и право выпуска включаются отдельно по допуску владельца. Рабочие данные Board, токены, сессии исполнителей, профили браузера и build-артефакты остаются вне Git; в репозитории есть только [пример маршрутов](ops/local/routes.example.json).
