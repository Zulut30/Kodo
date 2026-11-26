import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { gitBoundary } from './command.mjs';
import { gitWithoutFilters } from './ci-graph.mjs';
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

function gitRun(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const invocation = gitBoundary(['--no-optional-locks', ...args], env);
  return spawnSync('git', invocation.args, {
    cwd,
    env: invocation.env,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
}
function git(cwd, args) {
  const result = gitRun(cwd, args);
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
function worktreeList(project) {
  const output = git(project, ['worktree', 'list', '--porcelain', '-z', '--expire', 'now']);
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
function isTerminalRun(run, id, activeLeases) {
  if (!['succeeded', 'failed', 'cancelled'].includes(run?.state)) return false;
  if (activeLeases.has('run:' + id)) return false;
  if (
    run.executor?.kind === 'external' &&
    run.state !== 'cancelled' &&
    run.externalCompletion?.integration?.status !== 'integrated'
  )
    return false;
  return true;
}
async function readActiveRuns(home, project, now) {
  const empty = {
    available: false,
    unverified: false,
    activePaths: [],
    activeBranches: new Set(),
    terminalRunIds: new Set(),
  };
  const dbFile = path.join(home, 'state.sqlite');
  if (!lstatSync(dbFile, { throwIfNoEntry: false })?.isFile()) return empty;
  try {
    const { readReportState } = await import('./report-state.mjs');
    return await readReportState(home, ({ db, tables }) => {
      const activeLeases = new Set();
      if (tables.has('leases')) {
        for (const row of db.prepare('SELECT name FROM leases WHERE expires > ?').all(now))
          if (typeof row.name === 'string') activeLeases.add(row.name);
      }
      const activePaths = [];
      const activeBranches = new Set();
      const terminalRunIds = new Set();
      if (tables.has('runs')) {
        for (const row of db.prepare('SELECT id, body FROM runs').all()) {
          const run = JSON.parse(String(row.body));
          const id = String(row.id);
          if (isTerminalRun(run, id, activeLeases)) {
            terminalRunIds.add(id);
            continue;
          }
          if (typeof run.cwd === 'string' && run.cwd) activePaths.push(canonical(run.cwd));
          if (typeof run.worktreeRoot === 'string' && run.worktreeRoot) activePaths.push(canonical(run.worktreeRoot));
          const sameProject = !run.project || samePath(canonical(run.project), project);
          if (sameProject && typeof run.branch === 'string' && run.branch) activeBranches.add(run.branch);
        }
      }
      return { available: true, unverified: false, activePaths, activeBranches, terminalRunIds };
    });
  } catch {
    return { ...empty, unverified: true };
  }
}
function taskMarkerReason(admin, active) {
  const markerPath = path.join(admin, TASK_WORKTREE_MARKER);
  const stat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (active.unverified) return 'active-run-unverified';
  if (!active.available || !stat.isFile()) return 'active-run';
  const runId = readFileSync(markerPath, 'utf8').split(':')[0];
  return runId && active.terminalRunIds.has(runId) ? null : 'active-run';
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

async function skipReason(tree, roots, context) {
  if (roots.some(root => contains(tree.path, root))) return 'protected';
  const activeReason = activeWorktreeReason(tree, context.active);
  if (activeReason) return activeReason;
  if (tree.locked) return 'locked';
  try {
    const stat = lstatSync(tree.path, { throwIfNoEntry: false });
    if (!stat) return tree.prunable ? null : 'unavailable';
    if (tree.prunable || !stat.isDirectory() || !samePath(tree.path, realpathSync.native(tree.path)))
      return 'unavailable';
    const admin = registeredCheckout(tree, context.adminRoot);
    if (!admin) return 'unavailable';
    const markerReason = taskMarkerReason(admin, context.active);
    if (markerReason) return markerReason;
    if (
      await gitWithoutFilters(tree.path, [
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
        '--ignored',
        '--ignore-submodules=none',
        '-z',
      ])
    )
      return 'dirty';
    if (tree.detached) return 'detached';
    if (!tree.branch) return 'unavailable';
    // Git status can hide tracked changes under these index flags.
    if (
      git(tree.path, ['ls-files', '-v', '-z'])
        .split('\0')
        .some(line => /^[a-zS] /.test(line))
    )
      return 'unverified-index';
    if (!context.base || !context.merged.has(tree.branch)) return 'unmerged';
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
async function worktrees(project, trees, context) {
  const report = section();
  const cwd = realpathSync.native(process.cwd());
  const protectedRoots = [trees[0].path, project, cwd];
  const stale = [];
  for (const tree of trees) {
    const roots = [...protectedRoots, ...trees.filter(other => other !== tree).map(other => other.path)];
    const reason = await skipReason(tree, roots, context);
    const row = { path: tree.path };
    if (reason) {
      report.skipped.push({ ...row, reason });
      continue;
    }
    report.removable.push(row);
    if (!context.apply) continue;
    if (tree.prunable) {
      stale.push(row);
      continue;
    }
    try {
      await gitWithoutFilters(project, ['worktree', 'remove', '--', tree.path]);
      report.removed.push(row);
    } catch {
      report.failed.push({ ...row, error: 'Git refused worktree removal' });
    }
  }
  if (context.apply && stale.length) {
    try {
      let current = worktreeList(project);
      const eligible = new Set(stale.map(row => row.path));
      // Git prunes all stale entries. Apply it only to the verified set.
      const canPrune = current.every(
        tree => !tree.prunable || (eligible.has(tree.path) && !lstatSync(tree.path, { throwIfNoEntry: false })),
      );
      if (canPrune) {
        git(project, ['worktree', 'prune', '--expire', 'now']);
        current = worktreeList(project);
      }
      const remaining = new Set(current.map(tree => tree.path));
      const error = canPrune
        ? 'Git worktree prune left entry'
        : 'Git worktree prune would affect a protected or changed entry';
      for (const row of stale) {
        if (remaining.has(row.path)) report.failed.push({ ...row, error });
        else report.removed.push(row);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Git refused worktree prune';
      for (const row of stale) report.failed.push({ ...row, error: message });
    }
  }
  return report;
}
function branches(project, names, kept, context) {
  const report = section();
  const protectedNames = new Set([
    'main',
    'master',
    context.configured,
    context.base,
    ...kept.map(tree => tree.branch),
  ]);
  for (const name of names) {
    const row = { name };
    const reason = context.active.activeBranches.has(name)
      ? 'active-run'
      : context.active.unverified && name.startsWith('kodo/')
        ? 'active-run-unverified'
        : protectedNames.has(name)
          ? 'protected'
          : context.base && context.merged.has(name)
            ? null
            : 'unmerged';
    if (reason) {
      report.skipped.push({ ...row, reason });
      continue;
    }
    report.removable.push(row);
    if (!context.apply) continue;
    try {
      if (!isAncestor(project, 'refs/heads/' + name, 'refs/heads/' + context.base)) {
        report.skipped.push({ ...row, reason: 'unmerged' });
        continue;
      }
      git(project, ['branch', '-D', '--', name]);
      report.removed.push(row);
    } catch (error) {
      report.failed.push({ ...row, error: error instanceof Error ? error.message : 'Git refused branch deletion' });
    }
  }
  return report;
}
export async function collectGarbage(options) {
  const project = realpathSync.native(git(options.project, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''));
  const trees = worktreeList(project);
  const names = lines(git(project, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/']));
  if (trees.length + names.length > 1000 || [...trees.map(t => t.path), ...names].some(n => n.length > 2048))
    throw new Error('GC inventory exceeds limits');
  const remote = git(project, ['for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD']).trim();
  const configured = git(project, ['config', '--default=', '--get', 'init.defaultBranch']).trim();
  const base = [remote.replace(/^refs\/remotes\/origin\//, ''), 'main', 'master', configured].find(n =>
    names.includes(n),
  );
  const merged = new Set(
    base ? lines(git(project, ['branch', '--merged', 'refs/heads/' + base, '--format=%(refname:lstrip=2)'])) : [],
  );
  const common = git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  const adminRoot = path.join(realpathSync.native(common), 'worktrees');
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const minAgeMinutes = options.minAgeMinutes ?? DEFAULT_MIN_AGE_MINUTES;
  const active = await readActiveRuns(options.stateHome || stateHome(), project, now);
  const context = {
    apply: Boolean(options.apply),
    base,
    configured,
    merged,
    adminRoot,
    active,
    now,
    minAgeMs: minAgeMinutes * 60_000,
  };
  const refs = {
    count: options.refs ? lines(git(project, ['for-each-ref', '--format=x', 'refs/kodo/'])).length : 0,
    inspected: Boolean(options.refs),
  };
  const treeReport = options.worktrees ? await worktrees(project, trees, context) : section();
  const removablePaths = new Set((options.apply ? treeReport.removed : treeReport.removable).map(row => row.path));
  const kept = trees.filter(tree => !removablePaths.has(tree.path));
  const branchReport = options.branches ? branches(project, names, kept, context) : section();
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
