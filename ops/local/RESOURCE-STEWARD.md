# Resource Steward — документация оператора (VS-3)

Автономный сторож диска и RAM: детерминированный Node-скрипт `board_pipeline/resource-steward.mjs`
без вызовов LLM на штатном ходе. LLM-агент Steward просыпается **только** через хук эскалации,
когда после уборки Тира 1 свободное место всё ещё ниже критического порога.

> **НЕ УСТАНАВЛИВАТЬ в живую систему во время испытаний фабрики.** Шаблоны юнитов ниже —
> для ручной установки владельцем после согласования. Проверка — только `--dry-run` и тесты.

## Что делает один тик

1. **Измерение.** Свободное место на выбранных файловых системах (`statfs`), по умолчанию только `/`, и `MemAvailable`
   из `/proc/meminfo`. Ошибка измерения одного монта — ошибка в журнале, а не ноль байт.
2. **Уборка Тира 1** — только если где-то **< 8 GiB**. Строго фиксированный allowlist:
   - Docker build cache: `docker builder prune -f`;
   - висячие образы: `docker image prune -f` (только dangling, ни `-a`, ни volumes);
   - просроченные `/tmp/df-*` и каталоги `/tmp/pytest-of-*` старше N дней (`--tmp-days`, дефолт 7);
   - содержимое кэшей pip (`$XDG_CACHE_HOME/pip`), uv (`$XDG_CACHE_HOME/uv`),
     npm (`~/.npm/_cacache`) — пофайлово старше N дней (`--cache-days`, дефолт 7).
3. **Повторное измерение.** Если после Тира 1 **< 2 GiB** → событие `alarm` в журнале и
   **ровно одна** эскалация за тик (по худшему монту) с одним вопросом владельцу.
4. **RAM.** Если `MemAvailable < 1.5 GiB` (по умолчанию; порог задаёт `--ram-min-gib`) → стоп **только однозначно idle** `hc`-сессий/тредов
   (в режиме `auto` сначала опрашивается `hc`; legacy `bb` — только запасной путь):
   `status === 'idle'`, без закрепления (`pinnedAt`), без очереди, без интеракции и фоновой
   активности. Активные, закреплённые, свой runtime id/тред и всё двусмысленное —
   не останавливаются, причина пишется в журнал.

## Чего сторож не делает никогда

- Не трогает worktree, `.bb`, проекты и любые пользовательские файлы — путь вне allowlist
  не классифицируется как удаляемый (классификатор отказывает по причине и пишет отказ в журнал).
- Не удаляет символические ссылки и специальные файлы (fifo/socket/device).
- Не запускает LLM сам: единственная точка пробуждения — хук эскалации, и только по тревоге.

## Журнал

JSONL, по одной записи на событие; каталог `0700`, файл `0600`, fsync после каждой записи.
По умолчанию — вне репозитория: `~/.local/state/resource-steward/journal.jsonl`.
События: `tick_start`, `measurement`, `tier1_start/tier1_done`, `tmp_delete/tmp_refuse`,
`cache_prune/cache_refuse`, `docker/docker_error`, `alarm`, `escalation/escalation_skipped`,
`ram_measurement`, `ram_low`, `ram_plan`, `ram_stop/ram_stop_error`, `tick_end`.

## Проверка без установки

```sh
node board_pipeline/resource-steward.mjs --dry-run
```

`--dry-run` не производит ни одного эффекта: ни удаления, ни docker prune, ни остановки
тредов, ни вызова хука, ни записи в журнал — только план в stdout. Код выхода `0` — штатно,
`2` — тревога (планируемая), `1` — ошибка.

## Установка (вручную, по отдельному решению владельца)

```sh
mkdir -p ~/.local/state/resource-steward ~/.config/darkfactory ~/.config/systemd/user
# Для user-unit: указать абсолютные DF_NODE и DF_REPO в локальном файле:
edit ~/.config/darkfactory/resource-steward.env
cp ops/local/resource-steward.service ops/local/resource-steward.timer \
   ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now resource-steward.timer
```

Проверка работы: `systemctl --user list-timers resource-steward.timer`,
`journalctl --user -u resource-steward.service`, разовый прогон:
`systemctl --user start resource-steward.service`.

