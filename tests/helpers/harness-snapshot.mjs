// Captures what an offline quick run sends to the native clients: every session prompt and the
// client arguments it would produce for Codex and Claude Code. Paths, ids, hashes and times are
// normalized so the snapshot is stable across machines and runs.
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { sessionInvocation } from '../../runtime/providers.mjs';
import { fixture } from './mode-engine-fixture.mjs';

function normalizer(roots, bundle) {
  // The Kodo checkout (the skill bundle root) differs per machine and CI runner.
  const bundles = [
    ...new Set(bundle.flatMap(root => [root, root.replaceAll('\\', '/'), JSON.stringify(root).slice(1, -1)])),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const variants = [
    ...new Set(roots.flatMap(root => [root, root.replaceAll('\\', '/'), JSON.stringify(root).slice(1, -1)])),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return text => {
    let value = String(text);
    for (const node of [
      process.execPath,
      process.execPath.replaceAll('\\', '/'),
      JSON.stringify(process.execPath).slice(1, -1),
    ])
      value = value.split(node).join('<NODE>');
    for (const root of bundles) value = value.split(root).join('<BUNDLE>');
    for (const root of variants) value = value.split(root).join('<ROOT>');
    return value
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
      .replace(/\b[0-9a-f]{32,64}\b/gi, '<HASH>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<TIME>')
      .replace(/kodo-provider-[A-Za-z0-9]+/g, 'kodo-provider-<TMP>')
      .replace(/\\\\|\\/g, '/');
  };
}

export async function captureSessions(t, { mode = 'quick', harness, config = {} } = {}) {
  const fx = await fixture(t, { config });
  // Installed tools differ per machine; the snapshot pins the prompt with none resolved.
  fx.engine.resolveWorkerTools = async (_cwd, { rtk = true } = {}) =>
    (rtk ? ['ripgrep', 'rtk'] : ['ripgrep']).map(id => ({ id, ready: false }));
  const run = await fx.engine.create('Set value to one', {
    project: fx.project,
    mode,
    ...(harness ? { harness } : {}),
  });
  const result = await fx.engine.run(run.id);
  const roots = [fx.root, await realpath(fx.root), os.tmpdir(), await realpath(os.tmpdir()), os.homedir()];
  const checkout = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
  const normalize = normalizer(roots, [checkout, await realpath(checkout)]);
  const sessions = fx.sessions.map(request => {
    const stage = request.schema.properties.tasks ? 'plan' : request.schema.properties.passed ? 'review' : 'worker';
    const args = client =>
      sessionInvocation({
        ...request,
        client,
        schemaPath: request.schema ? '<SCHEMA>' : undefined,
      })
        // The Windows sandbox backend is the only platform-specific argument.
        .args.filter(
          (arg, index, all) => arg !== 'windows.sandbox="elevated"' && all[index + 1] !== 'windows.sandbox="elevated"',
        )
        .map(normalize);
    return {
      stage,
      readOnly: request.readOnly === true,
      effort: request.effort ?? null,
      prompt: normalize(request.prompt),
      codex: args('codex'),
      claude: args('claude-code'),
    };
  });
  return { state: result.state, sessions };
}
