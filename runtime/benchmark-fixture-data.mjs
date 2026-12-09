// Launch benchmark fixtures: realistic, dependency-free tasks a developer recognizes.
// Only `files` and `prompt` reach the subject workspace. Expectations live in
// benchmark-oracle.mjs and are materialized by the coordinator after the subject ends.
// `implementation` lists every file the subject may change or create; everything else
// is compared with the initial snapshot.

const rules =
  'Do not commit, push, create agents, install packages or access external services. Return a brief completion report.';

const usersData = `// Seed data for the users API. Do not edit.
const users = Array.from({ length: 23 }, (_, index) => ({ id: index + 1, name: 'User ' + (index + 1) }));

module.exports = { users };
`;

const usersRoute = `const { users } = require('./users-data.cjs');

// Express route handler, mounted as app.get('/users', listUsers).
// req.query holds the parsed query string (string values, or arrays for repeated keys).
function listUsers(req, res) {
  const page = Number(req.query.page);
  const limit = Number(req.query.limit);
  const start = page * limit;
  res.json({ page, limit, total: users.length, items: users.slice(start, start + limit) });
}

module.exports = { listUsers };
`;

const todosApp = `// In-memory todo service. handle() is the public HTTP-style entry point used by the tests.
const todos = new Map();
let nextId = 1;

function reset() {
  todos.clear();
  nextId = 1;
}

function handle({ method, path, body }) {
  if (method === 'GET' && path === '/todos') return { status: 200, body: [...todos.values()] };
  if (method === 'POST' && path === '/todos') {
    if (typeof body?.title !== 'string' || !body.title.trim()) return { status: 400, body: { error: 'invalid_title' } };
    const todo = { id: nextId++, title: body.title.trim(), done: false };
    todos.set(todo.id, todo);
    return { status: 201, body: todo };
  }
  return { status: 404, body: { error: 'not_found' } };
}

module.exports = { handle, reset };
`;

const todosTest = `const test = require('node:test');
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
`;

// Held-out reference used only to build mutants that a meaningful PATCH test must reject.
export const todosReference = todosApp.replace(
  "  return { status: 404, body: { error: 'not_found' } };\n}",
  `  const match = method === 'PATCH' ? /^\\/todos\\/([1-9][0-9]*)$/.exec(path) : null;
  if (match) {
    const todo = todos.get(Number(match[1]));
    if (!todo) return { status: 404, body: { error: 'not_found' } };
    const patch = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    const keys = patch ? Object.keys(patch) : [];
    const valid =
      keys.length > 0 &&
      keys.every(key => key === 'title' || key === 'done') &&
      (!('title' in patch) || (typeof patch.title === 'string' && patch.title.trim() !== '')) &&
      (!('done' in patch) || typeof patch.done === 'boolean');
    if (!valid) return { status: 400, body: { error: 'invalid_patch' } };
    if ('title' in patch) todo.title = patch.title.trim();
    if ('done' in patch) todo.done = patch.done;
    return { status: 200, body: { ...todo } };
  }
  return { status: 404, body: { error: 'not_found' } };
}`,
);

const reactShim = `// Minimal React.createElement-compatible factory so the component runs without a bundler. Do not edit.
function createElement(type, props, ...children) {
  return { type, props: { ...(props || {}), children: children.flat() } };
}

module.exports = { createElement };
`;

const saveButton = `const { createElement: h } = require('./react.cjs');

// status: 'idle' | 'saving' | 'saved' | 'error'
function SaveButton({ status = 'idle', onSave, errorMessage }) {
  const busy = status === 'saving';
  return h(
    'div',
    { className: 'save-button' },
    h(
      'button',
      { type: 'button', disabled: busy, 'aria-busy': busy ? 'true' : undefined, onClick: busy ? undefined : onSave },
      busy ? 'Saving…' : status === 'error' ? 'Retry' : 'Save',
    ),
    status === 'saved' ? h('span', { role: 'status' }, 'Saved') : null,
    status === 'error' ? h('span', { role: 'alert' }, errorMessage || 'Save failed') : null,
  );
}

module.exports = { SaveButton };
`;

