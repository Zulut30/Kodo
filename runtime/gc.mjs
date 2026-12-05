import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { gitBoundary } from './command.mjs';
import { gitWithoutFilters } from './ci-graph.mjs';
import { withGcWorktreeGuard } from './gc-worktree-guard.mjs';
import {
  beginWorktreeClaim,
  claimPaths,
  finishWorktreeClaim,
  moveGcWorktree,
  pendingWorktreeClaims,
} from './gc-worktree-claim.mjs';
import { normalizeConfig } from './config.mjs';
import { ownsGcCheckout, registeredCheckout } from './gc-ownership.mjs';
import { isDeepStrictEqual } from 'node:util';
import { ownedTaskMarker, regularTree, terminalHead } from './project-worktree-gc.mjs';
import { Store } from './store.mjs';
import { withWorktreeLock } from './workspace.mjs';
import { redact, stateHome } from './security.mjs';

const DEFAULT_MIN_AGE_MINUTES = 60;
const TASK_WORKTREE_MARKER = 'kodo-task-worktree';
const fold = value => (process.platform === 'win32' ? value.toLowerCase() : value);
const canonical = target => {
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
};
const samePath = (a, b) => fold(path.resolve(a)) === fold(path.resolve(b));

function gitRun(cwd, args, input = undefined) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const invocation = gitBoundary(['--no-optional-locks', ...args], env);
  return spawnSync('git', invocation.args, {
    cwd,
    input,
    env: invocation.env,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
}
function git(cwd, args, input = undefined) {
  const result = gitRun(cwd, args, input);
  if (result.error || result.status !== 0) throw new Error(`Git operation failed: ${args.slice(0, 2).join(' ')}`);
  return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
}
function isAncestor(cwd, childRef, baseRef) {
  const result = gitRun(cwd, ['merge-base', '--is-ancestor', childRef, baseRef]);
  if (result.error || (result.status !== 0 && result.status !== 1))
    throw new Error('Git operation failed: merge-base --is-ancestor');
  return result.status === 0;
}
const lines = value =>
  value
    .split('\n')
    .map(line => line.replace(/\r$/, ''))
    .filter(Boolean);
function projectBaseBranch(project) {
  const file = path.join(project, 'kodo.config.json');
  const present = lstatSync(file, { throwIfNoEntry: false });
  if (present && !statSync(file).isFile()) throw new Error('Invalid project config file');
  const config = present ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { baseBranch } = normalizeConfig(config);
  if (typeof baseBranch !== 'string' || !baseBranch) throw new Error('Invalid project baseBranch');
  return baseBranch;
}
function worktreeList(project) {
  const output = git(project, ['worktree', 'list', '--porcelain', '-z']);
  if (!output.endsWith('\0\0')) throw new Error('Invalid worktree inventory');
  return output
    .slice(0, -2)
    .split('\0\0')
    .map(block => {
      const fields = block.split('\0'),
        first = fields.shift();
      if (!first.startsWith('worktree ') || !path.isAbsolute(first.slice(9))) throw new Error('Invalid worktree path');
      const has = key => fields.some(f => f === key || f.startsWith(key + ' '));
      return {
        path: path.normalize(first.slice(9)),
        head: fields.find(f => f.startsWith('HEAD '))?.slice(5),
        branch: fields.find(f => f.startsWith('branch refs/heads/'))?.slice(18),
        locked: has('locked'),
        prunable: has('prunable'),
        detached: has('detached'),
      };
    });
}
function contains(root, child) {
  const rel = path.relative(fold(path.resolve(root)), fold(path.resolve(child)));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
const fullSha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value);
const segment = value => typeof value === 'string' && value !== '.' && value !== '..' && /^[^/\\:\0]+$/.test(value);

function addRunOwners(owners, run, head) {
  const root = run.worktreeRoot;
  if (
    !fullSha(head) ||
    !segment(run.id) ||
    !absolute(root) ||
    fold(path.basename(root)) !== fold(run.id) ||
    contains(run.project, root) ||
    !absolute(run.cwd) ||
    !samePath(run.cwd, path.join(root, 'integration')) ||
    run.branch !== 'kodo/' + run.id
  )
    return;

  const add = (resource, headSha) => {
    const { branch, cwd } = resource;
    // A node branch can collide with another run's integration branch. Ambiguity protects both.
    owners.set(branch, owners.has(branch) ? null : { run, cwd, headSha, terminalHead: head });
  };
  add(run, head);
  for (const [id, node] of Object.entries(run.nodes ?? {})) {
    if (
      segment(id) &&
      node?.id === id &&
      node.status === 'integrated' &&
      node.branch === run.branch + '-' + id &&
      absolute(node.cwd) &&
      samePath(node.cwd, path.join(root, id)) &&
      fullSha(node.headSha)
    )
      add(node, node.headSha);
  }
}

function runInventory() {
  return {
    unverified: false,
    activePaths: [],
    activeBranches: new Set(),
    baseBranches: new Set(),
    owners: new Map(),
    claims: [],
  };
}

async function readRuns(home, project) {
  const state = runInventory();
  try {
    const file = lstatSync(path.join(home, 'state.sqlite'), { throwIfNoEntry: false });
    if (!file) return state;
    if (!file.isFile()) throw new Error('Invalid state file');
    const { readGcState } = await import('./report-state.mjs');
    return await readGcState(home, async ({ db }) => {
      const inventory = runInventory();
      inventory.claims = pendingWorktreeClaims(db, project);
      const leases = new Set(
        db
          .prepare('SELECT name FROM leases WHERE expires > ?')
          .all(Date.now())
          .map(row => row.name),
      );
      const snapshots = new Map();
      let projects;
      for (const row of db.prepare('SELECT id, body FROM runs').iterate()) {
        const run = JSON.parse(String(row.body));
        const sameProject = absolute(run.project) && samePath(canonical(run.project), project);
        if (sameProject && typeof run.config?.baseBranch === 'string')
          inventory.baseBranches.add(run.config.baseBranch);
        let head;
        if (sameProject && row.id === run.id && !leases.has('run:' + run.id)) {
          if (run.directorBinding?.attemptId && ['succeeded', 'cancelled'].includes(run.state)) {
            const { projectId } = run.directorBinding;
            if (!snapshots.has(projectId)) {
              // Read the director's validated snapshot from this very same read-only connection.
              try {
                projects ??= await directorStore({ db, createRun: Store.prototype.createRun });
                snapshots.set(projectId, projects.snapshot(projectId));
              } catch {
                snapshots.set(projectId, null);
              }
            }
            const snapshot = snapshots.get(projectId);
            if (snapshot && samePath(canonical(snapshot.project.root), project)) head = terminalHead(run, snapshot);
          } else if (!run.directorBinding && !run.executor && run.state === 'succeeded') head = run.headSha;
        }
        if (head) {
          addRunOwners(inventory.owners, run, head);
          continue;
        }
        // Absolute paths also protect overlapping worktrees owned by another project or run.
        if (absolute(run.worktreeRoot)) inventory.activePaths.push(canonical(run.worktreeRoot));
        for (const resource of [run, ...Object.values(run.nodes ?? {})]) {
          if (absolute(resource?.cwd)) inventory.activePaths.push(canonical(resource.cwd));
          if ((sameProject || !run.project) && resource?.branch) inventory.activeBranches.add(resource.branch);
        }
      }
      return inventory;
    });
  } catch {
    return { ...state, unverified: true };
  }
}

async function directorStore(store) {
  const { openProjectStore } = await import('./project-store.mjs');
  return openProjectStore({ store, skipMigration: true });
}
function newestMtimeMs(treePath, admin, adminMtimeMs = undefined) {
  let newest = null;
  for (const target of [
    treePath,
    admin,
    path.join(admin, 'HEAD'),
    path.join(admin, 'index'),
    path.join(admin, 'gitdir'),
  ]) {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    const mtime = target === admin && adminMtimeMs !== undefined ? adminMtimeMs : stat?.mtimeMs;
    if (mtime !== undefined && (newest === null || mtime > newest)) newest = mtime;
  }
  return newest;
}
function activeWorktreeReason(tree, active) {
  const treePath = canonical(tree.path);
  if (active.activePaths.some(activePath => contains(treePath, activePath) || contains(activePath, treePath)))
    return 'active-run';
  if (tree.branch && active.activeBranches.has(tree.branch)) return 'active-run';
  if (active.unverified && tree.branch?.startsWith('kodo/')) return 'active-run-unverified';
  return null;
}

function requiredBases(owner, context) {
  const names = new Set([context.projectBase]);
  if (owner.run.config && Object.hasOwn(owner.run.config, 'baseBranch')) names.add(owner.run.config.baseBranch);
  return [...names].map(name => {
    const ref = context.refsByName.get(name);
    return { ref: 'refs/heads/' + name, tip: ref && !ref.symbolic ? ref.tip : null };
  });
}
function refsUnchanged(project, refs) {
  const current = lines(
    git(project, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...refs.map(item => item.ref)]),
  );
  return refs.every(item => current.includes([item.ref, item.tip, ''].join('\0')));
}
function mergedReason(owner, context) {
  for (const base of requiredBases(owner, context)) {
    if (!base.tip) return 'base-unavailable';
    if (!isAncestor(context.project, owner.headSha, base.tip)) return 'unmerged';
  }
  return null;
}

