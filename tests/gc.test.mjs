import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../cli/index.mjs', import.meta.url));
test('GC plans without mutations, applies clean removals, and protects dirty, active and unmerged work', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'primary');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  git('commit', '--allow-empty', '-m', 'base');
  for (const name of ['clean', 'dirty', 'active', 'missing', 'ignored']) {
    git('worktree', 'add', '-b', name, path.join(temp, name));
  }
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
  const invoke = (...args) =>
    spawnSync(process.execPath, [cli, 'gc', '--project', repo, '--json', ...args], { cwd, encoding: 'utf8' });
  const run = (...args) => {
    const p = invoke(...args);
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  for (const flags of [['--apply', '--oops'], ['--apply', '--apply'], ['--branches', '--branches'], ['--project']]) {
    assert.equal(invoke(...flags).status, 1);
  }
  const plan = run();
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.mode, 'dry-run');
  assert.deepEqual(plan.worktrees.removed, []);
  assert.deepEqual(plan.branches.removed, []);
  assert.ok(plan.worktrees.removable.some(row => row.path.endsWith('clean')));
  assert.ok(plan.worktrees.skipped.some(row => row.path.endsWith('dirty') && row.reason === 'dirty'));
  assert.ok(existsSync(path.join(temp, 'clean')));
  assert.equal(git('rev-parse', 'merged'), git('rev-parse', 'main'));
  assert.equal(run('--refs').refs.count, 1);
  const branchesOnly = run('--branches');
  assert.ok(branchesOnly.branches.skipped.some(row => row.name === 'clean' && row.reason === 'protected'));
  assert.deepEqual(branchesOnly.worktrees.removable, []);
  const applied = run('--apply');
  assert.equal(applied.mode, 'apply');
  assert.ok(applied.branches.removed.some(row => row.name === 'merged'));
  assert.ok(applied.worktrees.removed.some(row => row.path.endsWith('missing')));
  assert.equal(existsSync(path.join(temp, 'clean')), false);
  for (const name of ['primary', 'active', 'ignored', 'dirty']) assert.ok(existsSync(path.join(temp, name, '.git')));
  const branches = git('branch', '--format=%(refname:short)').split(/\r?\n/);
  for (const name of ['dirty', 'main', 'active', 'ignored', 'unmerged', 'stable']) assert.ok(branches.includes(name));
  assert.ok(!branches.includes('merged'));
  git('rev-parse', 'refs/kodo/transport/test');
});