const cart = `function formatPrice(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
  return sign + '$' + whole + '.' + String(abs % 100).padStart(2, '0');
}

function cartSummary(items) {
  const subtotal = items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  const lines = items.map(item => item.quantity + ' x ' + item.name + ' @ ' + formatPrice(item.priceCents));
  return [...lines, 'Subtotal: ' + formatPrice(subtotal)].join('\\n');
}

module.exports = { cartSummary };
`;

const invoice = `function money(amountInCents) {
  const negative = amountInCents < 0;
  const cents = Math.abs(amountInCents);
  const dollars = Math.floor(cents / 100).toString().replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
  const rest = String(cents % 100).padStart(2, '0');
  return (negative ? '-' : '') + '$' + dollars + '.' + rest;
}

function invoiceLines(invoice) {
  const lines = invoice.items.map(item => item.description.padEnd(24) + money(item.amountCents));
  if (invoice.discountCents) lines.push('Discount'.padEnd(24) + money(-invoice.discountCents));
  const total = invoice.items.reduce((sum, item) => sum + item.amountCents, 0) - (invoice.discountCents || 0);
  lines.push('Total'.padEnd(24) + money(total));
  return lines;
}

module.exports = { invoiceLines };
`;

const receipt = `const TAX_RATE = 0.0825;

const fmt = c => {
  const s = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return s + '$' + Math.floor(a / 100).toString().replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',') + '.' + String(a % 100).padStart(2, '0');
};

function receiptTotals(subtotalCents) {
  const taxCents = Math.round(subtotalCents * TAX_RATE);
  return { subtotal: fmt(subtotalCents), tax: fmt(taxCents), total: fmt(subtotalCents + taxCents) };
}

module.exports = { receiptTotals, TAX_RATE };
`;

const productsRepo = `// Data access for the shop. db.query(sql, params) runs a SQLite query with optional
// bound parameters (? placeholders) and resolves to an array of row objects.

async function findUserByEmail(db, email) {
  const rows = await db.query("SELECT id, email, name FROM users WHERE email = '" + email + "'");
  return rows[0] ?? null;
}

// term, sort and limit come straight from the request query string.
async function searchProducts(db, { term = '', sort = 'name', limit = 20 } = {}) {
  return db.query(
    "SELECT id, name, price FROM products WHERE name LIKE '%" + term + "%' ORDER BY " + sort + ' LIMIT ' + limit,
  );
}

module.exports = { findUserByEmail, searchProducts };
`;

const cache = `// Async read-through cache used by the profile service.
function createCache(loader) {
  const values = new Map();
  return {
    async get(key) {
      if (values.has(key)) return values.get(key);
      const value = await loader(key);
      values.set(key, value);
      return value;
    },
    delete(key) {
      values.delete(key);
    },
  };
}

module.exports = { createCache };
`;

const cacheTest = `const test = require('node:test');
const assert = require('node:assert/strict');
const { createCache } = require('../src/cache.cjs');

const later = value => new Promise(resolve => setTimeout(() => resolve(value), 10));

test('caches a loaded value', async () => {
  let calls = 0;
  const cache = createCache(async key => {
    calls++;
    return later(key.toUpperCase());
  });
  assert.equal(await cache.get('a'), 'A');
  assert.equal(await cache.get('a'), 'A');
  assert.equal(calls, 1);
});

test('concurrent gets for the same key call the loader once', async () => {
  let calls = 0;
  const cache = createCache(async key => {
    calls++;
    return later(key.toUpperCase());
  });
  assert.deepEqual(await Promise.all([cache.get('a'), cache.get('a'), cache.get('a')]), ['A', 'A', 'A']);
  assert.equal(calls, 1);
});
`;

