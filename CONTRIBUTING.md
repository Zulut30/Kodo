# Как вносить изменения в Kodo

Сначала прочитай [AGENTS.md](AGENTS.md): там правила подписок, доставки и рабочих чатов. Архитектура и решения — в [оглавлении документации](docs/README.md) и [ADR](docs/decisions/).

## Настройка

Нужны Node.js 24 и Git.

```powershell
git clone https://github.com/Zulut30/Kodo.git
cd Kodo
npm ci
node cli/index.mjs validate
```

Каждая задача делается в отдельном worktree на своей ветке от свежего `main`. Один PR — одна задача.

## Ярусы тестов

| Команда | Что запускает | Когда |
| --- | --- | --- |
| `npm run test:fast` | Быстрые модульные файлы (`fastTests` в `scripts/run-tests.mjs`), меньше минуты | Во время правки. Полную проверку не заменяет |
| `npm run check` | `validate` → `format:check` → `lint` → `typecheck` → полная suite `npm test` | Перед каждым PR; нога L2 в CI |
| `npm run test:heavy` | 19 тяжёлых интеграционных файлов с настоящими Git, Cargo и Engine (`heavySuites`) | Перед PR, если правка затрагивает Engine, доставку, Rust или Project Director |
| `npm run test:waves` | 8 файлов фабрики волн; шарды `test:waves:director` (2), `test:waves:e2e` (2), `test:waves:parallel` (4) | Перед PR, если правка затрагивает волны, интеграцию или внешних воркеров |
| `npm run test:final` | Финальные сценарии приёмки | Перед PR, меняющим поведение CLI или конвейера |

Полное локальное покрытие — все четыре команды: `check`, `test:heavy`, `test:waves` и `test:final`. Файлы из `test:heavy` и `test:waves` не входят в обычное обнаружение `npm test`; `tests/test-schedule.test.mjs` проверяет, что каждый тестовый файл запускается ровно в одной команде. Новый медленный файл добавляй в нужный список, а не в `npm test`.

Реальные проверки провайдеров (`kodo doctor --live`) отделены от обычных тестов и расходуют квоты подписок. Обычные тесты к платным сервисам не обращаются.

## Храповики

В Kodo включён Architecture Guardian. После коммита запусти в чистой рабочей копии `kodo architecture check --base <SHA-базы> --json`. В CI эту команду выполняет обязательное задание `ci-l2-ubuntu`, сравнивая проверяемую версию с базой PR. Границы между CLI, runtime и адаптерами заданы в `architecture.policy.json`, публичные точки входа перечислены в `architecture.contracts.json`.

- **`lint` (oxlint 1.91.0)** — предупреждения запрещены. Вне `tests/` функция не длиннее 150 строк и не сложнее 40, файл — не длиннее 900 строк кода (`max-lines-per-function`, `complexity`, `max-lines`). Существующий долг помечен `-- debt: docs/kodo-roadmap/MAINTAINABILITY-PLAN.md`. Новых меток не добавляй. Метку, ставшую лишней после рефакторинга, lint требует удалить (`--report-unused-disable-directives`).
- **`typecheck`** сравнивает число диагностик `tsc --checkJs` по каждой паре «файл + код ошибки» с `scripts/typecheck-baseline.json`. Рост или снижение счётчика завершает проверку с ошибкой. Замена одной диагностики другой с тем же кодом в том же файле может пройти. При снижении счётчиков проверь исправления и выполни `npm run typecheck -- --update`. Эта команда записывает текущие значения, включая выросшие. Перед коммитом сверь diff baseline и убедись, что число ошибок по каждой паре сохранилось или уменьшилось.
- **`format:check`** — Prettier. Перед коммитом выполни `npm run format`.

## Правило `pins()`

Для нового модуля в `runtime/` добавь путь в `pins()` в `runtime/architecture-gate.mjs`. Хеши этих файлов входят в квитанцию архитектурного гейта. Если модуль читает Engine, добавь его и в `metadata().sources` в `runtime/benchmark.mjs`. При разбиении сохрани фасад и перечисли его части в каждом списке, где учитывался исходный модуль.

## Рефакторинг и исправления

- При рефакторинге тела функций переносятся без изменения логики.
- Найденный по ходу баг исправляется отдельным коммитом с тестом, который падал до исправления (red/green).
- Замороженные файлы `tests/*-oracle.test.mjs` и `tests/*-acceptance.test.mjs` не меняются: они должны остаться байт в байт такими же и проходить.

## Pull request

Перед открытием PR:

1. `npm run check` проходит локально; при затронутых областях — также `test:heavy`, `test:waves`, `test:final`.
2. Документация в `docs/` обновлена вместе с поведением. Квитанции (SHA, run ID, тайминги) указывай только наблюдённые, без оценок под видом фактов.
3. Изменение выпуска описано в [CHANGELOG](CHANGELOG.md).

Для слияния в `main` защита ветки требует:

- `check (ubuntu-latest, 24)` и `check (windows-latest, 24)`: каждый проверяет шесть ног своей ОС — `ci-l2`, `ci-heavy`, `ci-waves-director`, `ci-waves-e2e`, `ci-waves-parallel`, `ci-final` ([CI](docs/CI.md#параллельный-ci-12-ног-pr-33));
- `kodo/review` — независимое ревью.

Обход защиты ветки (`--admin`) не используется. Доставку, теги и выпуски выполняет координатор по [docs/DELIVERY-RECOVERY.md](docs/DELIVERY-RECOVERY.md).
