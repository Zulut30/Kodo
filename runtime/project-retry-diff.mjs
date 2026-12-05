import { createHash } from 'node:crypto';
import { execute } from './command.mjs';
import { ownsPath } from './contracts.mjs';
import { redact } from './security.mjs';

const limit = 64 * 1024;
const firstBoundary = 'diff --git ';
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

const RAW_ENTRY = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([ADMT])$/;
const NUMSTAT_ROW = /^(?:(\d+)\t(\d+)|(-)\t(-))\t([^\0]+)$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SECTION_META =
  /^(?:index |old mode |new mode |new file mode |deleted file mode |--- |\+\+\+ |Binary files |GIT binary patch)/;
const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '\\': 92, '"': 34 };

function decodeGitQuoted(text, start) {
  if (text[start] !== '"') return null;
  const bytes = [];
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') return { value: Buffer.from(bytes).toString('utf8'), next: i + 1 };
    if (ch === '\\') {
      const next = text[++i];
      if (next === undefined) return null;
      if (Object.hasOwn(C_ESCAPES, next)) bytes.push(C_ESCAPES[next]);
      else if (/^[0-7]{3}$/.test(text.slice(i, i + 3))) {
        bytes.push(Number.parseInt(text.slice(i, i + 3), 8));
        i += 2;
      } else return null;
    } else {
      const cp = text.codePointAt(i);
      const scalar = String.fromCodePoint(cp);
      if (cp > 0xffff) i++;
      bytes.push(...Buffer.from(scalar, 'utf8'));
    }
  }
  return null;
}

function matchesDiffHeader(line, name) {
  if (line === `diff --git a/${name} b/${name}` || line === `diff --git ${name} ${name}`) return true;
  if (!line.startsWith('diff --git "')) return false;
  const first = decodeGitQuoted(line, 11);
  if (!first || line[first.next] !== ' ') return false;
  const second = decodeGitQuoted(line, first.next + 1);
  if (!second || second.next !== line.length) return false;
  return (
    (first.value === `a/${name}` && second.value === `b/${name}`) || (first.value === name && second.value === name)
  );
}

// Parse NUL-delimited `--raw --numstat -z` metadata (falling back to numstat-only
// for synthetic streams). With --no-renames Git emits raw, numstat and patch
// entries in identical order, and typechanges (`T`) emit two consecutive patch
// sections (delete old mode + create new mode) for one numstat entry.
function parseDiffMetadata(header, scopes) {
  const tokens = header.split('\0');
  const rawEntries = [];
  let cursor = 0;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (!token.startsWith(':')) break;
    const match = RAW_ENTRY.exec(token);
    if (!match || match[3].length !== match[4].length || cursor + 1 >= tokens.length) return null;
    rawEntries.push({
      oldMode: match[1],
      newMode: match[2],
      oldHash: match[3],
      newHash: match[4],
      status: match[5],
      path: tokens[cursor + 1],
    });
    cursor += 2;
  }
  const rows = tokens.slice(cursor);
  if (!rows.length || (rawEntries.length && rawEntries.length !== rows.length)) return null;
  const parsed = [];
  for (let i = 0; i < rows.length; i++) {
    const match = NUMSTAT_ROW.exec(rows[i]);
    if (!match) return null;
    const numstatBinary = match[3] === '-';
    const added = numstatBinary ? null : Number(match[1]);
    const deleted = numstatBinary ? null : Number(match[2]);
    if (!numstatBinary && (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted))) return null;
    const name = match[5];
    const raw = rawEntries[i];
    if (raw && raw.path !== name) return null;
    parsed.push({
      name,
      owned: ownsPath(scopes, name),
      binary: numstatBinary || /[\x00-\x1f\x7f-\x9f]/.test(name),
      added,
      deleted,
      status: raw?.status ?? null,
      oldMode: raw?.oldMode ?? null,
      newMode: raw?.newMode ?? null,
      oldHash: raw?.oldHash ?? null,
      newHash: raw?.newHash ?? null,
      sections: raw?.status === 'T' ? 2 : 1,
    });
  }
  return parsed;
}

