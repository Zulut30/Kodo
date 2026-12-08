# ADR-0006: ступени CI и явная ёмкость пяти сессий

Статус: локальный draft phase03, pending full/review/CI. Phase02 принят: PR #11, merge `dabecb7bec7514116e3b2870c04270bb4f83ee77`; его evidence не заменяет общие проверки phase03.

## Контекст

Пользователь запросил пять параллельных задач и сокращение времени проверок. Ускорение должно сохранять полноту обязательных проверок, точную выбранную модель, изоляцию scopes и честные границы измерений. Один большой Windows test file создавал длинный критический путь; его tests-only split уже включён в maintenance phase02 и повторно в phase03 не объединяется.

## Решение

CI получает четыре ступени: L0 проверяет применимые format/lint для изменения; L1 добавляет syntax/lint/typecheck и доказанно затронутые тесты; L2 выполняет полный `npm run check` и свежий обязательный security gate на Windows/Linux Node24; L3 сохраняет smoke установленного пакета. Оба существующих required `check` contexts и branch protections сохраняются. Только устаревшие PR heads отменяются; main/release runs не отменяются этой политикой.

Новый optional Actions job `fast` является opt-in: job-level `if: ${{ vars.KODO_FAST_CI_ENABLED == 'true' }}`. При отсутствующей переменной job skipped/neutral, не PASS. Воспроизведённый blocked broad feedback требует сначала подготовить и проверить source/vendor ownership; скрытых exclusions нет. Затем координатор может включить repository variable `KODO_FAST_CI_ENABLED=true`. Required Windows/Linux `check` не получает этого условия и сохраняет полный L2, security и installed smoke. Локальный feedback на подготовленной области работает независимо; одиночные 4.29s не являются Actions benchmark. Worker не меняет repository variables или branch protection.

Для bounded parallelism split test files `scripts.test` вызывает `scripts/run-tests.mjs` поверх официального Node24 `test.run` с process isolation. Default всегда4; explicit CLI 1–8 остаётся opt-in, hard max8. Automatic8 отозван после полного локального check source `e69797cc…`: 20-минутный timeout, Director37 PASS/1 CANCELLED (`testTimeoutFailure` неизменённого pause case60s). Selector и только его новые obsolete pure-resource tests удалены; исходный default4 barrier восстановлен. На одном source восемь файлов/30 cases прошли при4 за180896ms и при8 за113540ms, но это не whole-suite/model benchmark и не доказательство безопасности default. Regression с mock high resources и реальными PID даёт RED `8 !== 4` → GREEN; восьми-PID opt-in barrier/CLI1–8 сохранены. `scripts.check` остаётся ровно `npm run validate && npm test`, L2 вызывает `npm run check`; required contexts, discovery/порядок, старые assertions, frozen oracles, failure/cancel/drain, 20-минутный deadline и60s Director test прежние. Это бюджет тестовых файлов, отдельный от пяти Kodo workers; native/model/saved budgets не меняются.

Маленький dev-only Git bootstrap вызывается только CLI-входом после argument/recursive validation. На Windows первый Git вида `cmd/git.exe` допускает sibling core только при real regular/non-symlink и same-install native canonical checks, точном совпадении непустых version/exec-path и bounded shell-free metadata probes. Custom/ранний symlink/неизвестный launcher или любая ошибка дают неизменённый fallback. PATH prefix ограничен runner/children, casing/tail сохранены; global PATH/auth/config, runtime gitBoundary и guards прежние. Helper не входит в пакет. Профиль одного неизменённого pause case: 255 Git25.722s/total31.351s → тот же core255 Git17.050s/total23.071s, обаPASS. Это startup hot path observation, не whole-suite benchmark; общий verdict требует Root full/gates/review/CI. [Контракт и scoped evidence](../../internal/archive/WINDOWS-TEST-SPEED.md).

`ci-graph` строит обратные транзитивные зависимости через закреплённый Acorn 8.15.0. Неизвестный config, public API, lock/CI, неподдерживаемый язык, вычисляемые или неразрешённые зависимости приводят к broad fallback с причиной. `ci-profiler` хранит фактические Node test events и ограниченный отчёт; ненаблюдаемые интервалы и model/HTTP/cost metrics остаются `null`.