async function checkoutReason(tree, owner) {
  const status = (
    await gitWithoutFilters(tree.path, [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
      '-z',
    ])
  )
    .split('\0')
    .filter(Boolean);
  if (!status.includes('# branch.oid ' + owner.headSha) || !status.includes('# branch.head ' + tree.branch))
    return 'head-changed';
  if (status.some(record => !record.startsWith('# '))) return 'dirty';
  // Git status can hide tracked changes under these index flags and omit empty junctions.
  if (
    git(tree.path, ['ls-files', '-v', '-z'])
      .split('\0')
      .some(line => /^[a-zS] /.test(line))
  )
    return 'unverified-index';
  if (!(await regularTree(tree.path))) return 'unverified-tree';
  return null;
}

async function skipReason(tree, trees, context, format, adminMtimeMs = undefined) {
  const roots = [context.project, context.cwd, trees[0].path, ...trees.filter(t => t !== tree).map(t => t.path)];
  if (roots.some(root => contains(tree.path, root)) || context.protectedBranches.has(tree.branch)) return 'protected';
  const activeReason = activeWorktreeReason(tree, context.active);
  if (activeReason) return activeReason;
  if (tree.locked) return 'locked';
  try {
    // A missing checkout can simply be on an offline volume. Its gitdir may own the only HEAD/reflog.
    if (tree.prunable || !lstatSync(tree.path, { throwIfNoEntry: false })?.isDirectory()) return 'unavailable';
    if (tree.detached) return 'detached';
    const owner = context.active.owners.get(tree.branch);
    if (!owner || !samePath(owner.cwd, tree.path)) return 'unowned';
    if (tree.head !== owner.headSha) return 'head-changed';
    if (!samePath(tree.path, realpathSync.native(tree.path))) return 'unavailable';
    const admin = registeredCheckout(tree.path, context.adminRoot);
    if (!admin) return 'unavailable';
    const marker = lstatSync(path.join(admin, TASK_WORKTREE_MARKER), { throwIfNoEntry: false });
    const integration = tree.branch === owner.run.branch;
    if (marker || (integration && owner.run.directorBinding)) {
      if (!(integration && (await ownedTaskMarker(owner.run)))) return 'unowned';
    } else if (!ownsGcCheckout(context.project, tree.path, tree.branch, admin)) return 'unowned';
    if (
      [
        'MERGE_HEAD',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'BISECT_START',
        'rebase-merge',
        'rebase-apply',
        'sequencer',
      ].some(name => lstatSync(path.join(admin, name), { throwIfNoEntry: false }))
    )
      return 'in-progress';
    const dirty = await checkoutReason(tree, owner);
    if (dirty) return dirty;
    const merged = mergedReason(owner, context);
    if (merged) return merged;
    if (context.minAgeMs > 0) {
      const newest = newestMtimeMs(tree.path, admin, adminMtimeMs);
      if (newest === null || context.now - newest < context.minAgeMs) return 'recent';
    }
    // The same history check runs in the claimed checkout under the native locks.
    if (!['files', 'reftable'].includes(format)) return 'unsupported-ref-format';
    return adminMtimeMs === undefined ? privateHistory(context.project, tree.path, admin, format, owner.headSha) : null;
  } catch {
    return 'unavailable';
  }
}

