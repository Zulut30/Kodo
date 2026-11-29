import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectGarbage } from '../runtime/gc.mjs';
import { markTaskWorktree } from '../runtime/project-worktree-gc.mjs';
import { Store } from '../runtime/store.mjs';
import { makeWorktree } from '../runtime/workspace.mjs';

const rawSpawn = spawnSync;
const git = (cwd, ...args) =>
  rawSpawn(
    'git',
    [
      '-c',
      'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
      '-c',
      'core.fsmonitor=false',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.filesRefLockTimeout=50',
      '-c',
      'reftable.lockTimeout=50',
      ...args,
    ],
    {
      cwd,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    },
  );
function must(cwd, ...args) {
  const result = git(cwd, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function refBytes(common, admin) {
  const content = new Map();
  function visit(file) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) for (const name of readdirSync(file)) visit(path.join(file, name));
    else content.set(file, readFileSync(file));
  }
  for (const dir of [admin, common])
    for (const name of ['HEAD', 'refs', 'logs', 'packed-refs', 'reftable']) visit(path.join(dir, name));
  return content;
}
async function fixture(t, format) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'kodo-gc-git-race-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.match(path.basename(temp), /^kodo-gc-git-race-/);
    rmSync(temp, { recursive: true, force: true });
  });
  const repo = path.join(temp, 'repo'),
    home = path.join(temp, 'state');
  mkdirSync(repo);
  const init = git(repo, 'init', '-b', 'main', '--ref-format=' + format);
  if (init.status !== 0 && /unknown (?:option|switch)|unknown ref storage format/i.test(init.stderr)) {
    t.skip('Installed Git does not support --ref-format=' + format);
    return;
  }
  assert.equal(init.status, 0, init.stderr);
  must(repo, 'config', 'user.name', 'Fixture');
  must(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(repo, '.gitignore'), 'personal.txt\n');
  must(repo, 'add', '.gitignore');
  must(repo, 'commit', '-qm', 'base');
  const id = 'concurrency',
    branch = 'kodo/' + id,
    tip = must(repo, 'rev-parse', 'HEAD');
  const worktreeRoot = path.join(temp, 'trees', id),
    cwd = path.join(worktreeRoot, 'integration');
  const run = {
    id,
    project: repo,
    cwd,
    worktreeRoot,
    branch,
    state: 'succeeded',
    baseSha: tip,
    headSha: tip,
    config: { baseBranch: 'main' },
  };
  const store = new Store(home);
  try {
    store.createRun(run);
  } finally {
    store.close();
  }
  await makeWorktree(repo, cwd, branch, tip, { onCreated: () => markTaskWorktree(run) });
  const admin = must(cwd, 'rev-parse', '--absolute-git-dir'),
    common = must(repo, 'rev-parse', '--absolute-git-dir');
  const gc = options =>
    collectGarbage({ project: repo, stateHome: home, worktrees: true, apply: true, minAgeMinutes: 0, ...options });
  return { temp, home, cwd, repo, admin, common, gc, tip, branch, format };
}
// Only select the instant at which the other process runs. Both Git processes use the real repository.
function inject(t, method, select, run, executable = 'git') {
  const original = childProcess[method];
  let fired = false;
  t.mock.method(childProcess, method, (command, args, options) => {
    if (!fired && command === executable && select(args, options)) {
      fired = true;
      run();
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () => assert.ok(fired, 'the competing operation reached the requested Git boundary');
}
for (const format of ['files', 'reftable']) {
  test('GC preserves a detached commit made after its clean status (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    let leased = false,
      detached,
      unique;
    const other = must(f.repo, 'commit-tree', f.tip + '^{tree}', '-p', f.tip, '-m', 'competing tip');
    const acquire = Store.prototype.acquireLease;
    t.mock.method(Store.prototype, 'acquireLease', function (...args) {
      const token = acquire.call(this, ...args);
      if (token && args[1] === 'gc') leased = true;
      return token;
    });
    const reached = inject(
      t,
      'spawnSync',
      (args, options) => leased && args.includes('ls-files') && options.cwd === f.cwd,
      () => {
        detached = git(f.cwd, 'switch', '--detach');
        if (detached.status !== 0) {
          assert.match(detached.stderr, /lock/i);
          for (const ref of [f.branch, 'main']) {
            const write = git(f.repo, 'update-ref', 'refs/heads/' + ref, other, f.tip);
            assert.notEqual(write.status, 0);
            assert.match(write.stderr, /lock/i);
          }
          const stage = git(f.cwd, 'update-index', '--assume-unchanged', '.gitignore');
          assert.notEqual(stage.status, 0);
          return;
        }
        must(f.cwd, 'commit', '-qm', 'unique detached commit', '--allow-empty');
        unique = must(f.cwd, 'rev-parse', 'HEAD');
      },
    );
    const report = await f.gc();
    reached();
    if (detached.status === 0) {
      assert.deepEqual(report.worktrees.removed, []);
      assert.equal(must(f.cwd, 'rev-parse', 'HEAD'), unique);
      assert.ok(must(f.repo, 'rev-list', '--all').split(/\r?\n/).includes(unique));
    } else {
      assert.deepEqual(report.worktrees.removed, [{ path: f.cwd }]);
      assert.equal(must(f.repo, 'rev-parse', f.branch), f.tip);
    }
    assert.deepEqual(report.worktrees.failed, []);
  });

  test(
    'GC preserves the original checkout and byte-exact refs when a Git writer owns the index, then retries (' +
      format +
      ')',
    async t => {
      const f = await fixture(t, format);
      if (!f) return;
      const before = refBytes(f.common, f.admin);
      const lock = path.join(f.admin, 'index.lock');
      writeFileSync(lock, 'other writer');
      const busy = await f.gc();
      assert.deepEqual(busy.worktrees.removed, []);
      assert.ok(busy.worktrees.skipped.some(row => row.path === f.cwd && row.reason));
      assert.equal(readFileSync(lock, 'utf8'), 'other writer');
      assert.deepEqual(refBytes(f.common, f.admin), before);
      unlinkSync(lock);
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      for (const file of [f.cwd, f.admin, ...['HEAD', 'gitdir', 'index'].map(name => path.join(f.admin, name))])
        utimesSync(file, old, old);
      const retried = await f.gc({ minAgeMinutes: 60 });
      assert.deepEqual(retried.worktrees.removed, [{ path: f.cwd }]);
      assert.deepEqual(retried.worktrees.failed, []);
      assert.equal(existsSync(f.cwd), false);
      assert.equal(existsSync(f.admin), false);
      assert.equal(must(f.repo, 'rev-parse', f.branch), f.tip);
      assert.equal(must(f.repo, 'status', '--porcelain'), '');
    },
  );

  test('GC retains unique history reachable only through the checkout reflog (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    must(f.cwd, 'switch', '--detach');
    must(f.cwd, 'commit', '--allow-empty', '-qm', 'private history');
    const unique = must(f.cwd, 'rev-parse', 'HEAD');
    must(f.cwd, 'switch', f.branch);
    assert.equal(must(f.cwd, 'status', '--porcelain'), '');
    assert.ok(!must(f.repo, 'rev-list', '--all').split(/\r?\n/).includes(unique));
    const before = refBytes(f.common, f.admin);
    const report = await f.gc();
    assert.deepEqual(report.worktrees.removed, []);
    assert.ok(report.worktrees.skipped.some(row => row.path === f.cwd && row.reason));
    assert.deepEqual(refBytes(f.common, f.admin), before);
    assert.ok(must(f.cwd, 'reflog', 'show', '--format=%H', 'HEAD').split(/\r?\n/).includes(unique));
  });

  test('GC sees an ignored file arriving at the final worktree operation (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    const before = refBytes(f.common, f.admin);
    const reached = inject(
      t,
      'spawn',
      args => args.includes('worktree') && (args.includes('move') || args.includes('remove')) && args.includes(f.cwd),
      () => writeFileSync(path.join(f.cwd, 'personal.txt'), 'keep this\n'),
    );
    const report = await f.gc();
    reached();
    assert.deepEqual(report.worktrees.removed, []);
    assert.equal(readFileSync(path.join(f.cwd, 'personal.txt'), 'utf8'), 'keep this\n');
    assert.deepEqual(refBytes(f.common, f.admin), before);
    assert.equal(must(f.cwd, 'symbolic-ref', 'HEAD'), 'refs/heads/' + f.branch);
  });
  test('GC reports a recoverable checkout if its public path is occupied during rollback (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    const before = refBytes(f.common, f.admin);
    let claimed;
    const reached = inject(
      t,
      'spawn',
      (args, options) => {
        if (!args.includes('status') || options.cwd === f.cwd || !options.cwd.includes('.kodo-gc-')) return false;
        claimed = options.cwd;
        return true;
      },
      () => {
        writeFileSync(path.join(claimed, 'personal.txt'), 'from the retired checkout');
        mkdirSync(f.cwd);
        writeFileSync(path.join(f.cwd, 'new.txt'), 'new occupant');
      },
    );
    const report = await f.gc();
    reached();
    assert.deepEqual(report.worktrees.removed, []);
    assert.ok(report.worktrees.failed.some(row => row.path === f.cwd && row.error.includes(claimed)));
    assert.deepEqual(refBytes(f.common, f.admin), before);
    assert.equal(must(claimed, 'rev-parse', 'HEAD'), f.tip);
    assert.equal(readFileSync(path.join(claimed, 'personal.txt'), 'utf8'), 'from the retired checkout');
    assert.equal(readFileSync(path.join(f.cwd, 'new.txt'), 'utf8'), 'new occupant');
    assert.deepEqual((await f.gc()).worktrees.removed, []);
  });

  test('GC rechecks HEAD if another Git wins just before prepare (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    let unique,
      before,
      leased = false;
    const acquire = Store.prototype.acquireLease;
    t.mock.method(Store.prototype, 'acquireLease', function (...args) {
      const token = acquire.call(this, ...args);
      if (token && args[1] === 'gc') leased = true;
      return token;
    });
    const reached = inject(
      t,
      'spawn',
      args => leased && args[0] === fileURLToPath(new URL('../runtime/gc-worktree-guard.mjs', import.meta.url)),
      () => {
        must(f.cwd, 'switch', '--detach');
        must(f.cwd, 'commit', '--allow-empty', '-qm', 'detached before prepare');
        unique = must(f.cwd, 'rev-parse', 'HEAD');
        before = refBytes(f.common, f.admin);
      },
      process.execPath,
    );
    const report = await f.gc();
    reached();
    assert.deepEqual(report.worktrees.removed, []);
    assert.deepEqual(refBytes(f.common, f.admin), before);
    assert.equal(must(f.cwd, 'rev-parse', 'HEAD'), unique);
    assert.ok(must(f.repo, 'rev-list', '--all').split(/\r?\n/).includes(unique));
  });
}

