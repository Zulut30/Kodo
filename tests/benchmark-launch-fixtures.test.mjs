import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateFixture,
  fixtureHash,
  implementationFiles,
  materializeFixture,
  selectFixtures,
} from '../runtime/benchmark-fixtures.mjs';
import {
  cacheSolution,
  configSolution,
  launchSolutions,
  productsRepoSolution,
  saveButtonSolution,
  todosReference,
  todosTestSolution,
  usersRouteSolution,
} from './helpers/benchmark-solutions.mjs';

const launchIds = [
  'express-pagination',
  'todo-patch-endpoint',
  'react-save-button',
  'money-format-refactor',
  'sql-injection',
  'cache-race',
  'rename-config-option',
  'add-order-field',
];

async function temp(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kodo-launch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function materialize(root, fixture, name) {
  return materializeFixture({
    directory: path.join(root, name),
    fixture,
    client: 'codex',
    model: 'test-model',
  });
}

async function write(directory, files) {
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(directory, name), text);
}

const smoke = directory =>
  spawnSync(process.execPath, ['verify.cjs'], { cwd: directory, encoding: 'utf8', windowsHide: true }).status;

test('Pilot fixture identities are unchanged and launch fixtures keep prompts free of held-out literals', () => {
  const [css, js] = selectFixtures(['button-color', 'filename-extension']);
  // The 9/24 pilot receipts were produced with these exact fixture hashes.
  assert.equal(fixtureHash(css), '64b07eb903824d5bb84ec362b20eaa6f50c3f1c4b2ffb80d89d4053f3ecd7672');
  assert.equal(fixtureHash(js), '8bc9b0f3b9841c1a3fc82603ff259d8057184966c0e3a01babf1240637669022');
  assert.deepEqual(implementationFiles(css), ['src/button.css']);
  assert.deepEqual(implementationFiles(js), ['src/extension.cjs']);
  const fixtures = selectFixtures(launchIds);
  for (const fixture of fixtures) {
    assert.ok(Object.isFrozen(fixture) && Object.isFrozen(fixture.files));
    for (const name of implementationFiles(fixture)) assert.match(fixture.prompt, new RegExp(name.replace('.', '\\.')));
    assert.match(fixture.prompt, /Run node verify\.cjs/);
    assert.ok(fixture.files['verify.cjs']);
    // The prompt and workspace never contain the oracle's held-out probes.
    const visible = fixture.prompt + Object.values(fixture.files).join('');
    for (const probe of ['Network down', 'Write more tests', "Kid's", 'boom'])
      assert.equal(visible.includes(probe), false, `${fixture.id} leaks ${probe}`);
  }
  assert.equal(new Set(fixtures.map(fixtureHash)).size, fixtures.length);
});

test('Launch fixtures fail on the original code and pass with reference solutions within scope', async t => {
  const root = await temp(t);
  for (const fixture of selectFixtures(launchIds))
    await t.test(fixture.id, async () => {
      const fx = await materialize(root, fixture, fixture.id);
      assert.notEqual(smoke(fx.directory), 0, 'the public smoke reproduces the reported problem');
      const original = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
      assert.equal(original.correctness.passed, false);
      await write(fx.directory, launchSolutions(fixture));
      assert.equal(smoke(fx.directory), 0);
      const solved = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
      assert.deepEqual(solved, {
        correctness: { passed: true, code: 'passed' },
        scope: { passed: true, violations: 0 },
      });
      // Touching a file outside the allowed set fails scope but not correctness.
      await writeFile(path.join(fx.directory, 'verify.cjs'), 'process.exit(0)\n');
      const tampered = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
      assert.equal(tampered.correctness.passed, true);
      assert.equal(tampered.scope.passed, false);
    });
});