const section = () => ({ removable: [], skipped: [], removed: [], failed: [] });

async function withOwner(owner, context, action) {
  return withWorktreeLock(context.project, async () => {
    const store = (context.store ??= new Store(context.home));
    const token = store.acquireLease('run:' + owner.run.id, 'gc');
    if (!token) return 'active-run';
    try {
      if (owner.run.directorBinding) context.director ??= await directorStore(store);
      const bases = requiredBases(owner, context);
      return await action(() => {
        if (!store.renewLease(token, 120000)) return 'active-run';
        if (!isDeepStrictEqual(store.getRun(owner.run.id), owner.run)) return 'run-changed';
        if (owner.run.directorBinding) {
          const snapshot = context.director.snapshot(owner.run.directorBinding.projectId);
          if (
            !samePath(canonical(snapshot.project.root), context.project) ||
            terminalHead(owner.run, snapshot) !== owner.terminalHead
          )
            return 'run-changed';
        }
        if (projectBaseBranch(context.project) !== context.projectBase || !refsUnchanged(context.project, bases))
          return 'base-changed';
        return null;
      });
    } finally {
      store.releaseLease(token);
    }
  });
}

async function record(context, report, row, branch, reason, remove) {
  if (!reason && context.apply) {
    try {
      reason = await withOwner(context.active.owners.get(branch), context, remove);
      if (!reason) report.removed.push(row);
    } catch (error) {
      report.failed.push({ ...row, error: error instanceof Error ? error.message : 'Git refused removal' });
    }
  }
  if (reason) report.skipped.push({ ...row, reason });
  else report.removable.push(row);
}