`ci-cache` — отдельный private command-cache контракт, а не разрешение доверять публичному cache как PASS. Повторное использование возможно только для успешной полной квитанции точного чистого HEAD, исходников/dependencies/lock, команд, runtime/tools, платформы и конфигурации gates, с проверкой приватных путей и целостности evidence. UI/security observations всегда свежие. npm tarball cache в workflow хранит данные; `npm ci` заново проверяет lock integrity. Наличие cache API не означает, что CI CLI уже использует его для пропуска команд.

Новое project-значение `concurrency:5` явно задаёт ёмкость для новых запусков. Без явного выбора остаются defaults standard/deep 2 и quick 1. Сохранённые меньшие бюджеты и resume/retry не расширяются. Quick routing остаётся последовательным. В standard/deep фиксированная `--model` ограничивает provider/model во всех сессиях и повторах; scheduling по-прежнему требует `task.parallel`, независимые scopes/dependencies и Jev `parallelConfidence >= 0.75`. Низкая уверенность и serial-решение не обходятся ёмкостью. Интеграция остаётся последовательной; GPT/Claude работают через подписочные клиенты без API fallback.

## Альтернативы и последствия

Один обязательный fullcheck для каждой локальной правки сохраняется как broad fallback и L2, но не даёт быстрой обратной связи. Выбор тестов по имени каталога или доверие public PASS-cache отвергнуты: они не доказывают полноту и актуальность. Безусловные пять workers отвергнуты: ёмкость не отменяет ограничения модели, routing, scope, leases, quota и cancellation.

Цена решения — отдельные контракты graph/cache/profiler и консервативный fallback; неизвестные проекты могут получать полный набор тестов. Local fake-provider barrier подтверждает admission peak5, а маленький Windows cross-port fixture — реальные graph/profiler/process и одно file-timing observation. Это не измеренный speedup всего CI и не проверка пяти живых подписочных сессий. Перед delivery нужны чистый интегрированный HEAD, `npm run check`, включённые свежие gates, независимое differential review и required CI; перед release — установленный artifact smoke. Ограничения веток не обходятся.

Урок интеграции: расширение числового предела не должно ломать сохранённый контракт config-ошибки. RED старого negative case и subsequent 112/113 scoped result сохранены; root-owned исправление меняет только TypeError message, сохраняя диапазон 1–5 и все assertions.

Текущее ограничение L1: причины broad fallback собираются для всего дерева, включая независимые runtime I/O dependencies и неподдерживаемые upstream languages. Такое консервативное поведение может свести affected-план Kodo к полному набору тестов, а broad quality scope — обнаружить существующий debt. Наличие ступеней и успех маленького fixture не доказывают быстрый feedback для репозитория Kodo; это остаётся отдельной задачей после измерения реального плана.

## Дополнение от 10 ноября 2026: предел команды CI

Предел одной команды в `runCi` поднят с 20 до 40 минут (`CI_COMMAND_TIMEOUT_MS = 2400000`).

Причина — наблюдения, а не запас на будущее. На hosted Windows-runner'е полный `npm run check` занимал 960, 1150 и 1184 секунды в трёх успешных прогонах и был оборван по пределу 1200 секунд в трёх: на `main` (`9df3124`) и дважды в PR этапа 08. Ещё один прогон того же PR завершился за 1195 секунд с тестом, отменённым по собственному таймауту. Обрыв выглядел как падение случайных тестов: тех, что выполнялись в момент остановки. Набор тестов растёт с каждым этапом, поэтому предел в 20 минут перестал отличать зависшую команду от обычной.

Отвергнуто: повышать параллельность тестов (значение 8 уже отзывалось из-за таймаутов Director-тестов); сокращать набор тестов ради предела; оставлять предел и перезапускать job до удачи.

Последствия: зависшая команда CI теперь ждёт до 40 минут вместо 20. Предел по-прежнему один и задан константой; тесты проверяют его значение. Значение `timeoutMs` команды `npm run check` в конфигурации self-project и предел команд публикации этим решением не меняются.
