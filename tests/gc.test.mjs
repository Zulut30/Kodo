import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectGarbage } from '../runtime/gc.mjs';
import { markTaskWorktree } from '../runtime/project-worktree-gc.mjs';
import { Store } from '../runtime/store.mjs';
import { makeWorktree } from '../runtime/workspace.mjs';

const cli = fileURLToPath(new URL('../cli/index.mjs', import.meta.url));
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const adminOf = cwd => git(cwd, 'rev-parse', '--absolute-git-dir');
const allBranches = repo => git(repo, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split(/\r?\n/);
function initRepo(dir) {
  mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.org');
  writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
}
function oldCheckout(cwd) {
  const admin = adminOf(cwd),
    old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const filename of [cwd, admin, ...['HEAD', 'index', 'gitdir'].map(f => path.join(admin, f))])
    utimesSync(filename, old, old);
}
function fixture(t) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.match(path.basename(temp), /^kodo-gc-/);
    rmSync(temp, { recursive: true, force: true });
  });
  const repo = path.join(temp, 'primary'),
    home = path.join(temp, 'state');
  initRepo(repo);
  const save = operation => {
    const store = new Store(home);
    try {
      return operation(store);
    } finally {
      store.close();
    }
  };
  async function managed(id, { project = repo, state = 'succeeded', branchOnly = false, marked = false } = {}) {
    const worktreeRoot = path.join(temp, 'managed worktrees', id);
    const headSha = git(project, 'rev-parse', 'HEAD');
    const run = save(store =>
      store.createRun({
        id,
        project,
        worktreeRoot,
        cwd: path.join(worktreeRoot, 'integration'),
        branch: 'kodo/' + id,
        state,
        baseSha: headSha,
        headSha,
      }),
    );
    await makeWorktree(project, run.cwd, run.branch, headSha, marked ? { onCreated: () => markTaskWorktree(run) } : {});
    if (branchOnly) git(project, 'worktree', 'remove', '--', run.cwd);
    return run;
  }
  const invoke = (args, cwd = repo) =>
    spawnSync(process.execPath, [cli, 'gc', '--project', repo, '--json', ...args], {
      cwd,
      env: { ...process.env, KODO_HOME: home },
      encoding: 'utf8',
      windowsHide: true,
    });
  const gc = (args = [], cwd = repo) => {
    const result = invoke(args, cwd);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  return { temp, repo, home, save, managed, invoke, gc };
}

test('GC validates its options and never creates missing Kodo state, even for a merged kodo/ branch', t => {
  const { home, repo, gc, invoke } = fixture(t);
  git(repo, 'branch', 'kodo/manual');
  for (const flags of [
    ['--apply', '--oops'],
    ['--apply', '--apply'],
    ['--branches', '--branches'],
    ['--project'],
    ['--min-age-minutes'],
    ['--min-age-minutes', '-1'],
    ['--min-age-minutes', 'abc'],
  ])
    assert.equal(invoke(flags).status, 1);
  for (const flags of [[], ['--apply', '--branches']]) {
    const report = gc(flags);
    assert.deepEqual(report.branches.removable, []);
    assert.ok(report.branches.skipped.some(row => row.name === 'kodo/manual' && row.reason));
    assert.ok(allBranches(repo).includes('kodo/manual'));
    assert.equal(existsSync(home), false);
  }
});

