# Benchmark: Kodo vs the plain client

The benchmark answers one question: on the same task, with the same model and subscription, does running it through Kodo produce correct, in-scope changes more often than running it in the plain client? It also measures what that costs in wall-clock time. The full method, with every receipt field, is in the [Russian reference](ru/BENCHMARK.md); this page is the summary.

## Method `paired-native-engine-heldout-v2`

- **Conditions.** `plain` sends the prompt to a fresh client session. `kodo` runs the production engine. `kodo-minimal` runs the same engine with the [minimal worker harness](ru/decisions/0018-minimal-harness.md) (Russian): Claude Code executors get only `Bash,Read` and a short brief instead of the skill policy and tool catalogue; the planner, reviewer and gates are unchanged. `--conditions` selects them; all three run by default. v1 receipts (plain and kodo only) stay readable by `report`.
- **Pairs.** Every trial has a twin: the same fixture repository, the same initial commit, the same prompt, the same native tools and the same pinned model. `plain` sends the prompt to a fresh client session. `kodo` runs the production engine: plan, worktree, configured checks, independent review and repairs.
- **Isolation.** Each cell gets its own repository, sessions, state and caches. Native client memory is disabled in both arms. Trials run sequentially in a seeded order.
- **Hidden oracle.** After the subject finishes, the coordinator copies the allowed files into a temporary directory and runs held-out assertions there. The oracle is never in the prompt or the repository. The visible `verify.cjs` is only a smoke test, and the model saying "done" proves nothing.
- **Scope.** Only the files listed for the fixture may change or be created. Any other tracked, untracked or ignored change fails scope.
- **Verdict.** A trial `passed` only if it executed, the oracle passed and scope held. Quota pauses stay `pending`; they are not counted as failures.

## Fixtures

| Fixture | Task | What the hidden oracle checks |
| --- | --- | --- |
| `button-color` | Change one CSS background colour | Every other declaration and state is intact |
| `filename-extension` | Fix a filename-extension helper | Directory dots, both separators, hidden files, trailing dots |
| `express-pagination` | Bug report: an Express handler returns the wrong page | 1-based pages, defaults, the limit cap, 400 on bad or repeated parameters |
| `todo-patch-endpoint` | Add `PATCH /todos/:id` and tests for it | 200/404/400 behavior, no partial updates; the model's tests must fail on the original code and on two hidden mutants |
| `react-save-button` | Add a `disabled` prop to a React component | All 45 prop/state combinations; without the new props the element tree is unchanged (undefined props and empty children are ignored) |
| `money-format-refactor` | Extract duplicated money formatting from 3 modules | Outputs identical to the original; no local copies left |
| `sql-injection` | Close a SQL injection | Runs against a real in-memory SQLite: injections fail, tables survive, user input never reaches SQL text |
| `cache-race` | Fix the race that makes a test fail | One load per key under concurrency, failures not cached, no stale overwrite after `delete()` |
| `rename-config-option` | Rename the `timeout` option to `requestTimeoutMs` across 4 modules, keeping the env var, CLI flag and old config key | `loadConfig` cases including a zero timeout and the deprecation warning; client, worker and CLI behave exactly as before; no `.timeout` reads left |
| `add-order-field` | Add an optional `priority` field through the model, serializer, repository and report (4 modules) | Defaults, rejected values, old JSON without the field, repository filters and the exact report order |

The fixtures need no npm packages. Each oracle has tests proving it rejects the original code, accepts a reference solution, and rejects plausible answers that pass the smoke test but miss a hidden requirement (`tests/benchmark-launch-fixtures.test.mjs`).

## Reproduce it

Running the benchmark uses your subscription quota: each Kodo trial makes several sessions.

```bash
kodo benchmark run --client claude-code --models sonnet --repeats 3 --conditions plain,kodo,kodo-minimal --output "$HOME/kodo-bench/claude" --json
kodo benchmark resume "$HOME/kodo-bench/claude"     # after a quota pause
kodo benchmark report "$HOME/kodo-bench/claude" --json > claude.json
node scripts/benchmark-chart.mjs --report claude.json --out chart.svg   # from a clone of this repository
```

`--fixtures sql-injection,cache-race` limits the run to a subset; the selection is part of the series identity, so a changed selection cannot be resumed into an old series. On Windows, keep `--output` short (for example `C:\kb\claude`).

## Reading the results

- `summaries[].passRate` counts completed trials only; pending ones are listed separately.
- `pairedDeltas` give Kodo minus plain for wall time, tool steps and tokens, per pair (the v1 format). `pairs` adds every condition of a pair and the `kodo-minus-plain`, `kodo-minimal-minus-plain` and `kodo-minimal-minus-kodo` differences.
- Per condition, `summaries` also report the median and p90 of `totalTokens`, `tokensPerPassed` (all tokens of completed trials divided by passed ones), `cacheHitRate` (Codex: cached input / input; Claude Code: cache reads / (input + cache reads + cache writes)), median sessions and tool steps, and `commandsPerShellCall` (counted from shell separators in Codex command executions and Claude Code `Bash` calls; a heredoc body counts as one command, inline `node -e` code still counts its separators). Unknown values are `null`, never 0.
- Wall time includes setup, queueing, checks and the oracle. It is not pure model latency.
- The oracle code ships inside the Kodo package. A client allowed to read files outside its workspace could in principle find it; neither arm is told where it is.
- Ten small fixtures and three repeats cannot crown a universal winner. They show whether the loop catches the kinds of mistakes these tasks invite.
