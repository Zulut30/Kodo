# Third-party components

Kodo's own code and documentation are licensed under the [Apache License 2.0](LICENSE). The default agent skills below are adapted from upstream projects and stay under their original licenses. Where upstream ships a LICENSE file, the skill keeps its text in `skills/<name>/references/upstream/LICENSE.upstream`, and the pinned revisions are recorded in [third-party-skills.lock.json](third-party-skills.lock.json).

| Skill | Upstream | Revision | License | License source |
| --- | --- | --- | --- | --- |
| `skills/architecture-patterns` | [wshobson/agents](https://github.com/wshobson/agents) | `7e2fb559cf4b` | MIT | [LICENSE](https://github.com/wshobson/agents/blob/7e2fb559cf4b824b27f1fec49fe88f7511066d26/LICENSE) |
| `skills/architecture-decision-records` | [wshobson/agents](https://github.com/wshobson/agents) | `7e2fb559cf4b` | MIT | [LICENSE](https://github.com/wshobson/agents/blob/7e2fb559cf4b824b27f1fec49fe88f7511066d26/LICENSE) |
| `skills/monorepo-management` | [wshobson/agents](https://github.com/wshobson/agents) | `7e2fb559cf4b` | MIT | [LICENSE](https://github.com/wshobson/agents/blob/7e2fb559cf4b824b27f1fec49fe88f7511066d26/LICENSE) |
| `skills/e2e-testing-patterns` | [wshobson/agents](https://github.com/wshobson/agents) | `7e2fb559cf4b` | MIT | [LICENSE](https://github.com/wshobson/agents/blob/7e2fb559cf4b824b27f1fec49fe88f7511066d26/LICENSE) |
| `skills/subagent-driven-development` | [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05b` | MIT | [LICENSE](https://github.com/obra/superpowers/blob/2ce8aa15d05bd57213e6f746f953aafb7ded7a8b/LICENSE) |
| `skills/systematic-debugging` | [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05b` | MIT | [LICENSE](https://github.com/obra/superpowers/blob/2ce8aa15d05bd57213e6f746f953aafb7ded7a8b/LICENSE) |
| `skills/test-driven-development` | [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05b` | MIT | [LICENSE](https://github.com/obra/superpowers/blob/2ce8aa15d05bd57213e6f746f953aafb7ded7a8b/LICENSE) |
| `skills/using-git-worktrees` | [obra/superpowers](https://github.com/obra/superpowers) | `2ce8aa15d05b` | MIT | [LICENSE](https://github.com/obra/superpowers/blob/2ce8aa15d05bd57213e6f746f953aafb7ded7a8b/LICENSE) |
| `skills/differential-review` | [trailofbits/skills](https://github.com/trailofbits/skills) | `d016e08cc740` | CC-BY-SA-4.0 | [LICENSE](https://github.com/trailofbits/skills/blob/d016e08cc7408ecb1853a299d06d4a56e363ad5e/LICENSE) |
| `skills/react-best-practices` | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `1a2c79d4e6c4` | MIT | [README.md](https://github.com/vercel-labs/agent-skills/blob/1a2c79d4e6c4a2283dc2c614b6538cbe1ed5ca62/README.md) |
| `skills/composition-patterns` | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `1a2c79d4e6c4` | MIT | [README.md](https://github.com/vercel-labs/agent-skills/blob/1a2c79d4e6c4a2283dc2c614b6538cbe1ed5ca62/README.md) |
| `skills/ce-compound` | [EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin) | `77cc431daaeb` | MIT | [LICENSE](https://github.com/EveryInc/compound-engineering-plugin/blob/77cc431daaebea7ee9f33ac530a66eec5404572b/LICENSE) |
| `skills/spec-kit` | [github/spec-kit](https://github.com/github/spec-kit) | `882e42e15b10` | MIT | [LICENSE](https://github.com/github/spec-kit/blob/882e42e15b10f71c21f1140173a449118098e8fa/LICENSE) |

## Compatibility notes

- **MIT** components are compatible with Apache-2.0 distribution. Their copyright and permission notices are preserved in the upstream license files.
- **CC-BY-SA-4.0** applies to `skills/differential-review` only. That skill, including Kodo's adaptations of it, remains under CC-BY-SA-4.0 with attribution to [Trail of Bits](https://github.com/trailofbits/skills). It is a separate document bundled alongside the Apache-2.0 code, not part of the code itself. The Apache-2.0 license does not apply to it, and redistributions of that skill must keep the CC-BY-SA-4.0 terms.
- The vercel-labs skills declare MIT in the upstream README rather than a LICENSE file; the README link above is the license source recorded at the pinned revision.

## Runtime dependencies

npm dependencies (`@modelcontextprotocol/sdk`, `acorn`, `ajv`, `smol-toml`) are installed from the npm registry under their own licenses (MIT, BSD-3-Clause) and are not vendored in this repository.