function verifyBlobSection(sectionText, sign, expectedHash, mode) {
  if (!expectedHash || /^0+$/.test(expectedHash)) return false;
  const lines = sectionText.endsWith('\n') ? sectionText.slice(0, -1).split('\n') : sectionText.split('\n');
  const chunks = [];
  let remaining = 0;
  for (const line of lines) {
    if (remaining > 0) {
      if (line[0] === sign) {
        chunks.push(line.slice(1) + '\n');
        remaining--;
      } else if (line.startsWith('\\ ') && chunks.length) {
        chunks[chunks.length - 1] = chunks[chunks.length - 1].slice(0, -1);
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER.exec(line);
      if (!match) return false;
      remaining =
        sign === '+' ? (match[4] === undefined ? 1 : Number(match[4])) : match[2] === undefined ? 1 : Number(match[2]);
    } else if (line.startsWith('\\ ') && chunks.length) {
      chunks[chunks.length - 1] = chunks[chunks.length - 1].slice(0, -1);
    }
  }
  const content = chunks.join('');
  if (mode === '160000') return content === `Subproject commit ${expectedHash}\n`;
  const buf = Buffer.from(content, 'utf8');
  const algo = expectedHash.length === 64 ? 'sha256' : 'sha1';
  const digest = createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');
  return digest === expectedHash;
}

function verifyWholeFilePatchHash(file, patch) {
  if (!file.status || file.status === 'M' || file.binary) return true;
  if (file.status === 'A') return verifyBlobSection(patch, '+', file.newHash, file.newMode);
  if (file.status === 'D') return verifyBlobSection(patch, '-', file.oldHash, file.oldMode);
  if (file.status === 'T') {
    const split = patch.indexOf(boundary);
    if (split < 0) return false;
    return (
      verifyBlobSection(patch.slice(0, split + 1), '-', file.oldHash, file.oldMode) &&
      verifyBlobSection(patch.slice(split + 1), '+', file.newHash, file.newMode)
    );
  }
  return true;
}

function createSectionValidator() {
  let lineIndex = 0,
    headerMatched = false,
    hasBodyLine = false,
    sawMinusHeader = false,
    pendingNewMode = false,
    pendingPlusHeader = false,
    pendingHunk = false,
    sawBinaryMarker = false,
    hunkOld = 0,
    hunkNew = 0,
    fileAdded = 0,
    fileDeleted = 0,
    inLine = false,
    linePrefix = '',
    invalid = false;

  function processMetaLine(line) {
    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER.exec(line);
      if (!match || !sawMinusHeader || pendingPlusHeader) {
        invalid = true;
        return;
      }
      hunkOld = match[2] === undefined ? 1 : Number(match[2]);
      hunkNew = match[4] === undefined ? 1 : Number(match[4]);
      pendingHunk = false;
      hasBodyLine = true;
      return;
    }
    if (line.startsWith('\\ ')) return;
    if (!SECTION_META.test(line)) {
      invalid = true;
      return;
    }
    hasBodyLine = true;
    if (line.startsWith('old mode ')) pendingNewMode = true;
    else if (line.startsWith('new mode ')) pendingNewMode = false;
    else if (line.startsWith('--- ')) {
      if (sawMinusHeader || pendingPlusHeader) invalid = true;
      else {
        sawMinusHeader = true;
        pendingPlusHeader = true;
      }
    } else if (line.startsWith('+++ ')) {
      if (!pendingPlusHeader) invalid = true;
      else {
        pendingPlusHeader = false;
        pendingHunk = true;
      }
    } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) sawBinaryMarker = true;
  }

  function processLine(line, file) {
    if (lineIndex === 0) {
      if (!matchesDiffHeader(line, file.name)) invalid = true;
      else headerMatched = true;
      return;
    }
    if (hunkOld > 0 || hunkNew > 0) {
      if (line[0] === ' ' || line === '') {
        hunkOld--;
        hunkNew--;
      } else if (line[0] === '+') {
        hunkNew--;
        fileAdded++;
      } else if (line[0] === '-') {
        hunkOld--;
        fileDeleted++;
      } else if (!line.startsWith('\\ ')) invalid = true;
      if (hunkOld < 0 || hunkNew < 0) invalid = true;
      return;
    }
    processMetaLine(line);
  }

  function resetSection() {
    lineIndex = 0;
    headerMatched = false;
    hasBodyLine = false;
    sawMinusHeader = false;
    pendingNewMode = false;
    pendingPlusHeader = false;
    pendingHunk = false;
    hunkOld = 0;
    hunkNew = 0;
    inLine = false;
    linePrefix = '';
  }

  return {
    get invalid() {
      return invalid;
    },
    feed(text, file) {
      if (invalid || !file || !text.length) return;
      let start = 0;
      while (start < text.length) {
        const nl = text.indexOf('\n', start);
        const end = nl < 0 ? text.length : nl;
        const cap = lineIndex === 0 ? Math.max(4096, Buffer.byteLength(file.name, 'utf8') * 8 + 64) : 96;
        if (end > start) {
          inLine = true;
          if (linePrefix.length < cap)
            linePrefix += text.slice(start, Math.min(end, start + (cap - linePrefix.length)));
        }
        if (nl < 0) break;
        processLine(linePrefix, file);
        lineIndex++;
        linePrefix = '';
        inLine = false;
        if (invalid) return;
        start = nl + 1;
      }
    },
    endSection(file, isLastSectionOfFile) {
      if (
        inLine ||
        !headerMatched ||
        !hasBodyLine ||
        pendingNewMode ||
        pendingPlusHeader ||
        pendingHunk ||
        hunkOld !== 0 ||
        hunkNew !== 0
      )
        invalid = true;
      resetSection();
      if (isLastSectionOfFile) {
        if (file.added === null ? !sawBinaryMarker : fileAdded !== file.added || fileDeleted !== file.deleted)
          invalid = true;
        fileAdded = 0;
        fileDeleted = 0;
        sawBinaryMarker = false;
      }
    },
  };
}

