import { spawn } from 'node:child_process';
import { closeSync, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gitBoundary } from './command.mjs';
import { gitWithoutFilters } from './ci-graph.mjs';

const script = fileURLToPath(import.meta.url);
const alive = child => child.exitCode === null && child.signalCode === null;
const closed = child => new Promise(resolve => child.once('close', resolve));
function owns({ file, id }) {
  const live = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return live?.ino === id.ino && live.dev === id.dev;
}

async function hold(admin, format, refs) {
  const privateHead = format === 'files' ? path.join(admin, 'HEAD') : path.join(admin, 'reftable', 'tables.list');
  const owned = [];
  const control = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const requests = control[Symbol.asyncIterator]();
  process.stdout.on('error', () => {}); // An interrupted GC has already closed the pipes.
  try {
    for (const file of [path.join(admin, 'index'), privateHead]) {
      // Git follows symlinks when locking some files. Require the ordinary native layout.
      if (!lstatSync(file).isFile() || path.relative(realpathSync.native(file), file)) return;
      const lock = file + '.lock';
      const fd = openSync(lock, 'wx', 0o600);
      owned.push({ file: lock, fd, id: fstatSync(fd, { bigint: true }) });
    }
    // Open only the common ref store. Mapping the target's private reftable in this
    // long-lived process would prevent worktree remove from unlinking it on Windows.
    const { args, env } = gitBoundary(
      [
        '--git-dir',
        path.dirname(path.dirname(admin)),
        '-c',
        'core.filesRefLockTimeout=100',
        '-c',
        'core.packedRefsTimeout=100',
        '-c',
        'reftable.lockTimeout=100',
        'update-ref',
        '--no-deref',
        '--stdin',
        '-z',
      ],
      process.env,
    );
    const git = spawn('git', args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const done = closed(git);
    git.once('error', () => {});
    git.stdin.on('error', () => {});
    const replies = createInterface({ input: git.stdout, crlfDelay: Infinity });
    try {
      const input = ['start'];
      for (const [ref, tip] of refs) input.push('verify ' + ref, tip);
      git.stdin.write([...input, 'prepare', ''].join('\0'));
      for await (const reply of replies) {
        if (reply !== 'prepare: ok') continue;
        process.stdout.write('prepared\n');
        const request = await requests.next();
        if (request.done) return;
        const claimed = JSON.parse(request.value);
        if (!alive(git) || !owned.every(owns)) return;
        // This helper owns BOTH the locks and the destructive child. EOF or death of
        // the caller cannot release a lock while native removal is still running.
        try {
          const project = process.cwd();
          await gitWithoutFilters(project, ['-C', claimed, '-C', project, 'worktree', 'remove', '--', claimed], 30000);
          process.stdout.write('removed\n');
        } catch {
          process.stdout.write('refused\n');
        }
        await requests.next(); // keep protection through a possible rollback to the original path
        return;
      }
    } finally {
      git.stdin.end(); // Explicit 'start' aborts on EOF. Never commit.
      await done;
    }
  } finally {
    control.close();
    for (const lock of owned.reverse()) {
      try {
        // Removal already unlinked these on success. A replacement registration
        // at the same pathname may now belong to another process.
        if (owns(lock)) unlinkSync(lock.file);
      } finally {
        closeSync(lock.fd);
      }
    }
  }
}

/** Reserve the private HEAD and index and atomically verify the shared refs at their exact tips.
 * @param {string} project
 * @param {string} admin
 * @param {string} format
 * @param {{ref:string, tip:string}[]} refs
 * @param {(remove: (path:string) => Promise<void>) => Promise<string|null>} action
 */
export async function withGcWorktreeGuard(project, admin, format, refs, action) {
  if (!['files', 'reftable'].includes(format)) return 'unsupported-ref-format';
  const expected = new Map();
  for (const { ref, tip } of refs) {
    if (
      typeof ref !== 'string' ||
      !ref.startsWith('refs/heads/') ||
      ref.includes('\0') ||
      typeof tip !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip) ||
      /^0+$/.test(tip) ||
      (expected.has(ref) && expected.get(ref) !== tip)
    )
      return 'unverified-refs';
    expected.set(ref, tip);
  }
  if (expected.size < 2) return 'unverified-refs';
  const { env } = gitBoundary([], process.env);
  for (const key of Object.keys(env)) if (/^(?:GIT_|NODE_)/i.test(key)) delete env[key];
  const child = spawn(process.execPath, [script, admin, format, JSON.stringify([...expected])], {
    cwd: project,
    env,
    windowsHide: true,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = closed(child);
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = replies[Symbol.asyncIterator]();
  const unavailable = () => replies.close();
  child.once('error', unavailable);
  child.stdin.on('error', unavailable);
  const deadline = setTimeout(unavailable, 10000);
  try {
    if ((await next.next()).value !== 'prepared' || !alive(child)) return 'git-lock-unavailable';
    clearTimeout(deadline);
    return await action(async claimed => {
      child.stdin.write(JSON.stringify(claimed) + '\n');
      if ((await next.next()).value !== 'removed') throw new Error('Git refused guarded worktree removal');
    });
  } finally {
    clearTimeout(deadline);
    child.stdin.end();
    await done;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script)
  await hold(process.argv[2], process.argv[3], JSON.parse(process.argv[4])).catch(() => {
    process.exitCode = 1;
  });