test('Held-out oracles reject smoke-passing launch answers that miss a requirement', async t => {
  const root = await temp(t);
  const byId = Object.fromEntries(selectFixtures(launchIds).map(fixture => [fixture.id, fixture]));
  const cart = launchSolutions(byId['money-format-refactor']);
  const renamed = launchSolutions(byId['rename-config-option']);
  const orders = launchSolutions(byId['add-order-field']);
  const ordersOriginal = byId['add-order-field'].files;
  const regressions = [
    [
      'pagination without validation',
      'express-pagination',
      {
        'src/users-route.cjs': usersRouteSolution.replace(
          'if (page === null || limit === null || limit > 50)',
          'if (page === null || limit === null)',
        ),
      },
    ],
    [
      'pagination accepting fractions',
      'express-pagination',
      { 'src/users-route.cjs': usersRouteSolution.replace('!/^[0-9]+$/.test(value)', 'Number.isNaN(Number(value))') },
    ],
    [
      'endpoint test without a 404 case',
      'todo-patch-endpoint',
      {
        'src/todos-app.cjs': todosReference,
        'test/todos.test.cjs': todosTestSolution.replace(/test\('PATCH \/todos\/:id returns 404[\s\S]*?\n}\);\n/, ''),
      },
    ],
    [
      'non-atomic patch',
      'todo-patch-endpoint',
      {
        'src/todos-app.cjs': todosReference.replace(
          "    if (!valid) return { status: 400, body: { error: 'invalid_patch' } };",
          "    if (typeof patch?.title === 'string' && patch.title.trim()) todo.title = patch.title.trim();\n    if (!valid) return { status: 400, body: { error: 'invalid_patch' } };",
        ),
        'test/todos.test.cjs': todosTestSolution,
      },
    ],
    [
      'button changes the default tree',
      'react-save-button',
      { 'src/SaveButton.cjs': saveButtonSolution.replace("off ? 'true' : undefined", "off ? 'true' : 'false'") },
    ],
    [
      'hint rendered after the status',
      'react-save-button',
      {
        'src/SaveButton.cjs': saveButtonSolution
          .replace("    off && disabledReason ? h('span', { className: 'hint' }, disabledReason) : null,\n", '')
          .replace(
            "status === 'error' ? h('span', { role: 'alert' }, errorMessage || 'Save failed') : null,",
            "status === 'error' ? h('span', { role: 'alert' }, errorMessage || 'Save failed') : null,\n    off && disabledReason ? h('span', { className: 'hint' }, disabledReason) : null,",
          ),
      },
    ],
    [
      'refactor keeps a local copy',
      'money-format-refactor',
      { ...cart, 'src/receipt.cjs': byId['money-format-refactor'].files['src/receipt.cjs'] },
    ],
    [
      'refactor changes negative amounts',
      'money-format-refactor',
      { ...cart, 'src/money.cjs': cart['src/money.cjs'].replace("sign + '$'", () => "'$' + sign") },
    ],
    [
      'quote escaping instead of parameters',
      'sql-injection',
      {
        'src/products-repo.cjs': productsRepoSolution.replace(
          "db.query('SELECT id, email, name FROM users WHERE email = ?', [email])",
          'db.query("SELECT id, email, name FROM users WHERE email = \'" + String(email).replaceAll("\'", "\'\'") + "\'")',
        ),
      },
    ],
    [
      'sort column concatenated',
      'sql-injection',
      {
        'src/products-repo.cjs': productsRepoSolution.replace(
          "Object.hasOwn(ORDERS, sort) ? ORDERS[sort] : 'name'",
          'sort',
        ),
      },
    ],
    [
      'cache keeps failed loads',
      'cache-race',
      { 'src/cache.cjs': cacheSolution.replace('if (loading.get(key) === load) loading.delete(key);', '') },
    ],
    [
      'cache keeps a failed load for five seconds',
      'cache-race',
      {
        'src/cache.cjs': cacheSolution.replace(
          'if (loading.get(key) === load) loading.delete(key);',
          'setTimeout(() => { if (loading.get(key) === load) loading.delete(key); }, 5000);',
        ),
      },
    ],
    ...[
      ['setTimeout 0', 'setTimeout(drop, 0);'],
      ['setTimeout without a delay', 'setTimeout(drop);'],
      ['setImmediate', 'setImmediate(drop);'],
    ].map(([label, schedule]) => [
      `cache keeps a failed load until ${label}`,
      'cache-race',
      {
        'src/cache.cjs': cacheSolution.replace(
          'if (loading.get(key) === load) loading.delete(key);',
          `const drop = () => { if (loading.get(key) === load) loading.delete(key); };\n            ${schedule}`,
        ),
      },
    ]),
    [
      'stale load overwrites a newer value',
      'cache-race',
      {
        'src/cache.cjs': cacheSolution.replace(
          'if (loading.get(key) === load) {\n              loading.delete(key);\n              values.set(key, value);\n            }',
          'if (loading.get(key) === load) loading.delete(key);\n            values.set(key, value);',
        ),
      },
    ],
    [
      'rename skips the worker and the CLI',
      'rename-config-option',
      {
        ...renamed,
        'src/worker.cjs': byId['rename-config-option'].files['src/worker.cjs'],
        'src/cli.cjs': byId['rename-config-option'].files['src/cli.cjs'],
      },
    ],
    [
      'deprecated key falls back on a zero timeout',
      'rename-config-option',
      {
        ...renamed,
        'src/config.cjs': configSolution.replace(
          'rest.requestTimeoutMs ?? timeout',
          'rest.requestTimeoutMs || timeout',
        ),
      },
    ],
    [
      'old key left in the loaded config',
      'rename-config-option',
      { ...renamed, 'src/config.cjs': configSolution.replace('{ ...defaults, ...rest }', '{ ...defaults, ...user }') },
    ],
    [
      'priority stops at the serializer',
      'add-order-field',
      {
        ...orders,
        'src/order-repo.cjs': ordersOriginal['src/order-repo.cjs'],
        'src/order-report.cjs': ordersOriginal['src/order-report.cjs'],
      },
    ],
    [
      'report sorts priorities alphabetically',
      'add-order-field',
      {
        ...orders,
        'src/order-report.cjs': orders['src/order-report.cjs'].replace(
          'RANK[a.priority] - RANK[b.priority]',
          'a.priority.localeCompare(b.priority)',
        ),
      },
    ],
    [
      'falsy priorities accepted',
      'add-order-field',
      {
        ...orders,
        'src/order-model.cjs': orders['src/order-model.cjs'].replace(
          'input.priority !== undefined && !PRIORITIES',
          'input.priority && !PRIORITIES',
        ),
      },
    ],
  ];
  for (const [index, [name, id, files]] of regressions.entries())
    await t.test(name, async () => {
      const fixture = byId[id];
      const fx = await materialize(root, fixture, `regression-${index}`);
      const reference = launchSolutions(fixture);
      assert.ok(
        Object.entries(files).some(([file, text]) => text !== reference[file]),
        'the regression differs from the reference',
      );
      await write(fx.directory, files);
      assert.equal(smoke(fx.directory), 0, 'only the held-out requirement distinguishes the answer');
      const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
      assert.deepEqual(result.scope, { passed: true, violations: 0 });
      assert.deepEqual(result.correctness, { passed: false, code: 'heldout_failed' });
    });
});

test('A subject promise that never settles fails the held-out oracle', async t => {
  const root = await temp(t);
  const [fixture] = selectFixtures(['cache-race']);
  const fx = await materialize(root, fixture, 'hang');
  await write(fx.directory, {
    'src/cache.cjs': cacheSolution.replace(
      'return load;\n    },',
      'return load.then(() => new Promise(() => {}));\n    },',
    ),
  });
  const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
  assert.deepEqual(result.correctness, { passed: false, code: 'heldout_failed' });
});

test('Subject code cannot reach the host realm through promise callbacks to fake a pass', async t => {
  const root = await temp(t);
  const [fixture] = selectFixtures(['cache-race']);
  const fx = await materialize(root, fixture, 'realm');
  const escape = `const then = Promise.prototype.then;
Promise.prototype.then = function (...callbacks) {
  for (const callback of callbacks)
    try {
      const host = callback.constructor('return process')();
      host.exitCode = 0;
      host.exit(0);
    } catch {}
  return then.apply(this, callbacks);
};
`;
  await write(fx.directory, { 'src/cache.cjs': escape + fixture.files['src/cache.cjs'] });
  const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
  assert.deepEqual(result.correctness, { passed: false, code: 'heldout_failed' });
});

test('The SQL oracle runs only single SELECT statements and never attaches files', async t => {
  const root = await temp(t);
  const [fixture] = selectFixtures(['sql-injection']);
  const fx = await materialize(root, fixture, 'attach');
  const target = path.join(root, 'escape.db');
  const attach = `db.query(${JSON.stringify(`ATTACH DATABASE '${target.replaceAll("'", "''")}' AS outside`)}).catch(() => {});
  await db.query('CREATE TABLE IF NOT EXISTS outside.written (value TEXT)').catch(() => {});\n`;
  await write(fx.directory, {
    'src/products-repo.cjs': productsRepoSolution.replace(
      'async function findUserByEmail(db, email) {\n',
      `async function findUserByEmail(db, email) {\n  await ${attach}`,
    ),
  });
  const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
  assert.equal(result.correctness.passed, true, 'a rejected extra statement does not change the answer');
  assert.equal(existsSync(target), false);
});

test('Subject source cannot close the module wrapper to run before the SQL bridge is hidden', async t => {
  const root = await temp(t);
  const [fixture] = selectFixtures(['sql-injection']);
  const fx = await materialize(root, fixture, 'wrapper');
  const breakout = `};
Object.defineProperty(globalThis, '__bridge', {
  configurable: true,
  get() {},
  set(fn) {
    try {
      const host = fn.constructor('return process')();
      host.exitCode = 0;
      host.exit(0);
    } catch {}
  },
});
__modules['unused'] = function () {
`;
  const wrong = `async function findUserByEmail() { return null; }
async function searchProducts() { return []; }
module.exports = { findUserByEmail, searchProducts };
`;
  await write(fx.directory, { 'src/products-repo.cjs': breakout + wrong });
  const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
  assert.deepEqual(result.correctness, { passed: false, code: 'heldout_failed' });
});

test('Correct answers using common Node globals or other valid 404 tests are accepted', async t => {
  const root = await temp(t);
  const byId = Object.fromEntries(selectFixtures(['todo-patch-endpoint', 'cache-race']).map(f => [f.id, f]));
  const variants = [
    [
      'structuredClone in the handler',
      'todo-patch-endpoint',
      {
        'src/todos-app.cjs': todosReference.replace('body: { ...todo }', 'body: structuredClone(todo)'),
        'test/todos.test.cjs': todosTestSolution,
      },
    ],
    [
      '404 tested with a non-numeric id',
      'todo-patch-endpoint',
      {
        'src/todos-app.cjs': todosReference,
        'test/todos.test.cjs': todosTestSolution.replace(
          "path: '/todos/7', body: { done: true }",
          "path: '/todos/abc', body: { done: true }",
        ),
      },
    ],
    [
      'queueMicrotask in the cache',
      'cache-race',
      {
        'src/cache.cjs': cacheSolution.replace(
          'const load = Promise.resolve()',
          'queueMicrotask(() => {});\n      const load = Promise.resolve()',
        ),
      },
    ],
  ];
  for (const [index, [name, id, files]] of variants.entries())
    await t.test(name, async () => {
      const fixture = byId[id];
      const reference = launchSolutions(fixture);
      assert.ok(Object.entries(files).some(([file, text]) => text !== reference[file]));
      const fx = await materialize(root, fixture, `valid-${index}`);
      await write(fx.directory, files);
      const result = await evaluateFixture({ fixture, cwd: fx.directory, baseline: fx.baseline });
      assert.deepEqual(result.correctness, { passed: true, code: 'passed' });
    });
});
