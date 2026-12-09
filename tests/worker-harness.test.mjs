import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, harnessOf } from '../runtime/config.mjs';
import { sessionInvocation } from '../runtime/providers.mjs';
import { minimalGuidance, sessionHarness } from '../runtime/worker-harness.mjs';
import { captureSessions } from './helpers/harness-snapshot.mjs';
import { fixture } from './helpers/mode-engine-fixture.mjs';

// Captured from the engine before the harness profile existed; `full` must stay byte-identical.
const golden = JSON.parse(await readFile(new URL('./fixtures/harness-full-snapshot.json', import.meta.url), 'utf8'));

test('The full harness keeps every session prompt and client argument byte-identical to the snapshot', async t => {
  for (const mode of ['quick', 'standard']) {
    const implicit = await captureSessions(t, { mode });
    assert.deepEqual(implicit, golden[mode], `${mode}: default harness`);
    const explicit = await captureSessions(t, { mode, harness: 'full' });
    assert.deepEqual(explicit, golden[mode], `${mode}: --harness full`);
  }
});

test('The minimal harness changes only executor sessions: a short brief and Claude Code Bash,Read', async t => {
  const minimal = await captureSessions(t, { mode: 'quick', harness: 'minimal' });
  assert.equal(minimal.state, 'succeeded');
  assert.deepEqual(
    minimal.sessions.map(session => session.stage),
    golden.quick.sessions.map(session => session.stage),
  );
  for (const [index, session] of minimal.sessions.entries()) {
    const full = golden.quick.sessions[index];
    assert.deepEqual(session.codex, full.codex, `${session.stage}: Codex arguments are unchanged`);
    if (session.stage !== 'worker') {
      assert.deepEqual(session, full, `${session.stage}: planner and reviewer keep the full harness`);
      continue;
    }
    const tools = session.claude[session.claude.indexOf('--tools') + 1];
    assert.equal(tools, 'Bash,Read');
    assert.match(session.prompt, /^Kodo worker \(minimal harness\)/);
    assert.match(session.prompt, /You have a shell\. rg, the project linters and its test commands are on PATH/);
    assert.match(session.prompt, /Project test commands: <NODE> verify\.mjs\. Build: <NODE> build\.mjs\./);
    assert.match(
      session.prompt,
      /Coordinator contract: your completion report concerns the assigned scoped deliverable/,
    );
    assert.doesNotMatch(session.prompt, /Kodo default engineering skills/, 'no skill texts');
    assert.doesNotMatch(session.prompt, /ripgrep@|semgrep@/, 'no tool catalogue');
    const brief = session.prompt.slice(0, session.prompt.indexOf('Coordinator contract'));
    assert.ok(brief.split('\n').length <= 15, 'the brief stays short');
    assert.ok(session.prompt.length < full.prompt.length / 2);
    // The node contract with the task, acceptance criteria and write scope still follows.
    assert.match(session.prompt, /Set value to one/);
    assert.match(session.prompt, /write scope/);
  }
});

test('A minimal run records skill decisions for audit and keeps its harness on resume', async t => {
  const fx = await fixture(t);
  const run = await fx.engine.create('Set value to one', { project: fx.project, mode: 'quick', harness: 'minimal' });
  assert.equal(run.config.harness, 'minimal');
  const result = await fx.engine.run(run.id);
  assert.equal(result.state, 'succeeded', result.error?.message);
  const saved = fx.store.getRun(run.id);
  assert.equal(harnessOf(saved.config), 'minimal');
  assert.ok(saved.defaultSkills.developer?.skills, 'skill decisions are recorded for the executor stage');
  assert.ok(saved.defaultSkills.review?.skills);
  const full = await fx.engine.create('Set value to one', { project: fx.project, mode: 'quick', harness: 'full' });
  assert.equal(Object.hasOwn(full.config, 'harness'), false, 'a full run stores the config it always had');
});

test('Harness configuration and invocation reject unknown profiles; sessions outside executors stay full', () => {
  assert.equal(harnessOf(normalizeConfig({})), 'full');
  assert.equal(harnessOf(normalizeConfig({ harness: 'minimal' })), 'minimal');
  assert.throws(() => normalizeConfig({ harness: 'tiny' }), /harness/);
  assert.throws(() => sessionInvocation({ client: 'codex', cwd: process.cwd(), harness: 'tiny' }), /обвязки/);
  const reviewer = sessionInvocation({ client: 'claude-code', cwd: process.cwd(), readOnly: true, harness: 'minimal' });
  assert.equal(reviewer.args[reviewer.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  const run = { config: { harness: 'minimal', commands: { test: [], build: [] } } };
  assert.equal(sessionHarness(run, 'developer', {}), 'minimal');
  assert.equal(sessionHarness(run, 'repair', {}), 'minimal');
  assert.equal(sessionHarness(run, 'plan', {}), 'full');
  assert.equal(sessionHarness(run, 'review', { readOnly: true }), 'full');
  assert.equal(sessionHarness({ config: {} }, 'developer', {}), 'full');
  assert.match(minimalGuidance(run, '/work'), /Project test commands: none configured\. Build: none configured\./);
});

test('The CLI accepts --harness only for run and only with a known profile', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kodo-harness-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = new URL('../cli/index.mjs', import.meta.url);
  const run = args =>
    spawnSync(process.execPath, [fileURLToPath(cli), ...args], {
      cwd: directory,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, KODO_HOME: path.join(directory, 'state') },
    });
  const invalid = run(['run', 'Task', '--client', 'codex', '--harness', 'tiny']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid harness/);
  const elsewhere = run(['doctor', '--client', 'codex', '--harness', 'minimal']);
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /неприменим/i);
});
