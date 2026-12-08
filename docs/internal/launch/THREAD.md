# Launch copy (drafts)

All numbers in `[brackets]` come from the published benchmark report only. Do not round in Kodo's favour, and keep the slower-wall-clock trade-off in tweet 5. Proofread by a native speaker or at least two people before posting.

## Pre-launch posts

**Dec 22 — build in public**

> Coding agents grade their own homework. They say "done", skip the tests, and the diff touches files nobody asked for.
>
> I'm building Kodo: it makes Claude Code and Codex plan first, work in an isolated git worktree, run your real tests, and get reviewed by a fresh agent that never saw the implementation. Same subscription, no API keys.
>
> [screenshot: review report flagging a missing 400 case]

**Jan 8 — GIF**

> The agent said the cache race was fixed. The independent reviewer disagreed: a failed load was cached forever, and a stale load could overwrite a newer value. [GIF]

**Jan 15 — announcement**

> On Tuesday I'm opening Kodo 2.0: plan → worktree → your tests → independent review → PR, for Claude Code and Codex, on the subscription you already pay for.

## Launch thread — Tuesday, January 19, 16:00 Warsaw

1. I built Kodo: an orchestrator that makes Claude Code and Codex plan, test and get an independent review before anything is merged. Runs on your existing subscription — no API keys. 🧵 [video 60–90 s]
2. The problem: a coding agent grades its own homework. It says "done", tests are skipped, the diff touches files it shouldn't.
3. Kodo splits the work: plan → isolated git worktree → your real test/build commands → a fresh reviewer that never saw the implementation → PR. [review GIF]
4. Benchmark: 8 realistic tasks (Express bug, SQL injection, a cache race, a 3-file refactor…) × 2 clients × 3 repeats, scored by a hidden oracle the model never sees. Kodo vs plain client: [metric] [X]% vs [Y]%. Raw data and method in the repo. [chart]
5. What it costs: [median extra wall-clock] more per task. Honest trade-off: for a one-line CSS change, just use the client directly.
6. Also inside: resumable runs, Semgrep and Gitleaks gates, a full audit of every run.
7. Install: `npx @zulut30/kodo init`. Apache-2.0, Node 24. Feedback welcome — link in the reply.

Reply to tweet 1: `https://github.com/Zulut30/Kodo` and the pinned "Feedback for 2.0" issue.

## Show HN — 16:30

**Title:** Show HN: Kodo – plan, test and review loop for Claude Code and Codex

> Kodo is a CLI that wraps the official Claude Code and Codex clients (it uses your signed-in subscription, never an API key) and runs every task through the same loop: a plan with explicit write scopes, an isolated git worktree per task, your project's real test and build commands, optional Semgrep/Gitleaks gates, and a review by a fresh agent session that only sees the diff, the plan and the check output. Runs are resumable and fully audited.
>
> I benchmarked it against the plain client on 8 small but realistic tasks with a hidden oracle (the model never sees it) and a scope check (did it touch only the files it was allowed to?). Results: [numbers], [N] trials, raw data in the repo. It is slower: [numbers]. For tiny edits the plain client is the better tool.
>
> Not in this release: the multi-machine "wave factory" and remote workers are experimental and hidden from the README.
>
> Happy to answer questions about the method, the failure cases, or why the reviewer is a separate session.

## Reddit (evening): r/ClaudeAI, r/ChatGPTCoding

**Title:** I made Claude Code / Codex plan, test and get an independent review before merging — benchmark inside

Body: tweets 2–5 as prose, the chart, install line, and an explicit "where Kodo is not worth it" paragraph.

## Russian (Telegram Manacost, Habr next day)

Telegram: short version of tweets 1–4 with the chart. Habr article outline: problem → loop → benchmark method (hidden oracle, scope, pairs) → results with failures → cost → what is experimental → how to try.

## Follow-up post — one week later

What broke for users, what was fixed in 2.0.x, stars and installs (observed numbers only), and one new benchmark number if available.