test('Default GC selects only terminal Kodo resources in this project; the apply flags are independent', async t => {
  const { temp, repo, gc, managed, save } = fixture(t);
  const clean = await managed('finished', { marked: true });
  const bookmark = await managed('done-branch', { branchOnly: true });
  const recent = await managed('recent');
  const manual = path.join(temp, 'foreign');
  git(repo, 'worktree', 'add', '-b', 'support/lts', manual);
  for (const name of ['support/bookmark', 'kodo/manual']) git(repo, 'branch', name);
  oldCheckout(manual);
  oldCheckout(clean.cwd);

  const other = path.join(temp, 'other');
  initRepo(other);
  const foreign = await managed('same-name', { project: other });
  // Even the name and recorded tip match the local ref, but this run belongs to another project.
  const otherTip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'branch', foreign.branch, otherTip);
  save(store => store.updateRun(foreign.id, { headSha: otherTip }));
  const protectedNames = ['main', 'support/bookmark', 'support/lts', 'kodo/manual', foreign.branch, recent.branch];

  const dry = gc();
  assert.equal(dry.schemaVersion, 1);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.minAgeMinutes, 60);
  assert.deepEqual(dry.worktrees.removable, [{ path: clean.cwd }]);
  assert.deepEqual(dry.branches.removable, []);
  assert.deepEqual(
    dry.branches.skipped
      .filter(row => row.reason === 'shared-branch')
      .map(row => row.name)
      .sort(),
    [bookmark.branch, clean.branch].sort(),
  );
  for (const name of protectedNames) assert.ok(dry.branches.skipped.some(row => row.name === name && row.reason));
  assert.ok(dry.worktrees.skipped.some(row => row.path === recent.cwd && row.reason === 'recent'));
  assert.ok(dry.worktrees.skipped.some(row => row.path === manual && row.reason));
  assert.deepEqual(dry.worktrees.removed, []);
  assert.deepEqual(dry.branches.removed, []);
  assert.ok(existsSync(clean.cwd));
  assert.ok(allBranches(repo).includes(bookmark.branch));

  const branch = gc(['--branches', '--apply']);
  assert.deepEqual(branch.branches.removed, []);
  assert.equal(git(repo, 'rev-parse', bookmark.branch), bookmark.headSha);
  assert.deepEqual(branch.worktrees.removable, []);
  assert.ok(branch.branches.skipped.some(row => row.name === clean.branch && row.reason === 'protected'));
  const work = gc(['--worktrees', '--apply']);
  assert.deepEqual(work.worktrees.removed, [{ path: clean.cwd }]);
  assert.deepEqual(work.branches.removed, []);
  assert.equal(existsSync(clean.cwd), false);
  assert.ok(allBranches(repo).includes(clean.branch));
  assert.deepEqual(gc(['--apply']).branches.removed, []);
  assert.deepEqual(allBranches(repo).sort(), [...protectedNames, clean.branch, bookmark.branch].sort());
  assert.equal(git(manual, 'branch', '--show-current'), 'support/lts');
});

test('GC consumes checkout ownership and preserves manual replacements at the same path, branch and tip', async t => {
  const { repo, managed, gc } = fixture(t);
  const run = await managed('reuse');
  const apply = ['--worktrees', '--apply', '--min-age-minutes', '0'];
  assert.deepEqual(gc(['--branches', '--apply']).worktrees.removed, []);
  assert.deepEqual(gc(apply).worktrees.removed, [{ path: run.cwd }]);
  git(repo, 'worktree', 'add', run.cwd, run.branch);
  assert.deepEqual(gc(apply).worktrees.removed, [], 'a new checkout at the original path belongs to the user');
  assert.equal(git(run.cwd, 'rev-parse', 'HEAD'), run.headSha);
  git(repo, 'worktree', 'remove', run.cwd);
  git(repo, 'branch', '-d', run.branch);
  git(repo, 'worktree', 'add', '-b', run.branch, run.cwd, run.headSha);
  const repeat = gc(apply);
  assert.deepEqual(repeat.worktrees.removed, []);
  assert.deepEqual(repeat.branches.removed, []);
  assert.equal(git(run.cwd, 'branch', '--show-current'), run.branch);
});