async function interruptCleanup(t, f, afterMove = false) {
  const preload = path.join(f.temp, 'pause-gc.mjs');
  writeFileSync(
    preload,
    [
      "import cp from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const spawn = cp.spawn;',
      'cp.spawn = (command, args, options) => {',
      afterMove
        ? "  if (command === 'git' && args.includes('status') && options.cwd.includes('.kodo-gc-')) {"
        : "  if (command === 'git' && args.includes('worktree') && args.includes('move')) {",
      '    process.send(options.cwd);',
      '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
      '  }',
      '  return spawn(command, args, options);',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n'),
  );
  const cli = fileURLToPath(new URL('../cli/index.mjs', import.meta.url));
  const child = childProcess.spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(preload).href,
      cli,
      'gc',
      '--worktrees',
      '--apply',
      '--min-age-minutes',
      '0',
      '--project',
      f.repo,
      '--json',
    ],
    {
      cwd: f.repo,
      env: { ...process.env, KODO_HOME: f.home },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  );
  const ended = once(child, 'close');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let location;
  try {
    [location] = await Promise.race([once(child, 'message'), ended]);
    assert.equal(typeof location, 'string', 'the CLI reached the selected Git operation');
    assert.ok(existsSync(path.join(f.admin, 'index.lock')));
    const headLock = f.format === 'files' ? 'HEAD.lock' : 'reftable/tables.list.lock';
    assert.ok(existsSync(path.join(f.admin, headLock)), headLock);
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
  const deadline = Date.now() + 6000;
  while (existsSync(path.join(f.admin, 'index.lock')) && Date.now() < deadline) await delay(20);
  assert.ok(!existsSync(path.join(f.admin, 'index.lock')));
  return location;
}

function expireDeadLease(f) {
  const store = new Store(f.home);
  try {
    store.db.prepare("UPDATE leases SET expires = 0 WHERE owner='gc'").run();
  } finally {
    store.close();
  }
}

test('An interrupted public GC releases its Git reservations before the move', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'files');
  if (!f) return;
  const before = refBytes(f.common, f.admin);
  await interruptCleanup(t, f);
  assert.deepEqual(refBytes(f.common, f.admin), before);
  assert.equal(must(f.cwd, 'rev-parse', 'HEAD'), f.tip);
  must(f.cwd, 'switch', '--detach');
  must(f.cwd, 'switch', f.branch);
});

