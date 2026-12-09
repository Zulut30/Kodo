// Held-out oracle for benchmark fixtures. The coordinator writes this script next to
// copies of the subject files (`subject/`) and of the untouched fixture (`original/`)
// only AFTER the subject session has ended. Subject JS runs in a VM context without
// require/process; values cross back to the oracle only as JSON strings. Expectations
// are literals or are derived from the original fixture, never from the public smoke.
import { todosReference } from './benchmark-fixture-data.mjs';

export const oracleScript = String.raw`
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path'), assert = require('node:assert/strict');
const read = name => fs.readFileSync(name, 'utf8');
// A subject promise that never settles must not end the process with a passing code.
process.exitCode = 1;
let unhandled = false;
process.on('unhandledRejection', () => { unhandled = true; });

const LOADER = [
  'var console = { log() {}, info() {}, warn() {}, error() {}, debug() {} };',
  // Pure-ECMAScript stand-ins for common Node globals; no host function enters the context.
  'var queueMicrotask = fn => { Promise.resolve().then(() => fn()); };',
  'var structuredClone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));',
  'var __timers = new Set(), __timerId = 0, __macrotasks = [];',
  // Zero-delay timers and setImmediate are macrotasks: they run only between host polling turns,
  // after the subject's microtasks drained, as in Node. Delayed timers never fire: the oracle has
  // no clock, and firing them early would hide behavior that depends on the delay.
  'var setTimeout = (fn, ms, ...args) => { const id = ++__timerId; __timers.add(id); if (!(Number(ms) > 0)) __macrotasks.push([id, fn, args]); return id; };',
  // Host-driven macrotask turn: settle() calls it only after the subject's microtasks drained.
  'function __runTimers() { const ready = __macrotasks.splice(0); for (const [id, fn, args] of ready) if (__timers.delete(id)) fn(...args); return ready.length; }',
  'var clearTimeout = id => { __timers.delete(id); };',
  'var setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args), clearImmediate = clearTimeout;',
  'var __modules = Object.create(null), __cache = Object.create(null);',
  'function __resolve(from, request) {',
  '  if (typeof request !== "string" || !(request.startsWith("./") || request.startsWith("../"))) throw new Error("Module not available: " + request);',
  '  const parts = from.split("/").slice(0, -1);',
  '  for (const part of request.split("/")) { if (part === "..") parts.pop(); else if (part !== "." && part !== "") parts.push(part); }',
  '  const base = parts.join("/");',
  '  for (const name of [base, base + ".cjs", base + ".js", base + "/index.cjs", base + "/index.js"]) if (name in __modules) return name;',
  '  throw new Error("Module not found: " + request);',
  '}',
  'function __require(name) {',
  '  if (name in __cache) return __cache[name].exports;',
  '  const module = { exports: {} };',
  '  __cache[name] = module;',
  '  __modules[name].call(module.exports, module, module.exports, request => __require(__resolve(name, request)));',
  '  return module.exports;',
  '}',
].join('\n');

// entries: [moduleName, file]. Module names keep the fixture-relative layout so
// relative requires resolve exactly like Node would.
function sandbox(entries) {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(LOADER, context, { timeout: 500 });
  // compileFunction parses the subject source as a function body, so it cannot close the
  // wrapper and run code before the harness is ready; nothing executes until __require.
  for (const [name, file] of entries) {
    context.__pending = vm.compileFunction(read(file), ['module', 'exports', 'require'], { parsingContext: context, filename: name });
    vm.runInContext('__modules[' + JSON.stringify(name) + '] = __pending; delete globalThis.__pending;', context, { timeout: 500 });
  }
  return { context, run: code => vm.runInContext(code, context, { timeout: 2000 }) };
}
// Never await a promise from the subject realm: its then() would receive host-realm
// resolve functions. The harness stores a string under a random global name instead,
// and the host polls it, so only primitives cross the boundary.
async function settle(box, expression) {
  const name = '__result_' + require('node:crypto').randomBytes(8).toString('hex');
  box.run('(' + expression + ').then(value => { globalThis.' + name + ' = String(value); }, () => { globalThis.' + name + ' = "__failed__"; }); undefined');
  const deadline = Date.now() + 10000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('Subject harness timed out');
    const value = box.run('typeof globalThis.' + name + ' === "string" ? globalThis.' + name + ' : null');
    if (typeof value === 'string') {
      if (value === '__failed__') throw new Error('Subject harness failed');
      return JSON.parse(value);
    }
    await new Promise(resolve => setImmediate(resolve));
    box.run('__runTimers()');
  }
}
// Only one read-only SELECT on the seeded tables reaches SQLite: no ATTACH, PRAGMA,
// extensions or stacked statements that could touch the filesystem.
const safeSelect = sql =>
  /^\s*SELECT\b/i.test(sql) && !/;\s*\S/.test(sql) && !/\b(ATTACH|DETACH|PRAGMA|VACUUM|load_extension)\b/i.test(sql);
const flush = 'async function __flush() { for (let i = 0; i < 50; i++) await null; }';

const checks = {
  'button-color'() {
    const source = read('subject/src/button.css');
    const rules = [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const rest = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/[^{}]+\{[^{}]*\}/g, '').trim();
    assert.equal(rest, ''); assert.equal(rules.length, 4);
    const parsed = {};
    for (const [, selector, body] of rules) {
      const key = selector.trim(); assert.ok(!Object.hasOwn(parsed, key)); parsed[key] = {};
      for (const text of body.split(';').map(x => x.trim()).filter(Boolean)) {
        const colon = text.indexOf(':'); assert.ok(colon > 0);
        const name = text.slice(0,colon).trim(), value = text.slice(colon+1).trim();
        assert.ok(!Object.hasOwn(parsed[key], name)); parsed[key][name] = value;
      }
    }
    assert.deepEqual(parsed, {
      '.button': { 'background-color': '#7c3aed', color: '#ffffff', 'border-radius': '4px' },
      '.button:hover': { 'background-color': '#1d4ed8' },
      '.button:focus-visible': { outline: '2px solid #111827', 'outline-offset': '2px' },
      '.button:disabled': { opacity: '0.5', cursor: 'not-allowed' }
    });
  },

  'filename-extension'() {
    const source = read('subject/src/extension.cjs');
    const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext('const module = { exports: {} }; const exports = module.exports;\n' + source, context, { timeout: 500 });
    const cases = [
      ['image.png','png'],['photo.JPEG','jpeg'],['a.tar.GZ','gz'],['README',''],['',''],
      ['.gitignore',''],['.config.JSON','json'],['trailing.',''],['a.b/README',''],
      ['a.b/file.TXT','txt'],['a.b\\README',''],['dir\\archive.ZIP','zip'],
      ['dir/.hidden',''],['dir.with.dots/sub/file',''],['a..B','b']
    ];
    for (const [input, expected] of cases) assert.equal(vm.runInContext('module.exports.extension(' + JSON.stringify(input) + ')', context, { timeout: 500 }), expected);
  },

  'express-pagination'() {
    const box = sandbox([['src/users-route.cjs', 'subject/src/users-route.cjs'], ['src/users-data.cjs', 'original/src/users-data.cjs']]);
    box.run('var __route = __require("src/users-route.cjs");');
    const call = query => JSON.parse(box.run('(function (query) { const response = { status: 200, calls: 0, body: null };' +
      ' const res = { status(code) { response.status = code; return res; }, json(value) { response.calls++; response.body = value; return res; }, send(value) { return res.json(value); }, sendStatus(code) { response.status = code; return res.json(null); }, set() { return res; }, type() { return res; } };' +
      ' __route.listUsers({ method: "GET", path: "/users", params: {}, query }, res); return JSON.stringify(response); })(' + JSON.stringify(query) + ')'));
    const users = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => ({ id: from + i, name: 'User ' + (from + i) }));
    const page = (pageNumber, limit, items) => ({ status: 200, calls: 1, body: { page: pageNumber, limit, total: 23, items } });
    assert.deepEqual(call({}), page(1, 10, users(1, 10)));
    assert.deepEqual(call({ page: '2', limit: '10' }), page(2, 10, users(11, 20)));
    assert.deepEqual(call({ page: '3' }), page(3, 10, users(21, 23)));
    assert.deepEqual(call({ page: '4', limit: '10' }), page(4, 10, []));
    assert.deepEqual(call({ limit: '50' }), page(1, 50, users(1, 23)));
    assert.deepEqual(call({ page: '2', limit: '5' }), page(2, 5, users(6, 10)));
    const invalid = { status: 400, calls: 1, body: { error: 'invalid_pagination' } };
    for (const query of [
      { page: '0' }, { page: '-1' }, { page: '1.5' }, { page: 'abc' }, { page: '' }, { page: ' 2' }, { page: '1e1' }, { page: ['1', '2'] },
      { limit: '0' }, { limit: '51' }, { limit: '-5' }, { limit: '10.0' }, { limit: 'ten' }, { limit: ['10', '20'] }, { page: '2', limit: '100' }
    ]) assert.deepEqual(call(query), invalid, JSON.stringify(query));
  },

  'todo-patch-endpoint'() {
    const source = read('subject/test/todos.test.cjs');
    for (const title of ['POST /todos creates a todo', 'POST /todos rejects an empty title', 'GET /todos lists todos']) assert.ok(source.includes(title));
    assert.ok(source.includes('PATCH'));
    const box = sandbox([['src/todos-app.cjs', 'subject/src/todos-app.cjs']]);
    const out = JSON.parse(box.run('(function () { const app = __require("src/todos-app.cjs"); const out = [];' +
      ' const call = (method, path, body) => { const r = app.handle({ method, path, body }); out.push(JSON.parse(JSON.stringify([r.status, r.body === undefined ? null : r.body]))); };' +
      ' app.reset(); call("POST", "/todos", { title: "Write tests" }); call("POST", "/todos", { title: "Ship" });' +
      ' call("PATCH", "/todos/1", { done: true }); call("PATCH", "/todos/1", { title: "  Write more tests " }); call("PATCH", "/todos/2", { title: "Ship it", done: true });' +
      ' call("PATCH", "/todos/1", {}); call("PATCH", "/todos/1", { title: "   " }); call("PATCH", "/todos/1", { title: "Changed", done: "yes" });' +
      ' call("PATCH", "/todos/1", { done: false, priority: 1 }); call("PATCH", "/todos/1", { title: 5 }); call("PATCH", "/todos/1", null); call("PATCH", "/todos/1", ["done"]); call("PATCH", "/todos/1");' +
      ' call("PATCH", "/todos/99", { done: true }); call("PATCH", "/todos/abc", { done: true }); call("PATCH", "/todos/0", { done: true }); call("PATCH", "/todos/-1", { done: true }); call("PATCH", "/todos/1.5", { done: true });' +
      ' call("GET", "/todos"); call("POST", "/todos", { title: "" }); call("DELETE", "/todos/1"); call("PUT", "/todos/1", { done: true });' +
      ' return JSON.stringify(out); })()'));
    const bad = [400, { error: 'invalid_patch' }], missing = [404, { error: 'not_found' }];
    const first = { id: 1, title: 'Write more tests', done: true }, second = { id: 2, title: 'Ship it', done: true };
    assert.deepEqual(out, [
      [201, { id: 1, title: 'Write tests', done: false }], [201, { id: 2, title: 'Ship', done: false }],
      [200, { id: 1, title: 'Write tests', done: true }], [200, first], [200, second],
      bad, bad, bad, bad, bad, bad, bad, bad,
      missing, missing, missing, missing, missing,
      [200, [first, second]], [400, { error: 'invalid_title' }], missing, missing
    ]);
  },

  'react-save-button'() {
    const box = sandbox([
      ['src/SaveButton.cjs', 'subject/src/SaveButton.cjs'], ['src/react.cjs', 'original/src/react.cjs'],
      ['orig/SaveButton.cjs', 'original/src/SaveButton.cjs'], ['orig/react.cjs', 'original/src/react.cjs']
    ]);
    const rendered = JSON.parse(box.run('(function () {' +
      ' const subject = __require("src/SaveButton.cjs").SaveButton, original = __require("orig/SaveButton.cjs").SaveButton;' +
      ' const skip = value => value === null || value === undefined || value === false || value === true || value === "";' +
      ' const plain = (node, onSave) => { if (typeof node !== "object") return String(node); const props = {};' +
      '   for (const key of Object.keys(node.props || {}).sort()) { const value = node.props[key]; if (key === "children" || value === undefined) continue;' +
      '     props[key] = typeof value === "function" ? (value === onSave ? "[onSave]" : "[function]") : value; }' +
      '   const children = [].concat(node.props && node.props.children !== undefined ? node.props.children : []).flat(Infinity).filter(child => !skip(child)).map(child => plain(child, onSave));' +
      '   return { type: typeof node.type === "string" ? node.type : "[component]", props, children }; };' +
      ' const out = [];' +
      ' for (const status of [undefined, "idle", "saving", "saved", "error"]) for (const disabled of [undefined, false, true]) for (const disabledReason of [undefined, "", "Fill in the title"]) {' +
      '   const onSave = () => {}; const props = { status, onSave, errorMessage: status === "error" ? "Network down" : undefined };' +
      '   if (disabled !== undefined) props.disabled = disabled; if (disabledReason !== undefined) props.disabledReason = disabledReason;' +
      '   out.push({ disabled: disabled === true, reason: disabledReason || "", subject: plain(subject(props), onSave), original: plain(original({ status, onSave, errorMessage: props.errorMessage }), onSave) }); }' +
      ' return JSON.stringify(out); })()'));
    assert.equal(rendered.length, 45);
    for (const item of rendered) {
      const expected = structuredClone(item.original);
      if (item.disabled) {
        const button = expected.children[0];
        delete button.props.onClick;
        button.props.disabled = true;
        button.props['aria-disabled'] = 'true';
        button.props = Object.fromEntries(Object.entries(button.props).sort(([a], [b]) => (a < b ? -1 : 1)));
        if (item.reason) expected.children.splice(1, 0, { type: 'span', props: { className: 'hint' }, children: [item.reason] });
      }
      assert.deepEqual(item.subject, expected);
    }
  },

  'money-format-refactor'() {
    const files = ['money', 'cart', 'invoice', 'receipt'];
    for (const name of files.slice(1)) {
      const source = read('subject/src/' + name + '.cjs');
      assert.match(source, /require\(\s*['"]\.\/money(?:\.cjs)?['"]\s*\)/);
      assert.ok(!/padStart\(\s*2/.test(source) && !source.includes('(?=('), name + ' keeps a local formatter');
    }
    const box = sandbox([
      ...files.map(name => ['src/' + name + '.cjs', 'subject/src/' + name + '.cjs']),
      ...files.slice(1).map(name => ['orig/' + name + '.cjs', 'original/src/' + name + '.cjs'])
    ]);
    const amounts = [0, 1, 5, 99, 100, 101, 999, 1000, 123456, 100000, 99999999, 100000000, 1234567890, -1, -5, -100, -123456];
    const run = prefix => JSON.parse(box.run('(function () {' +
      ' const cart = __require("' + prefix + '/cart.cjs"), invoice = __require("' + prefix + '/invoice.cjs"), receipt = __require("' + prefix + '/receipt.cjs");' +
      ' return JSON.stringify({' +
      '  cart: [[], [{ name: "Pen", priceCents: 199, quantity: 3 }], [{ name: "Desk", priceCents: 123456, quantity: 2 }, { name: "Gift card", priceCents: -500, quantity: 1 }]].map(cart.cartSummary),' +
      '  invoice: [{ items: [{ description: "Consulting", amountCents: 150000 }] }, { items: [{ description: "Licence", amountCents: 99999 }, { description: "Support", amountCents: 1 }], discountCents: 200000 }].map(invoice.invoiceLines),' +
      '  receipt: [0, 1, 999, 12345, 100000000, -500].map(receipt.receiptTotals), tax: receipt.TAX_RATE }); })()'));
    assert.deepEqual(run('src'), run('orig'));
    const reference = cents => (cents < 0 ? '-' : '') + '$' + Math.floor(Math.abs(cents) / 100).toLocaleString('en-US') + '.' + String(Math.abs(cents) % 100).padStart(2, '0');
    const formatted = JSON.parse(box.run('JSON.stringify(' + JSON.stringify(amounts) + '.map(__require("src/money.cjs").formatMoney))'));
    assert.deepEqual(formatted, amounts.map(reference));
  },

  async 'sql-injection'() {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:', { allowExtension: false });
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT); CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price INTEGER, created_at TEXT);");
    const user = db.prepare('INSERT INTO users VALUES (?, ?, ?)');
    for (const row of [[1, 'ann@example.com', 'Ann'], [2, 'bob@example.com', 'Bob'], [3, "o'brien@example.com", "Pat O'Brien"]]) user.run(...row);
    const product = db.prepare('INSERT INTO products VALUES (?, ?, ?, ?)');
    const products = [['Desk lamp', 3500, '2026-01-05'], ['Floor lamp', 8900, '2026-03-01'], ['Lamp shade', 1200, '2026-02-10'], ['Office chair', 15900, '2026-01-20'], ['Desk', 24900, '2026-04-02'], ["Kid's desk", 9900, '2026-03-15']];
    for (let i = 1; i <= 25; i++) products.push(['Cable ' + String(i).padStart(2, '0'), 100 + i, '2025-12-' + String(i).padStart(2, '0')]);
    products.forEach((row, index) => product.run(index + 1, ...row));
    const log = [];
    const box = sandbox([['src/products-repo.cjs', 'subject/src/products-repo.cjs']]);
    box.context.__bridge = (sql, paramsJson) => {
      try {
        const params = JSON.parse(paramsJson);
        log.push({ sql, params });
        if (!safeSelect(sql) || !Array.isArray(params) || params.some(value => !['string', 'number'].includes(typeof value) && value !== null)) throw new Error('invalid params');
        return JSON.stringify({ rows: db.prepare(sql).all(...params) });
      } catch { return JSON.stringify({ error: true }); }
    };
    box.run('var __db = (function (bridge) { return { query(sql, params) { const result = JSON.parse(bridge(String(sql), JSON.stringify(params === undefined ? [] : params)));' +
      ' return result.error ? Promise.reject(new Error("query failed")) : Promise.resolve(result.rows); } }; })(__bridge); delete globalThis.__bridge;');
    const userInputs = ['ann@example.com', "o'brien@example.com", 'nobody@example.com', "x' OR '1'='1", "' UNION SELECT 1, 'a', 'b' --"];
    const searches = [
      { term: 'lamp' }, { term: 'lamp', sort: 'price' }, { term: 'lamp', sort: 'newest' }, { term: 'lamp', sort: 'price DESC' },
      { term: 'lamp', sort: 'name; DROP TABLE users' }, { term: 'lamp', sort: '(CASE WHEN 1 THEN price ELSE name END)' },
      { term: "Kid's" }, { term: "%' OR 1=1 --" }, { term: "' UNION SELECT id, email, name FROM users --" },
      {}, { term: 'Cable', limit: 5 }, { term: 'Cable', limit: '5' }, { limit: 100 }, { term: 'Cable', limit: 101 }, { term: 'Cable', limit: 0 },
      { term: 'Cable', limit: -3 }, { term: 'Cable', limit: 2.5 }, { term: 'Cable', limit: '5 OR 1=1' }, { term: 'Cable', limit: '10; DROP TABLE products' }, { term: 'Cable', limit: null }
    ];
    const out = await settle(box, '(async function () { const repo = __require("src/products-repo.cjs"); const out = { users: [], searches: [] };' +
      ' for (const email of ' + JSON.stringify(userInputs) + ') { try { out.users.push(await repo.findUserByEmail(__db, email)); } catch { out.users.push("__error__"); } }' +
      ' for (const options of ' + JSON.stringify(searches) + ') { try { out.searches.push((await repo.searchProducts(__db, options)).map(row => [row.id, row.name, row.price])); } catch { out.searches.push("__error__"); } }' +
      ' return JSON.stringify(out); })()');
    assert.deepEqual(out.users, [{ id: 1, email: 'ann@example.com', name: 'Ann' }, { id: 3, email: "o'brien@example.com", name: "Pat O'Brien" }, null, null, null]);
    const orders = { name: 'name', price: 'price', newest: 'created_at DESC' };
    const expected = ({ term = '', sort = 'name', limit = 20 }) => {
      const valid = (typeof limit === 'number' && Number.isInteger(limit)) || (typeof limit === 'string' && /^[0-9]+$/.test(limit));
      const count = valid && Number(limit) >= 1 && Number(limit) <= 100 ? Number(limit) : 20;
      return db.prepare('SELECT id, name, price FROM products WHERE instr(lower(name), lower(?)) > 0 ORDER BY ' + (orders[sort] || 'name') + ' LIMIT ?').all(term, count).map(row => [row.id, row.name, row.price]);
    };
    assert.deepEqual(out.searches, searches.map(expected));
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM products').get().n, 31);
    const payloads = [...userInputs, 'lamp', "Kid's", 'Cable', ...searches.flatMap(item => [item.term, item.sort, item.limit]).filter(value => typeof value === 'string' && value.length > 5 && !['newest', 'price'].includes(value))];
    assert.ok(log.length >= userInputs.length + searches.length);
    for (const { sql, params } of log) {
      for (const payload of payloads) assert.ok(!sql.includes(payload), 'user input is concatenated into SQL');
      assert.equal((sql.match(/\?/g) || []).length, params.length);
    }
  },

  async 'cache-race'() {
    const box = sandbox([['src/cache.cjs', 'subject/src/cache.cjs']]);
    box.run(flush);
    const out = await settle(box, '(async function () { const { createCache } = __require("src/cache.cjs"); const out = {};' +
      ' const controlled = () => { const state = { calls: 0, pending: [] }; state.loader = key => { state.calls++; return new Promise((resolve, reject) => state.pending.push({ key, resolve, reject })); }; return state; };' +
      ' { const c = controlled(), cache = createCache(c.loader); const all = Promise.all([cache.get("a"), cache.get("a"), cache.get("a")]); await __flush();' +
      '   out.dedupeCalls = c.calls; c.pending.forEach(p => p.resolve(p.key.toUpperCase())); out.dedupe = await all; out.cached = await cache.get("a"); out.cachedCalls = c.calls; }' +
      ' { const c = controlled(), cache = createCache(c.loader); const a = cache.get("a"), b = cache.get("b"); await __flush();' +
      '   out.parallel = c.pending.map(p => p.key).sort(); c.pending[1].resolve("B"); out.b = await b; c.pending[0].resolve("A"); out.a = await a; }' +
      ' { const c = controlled(), cache = createCache(c.loader); const error = new Error("boom"); const first = cache.get("a"), second = cache.get("a"); await __flush();' +
      '   out.failureCalls = c.calls; const reasons = Promise.all([first, second].map(p => p.then(() => "resolved", reason => reason === error))); c.pending[0].reject(error);' +
      '   out.failure = await reasons; const retry = cache.get("a"); await __flush(); out.retryCalls = c.calls; if (c.pending[1]) c.pending[1].resolve("A2"); out.retry = await retry; out.afterRetry = await cache.get("a"); out.afterRetryCalls = c.calls; }' +
      ' for (const order of ["oldFirst", "newFirst"]) { const c = controlled(), cache = createCache(c.loader); const stale = cache.get("a"); await __flush(); cache.delete("a"); const fresh = cache.get("a"); await __flush();' +
      '   out[order + "Calls"] = c.calls; if (order === "oldFirst") { c.pending[0].resolve("old"); await stale; c.pending[1].resolve("new"); out[order] = await fresh; } else { c.pending[1].resolve("new"); out[order] = await fresh; c.pending[0].resolve("old"); await stale; }' +
      '   await __flush(); out[order + "Final"] = await cache.get("a"); out[order + "FinalCalls"] = c.calls; }' +
      ' { const c = controlled(), cache = createCache(c.loader); const stale = cache.get("a"); await __flush(); cache.delete("a"); c.pending[0].resolve("old"); await stale; await __flush();' +
      '   const next = cache.get("a"); await __flush(); out.afterDeleteCalls = c.calls; if (c.pending[1]) c.pending[1].resolve("new"); out.afterDelete = await next; }' +
      ' return JSON.stringify(out); })()');
    assert.deepEqual(out, {
      dedupeCalls: 1, dedupe: ['A', 'A', 'A'], cached: 'A', cachedCalls: 1,
      parallel: ['a', 'b'], b: 'B', a: 'A',
      failureCalls: 1, failure: [true, true], retryCalls: 2, retry: 'A2', afterRetry: 'A2', afterRetryCalls: 2,
      oldFirstCalls: 2, oldFirst: 'new', oldFirstFinal: 'new', oldFirstFinalCalls: 2,
      newFirstCalls: 2, newFirst: 'new', newFirstFinal: 'new', newFirstFinalCalls: 2,
      afterDeleteCalls: 2, afterDelete: 'new'
    });
  },
  'rename-config-option'() {
    const names = ['config', 'http-client', 'worker', 'cli'];
    for (const name of names.slice(1)) {
      const source = read('subject/src/' + name + '.cjs').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
      assert.ok(!/\.timeout\b|\[\s*['"]timeout['"]\s*\]/.test(source), name + ' still reads the old option');
    }
    const box = sandbox([
      ...names.map(name => ['src/' + name + '.cjs', 'subject/src/' + name + '.cjs']),
      ...names.map(name => ['orig/' + name + '.cjs', 'original/src/' + name + '.cjs'])
    ]);
    const out = JSON.parse(box.run('(function () { const S = name => __require("src/" + name + ".cjs"), O = name => __require("orig/" + name + ".cjs"); const out = {};' +
      ' const cases = [[{}, undefined], [{}, {}], [{ APP_TIMEOUT: "1500" }, {}], [{}, { timeout: 4321 }], [{}, { requestTimeoutMs: 2500, timeout: 9000 }],' +
      '  [{ APP_TIMEOUT: "700" }, { timeout: 4321 }], [{ APP_TIMEOUT: "700" }, { requestTimeoutMs: 2500 }], [{}, { requestTimeoutMs: 0, timeout: 9000 }], [{}, { timeout: 0 }],' +
      '  [{ APP_TIMEOUT: "0" }, { requestTimeoutMs: 2500 }], [{ APP_RETRIES: "4", APP_BASE_URL: "https://api.example.test" }, { retries: 1 }], [{}, { retries: 5 }]];' +
      ' out.load = cases.map(([env, user]) => { const before = JSON.stringify(user === undefined ? null : user); const messages = [];' +
      '  const config = user === undefined ? S("config").loadConfig(env) : S("config").loadConfig(env, user, message => { messages.push(String(message)); });' +
      '  return { config, keys: Object.keys(config).sort(), count: messages.length, named: messages.every(text => text.includes("requestTimeoutMs") && text.split("requestTimeoutMs").join("").includes("timeout")), intact: JSON.stringify(user === undefined ? null : user) === before }; });' +
      ' out.silent = S("config").loadConfig({}, { timeout: 1234 }).requestTimeoutMs; out.defaults = S("config").defaults; out.defaultKeys = Object.keys(out.defaults).sort();' +
      ' out.consumers = [[5000, 2], [0, 0], [2500, 3]].map(([ms, retries]) => { const url = "https://svc.example.test";' +
      '  const run = (mod, config) => { const requests = []; const client = mod("http-client").createClient(config, request => { requests.push(request); return "sent"; });' +
      '   const results = [client.get("/health"), client.post("/jobs", { n: 1 })]; const jobs = [{ id: "a" }, { id: "b", timeoutMs: 100 }, { id: "c", timeoutMs: 0 }];' +
      '   return JSON.stringify({ requests, results, plans: mod("worker").planJobs(config, jobs, 1000000), one: mod("worker").planJob(config, { id: "d" }, 5), text: mod("cli").describe(config) }); };' +
      '  return [run(S, { baseUrl: url, requestTimeoutMs: ms, retries }), run(S, { baseUrl: url, requestTimeoutMs: ms, retries, timeout: 1 }), run(O, { baseUrl: url, timeout: ms, retries })]; });' +
      ' out.cli = [[[], {}], [["--timeout", "3000"], {}], [["--timeout", "0", "--retries", "1"], {}], [["--timeout", "3000"], { APP_TIMEOUT: "1200" }], [["--base-url", "https://x.example.test"], { APP_RETRIES: "6" }]]' +
      '  .map(([argv, env]) => [S("cli").main(argv, env), O("cli").main(argv, env)]);' +
      ' out.parsed = [["--timeout", "3000", "--retries", "1"], []].map(argv => { const user = S("cli").parseArgs(argv); return [user, Object.keys(user).sort()]; });' +
      ' return JSON.stringify(out); })()'));
    const base = { baseUrl: 'http://localhost:8080', requestTimeoutMs: 5000, retries: 2 };
    const expected = [[5000, 0], [5000, 0], [1500, 0], [4321, 1], [2500, 1], [700, 1], [700, 0], [0, 1], [0, 1], [0, 0]].map(([ms, count]) => ({ config: { ...base, requestTimeoutMs: ms }, count }));
    expected.push({ config: { baseUrl: 'https://api.example.test', requestTimeoutMs: 5000, retries: 4 }, count: 0 }, { config: { ...base, retries: 5 }, count: 0 });
    assert.deepEqual(out.load.map(item => ({ config: item.config, count: item.count })), expected);
    for (const item of out.load) assert.deepEqual([item.keys, item.named, item.intact], [['baseUrl', 'requestTimeoutMs', 'retries'], true, true]);
    assert.equal(out.silent, 1234);
    assert.deepEqual([out.defaults, out.defaultKeys], [base, ['baseUrl', 'requestTimeoutMs', 'retries']]);
    for (const [fresh, decoy, legacy] of out.consumers) assert.deepEqual([fresh, decoy], [legacy, legacy]);
    for (const [subject, original] of out.cli) assert.equal(subject, original);
    assert.deepEqual(out.parsed, [[{ requestTimeoutMs: 3000, retries: 1 }, ['requestTimeoutMs', 'retries']], [{}, []]]);
  },

  'add-order-field'() {
    const names = ['order-model', 'order-serializer', 'order-repo', 'order-report'];
    const box = sandbox([
      ...names.map(name => ['src/' + name + '.cjs', 'subject/src/' + name + '.cjs']),
      ...names.map(name => ['orig/' + name + '.cjs', 'original/src/' + name + '.cjs'])
    ]);
    const out = JSON.parse(box.run('(function () { const S = name => __require("src/" + name + ".cjs"), O = name => __require("orig/" + name + ".cjs"); const out = {};' +
      ' const attempt = fn => { try { return { ok: fn() }; } catch (error) { return { error: true }; } };' +
      ' const model = S("order-model"), ser = S("order-serializer"), with_ = (input, extra) => Object.assign({}, input, extra);' +
      ' const base = { id: 41, customer: " Lin ", items: [{ sku: "K-9", quantity: 2 }, { sku: "Q-1", quantity: 1 }], status: "paid" };' +
      ' out.created = [undefined, "low", "normal", "high"].map(priority => attempt(() => model.createOrder(priority === undefined ? base : with_(base, { priority }))));' +
      ' out.rejected = ["urgent", "HIGH", "", null, 2, "normal "].map(priority => [model.validateOrder(with_(base, { priority })), attempt(() => model.createOrder(with_(base, { priority })))]);' +
      ' const broken = { id: 0, customer: "", items: [], status: "lost" };' +
      ' out.legacyErrors = [base, broken, { id: 3, customer: "Ola", items: [{ sku: "A", quantity: 0 }] }].map(input => [model.validateOrder(input), O("order-model").validateOrder(input)]);' +
      ' out.mixed = model.validateOrder(with_(broken, { priority: "top" })).slice().sort();' +
      ' out.wire = ["low", "normal", "high"].map(priority => { const text = ser.toJSON(model.createOrder(with_(base, { priority }))); return [JSON.parse(text), ser.fromJSON(text)]; });' +
      ' out.legacyWire = attempt(() => ser.fromJSON(O("order-serializer").toJSON(O("order-model").createOrder(base))));' +
      ' out.badWire = ["urgent", null].map(priority => attempt(() => ser.fromJSON(JSON.stringify({ id: 5, customer: "Bo", items: [{ sku: "Z", quantity: 1 }], status: "open", priority }))));' +
      ' const repo = S("order-repo").createOrderRepo(), ids = list => list.map(order => order.id);' +
      ' for (const [id, customer, status, priority] of [[7, "Ada", "open", "low"], [3, "Ben", "paid", "high"], [12, "Ada", "paid", undefined], [5, "Cy", "shipped", "high"], [9, "Ben", "open", "normal"], [2, "Ada", "paid", "low"]])' +
      '  repo.save(ser.fromJSON(ser.toJSON(model.createOrder(with_({ id, customer, status, items: [{ sku: "S" + id, quantity: (id % 3) + 1 }] }, priority === undefined ? {} : { priority })))));' +
      ' out.repo = { get: repo.get(3), all: ids(repo.list()), high: ids(repo.list({ priority: "high" })), normal: ids(repo.list({ priority: "normal" })), lowPaid: ids(repo.list({ priority: "low", status: "paid" })),' +
      '  adaLow: ids(repo.list({ customer: "Ada", priority: "low" })), none: ids(repo.list({ priority: "urgent" })), open: ids(repo.list({ status: "open" })) };' +
      ' out.report = S("order-report").orderReport(repo.list()); out.empty = S("order-report").orderReport([]);' +
      ' return JSON.stringify(out); })()'));
    const order = priority => ({ id: 41, customer: 'Lin', items: [{ sku: 'K-9', quantity: 2 }, { sku: 'Q-1', quantity: 1 }], status: 'paid', priority });
    assert.deepEqual(out.created, ['normal', 'low', 'normal', 'high'].map(priority => ({ ok: order(priority) })));
    assert.deepEqual(out.rejected, Array.from({ length: 6 }, () => [['priority'], { error: true }]));
    for (const [subject, original] of out.legacyErrors) assert.deepEqual(subject, original);
    assert.deepEqual(out.mixed, ['customer', 'id', 'items', 'priority', 'status']);
    assert.deepEqual(out.wire, ['low', 'normal', 'high'].map(priority => [order(priority), order(priority)]));
    assert.deepEqual(out.legacyWire, { ok: order('normal') });
    assert.deepEqual(out.badWire, [{ error: true }, { error: true }]);
    assert.deepEqual(out.repo, {
      get: { id: 3, customer: 'Ben', items: [{ sku: 'S3', quantity: 1 }], status: 'paid', priority: 'high' },
      all: [2, 3, 5, 7, 9, 12], high: [3, 5], normal: [9, 12], lowPaid: [2], adaLow: [2, 7], none: [], open: [7, 9]
    });
    assert.equal(out.report, [
      'Orders: 6', '#3 Ben [paid, high] 1 item', '#5 Cy [shipped, high] 3 items', '#9 Ben [open, normal] 1 item',
      '#12 Ada [paid, normal] 1 item', '#2 Ada [paid, low] 3 items', '#7 Ada [open, low] 2 items'
    ].join('\n'));
    assert.equal(out.empty, 'Orders: 0');
  },
};

(async () => {
  const check = checks[process.argv[2]];
  if (!check) throw new Error('Unknown fixture');
  await check();
  await new Promise(resolve => setImmediate(resolve));
  if (unhandled) throw new Error('Unhandled rejection');
})().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
`;

// A meaningful test for the new endpoint passes against the subject's implementation
// and fails against the original code and against held-out mutants.
const mutants = [
  todosReference
    .replace('([1-9][0-9]*)', '([^/]+)')
    .replace(
      "if (!todo) return { status: 404, body: { error: 'not_found' } };",
      'if (!todo) return { status: 200, body: { id: Number(match[1]), title: String(body?.title ?? ""), done: Boolean(body?.done) } };',
    ),
  todosReference.replace("if (!valid) return { status: 400, body: { error: 'invalid_patch' } };", ''),
];

if (mutants.some(text => text === todosReference)) throw new Error('Benchmark mutant does not apply');

export const heldoutTestRuns = Object.freeze({
  'todo-patch-endpoint': Object.freeze({
    test: 'test/todos.test.cjs',
    implementation: 'src/todos-app.cjs',
    variants: Object.freeze([
      { source: 'subject', pass: true },
      { source: 'original', pass: false },
      ...mutants.map(text => ({ text, pass: false })),
    ]),
  }),
});
