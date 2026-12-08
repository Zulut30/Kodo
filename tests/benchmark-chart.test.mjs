import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownTable, parseArgs, renderSvg, summarize } from '../scripts/benchmark-chart.mjs';

const trial = (fixture, condition, passed, extra = {}) => ({
  fixture,
  condition,
  model: 'm',
  status: 'completed',
  passed,
  correctness: { passed },
  scope: { passed: true },
  ...extra,
});
const report = {
  schemaVersion: 1,
  options: { client: 'codex' },
  clientVersion: '1.2.3',
  trials: [
    trial('sql-injection', 'plain', false),
    trial('sql-injection', 'kodo', true),
    trial('cache-race', 'plain', true),
    trial('cache-race', 'kodo', true),
    trial('cache-race', 'kodo', false, { status: 'pending', passed: null }),
    trial('cache-race', 'plain', false, { correctness: { passed: true }, scope: { passed: false } }),
  ],
};

test('summary counts completed trials per fixture and keeps pending trials separate', () => {
  const summary = summarize([report]);
  assert.equal(summary.trials, 6);
  assert.equal(summary.pending, 1);
  assert.deepEqual(summary.totals, { plain: { passed: 1, completed: 3 }, kodo: { passed: 2, completed: 2 } });
  assert.deepEqual(summary.rows.find(row => row.fixture === 'cache-race').plain, { passed: 1, completed: 2 });
  assert.deepEqual(summarize([report], 'correctness').totals.plain, { passed: 2, completed: 3 });
  assert.deepEqual(summarize([report], 'scope').totals.plain, { passed: 2, completed: 3 });
  assert.throws(() => summarize([report], 'speed'), /Unknown metric/);
  assert.throws(() => summarize([{}]), /Not a benchmark report/);
});

test('markdown and SVG show rates with trial counts and escape labels', () => {
  const summary = summarize([report]);
  const table = markdownTable(summary);
  assert.match(table, /\| `sql-injection` \| 0% \(0\/1\) \| 100% \(1\/1\) \|/);
  assert.match(table, /\*\*All tasks\*\* \| \*\*33%\*\* \(1\/3\) \| \*\*100%\*\* \(2\/2\)/);
  const svg = renderSvg(summary, { title: 'A <b> & "c"', dataUrl: 'https://example.invalid/raw' });
  assert.match(svg, /^<svg /);
  assert.ok(svg.includes('A &lt;b&gt; &amp; &quot;c&quot;'));
  assert.ok(svg.includes('6 trials · 1 pending'));
  assert.ok(svg.includes('Raw data: https://example.invalid/raw'));
  assert.ok(svg.includes('codex 1.2.3'));
});

test('CLI arguments require at least one report and known flags', () => {
  assert.deepEqual(parseArgs(['--report', 'a.json', '--report', 'b.json', '--metric', 'scope']).reports, [
    'a.json',
    'b.json',
  ]);
  assert.throws(() => parseArgs([]), /--report/);
  assert.throws(() => parseArgs(['--report']), /Usage/);
  assert.throws(() => parseArgs(['--colour', 'x']), /Usage/);
});