for (const format of ['files', 'reftable']) {
  test(
    'GC recovers the registered checkout after termination following a native move (' + format + ')',
    { timeout: 45000 },
    async t => {
      const f = await fixture(t, format);
      if (!f) return;
      const before = refBytes(f.common, f.admin);
      const parked = await interruptCleanup(t, f, true);
      assert.equal(path.basename(parked), path.basename(f.cwd));
      assert.equal(must(parked, 'rev-parse', 'HEAD'), f.tip);
      assert.equal(existsSync(f.cwd), false);
      writeFileSync(path.join(parked, 'personal.txt'), 'keep my work');

      const preview = await f.gc({ apply: false });
      assert.equal(existsSync(f.cwd), false, 'a dry run leaves the registration untouched');
      assert.ok(
        preview.worktrees.skipped.some(row => row.path === f.cwd && row.recoveryPath === parked),
        JSON.stringify({ expected: [f.cwd, parked], actual: preview.worktrees }),
      );
      mkdirSync(f.cwd);
      writeFileSync(path.join(f.cwd, 'new.txt'), 'new occupant');
      const blocked = await f.gc();
      assert.ok(blocked.worktrees.failed.some(row => row.recoveryPath === parked));
      assert.deepEqual(blocked.worktrees.removed, []);
      assert.equal(readFileSync(path.join(f.cwd, 'new.txt'), 'utf8'), 'new occupant');
      renameSync(f.cwd, f.cwd + '-user');

      const retry = await f.gc();
      assert.deepEqual(retry.worktrees.restored, [{ path: f.cwd }]);
      assert.deepEqual(retry.worktrees.failed, []);
      assert.deepEqual(retry.worktrees.removed, []);
      assert.equal(readFileSync(path.join(f.cwd, 'personal.txt'), 'utf8'), 'keep my work');
      assert.equal(existsSync(path.dirname(parked)), false);
      assert.equal(must(f.cwd, 'rev-parse', 'HEAD'), f.tip);
      assert.deepEqual(refBytes(f.common, f.admin), before);
      expireDeadLease(f);
      unlinkSync(path.join(f.cwd, 'personal.txt'));
      assert.deepEqual((await f.gc()).worktrees.removed, [{ path: f.cwd }]);
      assert.equal(must(f.repo, 'rev-parse', f.branch), f.tip);
    },
  );
  test('One retry restores and removes a clean checkout after its lease expires (' + format + ')', async t => {
    const f = await fixture(t, format);
    if (!f) return;
    const parked = await interruptCleanup(t, f, true);
    expireDeadLease(f);
    const retry = await f.gc();
    assert.deepEqual(retry.worktrees.failed, []);
    assert.deepEqual(retry.worktrees.restored, [{ path: f.cwd }]);
    assert.deepEqual(retry.worktrees.removed, [{ path: f.cwd }]);
    assert.equal(existsSync(path.dirname(parked)), false);
    assert.equal(existsSync(f.admin), false);
    assert.equal(must(f.repo, 'rev-parse', f.branch), f.tip);
    assert.deepEqual((await f.gc()).worktrees.removed, []);
  });
}