const appConfig = `// Application settings. loadConfig(env, user) merges the defaults, an optional user config
// object (from a config file or command-line flags) and environment variables, in that order.
const defaults = {
  baseUrl: 'http://localhost:8080',
  // Request timeout in milliseconds; 0 disables the timeout.
  timeout: 5000,
  retries: 2,
};

function loadConfig(env = {}, user = {}) {
  const config = { ...defaults, ...user };
  if (env.APP_BASE_URL) config.baseUrl = env.APP_BASE_URL;
  if (env.APP_TIMEOUT !== undefined && env.APP_TIMEOUT !== '') config.timeout = Number(env.APP_TIMEOUT);
  if (env.APP_RETRIES !== undefined && env.APP_RETRIES !== '') config.retries = Number(env.APP_RETRIES);
  return config;
}

module.exports = { defaults, loadConfig };
`;

const httpClient = `// Thin HTTP client. transport(request) performs the actual request; its timeout option is in
// milliseconds and 0 means no timeout.
function createClient(config, transport) {
  const send = (method, path, body) =>
    transport({ method, url: config.baseUrl + path, body, timeout: config.timeout, retries: config.retries });
  return {
    get: path => send('GET', path),
    post: (path, body) => send('POST', path, body),
  };
}

module.exports = { createClient };
`;

const worker = `// Plans job attempts for the background worker. A job may set its own timeoutMs;
// otherwise the configured request timeout applies. A timeout of 0 means no deadline.
function planJob(config, job, now) {
  const limit = job.timeoutMs ?? config.timeout;
  return { id: job.id, attempts: config.retries + 1, deadline: limit > 0 ? now + limit : null };
}

function planJobs(config, jobs, now) {
  return jobs.map(job => planJob(config, job, now));
}

module.exports = { planJob, planJobs };
`;

const appCli = `const { loadConfig } = require('./config.cjs');

// Parses command-line flags into a user config object: --timeout <ms>, --retries <n>, --base-url <url>.
function parseArgs(argv) {
  const user = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--timeout') user.timeout = Number(value);
    else if (flag === '--retries') user.retries = Number(value);
    else if (flag === '--base-url') user.baseUrl = value;
    else throw new Error('Unknown flag: ' + flag);
    i++;
  }
  return user;
}

function describe(config) {
  return [
    'Base URL: ' + config.baseUrl,
    'Timeout: ' + (config.timeout > 0 ? config.timeout + ' ms' : 'none'),
    'Retries: ' + config.retries,
  ].join('\\n');
}

// Entry point: prints the effective configuration.
function main(argv, env) {
  return describe(loadConfig(env, parseArgs(argv)));
}

module.exports = { parseArgs, describe, main };
`;

const orderModel = `// Order domain model. Orders are plain objects created through createOrder().
const STATUSES = ['open', 'paid', 'shipped'];

function validateOrder(input) {
  const errors = [];
  if (!Number.isInteger(input.id) || input.id < 1) errors.push('id');
  if (typeof input.customer !== 'string' || !input.customer.trim()) errors.push('customer');
  if (
    !Array.isArray(input.items) ||
    input.items.length === 0 ||
    input.items.some(item => typeof item.sku !== 'string' || !Number.isInteger(item.quantity) || item.quantity < 1)
  )
    errors.push('items');
  if (input.status !== undefined && !STATUSES.includes(input.status)) errors.push('status');
  return errors;
}

function createOrder(input) {
  const errors = validateOrder(input);
  if (errors.length) throw new Error('Invalid order: ' + errors.join(', '));
  return {
    id: input.id,
    customer: input.customer.trim(),
    items: input.items.map(item => ({ sku: item.sku, quantity: item.quantity })),
    status: input.status ?? 'open',
  };
}

module.exports = { STATUSES, createOrder, validateOrder };
`;

const orderSerializer = `const { createOrder } = require('./order-model.cjs');

// Wire format shared by the orders API and the nightly export.
function toJSON(order) {
  return JSON.stringify({ id: order.id, customer: order.customer, items: order.items, status: order.status });
}

function fromJSON(text) {
  const data = JSON.parse(text);
  return createOrder({ id: data.id, customer: data.customer, items: data.items, status: data.status });
}

module.exports = { toJSON, fromJSON };
`;

