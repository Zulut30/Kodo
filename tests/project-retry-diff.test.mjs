import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { retryDiff } from '../runtime/project-retry-diff.mjs';
import { captureConflictDiff } from '../runtime/project-external-submission.mjs';

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function repository(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodo-retry-diff-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init');
  git(root, 'config', 'user.name', 'Kodo Diff');
  git(root, 'config', 'user.email', 'diff@example.invalid');
  const commit = async (name, content) => {
    await writeFile(path.join(root, name), content);
    git(root, 'add', '--all');
    git(root, 'commit', '-m', name);
    return git(root, 'rev-parse', 'HEAD').trim();
  };
  const baseSha = await commit('base.txt', 'base\n');
  const head = await commit('a.txt', 'changed\n');
  return { root, baseSha, head };
}

test('A failing git diff degrades to a structured truncated capture instead of throwing', async t => {
  const { root, baseSha } = await repository(t);
  const missing = 'f'.repeat(40);
  const failed = await retryDiff({ project: root, baseSha }, ['**'], missing, {});
  assert.deepEqual(failed, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  const thrown = await retryDiff({ project: root, baseSha }, ['**'], missing, {}, async () => {
    throw Object.assign(new Error('git exited 128'), { code: 128 });
  });
  assert.deepEqual(thrown, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // A failure after streaming part of the patch never leaks the partial diff.
  const partial = await retryDiff({ project: root, baseSha }, ['**'], missing, {}, async (_cmd, _args, options) => {
    options.consumeStdout('1\t0\ta.txt\0\0diff --git a/a.txt b/a.txt\n+partial\n');
    throw new Error('killed');
  });
  assert.equal(partial.diff, '');
  assert.equal(partial.reason, 'git_diff_failed');

  // Signal termination resolves with `code: null` and must also degrade cleanly without partial diff.
  const signalled = await retryDiff({ project: root, baseSha }, ['**'], missing, {}, async (_cmd, _args, options) => {
    options.consumeStdout('1\t0\ta.txt\0\0diff --git a/a.txt b/a.txt\n+partial\n');
    return { stdout: '', stderr: '', code: null };
  });
  assert.deepEqual(signalled, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });
});

test('The happy path keeps its fields and has no failure reason', async t => {
  const { root, baseSha, head } = await repository(t);
  const clean = await retryDiff({ project: root, baseSha }, ['a.txt'], head, {});
  assert.equal(clean.truncated, false);
  assert.deepEqual(clean.omittedFiles, []);
  assert.equal(clean.reason, undefined);
  assert.match(clean.diff, /^diff --git a\/a\.txt b\/a\.txt\n[\s\S]*\+changed\n$/);
});

test('A failed capture is persisted as truncated and keeps the conflict reason of the attempt', async t => {
  const { root, baseSha } = await repository(t);
  const runs = new Map([
    [
      'run-1',
      {
        project: root,
        baseSha,
        externalConflict: {
          writePaths: ['**'],
          previousAttempt: { attemptId: 'a1', headSha: 'f'.repeat(40), reason: 'project_integration_conflict' },
        },
      },
    ],
  ]);
  const store = {
    getRun: id => runs.get(id),
    updateRun: (id, patch) => runs.set(id, { ...runs.get(id), ...patch }),
  };
  const captured = await captureConflictDiff({ store, engine: { secrets: {} } }, 'run-1', ['**']);
  assert.deepEqual(captured, {
    attemptId: 'a1',
    headSha: 'f'.repeat(40),
    reason: 'project_integration_conflict',
    diff: '',
    omittedFiles: [],
    truncated: true,
    diffReason: 'git_diff_failed',
  });
  assert.deepEqual(runs.get('run-1').externalConflict.previousAttempt, captured);
});

function gitBlob(cwd, content) {
  const result = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd,
    input: content,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('Symlink-to-regular-file typechange keeps diff sections aligned with numstat entries', async t => {
  const { root } = await repository(t);
  git(root, 'update-index', '--add', '--cacheinfo', `120000,${gitBlob(root, 'target.txt')},link.txt`);
  git(root, 'update-index', '--add', '--cacheinfo', `100644,${gitBlob(root, 'before\n')},next.txt`);
  git(root, 'commit', '-m', 'typechange base');
  const baseSha = git(root, 'rev-parse', 'HEAD').trim();

  git(root, 'update-index', '--cacheinfo', `100644,${gitBlob(root, 'regular-now\n')},link.txt`);
  git(root, 'update-index', '--cacheinfo', `100644,${gitBlob(root, 'after\n')},next.txt`);
  git(root, 'commit', '-m', 'replace symlink with regular file');
  const head = git(root, 'rev-parse', 'HEAD').trim();

  // Both files owned: both halves of the typechange AND the following file appear intact.
  const both = await retryDiff({ project: root, baseSha }, ['link.txt', 'next.txt'], head, {});
  assert.equal(both.truncated, false);
  assert.deepEqual(both.omittedFiles, []);
  assert.match(both.diff, /deleted file mode 120000[\s\S]*-target\.txt/);
  assert.match(both.diff, /new file mode 100644[\s\S]*\+regular-now/);
  assert.match(both.diff, /diff --git a\/next\.txt b\/next\.txt[\s\S]*-before\n\+after\n/);

  // Only following file owned via a glob scope that bypasses Git pathspec filtering:
  // Git emits both link.txt and next.txt, so the parser itself must isolate the unowned typechange.
  let seenArgs;
  const { execute } = await import('../runtime/command.mjs');
  const onlyNext = await retryDiff({ project: root, baseSha }, ['n*.txt'], head, {}, (cmd, args, options) => {
    seenArgs = args;
    return execute(cmd, args, options);
  });
  assert.deepEqual(seenArgs.slice(seenArgs.indexOf('--') + 1), []);
  assert.equal(onlyNext.truncated, false);
  assert.deepEqual(onlyNext.omittedFiles, []);
  assert.doesNotMatch(onlyNext.diff, /link\.txt|regular-now|target\.txt/);
  assert.match(onlyNext.diff, /^diff --git a\/next\.txt b\/next\.txt[\s\S]*-before\n\+after\n$/);
});

test('Mixed binary, empty, and reverse typechanges stay aligned with following owned files', async t => {
  const { root } = await repository(t);
  const binHash = gitBlob(root, Buffer.from([0, 1, 2, 3]));
  git(root, 'update-index', '--add', '--cacheinfo', `100644,${binHash},bin-to-link.bin`);
  git(root, 'update-index', '--add', '--cacheinfo', `100644,${gitBlob(root, 'plain\n')},file-to-link.txt`);
  git(root, 'update-index', '--add', '--cacheinfo', `120000,${gitBlob(root, 'old-target')},link-to-empty.txt`);
  git(root, 'update-index', '--add', '--cacheinfo', `100644,${gitBlob(root, 'tail1\n')},z-tail.txt`);
  git(root, 'commit', '-m', 'mixed typechange base');
  const baseSha = git(root, 'rev-parse', 'HEAD').trim();

  git(root, 'update-index', '--cacheinfo', `120000,${gitBlob(root, 'bin-target')},bin-to-link.bin`);
  git(root, 'update-index', '--cacheinfo', `120000,${gitBlob(root, 'new-target')},file-to-link.txt`);
  git(root, 'update-index', '--cacheinfo', `100644,${gitBlob(root, '')},link-to-empty.txt`);
  git(root, 'update-index', '--cacheinfo', `100644,${gitBlob(root, 'tail2\n')},z-tail.txt`);
  git(root, 'commit', '-m', 'mixed typechange head');
  const head = git(root, 'rev-parse', 'HEAD').trim();

  const captured = await retryDiff(
    { project: root, baseSha },
    ['bin-to-link.bin', 'file-to-link.txt', 'link-to-empty.txt', 'z-tail.txt'],
    head,
    {},
  );
  assert.equal(captured.truncated, true);
  assert.deepEqual(captured.omittedFiles, ['bin-to-link.bin']);
  assert.doesNotMatch(captured.diff, /bin-to-link\.bin|bin-target/);
  assert.match(
    captured.diff,
    /diff --git a\/file-to-link\.txt[\s\S]*-plain[\s\S]*new file mode 120000[\s\S]*\+new-target/,
  );
  assert.match(captured.diff, /diff --git a\/link-to-empty\.txt[\s\S]*-old-target[\s\S]*new file mode 100644/);
  assert.match(captured.diff, /diff --git a\/z-tail\.txt b\/z-tail\.txt[\s\S]*-tail1\n\+tail2\n/);
});

test('Corrupt raw metadata header fails closed as git_diff_failed without partial diff', async t => {
  const { root, baseSha, head } = await repository(t);
  const mismatched = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(
      ':100644 100644 aaaaaaa bbbbbbb M\0other.txt\x001\t0\ta.txt\0\0diff --git a/a.txt b/a.txt\n+x\n',
    );
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(mismatched, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Unknown raw status letters (e.g. Z) must fail closed rather than shifting ownership boundaries.
  const unknownStatus = await retryDiff(
    { project: root, baseSha },
    ['n*.txt'],
    head,
    {},
    async (_cmd, _args, options) => {
      options.consumeStdout(
        ':120000 100644 aaaaaaa bbbbbbb Z\0link.txt\0' +
          ':100644 100644 ccccccc ddddddd M\0next.txt\x00' +
          '1\t1\tlink.txt\x001\t1\tnext.txt\0\0' +
          'diff --git a/link.txt b/link.txt\ndeleted file mode 120000\n-target.txt\n' +
          'diff --git a/link.txt b/link.txt\nnew file mode 100644\n+secret-link\n' +
          'diff --git a/next.txt b/next.txt\n-before\n+after\n',
      );
      return { stdout: '', stderr: '', code: 0 };
    },
  );
  assert.deepEqual(unknownStatus, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Non-empty header without NUL NUL terminator must fail closed even on code 0.
  const unterminatedHeader = await retryDiff(
    { project: root, baseSha },
    ['**'],
    head,
    {},
    async (_cmd, _args, options) => {
      options.consumeStdout(':100644 100644 aaaaaaa bbbbbbb M\0a.txt\x001\t0\ta.txt');
      return { stdout: '', stderr: '', code: 0 };
    },
  );
  assert.deepEqual(unterminatedHeader, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Typechange missing its second patch section must fail closed rather than saving half a patch.
  const truncatedTypechange = await retryDiff(
    { project: root, baseSha },
    ['**'],
    head,
    {},
    async (_cmd, _args, options) => {
      options.consumeStdout(
        ':120000 100644 aaaaaaa bbbbbbb T\0link.txt\x001\t1\tlink.txt\0\0' +
          'diff --git a/link.txt b/link.txt\ndeleted file mode 120000\n-target.txt\n',
      );
      return { stdout: '', stderr: '', code: 0 };
    },
  );
  assert.deepEqual(truncatedTypechange, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Extra unexpected patch section or missing body after valid metadata must fail closed.
  const extraSection = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(
      ':100644 100644 aaaaaaa bbbbbbb M\0a.txt\x001\t0\ta.txt\0\0' +
        'diff --git a/a.txt b/a.txt\n+x\n' +
        'diff --git a/extra.txt b/extra.txt\n+y\n',
    );
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(extraSection, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  const missingBody = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(':100644 100644 aaaaaaa bbbbbbb M\0a.txt\x001\t0\ta.txt\0\0');
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(missingBody, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Truncated final section (cut right after `diff --git ` or missing trailing bytes of a real hunk) fails closed.
  const realDiff = git(
    root,
    'diff',
    '--no-color',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--raw',
    '--numstat',
    '-z',
    '--patch',
    baseSha,
    head,
  );
  const bodyStart = realDiff.indexOf('\0\0') + 2;
  const cutPrefix = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(realDiff.slice(0, bodyStart + 'diff --git '.length));
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(cutPrefix, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  const cutTail = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(realDiff.slice(0, -5));
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(cutTail, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Out-of-order sections must fail closed instead of attributing an unowned file's patch to an owned entry.
  const swapped = await retryDiff({ project: root, baseSha }, ['p*.json'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(
      ':100644 100644 aaaaaaa bbbbbbb M\0package.json\0' +
        ':100644 100644 ccccccc ddddddd M\0registry.json\0' +
        '1\t1\tpackage.json\x001\t1\tregistry.json\0\0' +
        'diff --git a/registry.json b/registry.json\nindex ccccccc..ddddddd 100644\n--- a/registry.json\n+++ b/registry.json\n@@ -1 +1 @@\n-old\n+secret-registry\n' +
        'diff --git a/package.json b/package.json\nindex aaaaaaa..bbbbbbb 100644\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-old\n+new\n',
    );
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(swapped, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

  // Corrupt non-numeric numstat row (e.g. `:broken\t0\tb.txt`) must fail closed.
  const corruptNumstat = await retryDiff({ project: root, baseSha }, ['**'], head, {}, async (_cmd, _args, options) => {
    options.consumeStdout(
      ':100644 100644 aaaaaaa bbbbbbb M\0a.txt\0' +
        ':100644 100644 ccccccc ddddddd M\0b.txt\0' +
        '1\t0\ta.txt\0:broken\t0\tb.txt\0\0' +
        'diff --git a/a.txt b/a.txt\nindex aaaaaaa..bbbbbbb 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+a\n' +
        'diff --git a/b.txt b/b.txt\nindex ccccccc..ddddddd 100644\n--- a/b.txt\n+++ b/b.txt\n@@ -0,0 +1 @@\n+b\n',
    );
    return { stdout: '', stderr: '', code: 0 };
  });
  assert.deepEqual(corruptNumstat, { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });
});

test('UTF-8 and C-quoted diff headers match owned metadata paths accurately', async t => {
  const { root } = await repository(t);
  await writeFile(path.join(root, 'файл с пробелом.txt'), 'before\n');
  git(root, 'add', '--all');
  git(root, 'commit', '-m', 'utf8 base');
  const baseSha = git(root, 'rev-parse', 'HEAD').trim();
  await writeFile(path.join(root, 'файл с пробелом.txt'), 'after\n');
  git(root, 'add', '--all');
  git(root, 'commit', '-m', 'utf8 head');
  const head = git(root, 'rev-parse', 'HEAD').trim();

  const captured = await retryDiff({ project: root, baseSha }, ['**/*.txt'], head, {});
  assert.equal(captured.truncated, false);
  assert.deepEqual(captured.omittedFiles, []);
  assert.match(captured.diff, /-before\n\+after\n$/);
});
