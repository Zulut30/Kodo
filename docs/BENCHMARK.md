# Benchmark: Kodo vs the plain client

The benchmark answers one question: on the same task, with the same model and subscription, does running it through Kodo produce correct, in-scope changes more often than running it in the plain client? It also measures what that costs in wall-clock time. The full method, with every receipt field, is in the [Russian reference](ru/BENCHMARK.md); this page is the summary.

## Method `paired-native-engine-heldout-v1`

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

The fixtures need no npm packages. Each oracle has tests proving it rejects the original code, accepts a reference solution, and rejects plausible answers that pass the smoke test but miss a hidden requirement (`tests/benchmark-launch-fixtures.test.mjs`).

## Reproduce it

Running the benchmark uses your subscription quota: each Kodo trial makes several sessions.

```bash
kodo benchmark run --client claude-code --models sonnet --repeats 3 --output "$HOME/kodo-bench/claude" --json
kodo benchmark resume "$HOME/kodo-bench/claude"     # after a quota pause
kodo benchmark report "$HOME/kodo-bench/claude" --json > claude.json
node scripts/benchmark-chart.mjs --report claude.json --out chart.svg   # from a clone of this repository
```

`--fixtures sql-injection,cache-race` limits the run to a subset; the selection is part of the series identity, so a changed selection cannot be resumed into an old series. On Windows, keep `--output` short (for example `C:\kb\claude`).

## Reading the results

- `summaries[].passRate` counts completed trials only; pending ones are listed separately.
- `pairedDeltas` give Kodo minus plain for wall time, tool steps and tokens, per pair.
- Wall time includes setup, queueing, checks and the oracle. It is not pure model latency.
- The oracle code ships inside the Kodo package. A client allowed to read files outside its workspace could in principle find it; neither arm is told where it is.
- Eight small fixtures and three repeats cannot crown a universal winner. They show whether the loop catches the kinds of mistakes these tasks invite.
