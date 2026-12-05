import { execute } from './command.mjs';
import { ownsPath } from './contracts.mjs';
import { redact } from './security.mjs';

const limit = 64 * 1024;
const boundary = '\ndiff --git ';

// Git pathspec and Kodo glob syntax differ (e.g. braces). Restrict Git to literal
// directory roots of patterns, then check each NUL-delimited filename with ownsPath.
function pathspecs(scopes) {
  const paths = scopes.map(scope => {
    const parts = scope.replace(/^\.\//, '').split('/');
    const glob = parts.findIndex(part => /[^\w.-]/.test(part));
    return (glob < 0 ? parts : parts.slice(0, glob)).join('/');
  });
  return paths.includes('') ? [] : [...new Set(paths)];
}

const RAW_ENTRY = /^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/;

// Parse NUL-delimited `--raw --numstat -z` metadata (falling back to numstat-only
// for synthetic streams). With --no-renames Git emits raw, numstat and patch
// entries in identical order, and typechanges (`T`) emit two consecutive patch
// sections (delete old mode + create new mode) for one numstat entry.
function parseDiffMetadata(header, scopes) {
  const tokens = header.split('\0');
  const statuses = [];
  const rawPaths = [];
  let cursor = 0;
  while (cursor < tokens.length) {
    const match = RAW_ENTRY.exec(tokens[cursor]);
    if (!match) break;
    if (cursor + 1 >= tokens.length) return null;
    statuses.push(match[1]);
    rawPaths.push(tokens[cursor + 1]);
    cursor += 2;
  }
  const rows = tokens.slice(cursor);
  if (statuses.length && statuses.length !== rows.length) return null;
  const parsed = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const firstTab = row.indexOf('\t');
    const secondTab = firstTab < 0 ? -1 : row.indexOf('\t', firstTab + 1);
    if (secondTab < 0) return null;
    const name = row.slice(secondTab + 1);
    if (statuses.length && rawPaths[i] !== name) return null;
    parsed.push({
      name,
      owned: ownsPath(scopes, name),
      binary: row.startsWith('-\t') || /[\x00-\x1f\x7f-\x9f]/.test(name),
      sections: statuses[i] === 'T' ? 2 : 1,
    });
  }
  return parsed;
}

// With --no-renames Git emits raw, numstat and patch sections in identical order.
// Consume whole file patches only. A huge line/file never accumulates in memory.
export async function retryDiff(run, scopes, head, secrets, command = execute) {
  let stats = '',
    files,
    headerInvalid = false,
    index = 0,
    section = 0,
    tail = '',
    patch = '',
    bytes = 0,
    rejected = false;
  const omittedFiles = [];
  let diff = '',
    remaining = limit;

  function append(text) {
    if (!files?.[index]?.owned || files[index].binary || rejected) return;
    bytes += Buffer.byteLength(text);
    if (bytes > remaining || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]/.test(text)) {
      rejected = true;
      patch = '';
    } else patch += text;
  }
  function finish() {
    const file = files[index++];
    section = 0;
    if (file?.owned) {
      const safe = redact(patch, secrets);
      if (file.binary || rejected || !safe || Buffer.byteLength(safe) > remaining) omittedFiles.push(file.name);
      else {
        diff += safe;
        remaining -= Buffer.byteLength(safe);
      }
    }
    patch = '';
    bytes = 0;
    rejected = false;
  }
  function finishSection() {
    const file = files?.[index];
    if (file && ++section < file.sections) return;
    finish();
  }
  function consumeStdout(chunk) {
    if (headerInvalid) return;
    if (!files) {
      const searchFrom = Math.max(0, stats.length - 1);
      stats += chunk;
      const end = stats.indexOf('\0\0', searchFrom);
      if (end < 0) return;
      files = parseDiffMetadata(stats.slice(0, end), scopes);
      if (!files) {
        headerInvalid = true;
        stats = '';
        return;
      }
      chunk = stats.slice(end + 2);
      stats = '';
    }
    const text = tail + chunk;
    let start = 0,
      next;
    while ((next = text.indexOf(boundary, start)) >= 0) {
      append(text.slice(start, next + 1));
      finishSection();
      start = next + 1;
    }
    // Keep only a possible incomplete delimiter, never split a surrogate pair.
    const lastLine = text.lastIndexOf('\n');
    const split = lastLine >= start && boundary.startsWith(text.slice(lastLine)) ? lastLine : text.length;
    append(text.slice(start, split));
    tail = text.slice(split);
  }

  let result;
  try {
    result = await command(
      'git',
      [
        '--literal-pathspecs',
        'diff',
        '--no-color',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--raw',
        '--numstat',
        '-z',
        '--patch',
        run.baseSha,
        head,
        '--',
        ...pathspecs(scopes),
      ],
      { cwd: run.project, secrets, consumeStdout },
    );
  } catch {
    // A failed capture (bad object, non-zero exit, spawn error) must not abort retry
    // scheduling: report the attempt as truncated, without a partial patch.
    return { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' };
  }
  if (headerInvalid || !result || result.code !== 0) {
    // Signal termination resolves with `code: null` in command.mjs; never accept a partial patch.
    return { diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' };
  }
  if (files) {
    append(tail);
    while (index < files.length) finish();
  }
  return { diff, omittedFiles, truncated: omittedFiles.length > 0 };
}
