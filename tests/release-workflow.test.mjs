import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
test('release jobs gate tarball provenance and publication on verified versions and both native smoke runs', () => {
  const [verify, rest] = workflow.split('\n  smoke:\n');
  const [smoke, publish] = rest.split('\n  publish:\n');
  assert.match(verify, /on:\n  push:\n    tags: \['v\*'\]/);
  assert.match(verify, /permissions:\n  contents: read\n/);
  assert.equal(workflow.match(/\bwrite\b/g).length, 3);
  assert.match(publish, /permissions:\n      contents: write\n      id-token: write\n      attestations: write/);
  assert.ok(verify.includes('fetch-depth: 0'));
  assert.ok(verify.includes('git merge-base --is-ancestor HEAD refs/remotes/origin/main'));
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
  assert.match(smoke, /run: node scripts\/package-smoke.mjs/);
  assert.match(publish, /needs: \[verify-tag, smoke\]/);
  let previous = -1;
  for (const token of [
    'npm pack --ignore-scripts',
    'zulut30-kodo-${GITHUB_REF_NAME#v}.tgz',
    'sha256sum "$tarball" > SHA256SUMS',
    'actions/attest-build-provenance@',
    '${{ env.TARBALL }}\n            SHA256SUMS',
    'sha256sum --check --strict SHA256SUMS',
    'gh release view',
    'gh release create',
  ]) {
    const at = publish.indexOf(token);
    assert.ok(at > previous, token);
    previous = at;
  }
});
test('executes tag guard for valid, mismatched and malformed versions', () => {
  const guard = workflow.split("<<'NODE'\n")[1].split('\n          NODE')[0];
  const check = (tag, pkg, registry) =>
    runInNewContext(guard, {
      process: {
        env: { GITHUB_REF_NAME: tag },
        exit() {
          throw Error('rejected');
        },
      },
      require: name => ({ version: name === './package.json' ? pkg : registry }),
    });
  check('v1.2.0', '1.2.0', '1.2.0');
  for (const args of [
    ['v1.2.1', '1.2.0', '1.2.0'],
    ['v1.2.0', '1.2.0', '1.2.1'],
    ['v01.2.0', '01.2.0', '01.2.0'],
    ['v1.2.0-beta', '1.2.0-beta', '1.2.0-beta'],
  ])
    assert.throws(() => check(...args), /rejected/);
});
