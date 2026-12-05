import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execute } from './command.mjs';

const marker = 'kodo-gc-worktree';
const pathKey = value => {
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};

export function registeredCheckout(directory, adminRoot) {
  const pointer = path.join(directory, '.git');
  const stat = lstatSync(pointer);
  if (!stat.isFile() || stat.size > 128 * 1024) return null;
  const link = readFileSync(pointer, 'utf8').replace(/\r?\n$/, '');
  if (!link.startsWith('gitdir: ') || link.length === 8) return null;
  const admin = realpathSync.native(path.resolve(directory, link.slice(8)));
  if (pathKey(adminRoot) !== pathKey(path.dirname(admin))) return null;
  const backPointer = path.join(admin, 'gitdir');
  const backStat = lstatSync(backPointer);
  if (!backStat.isFile() || backStat.size > 128 * 1024) return null;
  const back = pathKey(path.resolve(admin, readFileSync(backPointer, 'utf8').replace(/\r?\n$/, '')));
  return back === pathKey(pointer) || back === pathKey(realpathSync.native(pointer)) ? admin : null;
}

function checkoutIdentity(project, directory, branch, admin) {
  const scope = [pathKey(realpathSync.native(project)), pathKey(realpathSync.native(directory)), branch];
  for (const dir of [directory, admin]) {
    const stat = lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return null;
    scope.push([stat.dev, stat.ino, stat.birthtimeNs].join(':'));
  }
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

// Git records the one-time challenge in this checkout's private HEAD log during creation.
// A user can remove and replace the checkout before Git even returns to us. Attest both
// directories to that invocation before installing a marker that survives reflog expiration.
export async function markGcCheckout(project, directory, branch, common, creation, signal) {
  const admin = registeredCheckout(directory, path.join(common, 'worktrees'));
  if (!admin) throw new Error('Cannot verify Kodo worktree registration');
  const identity = checkoutIdentity(project, directory, branch, admin);
  if (!identity) return;
  const { stdout } = await execute(
    'git',
    [
      '--git-dir',
      admin,
      'reflog',
      'show',
      '--no-notes',
      '--no-patch',
      '--no-show-signature',
      '--format=%gs',
      '--fixed-strings',
      '--grep-reflog=' + creation,
      '-1',
      'HEAD',
      '--',
    ],
    { cwd: project, rawOutput: true, signal },
  );
  if (!stdout.trimEnd().startsWith(creation + ': ') || identity !== checkoutIdentity(project, directory, branch, admin))
    throw new Error('Kodo worktree registration changed during creation');
  writeFileSync(path.join(admin, marker), identity, { flag: 'wx', mode: 0o600 });
}

export function ownsGcCheckout(project, directory, branch, admin) {
  const file = path.join(admin, marker);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return (
    stat?.isFile() &&
    stat.size === 64 &&
    readFileSync(file, 'utf8') === checkoutIdentity(project, directory, branch, admin)
  );
}