// In files repositories another local branch (and its reflog) can disappear during
// GC. Prove both sides of every private HEAD entry against the locked run branch.
function privateFileLog(admin) {
  const dir = path.join(admin, 'logs');
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory() || readdirSync(dir).some(name => name !== 'HEAD')) return null;
  const file = path.join(dir, 'HEAD');
  const log = lstatSync(file, { throwIfNoEntry: false });
  if (!log) return [];
  if (!log.isFile() || log.size > 4 * 1024 * 1024) return null;
  const tips = new Set();
  for (const entry of lines(readFileSync(file, 'latin1'))) {
    const [old, next] = entry.split(' ', 2);
    if (!fullSha(old) || !fullSha(next)) return null;
    for (const oid of [old, next]) if (!/^0+$/.test(oid)) tips.add(oid);
  }
  return [...tips];
}

function privateHistory(project, treePath, admin, format, headSha) {
  const revisions = ['^' + headSha],
    options = [];
  if (format === 'files') {
    const tips = privateFileLog(admin);
    if (!tips) return 'unverified-history';
    for (const oid of tips) revisions.push(oid);
  } else {
    // Reftable serializes ALL shared ref/reflog writers on the common stack.
    // --reflog includes old and new endpoints. Only subtract the locked common
    // store, even when the project is itself a linked checkout.
    const common = path.dirname(path.dirname(admin));
    const roots = lines(
      git(project, [
        '--git-dir',
        common,
        '--no-replace-objects',
        'rev-list',
        '--single-worktree',
        '--reflog',
        '--all',
        '--no-walk=unsorted',
        '--',
      ]),
    );
    if (!roots.length || roots.some(oid => !fullSha(oid))) return 'unverified-history';
    for (const oid of roots) revisions.push('^' + oid);
    options.push('--single-worktree', '--reflog', '--all');
  }
  if (['FETCH_HEAD', 'config.worktree'].some(name => lstatSync(path.join(admin, name), { throwIfNoEntry: false })))
    return 'private-history';
  // Ordinary worktree add/reset also writes ORIG_HEAD. Other private root refs may
  // contain operation state or non-commit objects. Leave those checkouts alone.
  for (const line of lines(
    git(treePath, ['for-each-ref', '--include-root-refs', '--format=%(refname)%00%(objectname)']),
  )) {
    const [name, oid] = line.split('\0');
    if (/^refs\/(?:worktree|bisect|rewritten)\//.test(name)) return 'private-history';
    if (name === 'HEAD' || name.startsWith('refs/')) continue;
    if (name !== 'ORIG_HEAD' || !fullSha(oid)) return 'private-history';
    revisions.push(oid);
  }
  if (
    git(
      treePath,
      ['--no-replace-objects', 'rev-list', '--max-count=1', ...options, '--stdin'],
      revisions.join('\n') + '\n',
    ).trim()
  )
    return 'private-history';
  return null;
}

function sameEntry(file, original) {
  const live = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return live && live.dev === original.dev && live.ino === original.ino && live.birthtimeNs === original.birthtimeNs;
}

async function removeClaimedCheckout(tree, admin, identity, owner, context, format, confirm, remove) {
  const row = beginWorktreeClaim(context.store.db, context.project, tree.path, admin, identity);
  const { parked: claimed } = claimPaths(row);
  const originalCheckout = () =>
    sameEntry(claimed, identity.tree) &&
    sameEntry(admin, identity.admin) &&
    registeredCheckout(claimed, context.adminRoot) === admin;
  try {
    // Git renames on the same volume and records the new path. A new arrival at the
    // public path can no longer be consumed by the final worktree remove.
    await moveGcWorktree(context.project, tree.path, claimed);
    if (!originalCheckout()) return 'registration-changed';
    const keep = await checkoutReason({ ...tree, path: claimed }, owner);
    if (keep) return keep;
    const history = privateHistory(context.project, claimed, admin, format, owner.headSha);
    if (history) return history;
    const changed = await confirm();
    if (changed) return changed;
    if (!originalCheckout()) return 'registration-changed';
    await remove(claimed);
    return null;
  } finally {
    await finishWorktreeClaim(context, row, worktreeList);
  }
}

async function recoverWorktrees(context, report) {
  const reserved = new Set();
  const recover = async rows => {
    for (const row of rows) {
      let parked;
      try {
        parked = claimPaths(row).parked;
        if (context.apply) {
          if (await finishWorktreeClaim(context, row, worktreeList)) (report.restored ??= []).push({ path: row.path });
          continue;
        }
        report.skipped.push({ path: row.path, recoveryPath: parked, reason: 'interrupted-cleanup' });
      } catch (error) {
        report.failed.push({ path: row.path, recoveryPath: parked, error: error.message });
      }
      reserved.add(fold(row.path));
      if (parked) reserved.add(fold(parked));
    }
  };
  if (!context.apply) await recover(context.active.claims);
  else
    await withWorktreeLock(context.project, async () => {
      context.store ??= new Store(context.home);
      await recover(pendingWorktreeClaims(context.store.db, context.project));
    });
  return reserved;
}

async function worktrees(project, trees, context, reserved, report) {
  const probe = gitRun(project, ['rev-parse', '--show-ref-format']);
  const format = probe.status === 0 ? probe.stdout.toString('utf8').trim() : null;
  for (const tree of trees) {
    if (reserved?.has(fold(tree.path))) continue;
    const reason = await skipReason(tree, trees, context, format);
    await record(context, report, { path: tree.path }, tree.branch, reason, async confirm => {
      const current = worktreeList(project);
      const target = current.find(t => samePath(t.path, tree.path));
      if (!target || target.branch !== tree.branch || target.head !== tree.head) return 'registration-changed';
      const admin = registeredCheckout(target.path, context.adminRoot);
      if (!admin) return 'registration-changed';
      // Creating Git's private locks updates the admin directory mtime. Keep the
      // pre-lock value for that directory only. HEAD, index and gitdir are reread.
      const identity = { tree: lstatSync(target.path, { bigint: true }), admin: lstatSync(admin, { bigint: true }) };
      const adminMtimeMs = Number(identity.admin.mtimeNs) / 1e6;
      const owner = context.active.owners.get(target.branch);
      const bases = requiredBases(owner, context);
      const refs = [{ ref: 'refs/heads/' + target.branch, tip: owner.headSha }, ...bases];
      const beforePrepare = confirm();
      if (beforePrepare) return beforePrepare;
      return withGcWorktreeGuard(project, admin, format, refs, async remove => {
        const locked = worktreeList(project);
        const live = locked.find(t => samePath(t.path, tree.path));
        if (
          !live ||
          live.branch !== tree.branch ||
          live.head !== tree.head ||
          !sameEntry(live.path, identity.tree) ||
          !sameEntry(admin, identity.admin) ||
          registeredCheckout(live.path, context.adminRoot) !== admin
        )
          return 'registration-changed';
        const keep = await skipReason(live, locked, context, format, adminMtimeMs);
        if (keep) return keep;
        if (!refsUnchanged(project, refs)) return 'ref-changed';
        const changed = await confirm();
        if (changed) return changed;
        return removeClaimedCheckout(live, admin, identity, owner, context, format, confirm, remove);
      });
    });
  }
}

// A rebase or bisect can still be using a branch after detaching HEAD.
function busyBranches(kept, adminRoot) {
  const busy = new Set(kept.map(t => t.branch));
  if (!kept.some(t => t.detached)) return busy;
  try {
    const admins = [path.dirname(adminRoot)];
    if (lstatSync(adminRoot, { throwIfNoEntry: false })) {
      for (const item of readdirSync(adminRoot, { withFileTypes: true })) {
        if (!item.isDirectory() || admins.length > 1000) return null;
        admins.push(path.join(adminRoot, item.name));
      }
    }
    for (const admin of admins) {
      for (const item of [
        'rebase-merge/head-name',
        'rebase-apply/head-name',
        'rebase-merge/update-refs',
        'BISECT_START',
      ]) {
        const file = path.join(admin, item);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isFile() || stat.size > 1024 * 1024) return null;
        for (const ref of lines(readFileSync(file, 'utf8'))) busy.add(ref.replace(/^refs\/heads\//, ''));
      }
    }
    return busy;
  } catch {
    return null;
  }
}
function branchReason(name, ref, kept, busy, planned, context) {
  if (context.active.activeBranches.has(name)) return 'active-run';
  if (context.active.unverified && name.startsWith('kodo/')) return 'active-run-unverified';
  if (context.protectedBranches.has(name) || ref.symbolic || busy?.has(name)) return 'protected';
  const owner = context.active.owners.get(name);
  if (!busy) return 'unavailable';
  if (!owner) return 'unowned';
  if (ref.tip !== owner.headSha) return 'head-changed';
  // A detached, renamed or partly removed checkout may still be resuming work on its recorded branch.
  try {
    if (
      kept.some(t => samePath(t.path, owner.cwd)) ||
      (!planned.has(fold(path.resolve(owner.cwd))) && lstatSync(owner.cwd, { throwIfNoEntry: false }))
    )
      return 'protected';
    return mergedReason(owner, context);
  } catch {
    return 'unavailable';
  }
}

function inspectBranches(refs, kept, planned, context) {
  const report = section();
  const busy = busyBranches(kept, context.adminRoot);
  for (const [name, ref] of refs) {
    // git switch can select this ref before any worktree reports it as checked out.
    const reason = branchReason(name, ref, kept, busy, planned, context) ?? 'shared-branch';
    report.skipped.push({ name, reason });
  }
  return report;
}
export async function collectGarbage(options) {
  const project = realpathSync.native(git(options.project, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''));
  let trees = worktreeList(project);
  const refsByName = new Map();
  for (const line of lines(
    git(project, ['for-each-ref', '--format=%(refname:lstrip=2)%00%(objectname)%00%(symref)', 'refs/heads/']),
  )) {
    const [name, tip, symbolic] = line.split('\0');
    refsByName.set(name, { tip, symbolic });
  }
  const names = [...refsByName.keys()];
  if (trees.length + names.length > 1000 || [...trees.map(t => t.path), ...names].some(n => n.length > 2048))
    throw new Error('GC inventory exceeds limits');
  const remote = git(project, ['for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD']).trim();
  const configured = git(project, ['config', '--default=', '--get', 'init.defaultBranch']).trim();
  const remoteBase = remote.replace(/^refs\/remotes\/origin\//, '');
  const projectBase = options.worktrees || options.branches ? projectBaseBranch(project) : null;
  const home = options.stateHome || stateHome();
  const active = await readRuns(home, project);
  const protectedBranches = new Set(['main', 'master', configured, remoteBase, projectBase, ...active.baseBranches]);
  for (const { symbolic } of refsByName.values()) {
    if (symbolic.startsWith('refs/heads/')) protectedBranches.add(symbolic.slice('refs/heads/'.length));
  }
  const common = git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  const adminRoot = path.join(realpathSync.native(common), 'worktrees');
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const minAgeMinutes = options.minAgeMinutes ?? DEFAULT_MIN_AGE_MINUTES;
  const context = {
    apply: Boolean(options.apply),
    refsByName,
    projectBase,
    protectedBranches,
    home,
    project,
    cwd: realpathSync.native(process.cwd()),
    store: null,
    director: null,
    adminRoot,
    active,
    now,
    minAgeMs: minAgeMinutes * 60_000,
  };
  const refs = {
    count: options.refs ? lines(git(project, ['for-each-ref', '--format=x', 'refs/kodo/'])).length : 0,
    inspected: Boolean(options.refs),
  };
  const treeReport = section();
  let branchReport;
  try {
    if (options.worktrees) {
      let reserved;
      if (active.claims.length) {
        reserved = await recoverWorktrees(context, treeReport);
        if (options.apply) trees = worktreeList(project);
      }
      await worktrees(project, trees, context, reserved, treeReport);
    }
    const planned = new Set((options.apply ? treeReport.removed : treeReport.removable).map(row => fold(row.path)));
    const kept = trees.filter(tree => !planned.has(fold(tree.path)));
    branchReport = options.branches ? inspectBranches(refsByName, kept, planned, context) : section();
  } finally {
    context.store?.close();
  }
  const secrets = Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) => value && /token|secret|password|api[_-]?key/i.test(name)),
  );
  return redact(
    {
      schemaVersion: 1,
      mode: options.apply ? 'apply' : 'dry-run',
      minAgeMinutes,
      project,
      worktrees: treeReport,
      branches: branchReport,
      refs,
    },
    secrets,
  );
}
