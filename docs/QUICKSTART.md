# Quickstart

Five minutes from zero to a reviewed change. You need Node.js 24, Git, and the official Claude Code (`claude`) or Codex (`codex`) client signed in with your subscription. Kodo never asks for a GPT or Claude API key.

## 1. Install

From npm (recommended):

```bash
npm install -g @zulut30/kodo
kodo registry stats
```

Or run it without installing: replace `kodo` with `npx @zulut30/kodo` in every command below.

### Verified install from a GitHub release

Each [release](https://github.com/Zulut30/Kodo/releases) carries `zulut30-kodo-<version>.tgz`, a `SHA256SUMS` file and a build provenance attestation. The commands below fetch the 2.0 release candidate; drop the tag to get the latest stable release instead.

bash (macOS, Linux):

```bash
gh release download v2.0.0-rc.1 -R Zulut30/Kodo --pattern 'zulut30-kodo-*.tgz' --pattern SHA256SUMS
sha256sum --check SHA256SUMS        # macOS: shasum -a 256 --check SHA256SUMS
gh attestation verify zulut30-kodo-*.tgz -R Zulut30/Kodo
npm install -g ./zulut30-kodo-*.tgz
```

PowerShell (Windows):

```powershell
gh release download v2.0.0-rc.1 -R Zulut30/Kodo --pattern 'zulut30-kodo-*.tgz' --pattern SHA256SUMS
$line = (Get-Content -Raw ./SHA256SUMS).Trim()
if ($line -notmatch '^([0-9a-f]{64})\s+\*?(zulut30-kodo-[0-9A-Za-z.-]+\.tgz)$') { throw 'Unexpected SHA256SUMS' }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Matches[2]).Hash -ne $Matches[1]) { throw 'Checksum mismatch' }
gh attestation verify $Matches[2] -R Zulut30/Kodo
npm install -g "./$($Matches[2])"
```

## 2. Prepare your project

Kodo works in any git repository with at least one commit. Uncommitted changes are left alone, because every task runs in its own worktree.

```bash
cd your-project
kodo init
```

`kodo init` writes `kodo.config.json` and installs the default skills for Claude Code, Codex and OpenCode. Open `kodo.config.json` and set the command that proves your project works. It defaults to `npm test`:

```json
"commands": {
  "test": [{ "command": "npm", "args": ["test"] }],
  "build": [{ "command": "npm", "args": ["run", "build"] }]
}
```

For Rust, use `[{ "command": "cargo", "args": ["test"] }]`. Make sure the command passes from the project root before you start.

## 3. Check the client

bash:

```bash
kodo doctor --client claude-code --mode quick     # or --client codex
```

PowerShell:

```powershell
kodo doctor --client claude-code --mode quick
```

`kodo doctor --live` also starts a real session to confirm the subscription works. It uses a little quota.

## 4. Run a task

bash:

```bash
id=$(kodo run "Fix pagination in GET /users: page is 1-based, invalid values return 400. Add tests." \
  --client claude-code --mode standard --json | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')
kodo status "$id"
kodo audit "$id"
```

PowerShell:

```powershell
$run = kodo run "Fix pagination in GET /users: page is 1-based, invalid values return 400. Add tests." `
  --client claude-code --mode standard --json | ConvertFrom-Json
kodo status $run.id
kodo audit $run.id
```

`kodo status` shows the plan, each node, the check results and the review verdict. `kodo audit` lists every command, diff and decision with hashes. If the run stops on a quota limit or a crash, `kodo resume <id>` continues where it left off.

Verified commits stay on a local branch `kodo/<run-id>`; bring them into your branch with `git merge --ff-only kodo/<run-id>`. `--delivery pr` goes further: it pushes, opens a PR, waits for the required checks and squash-merges it, using your own `gh` login. It needs `repository` and `checks` in `kodo.config.json` and branch protection on the target branch, so start without it.

## 5. Try the demo project

[`examples/kodo-demo`](../examples/kodo-demo) is a tiny HTTP service with two realistic bugs and the exact task prompts used in the demo video. Copy it somewhere outside this repository and follow its README.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `doctor` reports the client as missing | Install the official client and make sure `claude --version` or `codex --version` works in the same terminal |
| `auth` or `quota` error | Sign in again in the client; after a quota limit, run `kodo resume <id>` later |
| Checks fail before any change | Your `commands.test` fails on a clean checkout. Fix the command first |
| The run is slower than the client | Expected: Kodo plans, runs your checks and starts a separate review session. Use the client directly for one-line changes |

More: [benchmark](BENCHMARK.md) · [full documentation in Russian](ru/README.md) · [issues](https://github.com/Zulut30/Kodo/issues)
