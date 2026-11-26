import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { collectGarbage } from '../runtime/gc.mjs';
import { Store } from '../runtime/store.mjs';
const cli = fileURLToPath(new URL('../cli/index.mjs', import.meta.url));
function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  git('commit', '--allow-empty', '-m', 'base');
  return git;
}
test('GC plans without mutations, guards recent and unmerged worktrees, and applies clean removals', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'primary');
  const kodoHome = path.join(temp, 'empty-kodo-home');
  const git = initRepo(repo);
  for (const name of ['clean', 'dirty', 'active', 'missing', 'ignored', 'unmerged-wt']) {
    git('worktree', 'add', '-b', name, path.join(temp, name));
  }
  execFileSync('git', ['commit', '--allow-empty', '-m', 'unmerged-work'], {
    cwd: path.join(temp, 'unmerged-wt'),
    stdio: 'ignore',
  });
  rmSync(path.join(temp, 'missing'), { recursive: true });
  writeFileSync(path.join(temp, 'dirty', 'new'), 'keep');
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'private.txt\n');
  writeFileSync(path.join(temp, 'ignored', 'private.txt'), 'keep');
  git('switch', '-c', 'unmerged');
  git('commit', '--allow-empty', '-m', 'unique');
  git('switch', 'main');
  git('branch', 'merged');
  git('branch', 'stable');
  git('config', 'init.defaultBranch', 'stable');
  git('update-ref', 'refs/kodo/transport/test', 'HEAD');
  const cwd = path.join(temp, 'active', 'sub');
  mkdirSync(cwd);
  const env = { ...process.env, KODO_HOME: kodoHome };
  const invoke = (...args) =>
    spawnSync(process.execPath, [cli, 'gc', '--project', repo, '--json', ...args], { cwd, env, encoding: 'utf8' });
  const run = (...args) => {
    const p = invoke(...args);
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  for (const flags of [
    ['--apply', '--oops'],
    ['--apply', '--apply'],
    ['--branches', '--branches'],
    ['--project'],
    ['--min-age-minutes'],
    ['--min-age-minutes', '-1'],
    ['--min-age-minutes', 'abc'],
  ]) {
    assert.equal(invoke(...flags).status, 1);
  }
  const defaultPlan = run();
  assert.equal(defaultPlan.schemaVersion, 1);
  assert.equal(defaultPlan.mode, 'dry-run');
  assert.equal(defaultPlan.minAgeMinutes, 60);
  assert.ok(defaultPlan.worktrees.skipped.some(row => row.path.endsWith('clean') && row.reason === 'recent'));
  assert.ok(defaultPlan.branches.skipped.some(row => row.name === 'clean' && row.reason === 'protected'));
  assert.equal(existsSync(path.join(kodoHome, 'state.sqlite')), false, 'gc must not create SQLite state');

  const plan = run('--min-age-minutes', '0');
  assert.equal(plan.mode, 'dry-run');
  assert.deepEqual(plan.worktrees.removed, []);
  assert.deepEqual(plan.branches.removed, []);
  assert.ok(plan.worktrees.removable.some(row => row.path.endsWith('clean')));
  assert.ok(plan.worktrees.skipped.some(row => row.path.endsWith('dirty') && row.reason === 'dirty'));
  assert.ok(plan.worktrees.skipped.some(row => row.path.endsWith('unmerged-wt') && row.reason === 'unmerged'));
  assert.ok(existsSync(path.join(temp, 'clean')));
  assert.equal(run('--refs').refs.count, 1);
  const branchesOnly = run('--branches', '--min-age-minutes', '0');
  assert.ok(branchesOnly.branches.skipped.some(row => row.name === 'clean' && row.reason === 'protected'));
  assert.deepEqual(branchesOnly.worktrees.removable, []);

  const applied = run('--apply', '--min-age-minutes', '0');
  assert.equal(applied.mode, 'apply');
  assert.deepEqual(applied.worktrees.failed, []);
  assert.deepEqual(applied.branches.failed, []);
  assert.ok(applied.branches.removed.some(row => row.name === 'merged'));
  assert.ok(applied.branches.removed.some(row => row.name === 'clean'));
  assert.ok(applied.worktrees.removed.some(row => row.path.endsWith('missing')));
  assert.equal(existsSync(path.join(temp, 'clean')), false);
  for (const name of ['primary', 'active', 'ignored', 'dirty', 'unmerged-wt'])
    assert.ok(existsSync(path.join(temp, name, '.git')));
  const branches = git('branch', '--format=%(refname:short)').split(/\r?\n/);
  for (const name of ['dirty', 'main', 'active', 'ignored', 'unmerged', 'unmerged-wt', 'stable'])
    assert.ok(branches.includes(name));
  assert.ok(!branches.includes('merged'));
  git('rev-parse', 'refs/kodo/transport/test');
});