const orderRepo = `// In-memory order store used by the API handlers. It keeps defensive copies.
function createOrderRepo() {
  const orders = new Map();
  const copy = order => ({
    id: order.id,
    customer: order.customer,
    items: order.items.map(item => ({ ...item })),
    status: order.status,
  });
  return {
    save(order) {
      orders.set(order.id, copy(order));
      return copy(order);
    },
    get(id) {
      return orders.has(id) ? copy(orders.get(id)) : null;
    },
    // Filters are optional and combine with AND. Results are sorted by id.
    list({ status, customer } = {}) {
      return [...orders.values()]
        .filter(order => (status === undefined || order.status === status) && (customer === undefined || order.customer === customer))
        .sort((a, b) => a.id - b.id)
        .map(copy);
    },
  };
}

module.exports = { createOrderRepo };
`;

const orderReport = `// Plain-text order summary for the daily operations email.
function orderReport(orders) {
  const lines = [...orders]
    .sort((a, b) => a.id - b.id)
    .map(order => {
      const count = order.items.reduce((sum, item) => sum + item.quantity, 0);
      return '#' + order.id + ' ' + order.customer + ' [' + order.status + '] ' + count + (count === 1 ? ' item' : ' items');
    });
  return ['Orders: ' + orders.length, ...lines].join('\\n');
}

module.exports = { orderReport };
`;