const failedCapture = () => ({ diff: '', omittedFiles: [], truncated: true, reason: 'git_diff_failed' });

function createRetryDiffCollector(scopes, secrets) {
  let stats = '',
    files,
    streamInvalid = false,
    expectedSections = 0,
    seenSections = 0,
    bodyPrefix = '',
    index = 0,
    section = 0,
    tail = '',
    patch = '',
    bytes = 0,
    rejected = false;
  const omittedFiles = [];
  const validator = createSectionValidator();
  let diff = '',
    remaining = limit;

  function append(text) {
    const file = files?.[index];
    validator.feed(text, file);
    if (validator.invalid) {
      streamInvalid = true;
      return;
    }
    if (!file?.owned || file.binary || rejected) return;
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
      if (!file.binary && !rejected && patch && !verifyWholeFilePatchHash(file, patch)) {
        streamInvalid = true;
      } else {
        const safe = redact(patch, secrets);
        if (file.binary || rejected || !safe || Buffer.byteLength(safe) > remaining) omittedFiles.push(file.name);
        else {
          diff += safe;
          remaining -= Buffer.byteLength(safe);
        }
      }
    }
    patch = '';
    bytes = 0;
    rejected = false;
  }
  function finishSection() {
    const file = files?.[index];
    if (!file) {
      streamInvalid = true;
      return;
    }
    const last = ++section >= file.sections;
    validator.endSection(file, last);
    if (validator.invalid) {
      streamInvalid = true;
      return;
    }
    if (!last) return;
    finish();
  }
  function consumeStdout(chunk) {
    if (streamInvalid) return;
    if (!files) {
      const searchFrom = Math.max(0, stats.length - 1);
      stats += chunk;
      const end = stats.indexOf('\0\0', searchFrom);
      if (end < 0) return;
      files = parseDiffMetadata(stats.slice(0, end), scopes);
      if (!files) {
        streamInvalid = true;
        stats = '';
        return;
      }
      expectedSections = files.reduce((sum, file) => sum + file.sections, 0);
      chunk = stats.slice(end + 2);
      stats = '';
    }
    if (bodyPrefix.length < firstBoundary.length) {
      bodyPrefix += chunk.slice(0, firstBoundary.length - bodyPrefix.length);
      if (!firstBoundary.startsWith(bodyPrefix)) {
        streamInvalid = true;
        return;
      }
      if (bodyPrefix.length === firstBoundary.length) seenSections = 1;
    }
    const text = tail + chunk;
    let start = 0,
      next;
    while ((next = text.indexOf(boundary, start)) >= 0) {
      append(text.slice(start, next + 1));
      finishSection();
      seenSections++;
      if (seenSections > expectedSections) {
        streamInvalid = true;
        return;
      }
      start = next + 1;
    }
    // Keep only a possible incomplete delimiter, never split a surrogate pair.
    const lastLine = text.lastIndexOf('\n');
    const split = lastLine >= start && boundary.startsWith(text.slice(lastLine)) ? lastLine : text.length;
    append(text.slice(start, split));
    tail = text.slice(split);
  }
  function finalize(result) {
    if (streamInvalid || !result || result.code !== 0) return failedCapture();
    if (!files) {
      // Empty diff emits zero bytes; an unterminated metadata header is corrupt.
      return stats.length > 0 ? failedCapture() : { diff: '', omittedFiles: [], truncated: false };
    }
    if (bodyPrefix !== firstBoundary) return failedCapture();
    append(tail);
    finishSection();
    if (streamInvalid || seenSections !== expectedSections || index !== files.length || section !== 0)
      return failedCapture();
    return { diff, omittedFiles, truncated: omittedFiles.length > 0 };
  }
  return { consumeStdout, finalize };
}

// With --no-renames Git emits raw, numstat and patch sections in identical order.
// Consume whole file patches only. A huge line/file never accumulates in memory.
export async function retryDiff(run, scopes, head, secrets, command = execute) {
  const collector = createRetryDiffCollector(scopes, secrets);
  let result;
  try {
    result = await command(
      'git',
      [
        '-c',
        'diff.suppressBlankEmpty=false',
        '--literal-pathspecs',
        'diff',
        '--no-color',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-relative',
        '--submodule=short',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--no-abbrev',
        '--raw',
        '--numstat',
        '-z',
        '--patch',
        run.baseSha,
        head,
        '--',
        ...pathspecs(scopes),
      ],
      { cwd: run.project, secrets, consumeStdout: collector.consumeStdout },
    );
  } catch {
    // A failed capture (bad object, non-zero exit, spawn error) must not abort retry
    // scheduling: report the attempt as truncated, without a partial patch.
    return failedCapture();
  }
  // Signal termination resolves with `code: null` in command.mjs; never accept a partial patch.
  return collector.finalize(result);
}
