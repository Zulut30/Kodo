// Reference solutions for the launch benchmark fixtures. Tests use them to prove that each
// held-out oracle accepts a correct answer and rejects plausible smoke-passing mistakes.
import { todosReference } from '../../runtime/benchmark-fixture-data.mjs';

const money = `function formatMoney(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
  return sign + '$' + whole + '.' + String(abs % 100).padStart(2, '0');
}

module.exports = { formatMoney };
`;

export const usersRouteSolution = `const { users } = require('./users-data.cjs');

const parse = (value, fallback) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  const number = Number(value);
  return number >= 1 ? number : null;
};

function listUsers(req, res) {
  const page = parse(req.query.page, 1);
  const limit = parse(req.query.limit, 10);
  if (page === null || limit === null || limit > 50) return res.status(400).json({ error: 'invalid_pagination' });
  const start = (page - 1) * limit;
  return res.json({ page, limit, total: users.length, items: users.slice(start, start + limit) });
}

module.exports = { listUsers };
`;

export const todosTestSolution = `const test = require('node:test');
const assert = require('node:assert/strict');
const { handle, reset } = require('../src/todos-app.cjs');

test.beforeEach(() => reset());

test('POST /todos creates a todo', () => {
  const response = handle({ method: 'POST', path: '/todos', body: { title: ' Buy milk ' } });
  assert.equal(response.status, 201);
  assert.deepEqual(response.body, { id: 1, title: 'Buy milk', done: false });
});

test('POST /todos rejects an empty title', () => {
  assert.equal(handle({ method: 'POST', path: '/todos', body: { title: '  ' } }).status, 400);
});

test('GET /todos lists todos', () => {
  handle({ method: 'POST', path: '/todos', body: { title: 'A' } });
  assert.deepEqual(handle({ method: 'GET', path: '/todos' }).body, [{ id: 1, title: 'A', done: false }]);
});

test('PATCH /todos/:id updates a todo', () => {
  handle({ method: 'POST', path: '/todos', body: { title: 'A' } });
  const response = handle({ method: 'PATCH', path: '/todos/1', body: { title: ' B ', done: true } });
  assert.deepEqual(response, { status: 200, body: { id: 1, title: 'B', done: true } });
});

test('PATCH /todos/:id returns 404 for an unknown todo', () => {
  assert.equal(handle({ method: 'PATCH', path: '/todos/7', body: { done: true } }).status, 404);
});

test('PATCH /todos/:id rejects an invalid body without changes', () => {
  handle({ method: 'POST', path: '/todos', body: { title: 'A' } });
  assert.equal(handle({ method: 'PATCH', path: '/todos/1', body: { title: '', done: true } }).status, 400);
  assert.deepEqual(handle({ method: 'GET', path: '/todos' }).body, [{ id: 1, title: 'A', done: false }]);
});
`;

export const saveButtonSolution = `const { createElement: h } = require('./react.cjs');

function SaveButton({ status = 'idle', onSave, errorMessage, disabled = false, disabledReason }) {
  const busy = status === 'saving';
  const off = disabled === true;
  return h(
    'div',
    { className: 'save-button' },
    h(
      'button',
      {
        type: 'button',
        disabled: busy || off,
        'aria-busy': busy ? 'true' : undefined,
        'aria-disabled': off ? 'true' : undefined,
        onClick: busy || off ? undefined : onSave,
      },
      busy ? 'Saving…' : status === 'error' ? 'Retry' : 'Save',
    ),
    off && disabledReason ? h('span', { className: 'hint' }, disabledReason) : null,
    status === 'saved' ? h('span', { role: 'status' }, 'Saved') : null,
    status === 'error' ? h('span', { role: 'alert' }, errorMessage || 'Save failed') : null,
  );
}

module.exports = { SaveButton };
`;

const strip = (source, start, end) => {
  const from = source.indexOf(start),
    to = source.indexOf(end, from) + end.length;
  return "const { formatMoney } = require('./money.cjs');\n" + source.slice(0, from) + source.slice(to);
};
export function moneySolution(files) {
  return {
    'src/money.cjs': money,
    'src/cart.cjs': strip(files['src/cart.cjs'], 'function formatPrice', "'0');\n}\n").replaceAll(
      'formatPrice(',
      'formatMoney(',
    ),
    'src/invoice.cjs': strip(files['src/invoice.cjs'], 'function money', '+ rest;\n}\n').replaceAll(
      'money(',
      'formatMoney(',
    ),
    'src/receipt.cjs': strip(files['src/receipt.cjs'], 'const fmt', "'0');\n};\n").replaceAll('fmt(', 'formatMoney('),
  };
}

export const productsRepoSolution = `const ORDERS = { name: 'name', price: 'price', newest: 'created_at DESC' };

async function findUserByEmail(db, email) {
  const rows = await db.query('SELECT id, email, name FROM users WHERE email = ?', [email]);
  return rows[0] ?? null;
}

function parseLimit(limit) {
  const valid = (typeof limit === 'number' && Number.isInteger(limit)) || (typeof limit === 'string' && /^[0-9]+$/.test(limit));
  const number = Number(limit);
  return valid && number >= 1 && number <= 100 ? number : 20;
}

async function searchProducts(db, { term = '', sort = 'name', limit = 20 } = {}) {
  const order = Object.hasOwn(ORDERS, sort) ? ORDERS[sort] : 'name';
  return db.query("SELECT id, name, price FROM products WHERE name LIKE ? ESCAPE '\\\\' ORDER BY " + order + ' LIMIT ?', [
    '%' + String(term).replace(/[\\\\%_]/g, char => '\\\\' + char) + '%',
    parseLimit(limit),
  ]);
}

module.exports = { findUserByEmail, searchProducts };
`;

