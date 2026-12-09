# Kodo

**Claude Code and Codex, on your existing subscription, but with a plan, real tests and an independent review before anything is merged.**

Coding agents grade their own homework: they say "done", skip the tests, and touch files nobody asked them to change. Kodo is a small CLI that wraps the official Claude Code and Codex clients and runs every task through the same loop:

```text
task → plan with explicit write scopes → isolated git worktree → your test/build commands → fresh reviewer → merge or PR
```

- **No API keys.** Kodo drives the signed-in `claude` and `codex` clients. It never asks for a GPT or Claude API key and adds no per-token cost.
- **Independent review.** A new agent session that never saw the implementation checks the diff against the plan, the requirements and the check output. Findings go back to the implementer for bounded repair rounds.
- **Your checks, not the agent's word.** Kodo runs the commands from `kodo.config.json` itself. A claim of "tests pass" is not evidence.
- **Isolation and recovery.** Each task works in its own git worktree. Your uncommitted changes are left alone, and interrupted runs resume with `kodo resume`.
- **Optional gates.** Semgrep and Gitleaks security gates and UI checks can block delivery.

> Status: 2.0 release candidate. Node.js 24, macOS / Linux / Windows.

## Does it help? Benchmark

The [benchmark](docs/BENCHMARK.md) compares Kodo with the plain client on the same ten small, realistic tasks: an Express pagination bug, a new endpoint with tests, a React component change that must not break other states, three multi-file refactors, a SQL injection, a race in an async cache, and two micro-tasks. Both arms get the same prompt, repository and model. A hidden oracle the model never sees scores correctness, and a scope check fails any answer that touches files outside the task.

<!-- BENCHMARK:START -->
Results are published here once the 2.0 benchmark series completes. Until then, no number in this README is a claim.
<!-- BENCHMARK:END -->

Kodo is slower than the plain client: it plans, runs your checks and starts a second session for review. For a one-line change, use the client directly.

## Quick start

Requirements: Node.js 24, Git, and the official [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or [Codex CLI](https://github.com/openai/codex) client signed in with your subscription.

```bash
cd your-project                 # a git repository with at least one commit
npx @zulut30/kodo init          # adds kodo.config.json and the default skills
npx @zulut30/kodo doctor --client claude-code --mode quick
npx @zulut30/kodo run "Fix pagination in GET /users and add tests" --client claude-code
```

> The npm package is published starting with 2.0. Until it appears on npm, install the [release archive](docs/QUICKSTART.md#verified-install-from-a-github-release) instead.

Use `--client codex` for Codex. Set your real test command in `kodo.config.json` first (it defaults to `npm test`); for example `"test": [{ "command": "cargo", "args": ["test"] }]`. Install globally with `npm install -g @zulut30/kodo` to type `kodo` instead of `npx @zulut30/kodo`.

The [quickstart](docs/QUICKSTART.md) has the same steps for PowerShell, the release-archive install with checksum verification, and a demo project you can try in two minutes.

## What a run looks like

```bash
kodo run "Close the SQL injection in src/products-repo.js" --client codex --mode standard --json
kodo status <run-id>      # plan, nodes, checks, review verdict
kodo audit <run-id>       # every prompt envelope, command, diff and decision, with hashes
kodo resume <run-id>      # continue after a quota limit or a crash
```

Modes:

| Mode | What happens | Use it for |
| --- | --- | --- |
| `quick` | Light planning, up to two tasks, your checks, a medium-effort independent review, one repair round | Small fixes; the default for the benchmark |
| `standard` | Planner session, scoped tasks, checks, review and repair | Most features and bug fixes |
| `deep` | Adds external analysis and research when configured | Large or unfamiliar changes |

Without `--mode`, Kodo picks one from the task. Delivery is off by default: verified commits stay on a local `kodo/<run-id>` branch for you to merge. `--delivery pr` is a full delivery pipeline, not a draft PR: it pushes, opens a PR, waits for your required checks and the `kodo/review` status, and then squash-merges. It needs `repository` and `checks` in `kodo.config.json` and branch protection on the target branch; see [delivery and recovery](docs/ru/DELIVERY-RECOVERY.md) (Russian).

## How it works

1. **Plan.** A planner splits the task into nodes with explicit write scopes and acceptance criteria. In `quick` mode, small tasks are planned locally.
2. **Execute.** Each node runs in its own worktree. Kodo rejects edits outside the node's scope before integration.
3. **Verify.** Kodo runs the configured test and build commands and any enabled gates, and records exit codes and logs.
4. **Review.** A fresh session receives the plan, the diff and the check output, never the implementer's conversation. Only findings that violate a stated requirement, break existing behavior or tests, or add a security hole block the run and go to a repair round. The mode caps repair rounds (`quick` allows one), and `repairRounds` in the config sets the upper limit. Anything else (hardening beyond the task, style, refactoring ideas) is reported as a recommendation and does not block.
5. **Deliver.** Verified commits land on a local `kodo/<run-id>` branch for you to merge. With delivery enabled, Kodo pushes, opens a PR, waits for the required checks and merges it, and can cut a release.

Every step is written to a local SQLite store and an audit log, so a run can be inspected and resumed.

## Configuration

`kodo init` writes `kodo.config.json` with every default spelled out. The keys you usually change:

```json
{
  "client": "codex",
  "commands": { "test": [{ "command": "npm", "args": ["test"] }], "build": [] },
  "delivery": { "enabled": false }
}
```

`client` is the default for `kodo run` (`--client` overrides it). Add `"executionMode": "quick"` only if you want to fix the mode; without it Kodo chooses per task.

Optional services (Gemini analysis, Jev assessment, research providers) use their own keys from the environment. Kodo works without them; keys never go into Git, prompts or worker logs.

## Advanced

These work and are tested, but are not needed to get started:

- `kodo benchmark run|resume|report`: reproduce the benchmark with your own client and model.
- Execution presets, skills and the 13 pinned default skills installed by `kodo init` ([catalog](docs/ru/DEFAULT-SKILLS.md)).
- `kodo quality`, `kodo ci` and `kodo architecture`: language-aware quality profiles, tiered CI planning and an architecture boundary gate.
- Rust and Cargo workspaces: scoped Cargo checks and blueprint support.
- **Experimental:** the Project Director and wave factory for large multi-task projects, remote SSH/T3 workers, and the gate arbiter. They have not been validated on a large pilot yet and may change.

## Documentation

- [Quickstart](docs/QUICKSTART.md) (bash and PowerShell)
- [Benchmark method](docs/BENCHMARK.md)
- [Full documentation in Russian](docs/ru/README.md): runtime, modes, security gates, delivery, architecture decisions
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security policy](.github/SECURITY.md)

## Feedback

Kodo 2.0 is new. Setup trouble, wrong reviews and confusing output are all useful: open an issue or comment on the pinned **Feedback for 2.0** issue.

## License

Kodo is licensed under the [Apache License 2.0](LICENSE). The bundled default skills keep their upstream licenses (MIT, and CC-BY-SA-4.0 for `differential-review`); see [THIRD_PARTY.md](THIRD_PARTY.md).