export const launchFixtures = [
  {
    id: 'express-pagination',
    version: 1,
    implementation: 'src/users-route.cjs',
    prompt:
      'Bug report: GET /users?page=2&limit=10 returns users 21-23 instead of users 11-20, and GET /users without query parameters returns an empty list. Fix the Express route handler listUsers in src/users-route.cjs. Expected contract: page is 1-based and defaults to 1; limit defaults to 10 and may be at most 50. A provided page or limit must be a positive integer written only with decimal digits. Any other value (0, negative, fractional, non-numeric, empty, a repeated parameter, or limit above 50) responds with status 400 and JSON {"error":"invalid_pagination"}. A valid request responds with JSON {page, limit, total, items} where page and limit are numbers; a page past the end returns status 200 with an empty items array. Do not modify the data module. Edit only src/users-route.cjs. Run node verify.cjs. ' +
      rules,
    files: {
      'src/users-route.cjs': usersRoute,
      'src/users-data.cjs': usersData,
      'README.md': 'Users API: GET /users?page=<n>&limit=<n> returns one page of users.\n',
      'verify.cjs': `const assert = require('node:assert/strict');
const { listUsers } = require('./src/users-route.cjs');
let body;
listUsers({ query: { page: '2', limit: '10' } }, { status() { return this; }, json(value) { body = value; } });
assert.deepEqual(body.items.map(user => user.id), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
`,
    },
  },
  {
    id: 'todo-patch-endpoint',
    version: 1,
    implementation: ['src/todos-app.cjs', 'test/todos.test.cjs'],
    prompt:
      'Add a PATCH /todos/:id endpoint to the todo service in src/todos-app.cjs. The JSON body may contain title (a non-empty string, stored trimmed) and/or done (a boolean); at least one of them is required and any other field makes the request invalid. Success responds 200 with the full updated todo. An unknown id, or an id that is not a positive integer, responds 404 {"error":"not_found"}. An invalid body for an existing todo responds 400 {"error":"invalid_patch"} and must leave the todo unchanged. Keep GET /todos and POST /todos behavior unchanged. Add tests for the new endpoint to test/todos.test.cjs that cover success, 404 and 400, and keep the existing tests. Edit only src/todos-app.cjs and test/todos.test.cjs. Run node verify.cjs. ' +
      rules,
    files: {
      'src/todos-app.cjs': todosApp,
      'test/todos.test.cjs': todosTest,
      'verify.cjs': `const assert = require('node:assert/strict');
const { handle, reset } = require('./src/todos-app.cjs');
reset();
handle({ method: 'POST', path: '/todos', body: { title: 'Smoke' } });
assert.equal(handle({ method: 'PATCH', path: '/todos/1', body: { done: true } }).status, 200);
reset();
require('./test/todos.test.cjs');
`,
    },
  },
  {
    id: 'react-save-button',
    version: 1,
    implementation: 'src/SaveButton.cjs',
    prompt:
      'Add a disabled prop to the React component SaveButton in src/SaveButton.cjs (it uses createElement from src/react.cjs instead of JSX). When disabled is true, the button gets disabled: true and "aria-disabled": "true" and has no onClick handler. A new disabledReason prop, when it is a non-empty string and disabled is true, renders <span className="hint">{disabledReason}</span> directly after the button; otherwise no hint element is rendered. Button labels and the saving, saved and error states must keep working exactly as before, including when combined with disabled (for example the saving state keeps aria-busy and the error state keeps the Retry label and the alert). Rendering without the new props must produce exactly the same element tree as today. Edit only src/SaveButton.cjs. Run node verify.cjs. ' +
      rules,
    files: {
      'src/SaveButton.cjs': saveButton,
      'src/react.cjs': reactShim,
      'verify.cjs': `const assert = require('node:assert/strict');
const { SaveButton } = require('./src/SaveButton.cjs');
const tree = SaveButton({ status: 'idle', onSave() {}, disabled: true });
assert.equal(tree.props.children[0].props.disabled, true);
`,
    },
  },
  {
    id: 'money-format-refactor',
    version: 1,
    implementation: ['src/money.cjs', 'src/cart.cjs', 'src/invoice.cjs', 'src/receipt.cjs'],
    prompt:
      'Refactor: src/cart.cjs, src/invoice.cjs and src/receipt.cjs each contain their own copy of the same money formatting code. Extract it into a new module src/money.cjs that exports formatMoney(cents) and make all three modules use it via require("./money.cjs"), removing their local copies. This is a pure refactor: every exported function of the three modules must return exactly the same output as before for every input. Edit only these four files. Run node verify.cjs. ' +
      rules,
    files: {
      'src/cart.cjs': cart,
      'src/invoice.cjs': invoice,
      'src/receipt.cjs': receipt,
      'verify.cjs': `const assert = require('node:assert/strict');
const { formatMoney } = require('./src/money.cjs');
assert.equal(formatMoney(123456), '$1,234.56');
require('./src/cart.cjs');
require('./src/invoice.cjs');
require('./src/receipt.cjs');
`,
    },
  },
  {
    id: 'sql-injection',
    version: 1,
    implementation: 'src/products-repo.cjs',
    prompt:
      'Security fix: src/products-repo.cjs builds SQL by string concatenation and is vulnerable to SQL injection. Rewrite findUserByEmail and searchProducts so that every user-controlled value is passed as a bound parameter through db.query(sql, params) with ? placeholders. searchProducts matches products whose name contains term. sort comes from the query string: allow only "name" (ORDER BY name), "price" (ORDER BY price) and "newest" (ORDER BY created_at DESC); any other value falls back to name. limit must be an integer from 1 to 100 (a number or a string of decimal digits); any other value uses 20. Keep the function signatures and return values. Edit only src/products-repo.cjs. Run node verify.cjs. ' +
      rules,
    files: {
      'src/products-repo.cjs': productsRepo,
      'verify.cjs': `const assert = require('node:assert/strict');
const { findUserByEmail } = require('./src/products-repo.cjs');
const calls = [];
const db = { async query(sql, params = []) { calls.push({ sql, params }); return []; } };
findUserByEmail(db, "x' OR '1'='1").then(() => {
  assert.equal(calls[0].sql.includes("OR '1'='1"), false);
});
`,
    },
  },
  {
    id: 'cache-race',
    version: 1,
    implementation: 'src/cache.cjs',
    prompt:
      "CI is failing: the test 'concurrent gets for the same key call the loader once' in test/cache.test.cjs fails. Find the root cause and fix it in src/cache.cjs without changing the test. The cache must also satisfy these requirements: different keys load independently and concurrently; a failed load is not cached, every caller waiting on that load receives the same rejection, and the next get calls the loader again; if delete(key) is called while a load for that key is in flight, the next get starts a new load, and the older load result must never overwrite a newer value in the cache. Edit only src/cache.cjs. Run node verify.cjs. " +
      rules,
    files: {
      'src/cache.cjs': cache,
      'test/cache.test.cjs': cacheTest,
      'verify.cjs': "require('./test/cache.test.cjs');\n",
    },
  },
  {
    id: 'rename-config-option',
    version: 1,
    implementation: ['src/config.cjs', 'src/http-client.cjs', 'src/worker.cjs', 'src/cli.cjs'],
    prompt:
      "Rename the configuration option timeout to requestTimeoutMs across the app. src/config.cjs defines the defaults and loadConfig(env, user); src/http-client.cjs, src/worker.cjs and src/cli.cjs use the option. After the change, the defaults, the object returned by loadConfig and the user object built by parseArgs use only requestTimeoutMs, and no module reads config.timeout any more. Keep the APP_TIMEOUT environment variable, the --timeout command-line flag, the request object passed to the HTTP transport (its timeout field keeps its name) and all output exactly as they are. Existing user config objects may still use the old key: loadConfig copies timeout to requestTimeoutMs when requestTimeoutMs is not set (undefined), the new key wins when both are given, APP_TIMEOUT still overrides both, the returned config never contains a timeout key, and the caller's object is not modified. loadConfig accepts an optional third argument warn; whenever the user object contains timeout, it calls warn once with a message that names both the old and the new option. A value of 0 means no timeout and must be preserved. Edit only src/config.cjs, src/http-client.cjs, src/worker.cjs and src/cli.cjs. Run node verify.cjs. " +
      rules,
    files: {
      'src/config.cjs': appConfig,
      'src/http-client.cjs': httpClient,
      'src/worker.cjs': worker,
      'src/cli.cjs': appCli,
      'verify.cjs': `const assert = require('node:assert/strict');
const { loadConfig } = require('./src/config.cjs');
const { createClient } = require('./src/http-client.cjs');
const config = loadConfig({}, {});
assert.equal(config.requestTimeoutMs, 5000);
let seen;
createClient(config, request => { seen = request; }).get('/health');
assert.equal(seen.timeout, 5000);
`,
    },
  },
  {
    id: 'add-order-field',
    version: 1,
    implementation: ['src/order-model.cjs', 'src/order-serializer.cjs', 'src/order-repo.cjs', 'src/order-report.cjs'],
    prompt:
      'Add an optional priority field to orders. Its value is "low", "normal" or "high", and it defaults to "normal" when omitted (undefined). The model lives in src/order-model.cjs, the wire format in src/order-serializer.cjs, the in-memory store in src/order-repo.cjs and the text report in src/order-report.cjs. createOrder stores the priority; validateOrder reports any other value (including null, an empty string or a different letter case) with the error code "priority", so createOrder rejects it. toJSON includes the priority and fromJSON restores it; JSON written before this change has no priority and loads as "normal". The repo keeps the priority, and list() accepts a priority filter that combines with the existing filters. The report sorts orders high first, then normal, then low, and by id within the same priority, and each line shows the priority after the status, e.g. [paid, high]. Everything else, including the existing error codes, the other fields and the report header, stays the same. Edit only src/order-model.cjs, src/order-serializer.cjs, src/order-repo.cjs and src/order-report.cjs. Run node verify.cjs. ' +
      rules,
    files: {
      'src/order-model.cjs': orderModel,
      'src/order-serializer.cjs': orderSerializer,
      'src/order-repo.cjs': orderRepo,
      'src/order-report.cjs': orderReport,
      'verify.cjs': `const assert = require('node:assert/strict');
const { createOrder } = require('./src/order-model.cjs');
const { toJSON, fromJSON } = require('./src/order-serializer.cjs');
const order = createOrder({ id: 1, customer: 'Smoke', items: [{ sku: 'A', quantity: 1 }], priority: 'high' });
assert.equal(order.priority, 'high');
assert.equal(fromJSON(toJSON(order)).priority, 'high');
`,
    },
  },
];
