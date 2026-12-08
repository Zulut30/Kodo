import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const [verify, smoke, publish, npmJob] = workflow.split(/\n  (?:smoke|publish|npm):\n/);

function assertInOrder(section, tokens) {
  let previous = -1;
  for (const token of tokens) {
    const at = section.indexOf(token, previous + 1);
    assert.notEqual(at, -1, token);
    previous = at;
  }
}

test('release jobs gate publication on a verified tag, fast checks and both native smoke runs', () => {
  assert.match(verify, /on:\n  push:\n    tags: \['v\*'\]/);
  assert.ok(verify.includes('  pull_request:\n    paths:\n      - .github/workflows/release.yml'));
  assert.match(verify, /permissions:\n  contents: read\n/);
  assert.equal(workflow.match(/\bwrite\b/g).length, 4);
  assert.match(publish, /permissions:\n      contents: write\n      id-token: write\n      attestations: write/);
  for (const [, action] of workflow.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/[\w-]+@[a-f\d]{40}$/);
  assert.ok(verify.includes('fetch-depth: 0'));
  assert.ok(
    verify.includes(
      "if: github.event_name == 'push'\n        run: git merge-base --is-ancestor HEAD refs/remotes/origin/main",
    ),
  );
  assert.ok(publish.includes("if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"));
  for (const cmd of [
    'npm ci --ignore-scripts',
    'npm run validate',
    'npm run format:check',
    'npm run lint',
    'npm run typecheck',
    'npm run test:fast',
  ])
    assert.ok(verify.includes('- run: ' + cmd));
  assert.match(smoke, /needs: verify-tag/);
  assert.match(smoke, /os: \[ubuntu-latest, windows-latest\]/);
  assert.match(smoke, /runs-on: \$\{\{ matrix.os \}\}/);
  assert.match(smoke, /node-version: '24\./);
  assert.match(publish, /needs: \[verify-tag, smoke\]/);
});

test('both smoke runners and publication consume the same immutable release artifact', () => {
  assert.equal(workflow.match(/\bnpm pack\b/g)?.length, 1);
  assertInOrder(verify, [
    'npm run test:fast',
    'npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP/release-assets"',
    'cd "$RUNNER_TEMP/release-assets"',
    'tarball="zulut30-kodo-${version}.tgz"',
    'sha256sum "$tarball" > SHA256SUMS',
    'actions/upload-artifact@',
    'id: upload',
    'name: release-assets-${{ github.run_attempt }}',
    'path: ${{ runner.temp }}/release-assets',
    'if-no-files-found: error',
  ]);
  assert.ok(verify.includes('artifact-id: ${{ steps.upload.outputs.artifact-id }}'));
  assert.ok(verify.includes('tarball: ${{ steps.pack.outputs.tarball }}'));
  assert.ok(verify.includes('echo "tarball=$tarball" >> "$GITHUB_OUTPUT"'));
  for (const job of [smoke, publish]) {
    assertInOrder(job, [
      'actions/download-artifact@',
      'artifact-ids: ${{ needs.verify-tag.outputs.artifact-id }}',
      'path: ${{ runner.temp }}/release-assets',
    ]);
  }
  assertInOrder(smoke, [
    'actions/download-artifact@',
    'ARCHIVE: ${{ runner.temp }}/release-assets/${{ needs.verify-tag.outputs.tarball }}',
    'node scripts/package-smoke.mjs --archive "$ARCHIVE"',
  ]);
  assertInOrder(publish, [
    'TARBALL: ${{ needs.verify-tag.outputs.tarball }}',
    'actions/download-artifact@',
    'working-directory: ${{ runner.temp }}/release-assets',
    'sha256sum --check --strict SHA256SUMS',
    'actions/attest-build-provenance@',
    '${{ runner.temp }}/release-assets/${{ env.TARBALL }}\n            ${{ runner.temp }}/release-assets/SHA256SUMS',
    'working-directory: ${{ runner.temp }}/release-assets',
    'GH_REPO: ${{ github.repository }}',
    'if release_state="$(gh release view "$GITHUB_REF_NAME"',
    'gh release download "$GITHUB_REF_NAME" --dir "$existing" --pattern "$TARBALL" --pattern SHA256SUMS',
    'cmp "$existing/SHA256SUMS" SHA256SUMS',
    'cmp "$existing/$TARBALL" "$TARBALL"',
    'case "$release_state" in',
    'draft)',
    'gh release view "$GITHUB_REF_NAME" --json assets --jq',
    'gh release edit "$GITHUB_REF_NAME" --draft=false --verify-tag',
    'published)',
    'else',
    'gh release create "$GITHUB_REF_NAME" "$TARBALL" SHA256SUMS --verify-tag --generate-notes',
    'gh release view "$GITHUB_REF_NAME" --json isDraft,isPrerelease --jq',
  ]);
  assert.doesNotMatch(publish, /gh release (?:delete|upload)|--clobber/);
  assert.deepEqual(publish.match(/gh release edit [^\n]+/g), [
    'gh release edit "$GITHUB_REF_NAME" --draft=false --verify-tag',
  ]);
});

test('a retry publishes a complete matching draft and retains incomplete or changed drafts', t => {
  let bash = 'bash';
  if (process.platform === 'win32') {
    const gitPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
    assert.equal(gitPath.status, 0, gitPath.stderr);
    bash = path.resolve(gitPath.stdout.trim(), '../../../bin/bash.exe');
    if (!existsSync(bash)) return t.skip('The Ubuntu release step requires Bash');
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'kodo-release-retry-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const state = path.join(scratch, 'state');
  writeFileSync(path.join(scratch, 'archive.tgz'), 'verified');
  writeFileSync(path.join(scratch, 'SHA256SUMS'), 'verified manifest');
  const step = publish.split('      - name: Verify and publish release\n')[1].split('        run: |\n')[1];
  const gh = `gh() {
    case "$2" in
      view)
        case "$*" in
          *'.assets | length'*) echo "$ASSET_COUNT" ;;
          *'.isDraft or .isPrerelease'*) if grep -qx published state; then echo false; else echo true; fi ;;
          *'--jq .isDraft') if grep -qx draft state; then echo true; else echo false; fi ;;
          *) cat state ;;
        esac ;;
      download) printf '%s' "$REMOTE_BYTES" > "$5/$TARBALL"; cp SHA256SUMS "$5/SHA256SUMS" ;;
      edit) echo published > state ;;
      *) return 1 ;;
    esac
  }`;
  // The mock returns the state directly, so pin the jq order that classifies a draft prerelease as a draft.
  assert.match(publish, /if \.isDraft then "draft" elif \.isPrerelease then "prerelease"/);
  // A release candidate is a prerelease: a draft is completed, an existing prerelease is kept,
  // and a stable tag never accepts a prerelease.
  for (const [tag, initial, remoteBytes, assetCount, expected, ok] of [
    ['v1.3.0', 'draft', 'verified', '2', 'published', true],
    ['v1.3.0', 'draft', 'damaged', '2', 'draft', false],
    ['v1.3.0', 'draft', 'verified', '3', 'draft', false],
    ['v1.3.0', 'prerelease', 'verified', '2', 'prerelease', false],
    ['v2.0.0-rc.1', 'draft', 'verified', '2', 'published', true],
    ['v2.0.0-rc.1', 'draft', 'damaged', '2', 'draft', false],
    ['v2.0.0-rc.1', 'prerelease', 'verified', '2', 'prerelease', true],
  ]) {
    writeFileSync(state, initial + '\n');
    const result = spawnSync(bash, ['--noprofile', '--norc', '-ec', gh + '\n' + step.replace(/^ {10}/gm, '')], {
      cwd: scratch,
      env: {
        ...process.env,
        TARBALL: 'archive.tgz',
        GITHUB_REF_NAME: tag,
        RUNNER_TEMP: '.',
        REMOTE_BYTES: remoteBytes,
        ASSET_COUNT: assetCount,
      },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, ok, `${tag} ${initial}: ${result.stderr}`);
    assert.equal(readFileSync(state, 'utf8').trim(), expected);
  }
});

test('package smoke rejects changed archive bytes or a manifest for another filename', t => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'kodo-release-test-'));
  const archive = path.join(scratch, 'fixture.tgz');
  const sums = path.join(scratch, 'SHA256SUMS');
  t.after(() => {
    rmSync(archive, { force: true });
    rmSync(sums, { force: true });
    rmdirSync(scratch);
  });
  const script = fileURLToPath(new URL('../scripts/package-smoke.mjs', import.meta.url));
  const sha256 = createHash('sha256').update('original bytes').digest('hex');
  for (const [bytes, filename] of [
    ['modified bytes', 'fixture.tgz'],
    ['original bytes', 'another.tgz'],
  ]) {
    writeFileSync(archive, bytes);
    writeFileSync(sums, `${sha256}  ${filename}\n`);
    const result = spawnSync(process.execPath, [script, '--archive', archive], { encoding: 'utf8', windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /supplied archive does not match SHA256SUMS/);
  }
});

test('executes tag guard for valid, mismatched and malformed versions', () => {
  const guard = workflow.split("<<'NODE'\n")[1].split('\n          NODE')[0];
  const check = (tag, pkg, registry, event = 'push') =>
    runInNewContext(guard, {
      process: {
        env: { GITHUB_REF_NAME: tag, GITHUB_EVENT_NAME: event },
        exit() {
          throw Error('rejected');
        },
      },
      require: name => ({ version: name === './package.json' ? pkg : registry }),
    });
  check('v1.2.0', '1.2.0', '1.2.0');
  check('42/merge', '1.3.0', '1.3.0', 'pull_request');
  assert.throws(() => check('42/merge', '1.3.0', '1.2.0', 'pull_request'), /rejected/);
  for (const args of [
    ['v1.2.1', '1.2.0', '1.2.0'],
    ['v1.2.0', '1.2.0', '1.2.1'],
    ['v01.2.0', '01.2.0', '01.2.0'],
    ['v1.2.0-beta', '1.2.0-beta', '1.2.0-beta'],
  ])
    assert.throws(() => check(...args), /rejected/);
});

test('npm publication reuses the verified tarball with provenance after the GitHub release', () => {
  assert.ok(npmJob, 'npm job exists');
  assert.ok(
    npmJob.includes(
      "if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && vars.NPM_PUBLISH == 'true'",
    ),
  );
  assert.match(npmJob, /needs: \[verify-tag, publish\]/);
  assert.match(npmJob, /permissions:\n      contents: read\n      id-token: write\n/);
  assertInOrder(npmJob, [
    'TARBALL: ${{ needs.verify-tag.outputs.tarball }}',
    "registry-url: 'https://registry.npmjs.org'",
    'artifact-ids: ${{ needs.verify-tag.outputs.artifact-id }}',
    'sha256sum --check --strict SHA256SUMS',
    'NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
    'npm view "@zulut30/kodo@$version" version',
    '*-*) dist_tag=next',
    'npm publish "./$TARBALL" --access public --provenance --tag "$dist_tag"',
  ]);
  assert.doesNotMatch(npmJob, /npm pack|npm ci/);
});

test('release tags accept stable versions and numbered release candidates only', () => {
  const source = /!\/(\^v[^\n]+?\$)\/\.test\(tag\)/.exec(verify)?.[1];
  assert.ok(source, 'tag pattern found');
  const pattern = new RegExp(source);
  for (const tag of ['v2.0.0', 'v2.0.0-rc.1', 'v10.2.3-beta.4']) assert.match(tag, pattern);
  for (const tag of ['v2.0', 'v2.0.0-rc', 'v2.0.0-rc.01', 'v02.0.0', 'v2.0.0-next.1', '2.0.0'])
    assert.doesNotMatch(tag, pattern);
});
