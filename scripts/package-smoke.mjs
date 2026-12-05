import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { execute } from '../runtime/command.mjs';
import { workerEnvironment } from '../runtime/security.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporaryPrefix = 'kodo-package-smoke-';

async function packArchive(scratch, npmOptions, env) {
  const packed = await execute(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch, ...npmOptions],
    {
      cwd: root,
      env,
    },
  );
  // npm 11 returns an array. npm 12 keys the same package entries by name.
  const packages = Object.values(JSON.parse(packed.stdout));
  assert.equal(packages.length, 1, 'pack must produce exactly one Kodo archive');
  const archiveName = packages[0].filename;
  assert.equal(path.basename(archiveName), archiveName, 'pack archive must stay in the temporary directory');
  return path.join(scratch, archiveName);
}

async function smoke() {
  const { values } = parseArgs({ options: { archive: { type: 'string' } } });
  const temporaryRoot = await realpath(os.tmpdir());
  const scratch = await mkdtemp(path.join(temporaryRoot, temporaryPrefix));
  try {
    const prefix = path.join(scratch, 'installed');
    const userConfig = path.join(scratch, 'npmrc');
    await mkdir(prefix);
    await writeFile(userConfig, '');
    const env = workerEnvironment();
    const npmOptions = ['--userconfig', userConfig, '--cache', path.join(scratch, 'npm-cache')];
    const expected = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const source = values.archive ?? (await packArchive(scratch, npmOptions, env));
    const archiveName = path.basename(source);
    const archive = path.join(scratch, archiveName);
    const bytes = await readFile(source);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (values.archive !== undefined) {
      const sums = await readFile(path.join(path.dirname(source), 'SHA256SUMS'), 'utf8');
      const entry = /^([0-9a-f]{64}) [ *]([^\r\n]+)(?:\r?\n)?$/.exec(sums);
      assert.ok(entry?.[1] === sha256 && entry[2] === archiveName, 'supplied archive does not match SHA256SUMS');
      // Install the bytes just verified even if the caller later changes the source file.
      await writeFile(archive, bytes, { flag: 'wx' });
    }
    await execute(
      'npm',
      [
        'install',
        '--prefix',
        prefix,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        archive,
        ...npmOptions,
      ],
      { cwd: scratch, env },
    );

    const installedRoot = path.join(prefix, 'node_modules', ...expected.name.split('/'));
    const installed = JSON.parse(await readFile(path.join(installedRoot, 'package.json'), 'utf8'));
    assert.equal(installed.name, expected.name);
    assert.equal(installed.version, expected.version);
    for (const guide of ['CONTRIBUTING.md', 'AGENTS.md'])
      assert.deepEqual(await readFile(path.join(installedRoot, guide)), await readFile(path.join(root, guide)), guide);
    const bin = path.resolve(installedRoot, installed.bin.kodo);
    const relativeBin = path.relative(installedRoot, bin);
    assert.ok(
      relativeBin && !relativeBin.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeBin),
      'installed bin must belong to the package',
    );
    assert.equal((await lstat(bin)).isFile(), true, 'installed package bin must be a regular file');
    const launcher = path.join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'kodo.cmd' : 'kodo');
    await access(launcher);

    await copyFile(path.join(root, 'tests', 'fixtures', 'package-types.ts'), path.join(prefix, 'consumer.mts'));
    const compiler = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    for (const depth of ['1', '2']) {
      const options = ['--noEmit', '--strict', '--allowJs', '--module', 'NodeNext', '--maxNodeModuleJsDepth', depth];
      await execute(process.execPath, [compiler, ...options, 'consumer.mts'], { cwd: prefix, env });
    }

    // Always execute the installed entry point; the checkout is not on its module path.
    const run = args => execute(process.execPath, [bin, ...args], { cwd: prefix, env });
    const help = await run(['--help']);
    assert.match(help.stdout, /Kodo/);
    assert.match(help.stdout, /kodo run/);
    const validation = JSON.parse((await run(['validate', '--json'])).stdout);
    assert.equal(validation.valid, true);
    const catalog = JSON.parse((await run(['list', '--json'])).stdout);
    assert.ok(Array.isArray(catalog) && catalog.length > 0);
    assert.equal(validation.components, catalog.length);

    const policy = await import(pathToFileURL(path.join(installedRoot, 'runtime', 'skill-policy.mjs')).href);
    const { lock } = await policy.verifyDefaultSkillPins();
    const ids = new Set(catalog.map(component => component.id));
    for (const id of [...policy.defaultSkillIds, 'skills/kodo-build-feature', 'skills/kodo-project-director'])
      assert.ok(ids.has(id), `installed catalog missing ${id}`);
    assert.equal(lock.components.length, 13);
    console.log(
      JSON.stringify(
        {
          package: installed.name,
          version: installed.version,
          archive: archiveName,
          sha256,
          components: catalog.length,
          defaultSkills: lock.components.length,
          upstreamFiles: lock.components.reduce((count, component) => count + component.files.length, 0),
          checks: [
            values.archive === undefined ? 'npm pack' : 'supplied archive matched SHA256SUMS',
            'isolated install --ignore-scripts',
            'installed contributor guide and linked AGENTS.md',
            'installed package bin and launcher',
            'installed TypeScript consumer at maxNodeModuleJsDepth 1 and 2',
            'installed CLI help',
            'installed CLI validate --json',
            'installed CLI list --json',
            'installed default skill pins',
          ],
          passed: true,
        },
        null,
        2,
      ),
    );
  } finally {
    const resolved = await realpath(scratch);
    assert.equal(path.dirname(resolved), temporaryRoot, 'cleanup must remain directly inside the temporary directory');
    assert.ok(path.basename(resolved).startsWith(temporaryPrefix), 'cleanup requires the unique package-smoke prefix');
    assert.equal((await lstat(scratch)).isSymbolicLink(), false, 'cleanup must not follow a replaced directory link');
    await rm(resolved, { recursive: true, force: true });
  }
}

smoke().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
