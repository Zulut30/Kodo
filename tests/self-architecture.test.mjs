import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readArchitectureGraph } from '../runtime/architecture-graph.mjs';
import { evaluateArchitecture, validateArchitecturePolicy } from '../runtime/architecture-policy.mjs';
const project = fileURLToPath(new URL('../', import.meta.url));
test('Kodo product modules respect ESM boundaries and declare the exports of each cross-layer entry', async () => {
  const config = JSON.parse(await readFile(new URL('../kodo.config.json', import.meta.url), 'utf8'));
  assert.equal(config.architecture?.enabled, true, 'Kodo must run its own Architecture Guardian');
  const policy = validateArchitecturePolicy(
    JSON.parse(await readFile(new URL('../architecture.policy.json', import.meta.url), 'utf8')),
  );
  assert.deepEqual(policy.productRoots, ['adapters', 'cli', 'runtime']);
  assert.deepEqual(policy.layers, { adapters: [], cli: ['adapters', 'runtime'], runtime: ['adapters'] });
  assert.equal(policy.cycles, 'forbid');
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim();
  const graph = await readArchitectureGraph({ project, headSha, policy });
  assert.deepEqual(graph.unsupported, []);
  assert.deepEqual(evaluateArchitecture({ policy, graph }).findings, []);
  const registry = JSON.parse(await readFile(new URL('../architecture.contracts.json', import.meta.url), 'utf8'));
  for (const module of policy.modules)
    for (const entry of module.public) {
      const node = graph.nodes.find(n => n.path === entry);
      assert.deepEqual(
        registry.contracts.find(c => c.entry === entry && c.module === module.id)?.exports,
        node?.exports,
        entry,
      );
    }
});
