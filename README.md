# Darkfactory

**Darkfactory** — автономная фабрика разработки на **Board + Herdr (`--runtime hc`)**, без зависимости от BB. Board хранит очередь задач, зависимости и квитанции; `hc` (Herdr Core) исполняет изолированных воркеров (`devin`, `pi`, `agy`, `zcode`) в отдельных git-worktree; точный Git SHA и детерминированные гейты — L1-проверки в hardened Docker, формальные инварианты протокола `TLA+/TLC`, Tamper Gate, Scope Fence и слепое кросс-семейное L2-ревью с арбитром — подтверждают результат до приёмки. Подтверждённый статус и граница проверенного — в [docs/STATUS.md](docs/STATUS.md).

## Архитектура и конвейер приёмки

![Darkfactory — Автономный конвейер верифицированной разработки](docs/architecture-sketchnote.jpg)

<details>
<summary>Текстовая схема пайплайна (Mermaid)</summary>

```mermaid
flowchart LR
    Spec["Spec + Digest Pin (--spec-digest, allowed_paths)"] --> Board["Board Queue (Dependencies, Leases)"]
    Board --> Worker["Isolated Worktree (Herdr Core --runtime hc, Crash-Resumable)"]
    Worker --> L1["L1 Hardened Docker + TLA+/TLC + Tamper Gate + Scope Fence"]
    L1 --> L2["Blind Cross-Family L2 Review + Arbiter"]
    L2 -->|"Verified"| SHA["Verified Git SHA Receipt"]
    L1 -->|"Gate Fail"| Rework["Rework Loop (Distilled Findings)"]
    L2 -->|"Findings"| Rework
    Rework --> Worker
```

</details>

Три облачных узла:

| Узел | Роль |
|---|---|
| `cloud-brain` | Board (очередь, метки, квитанции) и Control Room — read-only агрегатор событий, телеметрии и FinOps |
| `cloud-hub` | CTO/Lead-контур и телеметрия: intake, спеки, вопросы владельцу, проектная память |
| `cloud-worker` | Spot VM с параллельными изолированными слотами `--runtime hc` и Docker-песочницами проверок |

Конвейер одной задачи: готовая карточка Board с закреплёнными digest'ами и `allowed_paths` → изолированный слот и feature-worktree → воркер сдаёт точный чистый SHA → L1-гейты на чистом снимке в hardened Docker → независимое слепое кросс-семейное L2-ревью того же SHA с арбитром → при замечаниях итеративный rework loop до квитанции `verified`; для `finish=deployed` и защищённых веток — отдельно допущенный выпуск.

## Ключевые инженерные гарантии (`v1.2.0`)

| Контур | Что проверяется и гарантируется в `main` |
|---|---|
| **Формальные инварианты протокола (`TLA+/TLC`)** | Модель контроллера [`specs/tla/ControllerProtocol.tla`](specs/tla/ControllerProtocol.tla), 5 парных мутантов (`Mutant1_SingleLiveWriter` .. `Mutant5_NoBlindRoundClose`) и валидация трасс `events.ndjson` (`npm run test:tla`) |
| **Hardened Docker L1** | Выполнение проверок в изолированном контейнере (`network: none`, read-only кандидат, непривилегированный `USER 65534:65534`, OCI-аттестация `df.l1.profile`) с fail-closed профилями `node` и `python-node` |
| **Scope Fence & Tamper Gate** | Жёсткая сверка diff по `allowed_paths` (`scope_fence_violation`) и статический разбор против удаления тестов, `skip`/`only`, ослабления проверок, подмены runner'а и секретов; дополнительно `cmd-guard` и `origin-guard` |
| **Слепое кросс-семейное L2-ревью + Arbiter** | Проверка точного Git SHA изолированно от среды воркера; динамические Review Panels по уровню риска; автоматическое исключение семейств исполнителя и арбитра при выборе критиков |
| **Итеративный Rework Loop & Merge Queue** | Замечания L1/L2 дистиллируются (`rework-distiller`) и возвращаются в слот до чистой квитанции `verified`; Merge Queue проверяет ожидаемую вершину интеграционной ветки и требует повторный L1 после rebase |
| **Crash-Resumable Worker (`--runtime hc`)** | До 4 параллельных слотов Herdr Core (`devin`, `pi`, `agy`, `zcode`) с `Scope-Lock Scheduler`, привязкой `df-<task>-<hash>`, одним писателем на worktree и возобновлением прерванной попытки по session id без дубликатов |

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

`factory-enqueue` фиксирует входы: `--spec-digest` связывает карточку с проверенной спекой, а метка `allowed_paths` задаёт Scope Fence — жёсткий список путей, которые воркер вправе менять. `factory-run` — единственный допустимый вход исполнения; `--runtime hc` поднимает portable-воркеров Herdr Core в изолированных слотах.

Нужны Node 22.18+ и rootless Docker с образами L1-профилей. Тестовый стенд создаёт временные данные: он не меняет установленную Board, не подключает рабочий маршрут и не запускает сетевые модельные прогоны. `doctor` — отдельная read-only сверка установленной среды, не команда установки.

## Карта репозитория

| Путь | Что это |
|---|---|
| [`board_pipeline/`](board_pipeline/) | Принятый контроллер (`run-isolated.mjs`, `daemon.mjs`), worker runtime `hc`, сдача по SHA, гейты приёмки (L1, Tamper Gate, Scope Fence), кросс-семейное L2-ревью, `Merge Queue`, `Scope-Lock Scheduler`, телеметрия |
| [`ops/control-room/`](ops/control-room/) | Control Room: read-only агрегатор (HTTP/SSE + веб-пульт), терминальный пульт `df-herd`, `Herdr Action Gate`, FinOps, net-health, origin-guard |
| [`ops/local/`](ops/local/) | Исходники операторской обвязки, systemd-шаблоны, cmd-guard-хук, инструкции по явному подключению |
| [`ops/l1-profiles/`](ops/l1-profiles/) | Доверенные Docker-образы L1-профилей проверок (`node`, `python-node`) |
| [`docs/`](docs/) | [Стандарт intake лида](docs/lead-intake.md), [план реализации](docs/implementation-plan.md), [статус и границы](docs/STATUS.md) |
| [`.agents/skills/`](.agents/skills/) | Проектные skills: feature-blueprint, owner-decisions, model-prompting-guides |
| [`specs/tla/`](specs/tla/) | TLA+-модель протокола контроллера, инварианты, пять парных мутантов и валидатор трасс |

Сборка репозитория не меняет живой режим: слоты, daemon, модельные проверки и право выпуска включаются отдельно по допуску владельца. Рабочие данные Board, токены, сессии исполнителей, профили браузера и build-артефакты остаются вне Git; в репозитории есть только [пример маршрутов](ops/local/routes.example.json).
