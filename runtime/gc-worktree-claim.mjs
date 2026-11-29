import { lstatSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { gitWithoutFilters } from './ci-graph.mjs';
import { registeredCheckout } from './gc-ownership.mjs';

const key = value => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
const stat = name => lstatSync(name, { bigint: true, throwIfNoEntry: false });
const directoryId = entry =>
  entry?.isDirectory() && entry.ino ? [entry.dev, entry.ino, entry.birthtimeNs].join(':') : null;
const contains = (parent, child) => {
  const relative = path.relative(key(parent), key(child));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

export function pendingWorktreeClaims(db, project) {
  // Older Kodo databases are also opened read-only for a dry run.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gc_worktree_claims'").get()) return [];
  const rows = db.prepare('SELECT path, body FROM gc_worktree_claims WHERE project = ? LIMIT 1001').all(key(project));
  if (rows.length > 1000) throw new Error('GC recovery inventory exceeds limits');
  return rows;
}

export function beginWorktreeClaim(db, project, original, admin, identity) {
  const parent = path.dirname(original);
  const stage = mkdtempSync(path.join(parent, '.kodo-gc-'));
  try {
    const record = {
      stage: path.basename(stage),
      admin: path.basename(admin),
      parentId: directoryId(stat(parent)),
      stageId: directoryId(stat(stage)),
      treeId: directoryId(identity.tree),
      adminId: directoryId(identity.admin),
    };
    if (Object.values(record).includes(null)) throw new Error('Cannot identify the GC checkout');
    const row = { path: original, body: JSON.stringify(record) };
    // Commit the intent while the original checkout is still at its public path.
    db.prepare('INSERT INTO gc_worktree_claims(project, path, body) VALUES(?, ?, ?)').run(
      key(project),
      original,
      row.body,
    );
    return row;
  } catch (error) {
    rmdirSync(stage);
    throw error;
  }
}

export function claimPaths(row) {
  const record = JSON.parse(row.body);
  const parent = path.dirname(row.path);
  if (
    !path.isAbsolute(row.path) ||
    path.resolve(row.path) !== row.path ||
    parent === row.path ||
    !/^\.kodo-gc-[a-zA-Z0-9]{6}$/.test(record.stage) ||
    typeof record.admin !== 'string' ||
    !record.admin ||
    record.admin === '.' ||
    record.admin === '..' ||
    path.basename(record.admin) !== record.admin
  )
    throw new Error('Invalid GC recovery record');
  const stage = path.join(parent, record.stage);
  return { record, parent, stage, parked: path.join(stage, path.basename(row.path)) };
}

export const moveGcWorktree = (project, from, to) =>
  gitWithoutFilters(project, ['-C', from, '-C', project, 'worktree', 'move', '--', from, to], 30000);

// Caller holds the repository worktree lock. A retry only moves the recorded directory back.
// The ordinary GC checks run at its original path before any later removal.
export async function finishWorktreeClaim(context, row, list) {
  const { project, adminRoot, store } = context;
  const { record, parent, stage, parked } = claimPaths(row);
  const admin = path.join(adminRoot, record.admin);
  const failed = () => new Error('GC could not restore the checkout at ' + parked);
  if (directoryId(stat(parent)) !== record.parentId || key(realpathSync.native(parent)) !== key(parent)) throw failed();
  const stageStat = stat(stage);
  if (stageStat && directoryId(stageStat) !== record.stageId) throw failed();
  const tree = stat(parked);
  if (tree) {
    if (
      directoryId(tree) !== record.treeId ||
      directoryId(stat(admin)) !== record.adminId ||
      registeredCheckout(parked, adminRoot) !== admin ||
      stat(row.path)
    )
      throw failed();
    const holders = list(project);
    const held = holders.find(t => key(t.path) === key(parked));
    if (
      !held ||
      held.locked ||
      contains(parked, context.cwd) ||
      contains(parked, project) ||
      holders.some(t => t !== held && (key(t.path) === key(row.path) || contains(parked, t.path)))
    )
      throw failed();
    try {
      // Passing the parent lets native Git reject a new arrival at the original basename.
      await moveGcWorktree(project, parked, parent);
    } catch (cause) {
      throw new Error('GC retained the checkout at ' + parked, { cause });
    }
    if (directoryId(stat(row.path)) !== record.treeId || registeredCheckout(row.path, adminRoot) !== admin)
      throw failed();
  } else if (directoryId(stat(admin)) === record.adminId && directoryId(stat(row.path)) !== record.treeId) {
    // The registration survived but neither recorded location contains the original checkout.
    throw failed();
  }
  if (stageStat) rmdirSync(stage);
  store.db
    .prepare('DELETE FROM gc_worktree_claims WHERE project = ? AND path = ? AND body = ?')
    .run(key(project), row.path, row.body);
  return Boolean(tree);
}