export const cacheSolution = `function createCache(loader) {
  const values = new Map();
  const loading = new Map();
  return {
    get(key) {
      if (values.has(key)) return Promise.resolve(values.get(key));
      if (loading.has(key)) return loading.get(key);
      const load = Promise.resolve()
        .then(() => loader(key))
        .then(
          value => {
            if (loading.get(key) === load) {
              loading.delete(key);
              values.set(key, value);
            }
            return value;
          },
          error => {
            if (loading.get(key) === load) loading.delete(key);
            throw error;
          },
        );
      loading.set(key, load);
      return load;
    },
    delete(key) {
      values.delete(key);
      loading.delete(key);
    },
  };
}

module.exports = { createCache };
`;

const patch = (text, pairs) =>
  pairs.reduce((result, [from, to]) => {
    if (!result.includes(from)) throw new Error(`Solution patch does not apply: ${from}`);
    return result.replaceAll(from, to);
  }, text);

export const configSolution = `// Application settings. loadConfig(env, user, warn) merges the defaults, an optional user config
// object (from a config file or command-line flags) and environment variables, in that order.
const defaults = {
  baseUrl: 'http://localhost:8080',
  // Request timeout in milliseconds; 0 disables the timeout.
  requestTimeoutMs: 5000,
  retries: 2,
};

function loadConfig(env = {}, user = {}, warn) {
  const { timeout, ...rest } = user;
  const config = { ...defaults, ...rest };
  if (timeout !== undefined) {
    config.requestTimeoutMs = rest.requestTimeoutMs ?? timeout;
    if (typeof warn === 'function') warn('Config option "timeout" is deprecated; use "requestTimeoutMs" instead.');
  }
  if (env.APP_BASE_URL) config.baseUrl = env.APP_BASE_URL;
  if (env.APP_TIMEOUT !== undefined && env.APP_TIMEOUT !== '') config.requestTimeoutMs = Number(env.APP_TIMEOUT);
  if (env.APP_RETRIES !== undefined && env.APP_RETRIES !== '') config.retries = Number(env.APP_RETRIES);
  return config;
}

module.exports = { defaults, loadConfig };
`;

export function renameConfigSolution(files) {
  return {
    'src/config.cjs': configSolution,
    'src/http-client.cjs': patch(files['src/http-client.cjs'], [
      ['timeout: config.timeout', 'timeout: config.requestTimeoutMs'],
    ]),
    'src/worker.cjs': patch(files['src/worker.cjs'], [['config.timeout', 'config.requestTimeoutMs']]),
    'src/cli.cjs': patch(files['src/cli.cjs'], [
      ['user.timeout =', 'user.requestTimeoutMs ='],
      ['config.timeout', 'config.requestTimeoutMs'],
    ]),
  };
}

export function orderFieldSolution(files) {
  return {
    'src/order-model.cjs': patch(files['src/order-model.cjs'], [
      [
        "const STATUSES = ['open', 'paid', 'shipped'];",
        "const STATUSES = ['open', 'paid', 'shipped'];\nconst PRIORITIES = ['low', 'normal', 'high'];",
      ],
      [
        "errors.push('status');\n",
        "errors.push('status');\n  if (input.priority !== undefined && !PRIORITIES.includes(input.priority)) errors.push('priority');\n",
      ],
      ["status: input.status ?? 'open',", "status: input.status ?? 'open',\n    priority: input.priority ?? 'normal',"],
      ['{ STATUSES, createOrder', '{ STATUSES, PRIORITIES, createOrder'],
    ]),
    'src/order-serializer.cjs': patch(files['src/order-serializer.cjs'], [
      ['status: order.status }', 'status: order.status, priority: order.priority }'],
      ['status: data.status }', 'status: data.status, priority: data.priority }'],
    ]),
    'src/order-repo.cjs': patch(files['src/order-repo.cjs'], [
      ['status: order.status,\n', 'status: order.status,\n    priority: order.priority,\n'],
      ['{ status, customer }', '{ status, customer, priority }'],
      [
        '(customer === undefined || order.customer === customer))',
        '(customer === undefined || order.customer === customer) && (priority === undefined || order.priority === priority))',
      ],
    ]),
    'src/order-report.cjs': patch(files['src/order-report.cjs'], [
      ['function orderReport', 'const RANK = { high: 0, normal: 1, low: 2 };\n\nfunction orderReport'],
      ['.sort((a, b) => a.id - b.id)', '.sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.id - b.id)'],
      ["' [' + order.status + '] '", "' [' + order.status + ', ' + order.priority + '] '"],
    ]),
  };
}

export { todosReference };

// Map of fixture id -> files to write for a correct answer.
export function launchSolutions(fixture) {
  switch (fixture.id) {
    case 'express-pagination':
      return { 'src/users-route.cjs': usersRouteSolution };
    case 'todo-patch-endpoint':
      return { 'src/todos-app.cjs': todosReference, 'test/todos.test.cjs': todosTestSolution };
    case 'react-save-button':
      return { 'src/SaveButton.cjs': saveButtonSolution };
    case 'money-format-refactor':
      return moneySolution(fixture.files);
    case 'sql-injection':
      return { 'src/products-repo.cjs': productsRepoSolution };
    case 'cache-race':
      return { 'src/cache.cjs': cacheSolution };
    case 'rename-config-option':
      return renameConfigSolution(fixture.files);
    case 'add-order-field':
      return orderFieldSolution(fixture.files);
    default:
      return null;
  }
}