test('GC distinguishes a Kodo checkout of an existing branch and manual replacement before first cleanup', async t => {
  const { repo, managed, gc } = fixture(t);
  git(repo, 'branch', 'kodo/preexisting');
  const borrowed = await managed('preexisting');
  const replaced = await managed('before-first-gc', { branchOnly: true });
  git(repo, 'update-ref', '-d', 'refs/heads/' + replaced.branch);
  git(repo, 'worktree', 'add', '-b', replaced.branch, replaced.cwd, replaced.headSha);
  await makeWorktree(repo, replaced.cwd, replaced.branch, replaced.baseSha); // resume a registered checkout
  const result = gc(['--worktrees', '--apply', '--min-age-minutes', '0']);
  assert.deepEqual(result.worktrees.removed, [{ path: borrowed.cwd }]);
  assert.deepEqual(result.branches.removed, []);
  git(repo, 'worktree', 'remove', replaced.cwd);
  assert.equal(git(repo, 'rev-parse', replaced.branch), replaced.headSha);
  assert.equal(git(repo, 'rev-parse', borrowed.branch), borrowed.headSha);
});

test('GC keeps unmarked legacy checkouts and refuses a marker copied onto a replacement', async t => {
  const { repo, managed, gc } = fixture(t);
  const legacy = await managed('legacy');
  const run = await managed('copied');
  const marker = 'kodo-gc-worktree';
  rmSync(path.join(adminOf(legacy.cwd), marker));
  const oldProof = readFileSync(path.join(adminOf(run.cwd), marker));
  git(repo, 'worktree', 'remove', run.cwd);
  git(repo, 'worktree', 'add', run.cwd, run.branch);
  writeFileSync(path.join(adminOf(run.cwd), marker), oldProof);
  const result = gc(['--apply', '--worktrees', '--min-age-minutes', '0']);
  for (const checkout of [legacy, run]) {
    assert.ok(result.worktrees.skipped.some(row => row.path === checkout.cwd && row.reason === 'unowned'));
    assert.equal(git(checkout.cwd, 'rev-parse', 'HEAD'), checkout.headSha);
  }
});

