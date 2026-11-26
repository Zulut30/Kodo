import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { gitBoundary } from './command.mjs';
import { gitWithoutFilters } from './ci-graph.mjs';
import { redact } from './security.mjs';

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const invocation = gitBoundary(['--no-optional-locks', ...args], env);
  const result = spawnSync('git', invocation.args, {
    cwd,
    env: invocation.env,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error('Git operation failed');
  return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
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
  const rel = path.relative(root, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function registeredCheckout(tree, adminRoot) {
  const pointer = path.join(tree.path, '.git');
  if (!lstatSync(pointer).isFile()) return false;
  const admin = realpathSync.native(git(tree.path, ['rev-parse', '--absolute-git-dir']).trimEnd());
  if (path.relative(adminRoot, path.dirname(admin)) !== '') return false;
  const back = readFileSync(path.join(admin, 'gitdir'), 'utf8').trimEnd();
  return path.relative(pointer, path.resolve(admin, back)) === '';
}

async function skipReason(tree, roots, adminRoot) {
  if (roots.some(root => contains(tree.path, root))) return 'protected';
  if (tree.locked) return 'locked';
  try {
    const stat = lstatSync(tree.path, { throwIfNoEntry: false });
    if (!stat) return tree.prunable ? null : 'unavailable';
    if (tree.prunable || !stat.isDirectory() || path.relative(tree.path, realpathSync.native(tree.path)) !== '')
      return 'unavailable';
    if (!registeredCheckout(tree, adminRoot)) return 'unavailable';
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
    return null;
  } catch {
    return 'unavailable';
  }
}
const section = () => ({ removable: [], skipped: [], removed: [] });
async function worktrees(project, trees, apply) {
  const report = section();
  const cwd = realpathSync.native(process.cwd());
  const protectedRoots = [trees[0].path, project, cwd];
  const common = git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
  const adminRoot = path.join(realpathSync.native(common), 'worktrees');
  const stale = [];
  for (const tree of trees) {
    const roots = [...protectedRoots, ...trees.filter(other => other !== tree).map(other => other.path)];
    const reason = await skipReason(tree, roots, adminRoot);
    const row = { path: tree.path };
    if (reason) {
      report.skipped.push({ ...row, reason });
      continue;
    }
    report.removable.push(row);
    if (!apply) continue;
    if (tree.prunable) {
      stale.push(row);
      continue;
    }
    try {
      await gitWithoutFilters(project, ['worktree', 'remove', '--', tree.path]);
    } catch {
      throw new Error('Git refused worktree removal');
    }
    report.removed.push(row);
  }
  if (apply) {
    const current = worktreeList(project);
    const prunable = current.filter(tree => tree.prunable);
    if (
      prunable.every(
        tree => stale.some(row => row.path === tree.path) && !lstatSync(tree.path, { throwIfNoEntry: false }),
      )
    ) {
      git(project, ['worktree', 'prune', '--expire', 'now']);
      const remaining = new Set(worktreeList(project).map(tree => tree.path));
      report.removed.push(...stale.filter(row => !remaining.has(row.path)));
    }
  }
  return report;
}
function branches(project, names, kept, apply) {
  const report = section();
  const remote = git(project, ['for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD']).trim();
  const configured = git(project, ['config', '--default=', '--get', 'init.defaultBranch']).trim();
  const base = [remote.replace(/^refs\/remotes\/origin\//, ''), 'main', 'master', configured].find(n =>
    names.includes(n),
  );
  const merged = new Set(
    base ? lines(git(project, ['branch', '--merged', 'refs/heads/' + base, '--format=%(refname:lstrip=2)'])) : [],
  );
  const protectedNames = new Set(['main', 'master', configured, base, ...kept.map(tree => tree.branch)]);
  for (const name of names) {
    const row = { name };
    const reason = protectedNames.has(name) ? 'protected' : merged.has(name) ? null : 'unmerged';
    if (reason) {
      report.skipped.push({ ...row, reason });
      continue;
    }
    report.removable.push(row);
    if (apply) {
      git(project, ['branch', '-d', '--', name]);
      report.removed.push(row);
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
  const refs = {
    count: options.refs ? lines(git(project, ['for-each-ref', '--format=x', 'refs/kodo/'])).length : 0,
    inspected: options.refs,
  };
  const treeReport = options.worktrees ? await worktrees(project, trees, options.apply) : section();
  const removablePaths = new Set((options.apply ? treeReport.removed : treeReport.removable).map(row => row.path));
  const kept = trees.filter(tree => !removablePaths.has(tree.path));
  const branchReport = options.branches ? branches(project, names, kept, options.apply) : section();
  const secrets = Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) => value && /token|secret|password|api[_-]?key/i.test(name)),
  );
  return redact(
    {
      schemaVersion: 1,
      mode: options.apply ? 'apply' : 'dry-run',
      project,
      worktrees: treeReport,
      branches: branchReport,
      refs,
    },
    secrets,
  );
}
