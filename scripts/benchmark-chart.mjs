// Renders a paired benchmark report as a launch-ready SVG chart and a Markdown table.
// Input is the JSON printed by `kodo benchmark report PATH --json`. Only completed
// trials count; pending trials stay visible in the footer instead of becoming failures.
//
//   node scripts/benchmark-chart.mjs --report codex.json [--report claude.json]
//     [--metric passed|correctness|scope] [--out chart.svg] [--data-url URL]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const metrics = {
  passed: {
    label: 'Run succeeded, passed the hidden oracle and stayed in scope',
    value: trial => trial.passed === true,
  },
  correctness: { label: 'Passed hidden oracle', value: trial => trial.correctness?.passed === true },
  scope: { label: 'Stayed within the allowed files', value: trial => trial.scope?.passed === true },
};

export function summarize(reports, metric = 'passed') {
  const rule = metrics[metric];
  if (!rule) throw new TypeError(`Unknown metric ${metric}`);
  const rows = new Map();
  const totals = { plain: { passed: 0, completed: 0 }, kodo: { passed: 0, completed: 0 } };
  let pending = 0,
    trials = 0;
  const models = new Set(),
    clients = new Set();
  for (const report of reports) {
    if (report?.schemaVersion !== 1 || !Array.isArray(report.trials)) throw new TypeError('Not a benchmark report');
    clients.add(`${report.options?.client ?? 'unknown'}${report.clientVersion ? ' ' + report.clientVersion : ''}`);
    for (const trial of report.trials) {
      trials++;
      models.add(trial.model);
      if (trial.status !== 'completed') {
        pending++;
        continue;
      }
      if (!rows.has(trial.fixture))
        rows.set(trial.fixture, { plain: { passed: 0, completed: 0 }, kodo: { passed: 0, completed: 0 } });
      for (const bucket of [rows.get(trial.fixture)[trial.condition], totals[trial.condition]]) {
        bucket.completed++;
        if (rule.value(trial)) bucket.passed++;
      }
    }
  }
  return {
    metric,
    label: rule.label,
    rows: [...rows].map(([fixture, value]) => ({ fixture, ...value })),
    totals,
    trials,
    pending,
    models: [...models],
    clients: [...clients],
  };
}

const rate = ({ passed, completed }) => (completed ? passed / completed : null);
const percent = bucket => (rate(bucket) === null ? 'n/a' : `${Math.round(rate(bucket) * 100)}%`);
const escape = value =>
  String(value).replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);

export function markdownTable(summary) {
  const lines = [
    `| Task | Plain client | Kodo |`,
    `| --- | --- | --- |`,
    ...summary.rows.map(
      row =>
        `| \`${row.fixture}\` | ${percent(row.plain)} (${row.plain.passed}/${row.plain.completed}) | ${percent(row.kodo)} (${row.kodo.passed}/${row.kodo.completed}) |`,
    ),
    `| **All tasks** | **${percent(summary.totals.plain)}** (${summary.totals.plain.passed}/${summary.totals.plain.completed}) | **${percent(summary.totals.kodo)}** (${summary.totals.kodo.passed}/${summary.totals.kodo.completed}) |`,
  ];
  return lines.join('\n');
}

export function renderSvg(summary, { title = 'Kodo vs plain client', dataUrl = '' } = {}) {
  const rows = [...summary.rows, { fixture: 'All tasks', ...summary.totals, total: true }];
  const width = 960,
    left = 230,
    barWidth = 600,
    rowHeight = 58,
    top = 110;
  const height = top + rows.length * rowHeight + 90;
  const colors = { plain: '#9ca3af', kodo: '#7c3aed' };
  const bar = (bucket, y, condition) => {
    const value = rate(bucket) ?? 0;
    return [
      `<rect x="${left}" y="${y}" width="${barWidth}" height="18" rx="3" fill="#f3f4f6"/>`,
      `<rect x="${left}" y="${y}" width="${(barWidth * value).toFixed(1)}" height="18" rx="3" fill="${colors[condition]}"/>`,
      `<text x="${left + barWidth + 12}" y="${y + 14}" font-size="14" fill="#111827">${percent(bucket)} <tspan fill="#6b7280">(${bucket.passed}/${bucket.completed})</tspan></text>`,
    ].join('');
  };
  const body = rows
    .map((row, index) => {
      const y = top + index * rowHeight;
      return [
        row.total ? `<line x1="24" x2="${width - 24}" y1="${y - 8}" y2="${y - 8}" stroke="#e5e7eb"/>` : '',
        `<text x="${left - 14}" y="${y + 26}" font-size="15" text-anchor="end" fill="#111827"${row.total ? ' font-weight="700"' : ''}>${escape(row.fixture)}</text>`,
        bar(row.plain, y, 'plain'),
        bar(row.kodo, y + 22, 'kodo'),
      ].join('');
    })
    .join('\n');
  const footer = [
    `${summary.trials} trials · ${summary.pending} pending · models: ${summary.models.join(', ')} · clients: ${summary.clients.join(', ')}`,
    `Method: paired-native-engine-heldout-v1. Same prompt, repo and model in both arms; oracle never shown to the model.${dataUrl ? ' Raw data: ' + dataUrl : ''}`,
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Inter, -apple-system, Segoe UI, Roboto, sans-serif">
<rect width="100%" height="100%" fill="#ffffff"/>
<text x="24" y="44" font-size="26" font-weight="700" fill="#111827">${escape(title)}</text>
<text x="24" y="72" font-size="15" fill="#4b5563">${escape(summary.label)}, share of completed trials</text>
<rect x="${left}" y="84" width="14" height="14" rx="2" fill="${colors.plain}"/><text x="${left + 20}" y="96" font-size="13" fill="#374151">Plain client</text>
<rect x="${left + 130}" y="84" width="14" height="14" rx="2" fill="${colors.kodo}"/><text x="${left + 150}" y="96" font-size="13" fill="#374151">Kodo</text>
${body}
<text x="24" y="${height - 46}" font-size="12" fill="#6b7280">${escape(footer[0])}</text>
<text x="24" y="${height - 26}" font-size="12" fill="#6b7280">${escape(footer[1])}</text>
</svg>
`;
}

export function parseArgs(argv) {
  const options = { reports: [], metric: 'passed', out: null, dataUrl: '', title: undefined };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!['--report', '--metric', '--out', '--data-url', '--title'].includes(flag) || value === undefined)
      throw new TypeError(
        'Usage: node scripts/benchmark-chart.mjs --report FILE [--report FILE] [--metric passed|correctness|scope] [--out FILE.svg] [--data-url URL] [--title TEXT]',
      );
    i++;
    if (flag === '--report') options.reports.push(value);
    else if (flag === '--metric') options.metric = value;
    else if (flag === '--out') options.out = value;
    else if (flag === '--data-url') options.dataUrl = value;
    else options.title = value;
  }
  if (!options.reports.length) throw new TypeError('At least one --report is required');
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const reports = await Promise.all(options.reports.map(async file => JSON.parse(await readFile(file, 'utf8'))));
    const summary = summarize(reports, options.metric);
    if (options.out)
      await writeFile(options.out, renderSvg(summary, { title: options.title, dataUrl: options.dataUrl }));
    process.stdout.write(markdownTable(summary) + '\n');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
