# Security policy

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/Zulut30/Kodo/security/advisories/new), not in public issues. Include the Kodo version, the client (Codex or Claude Code), your OS and steps to reproduce. Never include real API keys or tokens.

Kodo runs Codex and Claude Code only through their signed-in official clients. It never asks for GPT or Claude API keys, and keys for optional services (Gemini, Jev, research providers) stay outside Git, prompts, workers and logs. The design of the security gates (Semgrep, Gitleaks) is described in [docs/ru/SECURITY.md](../docs/ru/SECURITY.md) (Russian).

Supported versions: the latest 2.x release.