test('worktree creation cannot issue ownership for a concurrently replaced checkout', async t => {
  const { repo, home, managed, gc } = fixture(t);
  const spawn = childProcess.spawn;
  let swapped = false;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = spawn(command, args, options);
    const idx = args.indexOf('-b');
    if (!swapped && command === 'git' && args.includes('worktree') && idx !== -1) {
      const [branch, cwd] = args.slice(idx + 1);
      child.prependOnceListener('close', code => {
        assert.equal(code, 0);
        git(repo, 'worktree', 'remove', cwd);
        git(repo, 'worktree', 'add', cwd, branch);
        swapped = true;
      });
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(managed('during-add'), /registration changed/);
  assert.equal(swapped, true);
  const store = new Store(home);
  let run;
  try {
    run = store.getRun('during-add');
  } finally {
    store.close();
  }
  assert.equal(existsSync(path.join(adminOf(run.cwd), 'kodo-gc-worktree')), false);
  assert.deepEqual(gc(['--worktrees', '--apply', '--min-age-minutes', '0']).worktrees.removed, []);
  assert.equal(git(run.cwd, 'rev-parse', 'HEAD'), run.headSha);
});

test('Director marking refuses a checkout replaced after worktree creation but before its callback', async t => {
  const { repo, temp } = fixture(t);
  const id = 'director-replaced';
  const worktreeRoot = path.join(temp, 'worktrees', id);
  const run = { id, worktreeRoot, project: repo, cwd: path.join(worktreeRoot, 'integration'), branch: 'kodo/' + id };
  await assert.rejects(
    makeWorktree(repo, run.cwd, run.branch, 'HEAD', {
      onCreated: async () => {
        git(repo, 'worktree', 'remove', run.cwd);
        git(repo, 'worktree', 'add', run.cwd, run.branch);
        await markTaskWorktree(run);
      },
    }),
    { code: 'worktree_ownership' },
  );
  assert.equal(existsSync(path.join(adminOf(run.cwd), 'kodo-task-worktree')), false);
  assert.equal(git(run.cwd, 'branch', '--show-current'), run.branch);
});

test('GC uses the effective default main even when origin HEAD points to a different local branch', async t => {
  const { repo, managed, gc } = fixture(t);
  git(repo, 'switch', '-c', 'develop');
  git(repo, 'commit', '--allow-empty', '-m', 'only merged into develop');
  git(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const run = await managed('default-base');
  const apply = ['--worktrees', '--apply', '--min-age-minutes', '0'];
  for (const config of [undefined, {}]) {
    if (config) writeFileSync(path.join(repo, 'kodo.config.json'), JSON.stringify(config));
    const result = gc(apply);
    assert.deepEqual(result.worktrees.removed, []);
    assert.deepEqual(result.branches.removed, []);
    assert.ok(result.worktrees.skipped.some(row => row.path === run.cwd && row.reason === 'unmerged'));
  }
  git(repo, 'branch', '-m', 'main', 'previous-main');
  assert.ok(gc(apply).worktrees.skipped.some(row => row.path === run.cwd && row.reason === 'base-unavailable'));
  git(repo, 'branch', 'main', run.headSha);
  const merged = gc(apply);
  assert.deepEqual(merged.worktrees.removed, [{ path: run.cwd }]);
  assert.equal(git(repo, 'rev-parse', run.branch), run.headSha);
});

test('GC requires the saved run base as well as the current effective base', async t => {
  const { repo, managed, gc, save } = fixture(t);
  git(repo, 'branch', 'release/old-base');
  git(repo, 'commit', '--allow-empty', '-m', 'only on main');
  const run = await managed('changed-base');
  save(store => store.updateRun(run.id, { config: { baseBranch: 'release/old-base' } }));
  const apply = ['--worktrees', '--apply', '--min-age-minutes', '0'];
  assert.ok(gc(apply).worktrees.skipped.some(row => row.path === run.cwd && row.reason === 'unmerged'));
  git(repo, 'branch', '-d', 'release/old-base');
  assert.ok(gc(apply).worktrees.skipped.some(row => row.path === run.cwd && row.reason === 'base-unavailable'));
  git(repo, 'branch', 'release/old-base', run.headSha);
  assert.deepEqual(gc(apply).worktrees.removed, [{ path: run.cwd }]);
});

test('GC checks the saved base ref again under the run lease', async t => {
  const { repo, home, managed, save } = fixture(t);
  git(repo, 'branch', 'old-main');
  git(repo, 'commit', '--allow-empty', '-m', 'integrated');
  git(repo, 'branch', 'release');
  const run = await managed('base-race');
  save(store => store.updateRun(run.id, { config: { baseBranch: 'release' } }));
  const renew = Store.prototype.renewLease;
  t.mock.method(Store.prototype, 'renewLease', function (...args) {
    git(repo, 'branch', '-f', 'release', 'old-main');
    return renew.apply(this, args);
  });
  const result = await collectGarbage({
    project: repo,
    stateHome: home,
    worktrees: true,
    apply: true,
    minAgeMinutes: 0,
  });
  assert.deepEqual(result.worktrees.removed, []);
  assert.ok(result.worktrees.skipped.some(row => row.path === run.cwd && row.reason === 'base-changed'));
  assert.equal(git(run.cwd, 'rev-parse', 'HEAD'), run.headSha);
});

test('GC preserves unavailable attached and detached worktrees including reflog, unique tip and restored status', async t => {
  const { temp, repo, gc, managed } = fixture(t);
  const live = await managed('clean'),
    unavailable = await managed('offline'),
    active = await managed('active-offline', { state: 'implementing' });
  // Also exercise partial cleanup: available terminal work is removed while unavailable registrations survive.
  const detached = path.join(temp, 'detached'),
    away = path.join(temp, 'volume');
  git(repo, 'worktree', 'add', '--detach', detached);
  writeFileSync(path.join(detached, 'private.txt'), 'unique\n');
  git(detached, 'add', '.');
  git(detached, 'commit', '-m', 'only on detached HEAD');
  const tip = git(detached, 'rev-parse', 'HEAD'),
    admin = adminOf(detached);
  const reflog = readFileSync(path.join(admin, 'logs', 'HEAD'));
  renameSync(detached, away);
  renameSync(unavailable.cwd, unavailable.cwd + '-away');
  renameSync(active.cwd, active.cwd + '-away');
  for (const flags of [[], ['--apply']]) {
    const report = gc([...flags, '--min-age-minutes', '0']);
    assert.deepEqual(report.worktrees.removable, [{ path: live.cwd }]);
    assert.deepEqual(report.worktrees.failed, []);
    assert.deepEqual(report.worktrees.removed, flags.length ? [{ path: live.cwd }] : []);
    for (const p of [detached, unavailable.cwd])
      assert.ok(report.worktrees.skipped.some(row => row.path === p && row.reason === 'unavailable'));
    assert.ok(report.worktrees.skipped.some(row => row.path === active.cwd && row.reason === 'active-run'));
    assert.ok(report.branches.skipped.some(row => row.name === unavailable.branch && row.reason === 'protected'));
  }
  assert.equal(existsSync(live.cwd), false);
  assert.ok(git(repo, 'rev-list', '--all').split(/\r?\n/).includes(tip));
  assert.deepEqual(readFileSync(path.join(admin, 'logs', 'HEAD')), reflog);
  renameSync(away, detached);
  renameSync(unavailable.cwd + '-away', unavailable.cwd);
  assert.equal(git(detached, 'status', '--porcelain'), '');
  assert.equal(git(detached, 'rev-parse', 'HEAD'), tip);
  assert.equal(readFileSync(path.join(detached, 'private.txt'), 'utf8'), 'unique\n');
  assert.equal(git(unavailable.cwd, 'branch', '--show-current'), unavailable.branch);
});

test('GC guards active, leased, dirty, ignored, unmerged, current and unverifiable managed checkouts', async t => {
  const { temp, home, repo, save, managed, gc } = fixture(t);
  git(repo, 'update-ref', 'refs/kodo/transport/test', 'HEAD');
  git(repo, 'config', 'init.defaultBranch', 'stable');
  git(repo, 'branch', 'stable');
  git(repo, 'config', 'core.excludesFile', path.join(temp, 'ignore'));
  writeFileSync(path.join(temp, 'ignore'), 'private.txt\n');
  const runs = {};
  for (const id of [
    'active',
    'leased',
    'dirty',
    'ignored',
    'unmerged',
    'current',
    'tampered',
    'other-path',
    'index',
    'locked',
  ])
    runs[id] = await managed(id, { state: id === 'active' ? 'implementing' : 'succeeded' });
  save(store => store.acquireLease('run:leased', 'worker', { ttlMs: 300000 }));
  writeFileSync(path.join(runs.dirty.cwd, 'base.txt'), 'edited\n');
  writeFileSync(path.join(runs.ignored.cwd, 'private.txt'), 'do not remove\n');
  git(runs.unmerged.cwd, 'commit', '--allow-empty', '-m', 'not integrated');
  save(store => store.updateRun('unmerged', { headSha: git(runs.unmerged.cwd, 'rev-parse', 'HEAD') }));
  const cwd = path.join(runs.current.cwd, 'subdir');
  mkdirSync(cwd);
  writeFileSync(path.join(adminOf(runs.tampered.cwd), 'kodo-task-worktree'), 'tampered:1:2:3');
  const moved = path.join(temp, 'manual-checkout');
  git(repo, 'worktree', 'move', runs['other-path'].cwd, moved);
  git(runs.index.cwd, 'update-index', '--assume-unchanged', 'base.txt');
  writeFileSync(path.join(runs.index.cwd, 'base.txt'), 'hidden\n');
  git(repo, 'worktree', 'lock', runs.locked.cwd);

  const report = gc(['--apply', '--min-age-minutes', '0'], cwd);
  assert.deepEqual(report.worktrees.removable, []);
  assert.deepEqual(report.branches.removable, []);
  for (const [id, reason] of Object.entries({
    active: 'active-run',
    leased: 'active-run',
    dirty: 'dirty',
    ignored: 'dirty',
    unmerged: 'unmerged',
    current: 'protected',
    tampered: 'unowned',
    index: 'unverified-index',
    locked: 'locked',
  })) {
    assert.ok(
      report.worktrees.skipped.some(row => row.path === runs[id].cwd && row.reason === reason),
      id,
    );
    assert.ok(existsSync(path.join(runs[id].cwd, '.git')));
  }
  assert.ok(report.worktrees.skipped.some(row => row.path === moved && row.reason === 'unowned'));
  for (const id of ['active', 'leased'])
    assert.ok(report.branches.skipped.some(row => row.name === runs[id].branch && row.reason === 'active-run'));
  assert.equal(readFileSync(path.join(runs.ignored.cwd, 'private.txt'), 'utf8'), 'do not remove\n');
  assert.equal(gc(['--refs']).refs.count, 1);
  git(repo, 'rev-parse', 'refs/kodo/transport/test');

  writeFileSync(path.join(home, 'state.sqlite'), 'not a sqlite database');
  const corrupt = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(corrupt.worktrees.removable, []);
  assert.deepEqual(corrupt.branches.removable, []);
  assert.ok(
    corrupt.branches.skipped.some(row => row.name === runs.active.branch && row.reason === 'active-run-unverified'),
  );
});

test('GC uses the recorded tip merged into base even with a lagging HEAD and divergent upstream', async t => {
  const { temp, repo, managed, gc } = fixture(t);
  const remote = path.join(temp, 'origin.git');
  git(repo, 'init', '--bare', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'branch', 'lagging-head');
  git(repo, 'commit', '--allow-empty', '-m', 'main advanced');
  const merged = await managed('merged', { branchOnly: true });
  const unusual = await managed('we#ird-é');
  const changed = await managed('reused', { branchOnly: true });
  const target = await managed('alias-target', { branchOnly: true });
  git(repo, 'symbolic-ref', 'refs/heads/support/bookmark', 'refs/heads/' + target.branch);
  git(repo, 'branch', '-f', changed.branch, 'lagging-head');
  git(repo, 'switch', '-c', 'upstream-only', 'lagging-head');
  git(repo, 'commit', '--allow-empty', '-m', 'diverged');
  git(repo, 'push', 'origin', 'upstream-only:refs/heads/topic');
  git(repo, 'branch', '--set-upstream-to=origin/topic', merged.branch);
  git(repo, 'switch', 'lagging-head');
  const applied = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(applied.branches.removed, []);
  assert.equal(git(repo, 'rev-parse', merged.branch), merged.headSha);
  assert.equal(git(repo, 'rev-parse', unusual.branch), unusual.headSha);
  assert.deepEqual(applied.worktrees.removed, [{ path: unusual.cwd }]);
  assert.ok(applied.branches.skipped.some(row => row.name === changed.branch && row.reason === 'head-changed'));
  assert.ok(allBranches(repo).includes(changed.branch));
  assert.equal(git(repo, 'rev-parse', 'support/bookmark'), target.headSha);
});

for (const checkout of ['primary', 'linked']) {
  test(`GC preserves the branch while git switch is in progress in the ${checkout} checkout`, async t => {
    const { temp, repo, home, managed } = fixture(t);
    const run = await managed('finished', { branchOnly: true });
    const cwd = checkout === 'primary' ? repo : path.join(temp, 'linked');
    if (cwd !== repo) git(repo, 'worktree', 'add', '-b', 'other', cwd);
    const from = git(cwd, 'symbolic-ref', '--short', 'HEAD');
    const hooks = path.join(temp, 'hooks');
    const output = path.join(temp, 'gc.json');
    mkdirSync(hooks);
    // The index is ready, but Git has not yet attached HEAD to the target branch.
    writeFileSync(
      path.join(hooks, 'post-index-change'),
      [
        '#!/bin/sh',
        'set -eu',
        'test ! -e "$GC_REPORT" || exit 0',
        'git symbolic-ref --short HEAD > "$GC_REPORT.head"',
        '"$GC_NODE" "$GC_CLI" gc --project "$GC_REPO" --branches --apply --json > "$GC_REPORT"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    execFileSync('git', ['-c', 'core.hooksPath=' + hooks, 'switch', run.branch], {
      cwd,
      env: {
        ...process.env,
        KODO_HOME: home,
        GC_NODE: process.execPath,
        GC_CLI: cli,
        GC_REPO: repo,
        GC_REPORT: output,
      },
      windowsHide: true,
      stdio: 'pipe',
    });
    assert.equal(readFileSync(output + '.head', 'utf8').trim(), from);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    assert.deepEqual(report.branches.removed, []);
    assert.ok(report.branches.skipped.some(row => row.name === run.branch && row.reason === 'shared-branch'));
    assert.equal(git(cwd, 'symbolic-ref', '--short', 'HEAD'), run.branch);
    assert.equal(git(cwd, 'rev-parse', '--verify', 'HEAD'), run.headSha);
    assert.equal(git(cwd, 'status', '--porcelain'), '');
  });
}

test('GC follows the explicit project base, preserves that ref and stops when the local base is absent', async t => {
  const { repo, managed, gc } = fixture(t);
  const integrated = await managed('integrated');
  git(repo, 'branch', 'release/maintenance');
  git(repo, 'commit', '--allow-empty', '-m', 'only on main');
  const mainOnly = await managed('main-only');
  const mainBookmark = await managed('main-bookmark', { branchOnly: true });
  const config = baseBranch => writeFileSync(path.join(repo, 'kodo.config.json'), JSON.stringify({ baseBranch }));
  config('release/maintenance');

  const dry = gc(['--min-age-minutes', '0']);
  assert.deepEqual(dry.worktrees.removable, [{ path: integrated.cwd }]);
  assert.deepEqual(dry.branches.removable, []);
  assert.ok(dry.branches.skipped.some(row => row.name === integrated.branch && row.reason === 'shared-branch'));
  assert.ok(dry.branches.skipped.some(row => row.name === 'release/maintenance' && row.reason === 'protected'));
  assert.ok(dry.worktrees.skipped.some(row => row.path === mainOnly.cwd && row.reason === 'unmerged'));
  assert.ok(dry.branches.skipped.some(row => row.name === mainBookmark.branch && row.reason === 'unmerged'));
  assert.deepEqual(gc(['--branches', '--apply']).branches.removed, []);

  config('release/missing');
  const missing = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(missing.worktrees.removable, []);
  assert.deepEqual(missing.branches.removable, []);
  assert.equal(git(integrated.cwd, 'rev-parse', 'HEAD'), integrated.headSha);

  config(integrated.branch); // A completed run's ref and checkout can become the project's base.
  const protectedBase = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(protectedBase.worktrees.removed, []);
  assert.deepEqual(protectedBase.branches.removed, []);
  assert.equal(git(integrated.cwd, 'rev-parse', 'HEAD'), integrated.headSha);

  config('release/maintenance');
  const applied = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(applied.worktrees.removed, [{ path: integrated.cwd }]);
  assert.deepEqual(applied.branches.removed, []);
  assert.equal(git(repo, 'rev-parse', integrated.branch), integrated.headSha);
  assert.equal(git(repo, 'rev-parse', 'release/maintenance'), integrated.headSha);
  assert.equal(git(mainOnly.cwd, 'rev-parse', 'HEAD'), mainOnly.headSha);
  assert.equal(git(repo, 'rev-parse', mainBookmark.branch), mainBookmark.headSha);
});

test('GC retains a worktree moved at Git removal time and reports already completed work', async t => {
  const { repo, home, managed, gc } = fixture(t);
  const first = await managed('a-done'),
    second = await managed('z-offline');
  const admin = adminOf(second.cwd),
    moved = second.cwd + '-moved';
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command === 'git' && args.includes('worktree') && args.includes('remove') && args.at(-1) === second.cwd)
      renameSync(second.cwd, moved);
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const report = await collectGarbage({
    project: repo,
    stateHome: home,
    worktrees: true,
    apply: true,
    minAgeMinutes: 0,
  });
  assert.deepEqual(report.worktrees.removed, [{ path: first.cwd }]);
  assert.deepEqual(
    report.worktrees.failed.map(row => row.path),
    [second.cwd],
  );
  assert.ok(existsSync(path.join(admin, 'HEAD')));
  assert.equal(existsSync(first.cwd), false);
  renameSync(moved, second.cwd);
  assert.equal(git(second.cwd, 'status', '--porcelain'), '');
  git(repo, 'worktree', 'add', first.cwd, first.branch);
  const retry = gc(['--worktrees', '--apply', '--min-age-minutes', '0']);
  assert.deepEqual(retry.worktrees.removed, [{ path: second.cwd }]);
  assert.equal(git(first.cwd, 'branch', '--show-current'), first.branch);
});

test('GC keeps a managed ref in use by a rebase in another checkout', async t => {
  const { repo, temp, managed, gc } = fixture(t);
  git(repo, 'branch', 'other-base');
  writeFileSync(path.join(repo, 'base.txt'), 'merged feature\n');
  git(repo, 'commit', '-am', 'feature on main');
  const run = await managed('rebasing', { branchOnly: true });
  git(repo, 'switch', 'other-base');
  writeFileSync(path.join(repo, 'base.txt'), 'incompatible feature\n');
  git(repo, 'commit', '-am', 'conflicting base');
  const checkout = path.join(temp, 'rebasing');
  git(repo, 'worktree', 'add', checkout, run.branch);
  const conflict = spawnSync('git', ['rebase', 'other-base'], { cwd: checkout, encoding: 'utf8', windowsHide: true });
  assert.equal(conflict.status, 1);
  assert.equal(git(checkout, 'branch', '--show-current'), '');
  assert.deepEqual(gc(['--apply', '--branches']).branches.removed, []);
  git(checkout, 'rebase', '--abort');
  assert.equal(git(checkout, 'branch', '--show-current'), run.branch);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), run.headSha);
});

