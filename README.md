# Darkfactory

**Darkfactory** — автономная фабрика разработки на **Board + Herdr (`--runtime hc`)**, без зависимости от BB. Board хранит очередь задач, зависимости и квитанции; `hc` (Herdr Core) исполняет изолированных воркеров (`devin`, `pi`, `agy`, `zcode`) в отдельных git-worktree; точный Git SHA и детерминированные гейты — L1-проверки в hardened Docker, Tamper Gate, Scope Fence и слепое кросс-семейное L2-ревью с условным арбитром 3-го семейства (≤1, по триггеру) — подтверждают результат до приёмки (модель протокола контроллера проверяется TLC отдельно через `npm run test:tla`, не на каждом SHA). Подтверждённый статус и граница проверенного — в [docs/STATUS.md](docs/STATUS.md).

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
    Policy -->|"brownfield"| L2["Слепое кросс-семейное L2-ревью (триада) + условный арбитр 3-го семейства (≤1, по триггеру)"]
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

Конвейер одной задачи: готовая карточка Board с закреплёнными digest'ами и `allowed_paths` → изолированный слот и feature-worktree → воркер сдаёт точный чистый SHA → хост-гейты (Scope Fence, Tamper Gate) и L1 на чистом снимке в hardened Docker → при `has_ui` визуальная L3-квитанция → развилка приёмки по `resolveFieldPolicy` и политике из `base_sha` (`greenfield` fast-track с потолком `CHECKED`, `brownfield` auto-approve `docs/typo/deps` при ≤10 файлах / ≤400 строках в 1-м раунде, либо полный `brownfield` через независимое слепое кросс-семейное L2-ревью того же SHA с условным арбитром 3-го семейства, ≤1 по триггеру) → `seal` → Merge Queue (если `finish=verified` и есть очередь интеграции) → `board.complete`. При замечаниях срабатывает ограниченная петля доработки в ту же сессию через WAL (при исчерпании лимитов — 4 раунда L2, 3× одинаковая L1-сигнатура или `harm=10` — карточка уходит в `hold` владельцу); для `finish=deployed` и защищённых веток — отдельно допущенный выпуск.

## Ключевые инженерные гарантии (`v1.2.0`)

| Контур | Что проверяется и гарантируется в `main` |
|---|---|
| **Формальные инварианты протокола (`TLA+/TLC`)** | Модель контроллера [`specs/tla/ControllerProtocol.tla`](specs/tla/ControllerProtocol.tla), 12 красных мутантов (5 WAL-cfg + 7 `ProductionFault`; `BoundedTransientRecovery` без отдельного мутанта, ограниченная проверка `MaxEpoch=2` в `.cfg`) и валидация трасс `events.ndjson` (`npm run test:tla`) — проверка инвариантов модели, а не аттестация живого выпуска |
| **Hardened Docker L1** | Выполнение проверок в изолированном `rootless` Docker-контейнере (`network: none`, read-only кандидат, непривилегированный `USER 65534:65534`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, OCI-аттестация `df.l1.profile`) с fail-closed профилями `node`, `python-node` и `tla-node` |
| **Scope Fence & Tamper Gate** | Сверка diff по `allowed_paths` (`strict` в `brownfield` с `scope_fence_violation`, `warn` в `greenfield`) и статический разбор против удаления тестов, `skip`/`only`, ослабления проверок, подмены runner'а и секретов (в `greenfield` Tamper работает в режиме `secrets_only`); дополнительно `cmd-guard` и `origin-guard` |
| **Слепое кросс-семейное L2-ревью + Arbiter** | Проверка точного Git SHA изолированно от среды воркера; динамические Review Panels по уровню риска; автоматическое исключение семейств исполнителя и арбитра при выборе критиков; L2 пропускается для `greenfield` (потолок `CHECKED`) и при auto-approve `docs/typo/deps` (≤10 файлов, ≤400 строк, только раунд 1); арбитр 3-го семейства — условно (≤1, по триггеру) |
| **Ограниченный Rework Loop & Merge Queue** | Замечания гейтов передаются как feedback в ту же сессию через WAL; потолок 4 L2-раунда и 3× одинаковая L1-сигнатура → `hold` (как и `harm=10`); Merge Queue выполняется до `board.complete` (при `finish=verified` и наличии очереди интеграции), проверяет ожидаемую вершину ветки и требует повторный L1 после rebase |
| **Изолированный Worker (`--runtime hc`, cooldown + resume)** | Параллельные слоты Herdr Core (`devin`, `pi`, `agy`, `zcode`), число слотов вычисляет `calculateSlotCapacity` (RAM/CPU/load5); `Scope-Lock Scheduler`, привязка `df-<task>-<hash>`, один писатель на worktree и возобновление прерванной попытки по session id через WAL (неподтверждённый spawn/resume → `uncertain`, без повторной отправки) |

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
| [`board_pipeline/`](board_pipeline/) | Принятый контроллер (`run-isolated.mjs`, `daemon.mjs`), worker runtime `hc`, сдача по SHA, гейты приёмки (L1, Tamper Gate, Scope Fence), кросс-семейное L2-ревью, `Merge Queue`, `Scope-Lock Scheduler`, телеметрия |
| [`ops/control-room/`](ops/control-room/) | Control Room: read-only агрегатор (HTTP/SSE + веб-пульт), терминальный пульт `df-herd`, `Herdr Action Gate`, FinOps, net-health, origin-guard |
| [`ops/local/`](ops/local/) | Исходники операторской обвязки, systemd-шаблоны, cmd-guard-хук, инструкции по явному подключению |
| [`ops/l1-profiles/`](ops/l1-profiles/) | Доверенные Docker-образы L1-профилей проверок (`python-node`, `tla-node`; `node` — профиль по умолчанию) |
| [`docs/`](docs/) | [Стандарт intake лида](docs/lead-intake.md), [план реализации](docs/implementation-plan.md), [статус и границы](docs/STATUS.md) |
| [`.agents/skills/`](.agents/skills/) | Проектные skills: feature-blueprint, owner-decisions, model-prompting-guides |
| [`specs/tla/`](specs/tla/) | TLA+-модель протокола контроллера, инварианты, 12 мутантов (5 WAL-cfg + 7 `ProductionFault`) и валидатор трасс |

Сборка репозитория не меняет живой режим: слоты, daemon, модельные проверки и право выпуска включаются отдельно по допуску владельца. Рабочие данные Board, токены, сессии исполнителей, профили браузера и build-артефакты остаются вне Git; в репозитории есть только [пример маршрутов](ops/local/routes.example.json).
