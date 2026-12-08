# План: сопровождаемость Kodo после PR #16

**План полностью выполнен (T1–T8, `max-lines`, 0 диагностик `tsc`, 0 меток долга `oxlint`).** Шаги T4c, T5, T6, T8, декомпозиции этапов 15–16 и храповик `max-lines: 900` вошли в `main` коммитом `46fffa2` ([PR #34](https://github.com/Zulut30/Kodo/pull/34)), разбиение последних шести крупных файлов — в [PR #36](https://github.com/Zulut30/Kodo/pull/36) (`e35e175`), обнуление baseline `tsc --checkJs` — в [PR #37](https://github.com/Zulut30/Kodo/pull/37) (`746ca4c`), а снятие всех 25 оставшихся меток `max-lines-per-function`/`complexity` и закрытие дефекта `MERGE_HEAD` в `runtime/engine-execution.mjs` — в выпуске 1.3.1. План составлен 2026-11-06 по ветке `quality/maintainability` (`c2d3940`, CI зелёный на Ubuntu и Windows). [Храповик размера файлов и остаток долга](#храповик-размера-файлов-и-остаток-долга).

## Цель

Убрать долг, который остался после PR #16: гигантские функции-фабрики, типы, которые почти ничего не проверяют, неизвестное покрытие и плавающие версии зависимостей. Каждый шаг сделать измеримым храповиком, чтобы долг не возвращался.

## Не цели

- Менять поведение, протоколы, форматы хранилища, CLI или публичный API модулей.
- Переписывать на TypeScript или включать `strict` целиком.
- Ускорять suite вслепую. Медленно идёт только Windows (около 21 мин, а на ubuntu 2.5 мин). Решать это можно только после данных о покрытии из T2.
- Выносить промпты из кода. Длинные строки там безвредны, пользы мало.
- Трогать замороженные файлы `tests/*-oracle.test.mjs` и `tests/*-acceptance.test.mjs`. Они должны оставаться байт в байт такими же и проходить.

## Границы и правила

- Корень: `C:\Users\zulut\Kodo`. Каждая задача делается в отдельном worktree на ветке `quality/<slug>` от свежего `main`, один PR на задачу.
- Перед работой прочитать `AGENTS.md`, `docs/ru/ARCHITECTURE.md` и `docs/ru/README.md` (раздел «Разработка Kodo»).
- Не трогать: `prompts/` (пользовательский, неотслеживаемый), `skills/**`, фикстуры, `runtime/tool-catalog.json` и замороженные oracle/acceptance-файлы.
- Перед PR выполнить полный `npm run check`. Для быстрой обратной связи при правке — `npm run test:fast`.
- Новый модуль в `runtime/` обязательно добавить в `pins()` в `runtime/architecture-gate.mjs`. Если этот модуль читает Engine, он нужен ещё и в `metadata().sources` в `runtime/benchmark.mjs`.
- При рефакторинге тела функций переносятся без изменения логики. Если по ходу нашёлся настоящий баг, он идёт отдельным коммитом с RED-тестом.

## Порядок и зависимости

```
PR #16 (merge) ─┬─ T1 версии зависимостей
                ├─ T2 покрытие ──────────────┐
                ├─ T3 храповик сложности ────┼─ T5 project-store
                └─ T4 типы (4a → 4b → 4c)    ├─ T6 project-director
                                             ├─ T7 quality-runner
                                             └─ T8 Engine.run и engine-core
```

T1–T4 независимы друг от друга. T5–T8 начинаются только после T2 (по покрытию решаем, где сначала нужны характеризационные тесты) и после T3 (храповик фиксирует результат). T5–T8 между собой независимы.

---

## T1. Точные версии runtime-зависимостей (S) — сделано

**Проблема.** В `package.json` указаны `"ajv": "^8.17.1"` и `"smol-toml": "^1.9.1"`, а остальные зависимости закреплены точно. Для разработчиков lockfile держит `ajv@8.20.0` и `smol-toml@1.9.1`, но пакет, установленный из релизного `.tgz`, разрешит диапазоны заново. Диапазоны появились ещё в `ffa742d` (первый коммит Engine), обоснования в ADR нет.

**Файлы**
- `package.json`: `"ajv": "8.20.0"`, `"smol-toml": "1.9.1"` (версии из `package-lock.json`).
- `package-lock.json`: пересобрать через `npm install --package-lock-only`.
- `tests/package-pins.test.mjs` (новый): каждое значение в `dependencies` и `devDependencies` соответствует `/^\d+\.\d+\.\d+$/`.
- `scripts/run-tests.mjs`: добавить `tests/package-pins.test.mjs` в `fastTests`.

**RED → GREEN.** До правки `package.json` новый тест падает, его сообщение называет `ajv` и `smol-toml`. После правки тест зелёный.

**Приёмка.** `node scripts/run-tests.mjs tests/package-pins.test.mjs tests/test-schedule.test.mjs` проходит. `npm run check` проходит.

**Допущение.** Если владелец намеренно оставил диапазоны для дедупликации у потребителей, T1 снимается, а решение записывается в ADR.

---

## T2. Измерение покрытия (S–M) — сделано

**Проблема.** Неизвестно, что именно проверяют 1817 тестов. Без этого рефакторинг в T5–T8 вслепую рискует сломать непокрытые ветки.

**Файлы**
- `scripts/run-tests.mjs`:
  - новый флаг `--coverage`, совместимый с `--fast`;
  - `runTests({ coverage })` передаёт в `run()` параметры `coverage: true`, `coverageIncludeGlobs: ['adapters/**/*.mjs', 'cli/**/*.mjs', 'runtime/**/*.mjs', 'scripts/**/*.mjs']` и `coverageExcludeGlobs: ['**/fixtures/**']`.
- `package.json`: скрипт `"test:coverage": "node scripts/run-tests.mjs --coverage"`.
- `tests/test-schedule.test.mjs`: тест «`--coverage` принимается, сочетается с `--fast`, а неизвестные флаги по-прежнему отвергаются». Сделать его по образцу существующего теста `Scheduler --fast …`.
- `docs/ru/README.md`, раздел «Разработка Kodo»: команда и первые измеренные числа (line/branch/funcs по всему коду и по модулям из T5–T7).

**Шаг 0 (spike).** Проверить на Node 24.19, что `run({ coverage: true, isolation: 'process' })` собирает покрытие из дочерних процессов и что TAP-репортёр печатает таблицу `# all files | line % | branch % | funcs %`. Если не печатает, используется запасной путь: `node --test --experimental-test-coverage` со списком файлов от `discoverTests()`. Новых зависимостей (c8 и т. п.) не добавлять.

**RED → GREEN.** Сейчас `--coverage` отвергается как `Unsupported test runner option`, после правки флаг принимается.

**Приёмка.** `npm run test:coverage -- --fast` печатает таблицу покрытия. Полный `npm run test:coverage` выполнен один раз, и его цифры записаны в `docs/ru/README.md`. Гейтом покрытие пока не становится.

---

## T3. Храповик сложности функций (S) — сделано

**Проблема.** 47 функций длиннее 100 строк, 16 — длиннее 200. Ничто не мешает появляться новым.

**Проверено.** oxlint 1.91.0 поддерживает `max-lines-per-function` и `complexity`. С порогами 150 и 40 на `runtime/` сейчас 23 и 26 нарушений.

**Решение.** Если отключать правило для целого файла, храповик выйдет слабым: в таком файле можно будет добавить новую гигантскую функцию. Поэтому исключения ставятся точечно, на каждую функцию.

**Файлы**
- `.oxlintrc.json`: `"max-lines-per-function": ["error", { "max": 150, "skipBlankLines": true, "skipComments": true }]` и `"complexity": ["error", { "max": 40 }]`. Для `tests/**` оба правила выключены через `overrides`.
- `package.json`: `lint` = `oxlint --deny-warnings --report-unused-disable-directives .`.
- Над каждой из 34 функций, нарушающих правила сегодня (50 нарушений в 23 файлах), стоит `// oxlint-disable-next-line <rule> -- debt: docs/internal/roadmap/MAINTAINABILITY-PLAN.md`.
- `docs/ru/README.md`: описание храповика сложности рядом с храповиком типов.

**Проверено.**
- Новая функция на 160 строк роняет lint.
- Удалённая метка роняет lint.
- Метка над функцией, которая уже не нарушает правила, роняет lint с кодом 1: `--report-unused-disable-directives` вместе с `--deny-warnings`.

**Приёмка.** `npm run lint` проходит. Задачи T5–T8 удаляют метки со своих функций, и если метка устарела, lint сам потребует её удалить.

---

## T4. Типы, которые проверяют (M, три PR) — сделано

**Проблема.** В baseline 302 диагностики, из них 268 — TS2339 и TS2353. Они возникают из-за того, что `tsc` выводит тип из `options = {}` и из узких сигнатур по умолчанию. Вот откуда берётся шум:
- исполнитель команд `execute(command, args, { cwd, env, signal, input, timeoutMs, allowFailure, secrets, rawOutput })` в `runtime/command.mjs`. Подменяемые `runner` получают более узкий выведенный тип, отсюда минимум 25 случаев TS2353;
- `options` в модулях: `runtime/providers.mjs` (33), `runtime/tools.mjs` (18), `runtime/modes.mjs` (14), `runtime/architecture-gate.mjs` (13);
- объект `run` в `runtime/engine-*.mjs`: `engine-execution` (18), `engine-core` (17).

**Правило для всех подзадач.** Меняются только JSDoc-комментарии, исполняемый код не трогается. Сокращение baseline оформляется через `npm run typecheck -- --update`. Гейт с `4f1c3b4` считает диагностики по паре «файл + код»: при уточнении типа меняется текст несвязанных сообщений, поэтому сам текст в ключ не входит. Если уточнение показывает реальный дефект, он остаётся в baseline, записывается в «Найдено по ходу» и исправляется отдельным коммитом с RED-тестом.

**4a. Исполнитель команд — сделано.**
- `runtime/command.mjs`: добавлены `@typedef CommandOptions` (все восемь полей), `CommandResult` и `CommandRunner`, а также JSDoc для `execute`.
- Аннотировать параметры `runner = execute` не понадобилось: их тип теперь выводится из `execute`.
- Итог: baseline сократился с 302 до 251, цель была не больше 275. Из них −53 устранённые диагностики и +2 показанных дефекта (см. «Найдено по ходу»).

**4b. Options модулей — сделано.**
- Причина шума: TypeScript 7 в JS при `{ a, b = 1 } = {}` выводит тип только из полей со значением по умолчанию, и `a` теряется. Лечится явным `@param`.
- Добавлены `@param` и `@typedef`: `ToolLocationOptions`/`ToolStatus` (`tools.mjs`), `AssessmentReceipt` (`modes.mjs`), `RequestOptions`/`SessionRequest`/`ProcessDeps` (`providers.mjs`), `ArchitectureGateOptions` (`architecture-gate.mjs`), общий `Secrets` (`security.mjs`), а также `research()`.
- Итог: в четырёх файлах 3 диагностики (было 78, цель не больше 15). Весь baseline: 251 → 155.
- JSDoc ставится над меткой `oxlint-disable-next-line`, а не между ней и функцией, иначе метка перестаёт действовать. Lint с `--report-unused-disable-directives` это ловит.

**4c. Запись запуска — сделано (`78a0dd1`).** `@typedef {object} KodoRun` в `runtime/store.mjs` (там создаются записи `run`), `run` аннотирован в методах `EngineCore`, `EnginePlanning`, `EngineExecution` и `EngineVerification`. Итог: baseline 143 → 108 диагностик (92 записи по паре «файл + сообщение», 46 уникальных пар «файл + код»), цель была не больше 150.

**Проверка каждой подзадачи.** `npm run typecheck`, `npm run lint`, `npm run test:fast`, затем `npm run check` перед PR.

**Rollback.** Это только комментарии, поэтому достаточно `git revert` и `npm run typecheck -- --update`.

---

## T5. Декомпозиция `openProjectStore` (L) — сделано

**Статус: сделано (`78a0dd1`).** Модули `runtime/project-store-records.mjs`, `runtime/project-store-validation.mjs` и `runtime/project-store-transitions.mjs` вынесены и внесены в `pins()`. В `runtime/project-store*.mjs` нет ни одной метки `max-lines-per-function` или `complexity`: lint проходит с общими порогами 150/40, а `overrides` в `.oxlintrc.json` теперь касается только `tests/**`. `openProjectStore` — 65 строк. Ниже — история предыдущих шагов.
- Замыкания подняты на уровень модуля с явным `ctx` (`5e99e8e`): `openProjectStore` сократилась с 696 строк до 51.
- Команды `apply()` вынесены в таблицу обработчиков `operations` (`6d67894`): `apply` сократилась с 245 строк до 108.
- Осталась одна метка: сложность транзакции в `installRun` (49).
- Вынос в отдельные модули (`project-store-records`/`-validation`/`-transitions`) пока не сделан. После подъёма на уровень модуля это механическая работа.
- Codemod (`ctx` первым параметром, состояние через `ctx.<name>`) применим только если нет перекрытия имён. Это проверено правилом `no-shadow`.

**Сейчас.** `runtime/project-store.mjs`: функция `openProjectStore({ store, contracts, authorizeTransition })` на 696 строк, 156 ветвлений, 25 внутренних функций. Состояние: `options`, `db`, кэш валидации (`validationCache`, `validationLimit`, `validationBytes`, `validationSecrets`). Возвращает `{ apply, snapshot, history, installRun }`. Модуль загружается только из `runtime/project-cli.mjs:121` через `await import()`.

**Шаги** (каждый отдельным коммитом, после каждого `node scripts/run-tests.mjs tests/project-store.test.mjs tests/project-director.test.mjs tests/project-director-oracle.test.mjs`):

1. **Характеризация.** По отчёту T2 найти непокрытые ветки `apply` и `installRun` и добавить тесты в `tests/project-store.test.mjs`, пока branch-покрытие `project-store.mjs` не станет не ниже 85 % (или пока не будет записано, почему конкретная ветка недостижима).
2. **Функции без состояния.** `assertGraph`, `attemptRecord`, `metadata`, `complete`, `control`, `decode`, `recordHash` и `body` вынести на уровень модуля, а затем в `runtime/project-store-records.mjs`.
3. **Кэш валидации.** `validated`, `refreshValidationContext` и четыре переменные кэша превратить в `createValidationCache(options)` в `runtime/project-store-validation.mjs`, возвращающий `{ validated, refresh }`.
4. **`apply` (238 строк).** Разбить по типам переходов на функции `(db, options, event)` в `runtime/project-store-transitions.mjs`. Сама `apply` остаётся тонким диспетчером в `project-store.mjs`.
5. **`installRun` (102 строки).** Перенести в `project-store-transitions.mjs` с явными параметрами.
6. Добавить три новых модуля в `pins()` и убрать `project-store.mjs` из `overrides` из T3.

**Приёмка**
- Ни одна функция в `runtime/project-store*.mjs` не длиннее 150 строк и не сложнее 40. Lint с удалённым override проходит.
- Публичный API `openProjectStore` не изменился.
- Oracle-тест Project Director проходит, его SHA-256 не изменился.
- Покрытие модуля не ниже, чем после шага 1.
- `npm run check` проходит.

**Rollback.** Шаги отдельными коммитами, поэтому откатывается последний шаг через `git revert`.

---

## T6. Декомпозиция `createProjectDirector` (L) — сделано

**Статус: сделано (`78a0dd1`).** Замыкания подняты codemod (`4ab4bfb`): `createProjectDirector` сократилась с 657 строк до 19. Затем вынесены `runtime/project-director-scheduling.mjs`, `runtime/project-director-progress.mjs` и `runtime/project-director-proofs.mjs`, а `foreground` разбит на фазы `selectWork`, `admitWork`, `executeWork` и `settleWork` — сам цикл занимает 76 строк (цель не больше 80). Меток сложности в `runtime/project-director*.mjs` нет.

**Сейчас.** `runtime/project-director.mjs`: функция `createProjectDirector({ repo, engine, planner, evaluator, clock })` на 657 строк, 143 ветвления, 20 внутренних функций. Единственное состояние — `store`. Возвращает `{ plan, run, resume, cancel, pause, reprioritize, approveRisk }`. Самая большая внутренняя функция — `foreground` (242 строки).

**Шаги**
1. Характеризация по отчёту T2 для `foreground`, `advanceContainers` и `cancel`.
2. Планирование. `frontier` (57), `horizonFor`, `admission`, `retrySettings` и `priorRetryRun` получают `store` явным параметром и переезжают в `runtime/project-director-scheduling.mjs`.
3. `advance` и `advanceContainers` переезжают в `runtime/project-director-progress.mjs`.
4. `foreground` разбивается на фазы `selectWork`, `admitWork`, `executeWork` и `settleWork`, которые получают объект контекста `{ store, engine, evaluator, clock, signal }`. Сама `foreground` — цикл не длиннее 80 строк.
5. Обновить `pins()`, убрать `project-director.mjs` из overrides.

**Приёмка.** Ни одна функция не длиннее 150 строк, `foreground` не длиннее 80. API и oracle неизменны. `npm run check` проходит.

---

## T7. Декомпозиция `quality-runner` (M) — сделано

**Было.** `parseQualityOutput`: 241 строка, 152 ветвления, цепочка `else if` по 13 путям. `runQuality`: 438 строк, 12 переменных состояния.

**Сделано**
1. Характеризационный тест `tests/quality-parsers.test.mjs` (53 входа: находки, чистый и битый вывод для каждой ветки) сравнивает результат с эталоном `tests/fixtures/quality-parsers-golden.json` вплоть до fingerprint. Ветки `phpcs` и `phpstan` до этого не выполнял ни один тест.
2. `runtime/quality-parsers.mjs`: функция на каждый инструмент и таблица `parsers`. Тела ветвей перенесены дословно, `parseQualityOutput` сократилась до 20 строк, самый длинный парсер — 55 строк.
3. `runQuality` (26 строк) разбит на стадии: `qualityRunContext`, `runQualityCheck`, `createCheckCall` (бывшее замыкание `call`), `resolveCheckTool`, `verifyCheckRuntime`, `executeCheckGroups` и `settleCheckReceipt` (бывший `finally`). Тела перенесены дословно. `continue` внутри `try/finally` стал `return`, `finally` выполняется как прежде.
4. Модули quality не входят в `pins()` architecture-gate, менять его не понадобилось.

**Проверено.** Эталон парсеров совпадает. 70 тестов quality и 188 интеграционных (`ci-cli`, `ci-graph`, замороженный `quality-acceptance`) проходят. Метка долга с `runQuality` снята, lint это подтверждает.

---

## T8. `Engine.run` и связность `engine-core` (M) — сделано

**Статус: сделано (`78a0dd1`).** Окружение worker вынесено в `runtime/worker-environment.mjs`, подготовка запуска — в `runtime/engine-run-preparation.mjs`, помощники проверки — в `runtime/engine-verification-helpers.mjs`. `Engine.run` — около 50 строк и вызывает фазы `#prepareRunPhase`, `#planPhase` и `#executePhase` (отдельная `verifyPhase` не понадобилась). `engine-core.mjs` импортирует 14 локальных модулей (цель не больше 15). `pins()` и `metadata().sources` обновлены.

**Было.** `Engine.run` в `runtime/engine.mjs` занимает 271 строку. `runtime/engine-core.mjs` импортирует 21 локальный модуль и остаётся центром, через который проходит всё.

**Шаги**
1. Подготовку окружения worker (`executionEnvironment`: npm cache, rtk, PATH) перенести из `EngineCore` в `runtime/worker-environment.mjs` как функцию с явными параметрами `(store, run, cwd, tools)`. В `EngineCore` остаётся тонкая обёртка.
2. `Engine.run` разбить на фазы `prepareRunPhase`, `planPhase`, `executePhase` и `verifyPhase`, которые становятся методами того слоя, которому они принадлежат.
3. Обновить `pins()` и `metadata().sources`, убрать файлы из overrides.

**Приёмка**
- `engine-core.mjs` импортирует не больше 15 локальных модулей.
- `Engine.run` не длиннее 100 строк.
- `tests/engine*.test.mjs` и `tests/engine-delivery-contract.test.mjs` проходят.
- `npm run check` проходит на ubuntu и windows в CI.

---

## Храповик размера файлов и остаток долга

**Сделано (`bd3b6f0`).** В `.oxlintrc.json` включено `"max-lines": ["error", { "max": 900, "skipBlankLines": true, "skipComments": true }]`; для `tests/**` правило выключено. Новый файл длиннее 900 строк кода роняет `npm run lint`. В `pins()` архитектурного гейта учтены фасады `project-external`, `project-blueprint`, `project-director-waves` и их части. После [PR #34](https://github.com/Zulut30/Kodo/pull/34) `metadata().sources` бенчмарка включает фасад `api-cards` и три его модуля.

**Декомпозиции этапов 15–16 — сделано.**
- `4e4f33c`: `project-external` → `-integration`/`-shared`/`-submission`/`-wave`; `project-blueprint` → `-io`/`-lint`/`-rust`/`-shared`/`-spec`; `project-director-waves` → `project-wave-gates`/`-integration`/`-shared`.
- `f93c97d`: `api-cards` → `-js`/`-lexical`/`-rust`; `behavior-gate` → `behavior-scanners`; `behavior-rust` → `behavior-rust-registry`; `task-fast-checks` → `task-fast-counting`.

**Все шесть файлов разделены.** Исходные пути сохранили публичные экспорты. В таблице указаны размеры до разбиения на 2026-11-26. Oxlint проверяет предел в 900 строк кода, пропуская комментарии и пустые строки.

| Исходный файл | Физических строк до разбиения | Выделенный модуль в том же каталоге |
| --- | ---: | --- |
| `runtime/project-bootstrap.mjs` | 1 252 | `project-bootstrap-context.mjs` |
| `runtime/project-contracts.mjs` | 1 210 | `project-contracts-normalize.mjs` |
| `scripts/overhead-bench.mjs` | 1 151 | `overhead-bench-sandbox.mjs` |
| `runtime/project-telemetry.mjs` | 1 085 | `project-telemetry-samples.mjs` |
| `runtime/quality.mjs` | 1 079 | `quality-config.mjs` |
| `runtime/quality-runner.mjs` | 981 | `quality-runner-tools.mjs` |

Пять публичных модулей `runtime/` указывают TypeScript на вынесенные исходники через `/// <reference path="…" />`. Установочная проверка пакета компилирует строгий NodeNext-потребитель с `maxNodeModuleJsDepth` 1 и 2.

В выпуске 1.3.1 сняты все 25 оставшихся точечных меток `max-lines-per-function` и `complexity` из T3 (в 21 файле `cli/` и `runtime/`). Вне `tests/` не осталось ни одной метки технического долга — сохранены только 5 намеренных директив безопасности (`no-ex-assign` в `runtime/engine.mjs`, `no-unsafe-finally` в `runtime/progress.mjs`, `runtime/tools.mjs` и `runtime/ui-browser.mjs`).

## Итоговые критерии плана

- В `.oxlintrc.json` блок `overrides` из T3 пуст или содержит только файлы с записанным обоснованием. **Выполнено:** остался только `tests/**`, а число точечных меток долга `max-lines-per-function`/`complexity` равно **0**.
- Baseline типов не больше 150 (было 302). **Выполнено с запасом:** после T4c осталось 108 диагностик, при разбиении последних шести файлов — 91, а в [PR #37](https://github.com/Zulut30/Kodo/pull/37) (`746ca4c`) baseline `tsc --checkJs` обнулён до **0 диагностик**.
- Покрытие измерено, а цифры по модулям из T5–T7 не ниже исходных. **Выполнено.**
- Публичный API модулей, формат хранилища и замороженные oracle/acceptance-файлы не изменились. **Выполнено** (подтверждается `kodo architecture check` и `architecture.contracts.json`).
- Каждый PR прошёл `npm run check` локально и в CI. **Выполнено для всех PR до 1.3.0; PR 1.3.1 ожидает прохождения локальных и CI-проверок.**

## Закрытые вопросы

- Диапазоны в T1 заменены точными версиями (`package.json`, `tests/package-pins.test.mjs`).
- В шаге 0 T2 подтверждено, что `npm run test:coverage` собирает покрытие V8 на Node 24.
- Время Windows-suite решено отдельно в [PR #32](https://github.com/Zulut30/Kodo/pull/32) (16E `test:heavy`) и [PR #33](https://github.com/Zulut30/Kodo/pull/33) (12 параллельных ног CI, 141 мин → 26 мин 10 с).

## Найдено по ходу

- **Исправлено в 1.3.1:** `runtime/engine-execution.mjs` (`integrateNode` и `synchronizeBase`). Когда слияние уже идёт, результат подменяется заглушкой `{ code: 1, stdout: '', stderr: '' }`. При исчезновении `MERGE_HEAD` до завершения слияния и пустом `stderr` теперь возвращается явная причина `MERGE_HEAD исчез до завершения слияния` вместо пустого хвоста сообщения; добавлен регрессионный RED→GREEN тест в `tests/scheduling-engine.test.mjs`.