**Пути установки:** `DF_NODE` — абсолютный путь к Node ≥ 22.18, `DF_REPO` — абсолютный путь к чекауту. Значения хранятся только в операторском `EnvironmentFile`. Проверьте `command -v node`, `node --version` и доступность `hc` из `PATH` юнита (`bb` — только для явного legacy-режима `--runtime bb`). Чтобы следить за дополнительным томом, добавьте в операторскую копию `ExecStart` `--mount / --mount /path/to/volume`.

Удаление: `systemctl --user disable --now resource-steward.timer` и удалить юниты из
`~/.config/systemd/user/`.

## Флаги CLI

| Флаг | Значение |
|---|---|
| `--dry-run` | план без эффектов (см. выше) |
| `--journal <path>` | путь JSONL-журнала (по умолчанию `~/.local/state/resource-steward/journal.jsonl`) |
| `--mount <path>` | файловая система для измерения (повторяемый). Явный список заменяет дефолт `/`: если нужен и корень, укажите `--mount /` отдельно |
| `--tmp-days <n>` | возраст просрочки `/tmp/df-*` (дефолт 7) |
| `--cache-days <n>` | возраст просрочки кэшей pip/npm/uv (дефолт 7) |
| `--ram-min-gib <n>` | нижний порог MemAvailable в GiB: конечное число строго больше нуля (по умолчанию 1.5); для таймера укажите флаг в операторской копии `ExecStart` |
| `--escalate-cmd <exec>` | хук эскалации: payload JSON на stdin, без shell, таймаут 120 с |
| `--no-docker` | не вызывать docker prune (например, на машине без docker) |
| `--runtime auto\|bb\|hc` | runtime для RAM-shedding (дефолт `auto`: сначала `hc`, затем legacy `bb` fallback) |
| `--bb <path>` | путь к bb CLI для legacy fallback/режима (дефолт `bb` из PATH) |
| `--hc <path>` | путь к hc CLI (дефолт `hc` из PATH) |

## Неподтверждённые тестовые процессы

Когда процесс `node --test` или `*.test.mjs` переподчинён init либо пользовательскому systemd и
живёт от 60 секунд или занимает от 512 МиБ RSS, сторож записывает `orphan_test_unconfirmed`.
CLI не посылает сигнал по данным `ps`. Проверьте владельца, cgroup, время старта и активную
попытку в режиме чтения. Управление подтверждённым процессом остаётся у его супервизора.

За тик уходит один вызов хука с `reason=orphan_test_unconfirmed`, `orphanCount`, `journalPath`
и `question`, без PID и аргументов процесса. При одновременной нехватке диска `orphanCount`
добавляется в `disk_alarm`. Код выхода при тревоге равен `2`. В dry-run хук не вызывается.

## Хук эскалации LLM

`--escalate-cmd` — путь к исполняемому файлу; сторож передаёт ему JSON на stdin:

```json
{
  "reason": "disk_alarm",
  "mount": "/",
  "thresholdGiB": 2,
  "availableGiB": 1.4,
  "afterTier1": true,
  "journalPath": "/operator/private-state/resource-steward/journal.jsonl",
  "question": "Свободное место на «/» после уборки Тира 1 ниже 2 GiB. Запустить read-only расследование LLM-агента Steward для выявления нетипичного потребителя?"
}
```

Хук сам решает, как разбудить агента (сообщение на Board, письмо владельцу и т.п.) —
сторож не содержит токенов и не знает о каналах. Без `--escalate-cmd` тревога честно
пишется в журнал с событием `escalation_skipped` (reason `no_hook_configured`).
Расследование агента — строго read-only: потребитель ищется, но ничего не удаляется
вне согласованного allowlist без нового решения владельца.

## Границы

- Один сторож-процесс на тик; юнит — `oneshot`, таймер не запускает второй экземпляр параллельно.
- Реальные данные и журнал — вне репозитория; в Git попадают только шаблон юнитов и эта инструкция.
- Никаких systemd-установок из тестов: тесты работают в собственных песочницах (`mkdtemp`).
