# Журнал изменений

Начиная с 2.0 выпуски Kodo публикуются в npm как `@zulut30/kodo` с provenance. В [GitHub Releases](https://github.com/Zulut30/Kodo/releases) по-прежнему лежат архив `zulut30-kodo-<версия>.tgz` и `SHA256SUMS`. Выпуски до 2.0 в npm не публиковались. Подробные квитанции этапов — в [прогрессе roadmap](docs/internal/roadmap/progress.md).

## [Unreleased]

По итогам бенчмарка 2.0 ревью больше не блокирует результат, верный по требованиям, а режим `quick` стал быстрее.

- **Блокирующие замечания и рекомендации.** Каждое замечание ревью теперь содержит поле `blocking` и называет нарушенное требование в `requirement`. Блокирует только замечание уровня blocker или major, нарушающее явное требование задачи, существующее поведение или безопасность. Укрепление сверх требований, стиль и рефакторинг остаются в квитанции как рекомендации. Ревью, проваленное только рекомендациями, засчитывается как пройденное. В раунд исправления передаются только блокирующие замечания. Замечания из старых квитанций без поля `blocking` по-прежнему блокируют.
- **Калибровка ревью.** Промпт ревью требует цитировать нарушенное требование и не растягивать общие формулировки задачи на предельные входные данные, которые задача не называет: целые числа сверх безопасного диапазона, NUL и управляющие символы, экстремальные размеры. Такие случаи теперь рекомендации, если не дают рабочую инъекцию, обход пути или авторизации либо утечку данных. В повторной серии бенчмарка с промптом до добавления оговорки о безопасности (`bench/2026-12-09-calibrated`) Kodo прошёл 48/48 испытаний, как и обычный клиент; медиана времени Codex снизилась с 57 до 45 с. Финальная формулировка промпта ещё не замерена.
- **Скорость `quick`.** Планировщик работает с уровнем усилий модели `low`, ревью — с `medium` (Codex: `model_reasoning_effort`, Claude Code: `--effort`). Сессии реализации, а также режимы `standard` и `deep` используют настройку клиента.
- **Минимальная обвязка исполнителя (эксперимент, [ADR-0018](docs/ru/decisions/0018-minimal-harness.md)).** `harness: "minimal"` в `kodo.config.json` или флаг `kodo run --harness minimal` дают исполнителям Claude Code только `Bash,Read` и короткий бриф вместо политики навыков и каталога инструментов. Решения по навыкам по-прежнему записываются для аудита. Планировщик, ревью, гейты и Codex не меняются. Профиль сохраняется в запуске, `resume` его не меняет. По умолчанию действует `full`: его аргументы и промпты закреплены снимком.
- **Бенчмарк v2** (`paired-native-engine-heldout-v2`). Добавлено третье условие `kodo-minimal` в тех же парах и флаг `--conditions` (по умолчанию все три). В отчёте появились медиана и p90 токенов, токены на пройденную задачу, доля попаданий в кэш, сессии, шаги инструментов и число команд на вызов shell. Неизвестные значения остаются `null`. Квитанции v1 читаются `report`; `resume` их не продолжает и не перезаписывает. В метриках сессии появились `shellCalls` и `shellCommands`.

## [2.0.0-rc.1] — 2026-12-08

Кандидат в выпуск 2.0: открытая лицензия, публикация в npm, документация на английском и бенчмарк на реалистичных задачах. Новых возможностей движка в нём нет.

- **Лицензия Apache-2.0.** В корне добавлены `LICENSE`, `NOTICE` и [THIRD_PARTY.md](THIRD_PARTY.md) со списком сторонних навыков и их лицензий. Навык `differential-review` остаётся под CC-BY-SA-4.0. В `package.json` указано `"license": "Apache-2.0"`, а флаг `private` снят.
- **Старые квитанции бенчмарка** без поля `fixtures` (например пилот 9/24) снова читаются `kodo benchmark report`: для них берётся прежняя пара fixture.
- **Публикация в npm.** После выпуска GitHub Release workflow `release.yml` публикует в npm тот же проверенный архив с `--provenance`. Кандидаты в выпуск получают тег `next`, стабильные версии — `latest`. Теги вида `vX.Y.Z-rc.N` превращаются в GitHub prerelease; повтор выпуска доводит до публикации и черновик prerelease. `registry.json` принимает версии `-alpha.N`, `-beta.N` и `-rc.N`.
- **Документация на английском.** Новые [README](README.md), [Quickstart](docs/QUICKSTART.md) для bash и PowerShell и [описание бенчмарка](docs/BENCHMARK.md). Русская документация перенесена в `docs/ru/`, а прежний README стал [docs/ru/OVERVIEW.md](docs/ru/OVERVIEW.md). Roadmap и архив квитанций перенесены в `docs/internal/`.
- **Демо-проект** [examples/kodo-demo](examples/kodo-demo/README.md) с задачами для видео.
- **`scripts/benchmark-chart.mjs`** строит из отчёта бенчмарка SVG-график «Kodo против обычного клиента» и таблицу Markdown с числом испытаний.
- **Оформление репозитория.** Добавлены шаблоны issues и PR, политика безопасности и закрытые сообщения об уязвимостях. Созданы метки `after-launch` и `feedback`.

Бенчмарк на реалистичных задачах:

- **Шесть новых fixture бенчмарка со скрытым oracle:** баг пагинации в обработчике Express (`express-pagination`), новый эндпоинт PATCH вместе с тестом (`todo-patch-endpoint`), правка React-компонента без поломки соседних состояний (`react-save-button`), рефакторинг через три файла (`money-format-refactor`), закрытие SQL-инъекции (`sql-injection`) и гонка в асинхронном кэше, из-за которой падает тест (`cache-race`). Fixture не требуют внешних зависимостей. Матрица по умолчанию теперь состоит из восьми fixture.
- **Разрешённых файлов может быть несколько.** Поле `implementation` fixture принимает список. Scope разрешает менять и создавать только перечисленные файлы. Для эндпоинта oracle проверяет и тест модели: тест должен проходить на её коде и падать на исходном коде и на двух скрытых мутантах.
- **`kodo benchmark run --fixtures ID,...`** выбирает подмножество fixture. Выбор входит в идентичность методики `paired-native-engine-heldout-v1`. Хеши двух прежних fixture не изменились.
- **Исправление:** oracle на macOS всегда давал `heldout_failed`. Причина в том, что модель разрешений Node сравнивает реальные пути, а `os.tmpdir()` на macOS является симлинком. Теперь каталог oracle передаётся через `realpath`. Кроме того, oracle, который так и не дождался результата промиса испытуемого кода, больше не завершается с кодом успеха. Oracle SQL-задачи передаёт в SQLite только одиночный `SELECT` без `ATTACH`/`PRAGMA`: встроенный SQLite обходит модель разрешений Node и иначе мог бы записать файл вне временного каталога. Результаты асинхронных проверок возвращаются из VM только строками, без ожидания промисов из чужого realm. Модули испытуемого кода компилируются через `vm.compileFunction`, поэтому исходник не может закрыть обёртку и выполниться раньше, чем oracle будет готов. В VM есть ECMAScript-заменители `structuredClone`, `queueMicrotask` и `setTimeout` (нулевые таймеры и `setImmediate` выполняются как макрозадачи после опустошения очереди микрозадач, таймер с задержкой не срабатывает), а мок Express поддерживает `send`/`sendStatus`: правильный ответ больше не проваливается из-за отсутствия глобальных объектов Node. Мутант теста эндпоинта ломает 404 и для нечисловых id, так что тест с `/todos/abc` засчитывается.
- **Заморозка возможностей до запуска 2.0:** правило в [CONTRIBUTING](CONTRIBUTING.md#заморозка-до-запуска-20), новые идеи собираются в issues с меткой `after-launch`.

## [1.3.1] — 2026-12-05

Стабилизация и закрытие оставшегося технического долга после 1.3.0:

- **Повторные диффы (`16B2`).** В `runtime/project-retry-diff.mjs` захват диффа прошлой попытки переведён на `git diff --raw --numstat -z --patch`: замена типа файла (симлинк ↔ обычный файл) больше не сдвигает секции последующих файлов, а расхождение метаданных закрыто отказом `git_diff_failed`.
- **Диагностика слияний.** В `runtime/engine-execution.mjs` (`integrateNode` и `synchronizeBase`) при исчезновении `MERGE_HEAD` до завершения слияния и пустом `stderr` теперь возвращается явная причина вместо пустого хвоста сообщения.
- **Ноль меток долга сложности.** Сняты все 25 оставшихся точечных меток `oxlint-disable` по `max-lines-per-function` и `complexity` в 21 модуле (`cli/` и `runtime/`) с сохранением всех публичных экспортов и контрактов `architecture.contracts.json`.
- **Документация roadmap.** Обновлены `docs/internal/roadmap/progress.md`, `docs/internal/roadmap/phase-15.md` и `docs/internal/roadmap/MAINTAINABILITY-PLAN.md` с фактическими квитанциями `1.3.0` и статусом закрытых ограничений 16B2/16D.

## [1.3.0] — 2026-12-05

[PR #39](https://github.com/Zulut30/Kodo/pull/39), merge `5370301fcb8ad8c8817c7ee65c339b36d49660e1`, [Release v1.3.0](https://github.com/Zulut30/Kodo/releases/tag/v1.3.0) (`zulut30-kodo-1.3.0.tgz`, SHA-256 `d6486f6549b81b710279938261968a2de35be574b90bf1b7376fd25054898972`, [Release workflow 47543880284](https://github.com/Zulut30/Kodo/actions/runs/47543880284)).

- Команда `kodo gc` показывает временные рабочие копии завершённых запусков. С `--apply` она удаляет проверенные чистые копии после слияния изменений в базовую ветку. Локальные ветки сохраняются и доступны в отчёте `--branches`.
- Исправлена проверка подключения к Codex через `kodo doctor --live` и проверка доступности моделей Codex перед запуском.
- Для проектов Rust регистрация чертежа учитывает состав Cargo workspace, локальные зависимости и запланированные крейты при проверке контракта Волны 0. Политика и манифесты читаются из выбранного коммита. Его фиксация действует до записи проекта в SQLite.
- Для собственного кода Kodo добавлены проверяемые границы между CLI, runtime и адаптерами. Оставшиеся крупные модули разделены. Базовый список диагностик `tsc --checkJs` теперь пуст.
- При выпуске из тега GitHub Actions один раз собирает архив и передаёт его установочным проверкам на Windows и Ubuntu. После их успеха публикуются проверенные файлы `.tgz` и `SHA256SUMS` с подтверждением происхождения сборки. Повторный запуск завершает публикацию черновика после сверки обоих вложений.

- **CI: 12 параллельных ног** ([PR #33](https://github.com/Zulut30/Kodo/pull/33), `85619f5`, в `main`). По шесть отдельных jobs на Linux и Windows: `ci-l2`, `ci-heavy`, `ci-waves-director`, `ci-waves-e2e`, `ci-waves-parallel`, `ci-final`. Обязательные contexts `check (ubuntu-latest, 24)` и `check (windows-latest, 24)` проверяют каждую ногу через `verify_leg`. Три волновых тестовых файла разделены на восемь в трёх шардах (`test:waves:director`, `test:waves:e2e`, `test:waves:parallel`). Run 45857094167 — 26 мин 10 с против 141 мин в PR #32 (≈ 5,4×). [Замеры](docs/ru/CI.md#параллельный-ci-12-ног-pr-33).
- **Сопровождаемость.** В `main` вошёл коммит `46fffa2`. Типизирован `KodoRun` (baseline `tsc` 143 → 108), разделены Project Store, Project Director и Engine (T4c, T5, T6, T8), разбиты крупные модули этапов 15–16, включён храповик `max-lines: 900`. [PR #34](https://github.com/Zulut30/Kodo/pull/34) · [План](docs/internal/roadmap/MAINTAINABILITY-PLAN.md).

## [1.2.0] — 2026-11-26

Этап 16: удалённые машины, автономность, телеметрия. [PR #32](https://github.com/Zulut30/Kodo/pull/32), merge `39ef196`.

- **16A. Удалённые машины.** Git-транспорт попыток `refs/kodo/<projectId>/base|work/<runId>`, брифы без локальных путей для `t3-env`/`ssh`, квитанция `task-fast` удалённой машины, привязанная к `headSha` и хэшу политики, проверка доступности машин и переназначение задач.
- **16B. Автономность.** Арбитр гейта на подписке другого провайдера (`confirm_pass`, `confirm_defect`, `split_needed`); автоповтор `project_integration_conflict` от свежей головы; сторож внешних воркеров; волновые проекты до 400 задач.
- **16C. Телеметрия и диспетчер T3.** `kodo report --project`: задач в час, p50/p95, разбивка времени, First-Pass Yield, арбитражи, вмешательства, загрузка подписок и машин.
- **16D. Бэклог пилота Rust.** Правило Волны 0 `rust_toolchain_required`. При нехватке точного пина применимые Rust-проверки `lint` и `typecheck` в `ci feedback` могут пройти с предупреждением `toolchain_unpinned`. Обычные Rust-проверки `quality` для `lint` и `typecheck` требуют точных пинов. Выбор затронутых крейтов использует граф Cargo и общий резолвер `resolveCargoWorkspace`.
- **16E. Запас Windows CI.** 19 самых долгих тестовых файлов вынесены в `npm run test:heavy`; волновые кейсы получили предел 900 с.

[GitHub Actions 45707798608](https://github.com/Zulut30/Kodo/actions/runs/45707798608) завершил `check (ubuntu-latest, 24)` за 17 минут и `check (windows-latest, 24)` за 141 минуту. Координатор записал [`kodo/review` со статусом `success` на `33f5b7d`](https://api.github.com/repos/Zulut30/Kodo/commits/33f5b7dd418bc48c1971fdf8151b3171a0747e0d/statuses). Скачанный архив `zulut30-kodo-1.2.0.tgz` с SHA-256 `ef476061fe3d3eac9bd7de3eaab7374046debb1544cd3c61cc083106f52faeae` сверен с `SHA256SUMS`. Проверка `node scripts/package-smoke.mjs` прошла для 34 компонентов, 13 навыков по умолчанию и 183 upstream-файлов. В глобальном CLI 1.2.0 проверены `registry stats`, `validate` и `doctor`.

Известные границы: удалённые машины проверены только локальной эмуляцией (bare-репозиторий и второй клон), живой прогон SSH/T3-машины — NOT RUN; большой пилот контрольной точки 2 (50–80 задач) — NOT RUN. [Все ограничения](docs/internal/roadmap/phase-15.md#известные-ограничения-120).

## [1.1.2] — 2026-11-25

- Гейт эпика Rust проверяет каждый коммит диапазона правами его источника: ремонт контрактного крейта Волны 0 больше не блокирует гейты соседних эпиков (`contract_change_not_allowed`). [PR #30](https://github.com/Zulut30/Kodo/pull/30).
- Пилот Voxa (Rust, 17 задач, 8 крейтов) принят на этой версии — контрольная точка 1 ACCEPTED.

## [1.1.1] — 2026-11-25

- Слот `CARGO_TARGET_DIR` в `task-fast` начинается пустым при смене worktree, а `CARGO_BUILD_BUILD_DIR` указывает внутрь слота: задача больше не получает артефакты чужого worktree. [PR #29](https://github.com/Zulut30/Kodo/pull/29).

## [1.1.0] — 2026-11-25

Этап 15: движок большого проекта. [PR #28](https://github.com/Zulut30/Kodo/pull/28), [ADR-0017](docs/ru/decisions/0017-parallel-engine.md).

- Профиль подписок и машин, критический путь, очередь интеграции с fencing.
- Rust и Cargo workspace: затронутые крейты в `task-fast`, слоты `CARGO_TARGET_DIR`, необязательный `sccache`.
- Карты публичного API зависимостей и пакет диагностик для брифа ремонта.
- Architecture Guardian для Cargo workspace (политика v2) и Behaviour Gate для Rust.
- Координация `Cargo.lock` между параллельными задачами с офлайн-регенерацией.
- `kodo project bootstrap --prepare` принимает `--client` ([#27](https://github.com/Zulut30/Kodo/pull/27)).

## [1.0.1] — 2026-11-24

Этап 14. [PR #26](https://github.com/Zulut30/Kodo/pull/26), [ADR-0016](docs/ru/decisions/0016-small-tasks.md).

- Быстрый путь маленьких задач: две сессии вместо полного конвейера.
- Хост T3 из коробки, видимые причины остановки, запас времени Windows CI.

## [1.0.0] — 2026-11-19

Этап 13: сквозная приёмка. [PR #24](https://github.com/Zulut30/Kodo/pull/24), [итоговый отчёт](docs/internal/roadmap/FINAL-REPORT.md). Выпуск включает этапы 01–13 и фабрику проектов F1–F3:

- профили качества для девяти языков ([#11](https://github.com/Zulut30/Kodo/pull/11)); ступени CI L0–L3, приватный кэш и до пяти задач одновременно ([#12](https://github.com/Zulut30/Kodo/pull/12)); Architecture Guardian ([#13](https://github.com/Zulut30/Kodo/pull/13)); локальные знания и история источников ([#14](https://github.com/Zulut30/Kodo/pull/14)); Project Director ([#15](https://github.com/Zulut30/Kodo/pull/15));
- Prettier, oxlint, `tsc`-храповик и `test:fast` ([#16](https://github.com/Zulut30/Kodo/pull/16));
- durable jobs ([#17](https://github.com/Zulut30/Kodo/pull/17)), манифест контекста и лимиты ([#18](https://github.com/Zulut30/Kodo/pull/18)), behaviour gate ([#19](https://github.com/Zulut30/Kodo/pull/19)), сторож прогресса ([#20](https://github.com/Zulut30/Kodo/pull/20)), журнал операций доставки ([#21](https://github.com/Zulut30/Kodo/pull/21)), `kodo report` ([#22](https://github.com/Zulut30/Kodo/pull/22));
- волновая фабрика проектов, pull-хост T3, чертёж и `extend` ([#23](https://github.com/Zulut30/Kodo/pull/23)).

## [0.2.6] — 2026-11-04

- Непрерывная очередь независимых задач в worktree, компактный контекст и управляемый RTK ([#8](https://github.com/Zulut30/Kodo/pull/8)).
- Контракты проверок; исправлены границы тайм-аутов, завершение дочерних процессов и редактирование секретов ([#9](https://github.com/Zulut30/Kodo/pull/9)).

## [0.2.4] — 2026-11-03

- MVP: режимы `quick`/`standard`/`deep`, ранняя оценка Jev, возобновляемые задачи, обязательные проверки и независимое ревью ([#7](https://github.com/Zulut30/Kodo/pull/7)).

## [0.2.2] — 2026-11-02

- Read-only `kodo audit RUN_ID [--json]`: покрытие навыков по умолчанию и квитанции доставки сохранённого запуска ([#5](https://github.com/Zulut30/Kodo/pull/5)).

## [0.2.1] — 2026-11-02

- Первый выпуск CLI: навыки по умолчанию с пинами, `kodo list --search`, `kodo registry stats --json`, восстановленное исполнение задач ([#1](https://github.com/Zulut30/Kodo/pull/1)–[#4](https://github.com/Zulut30/Kodo/pull/4)).

[1.3.1]: https://github.com/Zulut30/Kodo/releases/tag/v1.3.1
[1.3.0]: https://github.com/Zulut30/Kodo/releases/tag/v1.3.0
[1.2.0]: https://github.com/Zulut30/Kodo/releases/tag/v1.2.0
[1.1.2]: https://github.com/Zulut30/Kodo/releases/tag/v1.1.2
[1.1.1]: https://github.com/Zulut30/Kodo/releases/tag/v1.1.1
[1.1.0]: https://github.com/Zulut30/Kodo/releases/tag/v1.1.0
[1.0.1]: https://github.com/Zulut30/Kodo/releases/tag/v1.0.1
[1.0.0]: https://github.com/Zulut30/Kodo/releases/tag/v1.0.0
[0.2.6]: https://github.com/Zulut30/Kodo/releases/tag/v0.2.6
[0.2.4]: https://github.com/Zulut30/Kodo/releases/tag/v0.2.4
[0.2.2]: https://github.com/Zulut30/Kodo/releases/tag/v0.2.2
[0.2.1]: https://github.com/Zulut30/Kodo/releases/tag/v0.2.1
