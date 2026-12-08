# kodo-demo

A tiny dependency-free HTTP service with two realistic bugs, used to record the Kodo demo. Node.js 24 only.

## Try it

bash:

```bash
cp -R examples/kodo-demo /tmp/kodo-demo && cd /tmp/kodo-demo
git init -b main && git add -A && git commit -m "Demo baseline"
npm test
kodo init
kodo doctor --client codex --mode quick
kodo run "$(sed -n '/^## 1/,/^## 2/p' TASKS.md | sed -n '/^```text/,/^```/p' | sed '1d;$d')" --client codex --mode standard
```

PowerShell:

```powershell
Copy-Item -Recurse examples/kodo-demo $env:TEMP/kodo-demo; Set-Location $env:TEMP/kodo-demo
git init -b main; git add -A; git commit -m "Demo baseline"
npm test
kodo init
kodo doctor --client codex --mode quick
kodo run "Bug report: GET /users?page=2&limit=10 returns users 21-23 instead of users 11-20 ..." --client codex --mode standard
```

Use `--client claude-code` for Claude Code. Then `kodo status <id>` shows the plan, checks and review, and `kodo audit <id>` shows the full evidence.

The tasks and what each one demonstrates are in [TASKS.md](TASKS.md).