test('GC retains the checkout when Git cannot identify its ref storage', async t => {
  const f = await fixture(t, 'files');
  if (!f) return;
  const before = refBytes(f.common, f.admin);
  const spawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) =>
    command === 'git' && args.includes('--show-ref-format')
      ? { status: 0, stdout: Buffer.from('--show-ref-format\n') }
      : spawn(command, args, options),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const report = await f.gc();
  assert.ok(report.worktrees.skipped.some(row => row.path === f.cwd && row.reason === 'unsupported-ref-format'));
  assert.deepEqual(report.worktrees.removed, []);
  assert.deepEqual(refBytes(f.common, f.admin), before);
  assert.equal(must(f.cwd, 'rev-parse', 'HEAD'), f.tip);
});

test('Files GC does not rely on a different branch to preserve a private reflog', async t => {
  const f = await fixture(t, 'files');
  if (!f) return;
  must(f.cwd, 'switch', '--detach');
  must(f.cwd, 'commit', '--allow-empty', '-qm', 'private work');
  const unique = must(f.cwd, 'rev-parse', 'HEAD');
  must(f.repo, 'branch', 'other-bookmark', unique);
  must(f.cwd, 'switch', f.branch);
  const before = refBytes(f.common, f.admin);
  const report = await f.gc();
  assert.deepEqual(report.worktrees.removed, []);
  assert.deepEqual(refBytes(f.common, f.admin), before);
  must(f.repo, 'branch', '-D', 'other-bookmark');
  assert.ok(must(f.cwd, 'rev-list', '--reflog').split(/\r?\n/).includes(unique));
});
