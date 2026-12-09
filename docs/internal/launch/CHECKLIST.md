# Ход работ по плану запуска 2.0

Статусы на 8 декабря 2026 года (после завершения серий бенчмарка). Отмечено только наблюдённое. «Ждёт владельца» — шаг требует аккаунта, людей или решения, которые есть только у владельца проекта. План целиком — в [PLAN.md](PLAN.md), тексты запуска — в [THREAD.md](THREAD.md).

## 1. Бенчмарк

- [x] Заморозка: метка `after-launch`, правило в [CONTRIBUTING](../../../CONTRIBUTING.md#заморозка-до-запуска-20), шаблон feature request ставит метку автоматически.
- [x] Шесть реалистичных fixture со скрытым oracle; у каждого oracle есть тесты на отказ исходного кода, приём эталона и отказ правдоподобных ошибочных ответов.
- [x] Методика `paired-native-engine-heldout-v1` сохранена, выбор fixture входит в идентичность.
- [x] Пилот 9/24: начать заново (resume невозможен из-за смены идентичности).

## 2. Прогоны и исправления

- [x] Codex: `gpt-6.2-sol` × 8 fixture × 2 условия × 3 повтора = 48 испытаний: plain 24/24, Kodo 22/24 ([результаты](benchmark-2026-12/RESULTS.md)).
- [x] Claude Code: `sonnet`, та же матрица: plain 24/24, Kodo 23/24.
- [ ] Сквозные `kodo run` на чистой машине (VM): 2 × Codex, 2 × Claude Code — ждёт владельца (нужна чистая VM с авторизованными клиентами).
- [x] Найденные дефекты: oracle на macOS всегда падал (симлинк tmpdir) — исправлено с регрессионными тестами; запись файлов через `ATTACH` в SQLite-oracle — исправлено с регрессионным тестом.
- [ ] Известный дефект тестовой среды: на macOS тесты Engine требуют `TMPDIR=$(realpath "$TMPDIR")`; ещё 5 тестов (GC, case-fold, efficiency-engine) падают на macOS и на `main`. CI (Ubuntu, Windows) не затронут.
- [x] Решение go / no-go: **no-go для тезиса о качестве** — Kodo не выигрывает ни по одной метрике; варианты A/B/C в [RESULTS.md](benchmark-2026-12/RESULTS.md) ждут выбора владельца.
- [x] Вариант B и ускорение (выбор владельца): после калибровки ревью Kodo 48/48 при обычном клиенте 48/48 на том же наборе (финальная формулировка промпта ещё не замерена); медиана времени Codex 57 → 45 с, Claude Code 28 → 27 с ([повторные серии](benchmark-2026-12/RESULTS.md#повторные-серии-после-варианта-b-и-ускорения-9-декабря-2026-года)). Тезис о качестве всё ещё требует варианта A.

## 3. Упаковка

- [x] LICENSE Apache-2.0, `NOTICE`, [THIRD_PARTY.md](../../../THIRD_PARTY.md) (CC-BY-SA-4.0 у `differential-review` описан отдельно).
- [x] `"private": true` снят, `"license": "Apache-2.0"`, метаданные npm, `publishConfig.provenance`.
- [x] Публикация в npm из `release.yml` с `--provenance`, тег `next` для rc; включается переменной репозитория `NPM_PUBLISH=true`.
- [ ] Доступ к npm — ждёт владельца: создать scope `@zulut30` на npmjs.com, выполнить первую публикацию или добавить секрет `NPM_TOKEN` (лучше настроить trusted publishing для `release.yml`), затем `gh variable set NPM_PUBLISH --body true`.
- [x] Английский [README](../../../README.md) (меньше 250 строк), [Quickstart](../../QUICKSTART.md) для bash и PowerShell без путей `D:\`, [описание бенчмарка](../../BENCHMARK.md).
- [x] Русская документация в `docs/ru/`, roadmap и архив в `docs/internal/`; внутренние документы не входят в npm-пакет.
- [x] Демо-проект [examples/kodo-demo](../../../examples/kodo-demo/README.md) (в репозитории; отдельный репозиторий `kodo-demo` — по желанию).
- [x] Выпуск [2.0.0-rc.1](https://github.com/Zulut30/Kodo/releases/tag/v2.0.0-rc.1): PR #41, merge `4fbcfad`, release run 48173526301 (prerelease, `.tgz`, `SHA256SUMS`, attestation проверена); npm пропущен до `NPM_PUBLISH`.

## 4. Демо и бета-тестеры — ждёт владельца

- [ ] 3–5 человек ставят Kodo по README без помощи; записать, где застряли.
- [ ] Видео 60–90 секунд по задаче 1 из [kodo-demo/TASKS.md](../../../examples/kodo-demo/TASKS.md).
- [ ] 3–4 GIF или скриншота.
- [x] Инструмент графика: `node scripts/benchmark-chart.mjs --report codex.json --report claude.json --out chart.svg`.

## 5. Подготовка запуска

- [ ] Финальный 2.0.0: npm, GitHub Release, `SHA256SUMS`.
- [x] Черновик треда, Show HN, Reddit — [THREAD.md](THREAD.md); вычитка — ждёт владельца.
- [x] Шаблоны issues и PR, политика безопасности, закрытые сообщения об уязвимостях, метки `feedback` и `after-launch`.
- [x] Закреплённая issue [«Feedback for Kodo 2.0» #42](https://github.com/Zulut30/Kodo/issues/42).

## Чек-лист утра 19 января

- [ ] `npx @zulut30/kodo init` на чистых macOS, Linux, Windows.
- [ ] `kodo doctor --live` для Codex и Claude Code на текущих версиях клиентов.
- [x] Первый экран README без внутренних терминов (Jev, T3, RTK, волна 0).
- [ ] Числа в треде совпадают с отчётом бенчмарка, сырые данные по ссылке.
- [x] В треде прямо сказано, где Kodo медленнее или не нужен (твит 5).
- [x] LICENSE и THIRD_PARTY.md на месте, `license` в `package.json`.
- [ ] Видео понятно без звука, с субтитрами.
- [x] Шаблоны issues и закреплённая issue «Feedback for 2.0» созданы.
- [x] Нет ключей и путей `D:\` в README и Quickstart; квитанции убраны из корня в `docs/internal/`.
- [ ] Свободно 48 часов на ответы.