test('GC binds integrated engine nodes to their terminal run, recorded location and head', async t => {
  const { repo, managed, gc, save } = fixture(t);
  const run = await managed('task');
  const node = {
    id: 'build',
    branch: run.branch + '-build',
    cwd: path.join(run.worktreeRoot, 'build'),
    baseSha: run.baseSha,
  };
  await makeWorktree(repo, node.cwd, node.branch, node.baseSha);
  git(node.cwd, 'commit', '--allow-empty', '-m', 'implemented');
  node.headSha = git(node.cwd, 'rev-parse', 'HEAD');
  node.status = 'integrated';
  git(run.cwd, 'merge', '--ff-only', node.branch);
  save(store => store.updateRun(run.id, { headSha: node.headSha, nodes: { build: node } }));
  git(repo, 'worktree', 'remove', node.cwd);
  const before = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(before.worktrees.removable, []);
  assert.ok(before.branches.skipped.some(row => row.name === node.branch && row.reason === 'unmerged'));
  git(repo, 'merge', '--ff-only', run.branch);
  const after = gc(['--apply', '--min-age-minutes', '0']);
  assert.deepEqual(after.worktrees.removed, [{ path: run.cwd }]);
  assert.deepEqual(after.branches.removed, []);
  assert.equal(git(repo, 'rev-parse', run.branch), node.headSha);
  assert.equal(git(repo, 'rev-parse', node.branch), node.headSha);
});