function partialCleanupFixture(t) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-partial-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'primary');
  const stateHome = path.join(temp, 'state');
  const git = initRepo(repo);
  const live = path.join(temp, 'clean');
  const stale = path.join(temp, 'stale');
  git('worktree', 'add', '-b', 'clean', live);
  git('worktree', 'add', '-b', 'stale', stale);
  rmSync(stale, { recursive: true });
  return { temp, repo, stateHome, git, live, stale };
}

test('GC reports pending stale metadata when a protected stale checkout prevents prune', t => {
  const { temp, repo, stateHome, git, live, stale } = partialCleanupFixture(t);
  const active = path.join(temp, 'active');
  git('worktree', 'add', '-b', 'kodo/active', active);
  const store = new Store(stateHome);
  store.createRun({ id: 'active', project: repo, cwd: active, branch: 'kodo/active', state: 'executing' });
  store.db.close();
  rmSync(active, { recursive: true });
  const r = spawnSync(
    process.execPath,
    [cli, 'gc', '--project', repo, '--worktrees', '--apply', '--min-age-minutes', '0', '--json'],
    {
      cwd: repo,
      env: { ...process.env, KODO_HOME: stateHome },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  const { worktrees } = JSON.parse(r.stdout);
  assert.equal(r.status, 1);
  assert.deepEqual(
    worktrees.removed.map(row => row.path),
    [live],
  );
  assert.deepEqual(
    worktrees.failed.map(row => row.path),
    [stale],
  );
  assert.ok(worktrees.skipped.some(row => row.path === active && row.reason === 'active-run'));
  assert.match(git('worktree', 'list', '--porcelain'), /branch refs\/heads\/kodo\/active/);
  assert.match(git('worktree', 'list', '--porcelain'), /branch refs\/heads\/stale/);
});

test('GC preserves completed removals when Git cannot refresh the prune inventory', async t => {
  const { repo, stateHome, live, stale } = partialCleanupFixture(t);
  const spawn = childProcess.spawnSync;
  let inventories = 0;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'git' && args.includes('worktree') && args.includes('list') && ++inventories === 2)
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { worktrees } = await collectGarbage({
    project: repo,
    stateHome,
    worktrees: true,
    apply: true,
    minAgeMinutes: 0,
  });
  assert.equal(inventories, 2);
  assert.deepEqual(
    worktrees.removed.map(row => row.path),
    [live],
  );
  assert.deepEqual(
    worktrees.failed.map(row => row.path),
    [stale],
  );
  assert.equal(existsSync(live), false);
});

test('GC deletes merged branches cleanly when HEAD lags behind base or branches track an upstream', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-lag-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const remote = path.join(temp, 'remote.git');
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  const repo = path.join(temp, 'primary');
  const kodoHome = path.join(temp, 'kodo-home');
  const git = initRepo(repo);
  git('remote', 'add', 'origin', remote);
  git('branch', 'lagging-head');
  git('commit', '--allow-empty', '-m', 'main-advance');
  git('push', '-u', 'origin', 'main');
  git('branch', 'merged2');
  git('branch', 'we#ird-é');
  git('worktree', 'add', '-b', 'spaced', path.join(temp, 'wt with space'));
  // Give merged2 an upstream that points to a distinct commit so `git branch -d` would refuse.
  git('checkout', '-b', 'upstream-only', 'lagging-head');
  git('commit', '--allow-empty', '-m', 'remote-diverge');
  git('push', 'origin', 'upstream-only:refs/heads/merged2');
  git('branch', '--set-upstream-to=origin/merged2', 'merged2');
  // Leave primary checkout on a branch lagging behind main.
  git('checkout', 'lagging-head');
  git('branch', '-D', 'upstream-only');

  const env = { ...process.env, KODO_HOME: kodoHome };
  const result = spawnSync(
    process.execPath,
    [cli, 'gc', '--project', repo, '--apply', '--min-age-minutes', '0', '--json'],
    { cwd: repo, env, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.worktrees.failed, []);
  assert.deepEqual(report.branches.failed, []);
  assert.ok(report.worktrees.removed.some(row => row.path.endsWith('wt with space')));
  for (const name of ['merged2', 'spaced', 'we#ird-é'])
    assert.ok(
      report.branches.removed.some(row => row.name === name),
      `expected ${name} removed`,
    );
  const remaining = git('branch', '--format=%(refname:short)').split(/\r?\n/);
  assert.ok(remaining.includes('main'));
  assert.ok(remaining.includes('lagging-head'));
  assert.ok(!remaining.includes('merged2'));
});

test('GC protects active Kodo runs, task markers without terminal state, and fails closed on unreadable state', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-runs-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'primary');
  const kodoHome = path.join(temp, 'kodo-home');
  const git = initRepo(repo);

  const activeWt = path.join(temp, 'run-active');
  const leasedWt = path.join(temp, 'run-leased');
  const doneWt = path.join(temp, 'run-done');
  const orphanMarkerWt = path.join(temp, 'run-orphan-marker');
  git('worktree', 'add', '-b', 'kodo/run-active', activeWt);
  git('worktree', 'add', '-b', 'kodo/run-leased', leasedWt);
  git('worktree', 'add', '-b', 'kodo/run-done', doneWt);
  git('worktree', 'add', '-b', 'kodo/run-orphan', orphanMarkerWt);

  const adminOf = wt => execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: wt, encoding: 'utf8' }).trim();
  writeFileSync(path.join(adminOf(doneWt), 'kodo-task-worktree'), 'run-done:1:2:3');
  writeFileSync(path.join(adminOf(orphanMarkerWt), 'kodo-task-worktree'), 'run-unknown:1:2:3');

  const store = new Store(kodoHome);
  store.createRun({ id: 'run-active', project: repo, cwd: activeWt, branch: 'kodo/run-active', state: 'executing' });
  store.createRun({ id: 'run-leased', project: repo, cwd: leasedWt, branch: 'kodo/run-leased', state: 'succeeded' });
  store.acquireLease('run:run-leased', 'worker', { ttlMs: 60000 });
  store.createRun({ id: 'run-done', project: repo, cwd: doneWt, branch: 'kodo/run-done', state: 'succeeded' });
  store.db.close();

  const env = { ...process.env, KODO_HOME: kodoHome };
  const applied = spawnSync(
    process.execPath,
    [cli, 'gc', '--project', repo, '--apply', '--min-age-minutes', '0', '--json'],
    { cwd: repo, env, encoding: 'utf8' },
  );
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  const report = JSON.parse(applied.stdout);
  assert.ok(report.worktrees.skipped.some(row => row.path.endsWith('run-active') && row.reason === 'active-run'));
  assert.ok(report.worktrees.skipped.some(row => row.path.endsWith('run-leased') && row.reason === 'active-run'));
  assert.ok(
    report.worktrees.skipped.some(row => row.path.endsWith('run-orphan-marker') && row.reason === 'active-run'),
  );
  assert.ok(report.worktrees.removed.some(row => row.path.endsWith('run-done')));
  assert.ok(existsSync(activeWt));
  assert.ok(existsSync(leasedWt));
  assert.ok(existsSync(orphanMarkerWt));
  assert.equal(existsSync(doneWt), false);
  assert.ok(report.branches.skipped.some(row => row.name === 'kodo/run-active' && row.reason === 'active-run'));
  assert.ok(report.branches.skipped.some(row => row.name === 'kodo/run-leased' && row.reason === 'active-run'));

  // Corrupt state.sqlite must fail closed for kodo/* branches and marked worktrees.
  writeFileSync(path.join(kodoHome, 'state.sqlite'), 'not a sqlite database');
  const corrupt = spawnSync(process.execPath, [cli, 'gc', '--project', repo, '--min-age-minutes', '0', '--json'], {
    cwd: repo,
    env,
    encoding: 'utf8',
  });
  assert.equal(corrupt.status, 0, corrupt.stderr);
  const corruptReport = JSON.parse(corrupt.stdout);
  assert.ok(
    corruptReport.worktrees.skipped.some(
      row => row.path.endsWith('run-active') && row.reason === 'active-run-unverified',
    ),
  );
  assert.ok(
    corruptReport.branches.skipped.some(
      row => row.name === 'kodo/run-active' && row.reason === 'active-run-unverified',
    ),
  );
});
