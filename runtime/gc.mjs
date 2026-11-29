import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { gitBoundary } from './command.mjs';
import { gitWithoutFilters } from './ci-graph.mjs';
import { normalizeConfig } from './config.mjs';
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
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  if (!statSync(file).isFile()) throw new Error('Invalid project config file');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (!Object.hasOwn(config, 'baseBranch')) return null;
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
function registeredCheckout(tree, adminRoot) {
  const pointer = path.join(tree.path, '.git');
  if (!lstatSync(pointer).isFile()) return null;
  const admin = realpathSync.native(git(tree.path, ['rev-parse', '--absolute-git-dir']).trimEnd());
  if (!samePath(adminRoot, path.dirname(admin))) return null;
  const back = readFileSync(path.join(admin, 'gitdir'), 'utf8').trimEnd();
  return samePath(pointer, path.resolve(admin, back)) ? admin : null;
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
  return { unverified: false, activePaths: [], activeBranches: new Set(), owners: new Map() };
}

async function readRuns(home, project) {
  const state = runInventory();
  try {
    const file = lstatSync(path.join(home, 'state.sqlite'), { throwIfNoEntry: false });
    if (!file) return state;
    if (!file.isFile()) throw new Error('Invalid state file');
    const { readReportState } = await import('./report-state.mjs');
    return await readReportState(home, async ({ db }) => {
      const inventory = runInventory();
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
function newestMtimeMs(treePath, admin) {
  let newest = null;
  for (const target of [
    treePath,
    admin,
    path.join(admin, 'HEAD'),
    path.join(admin, 'index'),
    path.join(admin, 'gitdir'),
  ]) {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && (newest === null || stat.mtimeMs > newest)) newest = stat.mtimeMs;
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

function mergedReason(owner, context) {
  if (!context.baseSha) return 'base-unavailable';
  if (!isAncestor(context.project, owner.headSha, context.baseSha)) return 'unmerged';
  return null;
}

async function skipReason(tree, trees, context) {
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
    const admin = registeredCheckout(tree, context.adminRoot);
    if (!admin) return 'unavailable';
    const marker = lstatSync(path.join(admin, TASK_WORKTREE_MARKER), { throwIfNoEntry: false });
    const integration = tree.branch === owner.run.branch;
    if ((marker || (integration && owner.run.directorBinding)) && !(integration && (await ownedTaskMarker(owner.run))))
      return 'unowned';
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
    const merged = mergedReason(owner, context);
    if (merged) return merged;
    if (context.minAgeMs > 0) {
      const newest = newestMtimeMs(tree.path, admin);
      if (newest === null || context.now - newest < context.minAgeMs) return 'recent';
    }
    return null;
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
      if (!isDeepStrictEqual(store.getRun(owner.run.id), owner.run)) return 'run-changed';
      if (owner.run.directorBinding) {
        context.director ??= await directorStore(store);
        const snapshot = context.director.snapshot(owner.run.directorBinding.projectId);
        if (
          !samePath(canonical(snapshot.project.root), context.project) ||
          terminalHead(owner.run, snapshot) !== owner.terminalHead
        )
          return 'run-changed';
      }
      return await action(() => {
        if (projectBaseBranch(context.project) !== context.projectBase) return 'base-changed';
        return store.renewLease(token, 120000) ? null : 'active-run';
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

async function worktrees(project, trees, context) {
  const report = section();
  for (const tree of trees) {
    const reason = await skipReason(tree, trees, context);
    await record(context, report, { path: tree.path }, tree.branch, reason, async confirm => {
      const current = worktreeList(project);
      const target = current.find(t => samePath(t.path, tree.path));
      if (!target || target.branch !== tree.branch || target.head !== tree.head) return 'registration-changed';
      const keep = await skipReason(target, current, context);
      if (keep) return keep;
      if (git(project, ['rev-parse', 'refs/heads/' + context.base]).trim() !== context.baseSha) return 'base-changed';
      const changed = confirm();
      if (changed) return changed;
      // Git must still be able to enter this checkout when it starts. Run the removal from the
      // project so our own current directory does not prevent removal on Windows.
      await gitWithoutFilters(
        project,
        ['-C', target.path, '-C', project, 'worktree', 'remove', '--', target.path],
        30000,
      );
      return null;
    });
  }
  return report;
}

// Porcelain omits the attached branch while a rebase or bisect has temporarily detached HEAD.
// Git's branch porcelain protects these refs; update-ref needs the same protection explicitly.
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

async function branches(project, refs, kept, planned, context) {
  const report = section();
  const busy = busyBranches(kept, context.adminRoot);
  for (const [name, ref] of refs) {
    const reason = branchReason(name, ref, kept, busy, planned, context);
    await record(context, report, { name }, name, reason, async confirm => {
      const current = worktreeList(project);
      const keep = branchReason(name, ref, current, busyBranches(current, context.adminRoot), new Set(), context);
      if (keep) return keep;
      const changed = confirm();
      if (changed) return changed;
      // Verify the base and delete just this direct ref at its recorded tip in one Git transaction.
      const base = 'refs/heads/' + context.base;
      const branch = 'refs/heads/' + name;
      const input = ['verify ' + base, context.baseSha, 'delete ' + branch, ref.tip, ''];
      try {
        git(project, ['update-ref', '--no-deref', '--stdin', '-z'], input.join('\0'));
      } catch (error) {
        const actual = lines(git(project, ['for-each-ref', '--format=%(refname) %(objectname)', base, branch]));
        if (!actual.includes(branch + ' ' + ref.tip)) return 'head-changed';
        if (!actual.includes(base + ' ' + context.baseSha)) return 'base-changed';
        throw error;
      }
      return null;
    });
  }
  return report;
}
export async function collectGarbage(options) {
  const project = realpathSync.native(git(options.project, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''));
  const trees = worktreeList(project);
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
  const base = projectBase ?? [remoteBase, 'main', 'master', configured].find(n => refsByName.has(n));
  const baseRef = refsByName.get(base);
  const protectedBranches = new Set(['main', 'master', configured, remoteBase, projectBase]);
  for (const { symbolic } of refsByName.values()) {
    if (symbolic.startsWith('refs/heads/')) protectedBranches.add(symbolic.slice('refs/heads/'.length));
  }
  const common = git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  const adminRoot = path.join(realpathSync.native(common), 'worktrees');
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const minAgeMinutes = options.minAgeMinutes ?? DEFAULT_MIN_AGE_MINUTES;
  const home = options.stateHome || stateHome();
  const active = await readRuns(home, project);
  const context = {
    apply: Boolean(options.apply),
    base,
    projectBase,
    protectedBranches,
    baseSha: baseRef && !baseRef.symbolic ? baseRef.tip : null,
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
  let treeReport, branchReport;
  try {
    treeReport = options.worktrees ? await worktrees(project, trees, context) : section();
    const planned = new Set((options.apply ? treeReport.removed : treeReport.removable).map(row => fold(row.path)));
    const kept = trees.filter(tree => !planned.has(fold(tree.path)));
    branchReport = options.branches ? await branches(project, refsByName, kept, planned, context) : section();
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
