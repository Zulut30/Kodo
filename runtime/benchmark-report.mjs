// Benchmark conditions and report summaries (methodology v2). Unknown measurements stay null:
// an aggregate is computed only when every completed trial it covers reports the value.

/** Conditions of a v2 series. `kodo-minimal` is the production Engine with `harness: "minimal"`. */
export const benchmarkConditions = Object.freeze(['plain', 'kodo', 'kodo-minimal']);
/** Receipts written before conditions were selectable (methodology v1) ran these two. */
const legacyConditions = Object.freeze(['plain', 'kodo']);
export const receiptConditions = options => options.conditions ?? [...legacyConditions];

export function normalizeConditions(value) {
  if (value === undefined) return [...benchmarkConditions];
  const list = typeof value === 'string' ? value.split(',') : value;
  if (
    !Array.isArray(list) ||
    !list.length ||
    new Set(list).size !== list.length ||
    list.some(item => !benchmarkConditions.includes(item))
  )
    throw new TypeError(`Benchmark conditions must be distinct values of ${benchmarkConditions.join(', ')}`);
  // Canonical order keeps the series identity independent of how the flag was typed.
  return benchmarkConditions.filter(item => list.includes(item));
}

export const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b),
    i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};
/** Nearest-rank percentile of known values; null without any. */
export const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};
const sum = values => values.reduce((total, value) => total + value, 0);
/** A sum over trials, or null when any trial lacks the value. */
const knownSum = values =>
  values.length && values.every(value => value !== null && value !== undefined) ? sum(values) : null;

/**
 * Share of input served from the prompt cache. Codex reports cached input inside input tokens;
 * Claude Code reports cache reads and writes separately from input.
 * @param {string} client
 * @param {any[]} usages
 */
export function cacheHitRate(client, usages) {
  if (!usages.length) return null;
  if (client === 'codex') {
    const cached = knownSum(usages.map(usage => usage?.cachedInputTokens));
    const input = knownSum(usages.map(usage => usage?.inputTokens));
    return cached === null || !input ? null : cached / input;
  }
  const read = knownSum(usages.map(usage => usage?.cacheReadTokens));
  const write = knownSum(usages.map(usage => usage?.cacheWriteTokens));
  const input = knownSum(usages.map(usage => usage?.inputTokens));
  return read === null || write === null || input === null || !(input + read + write)
    ? null
    : read / (input + read + write);
}

function measures(client, completed) {
  const tokens = completed.map(item => item.metrics.usage.totalTokens).filter(value => value !== null);
  const passed = completed.filter(item => item.passed).length;
  const allTokens = knownSum(completed.map(item => item.metrics.usage.totalTokens));
  const calls = knownSum(completed.map(item => item.metrics.shellCalls));
  const commands = knownSum(completed.map(item => item.metrics.shellCommands));
  return {
    knownTokenCount: tokens.length,
    medianTotalTokens: median(tokens),
    p90TotalTokens: percentile(tokens, 90),
    tokensPerPassed: allTokens === null || !passed ? null : allTokens / passed,
    cacheHitRate: cacheHitRate(
      client,
      completed.map(item => item.metrics.usage),
    ),
    medianSessions: median(completed.map(item => item.metrics.sessions).filter(value => value !== null)),
    medianToolSteps: median(completed.map(item => item.metrics.toolSteps).filter(value => value !== null)),
    commandsPerShellCall: calls === null || commands === null || !calls ? null : commands / calls,
  };
}

/** One summary per model and condition: the v1 fields plus token, cache and tool measures. */
export function conditionSummaries(trials, { models, client }, conditions) {
  const summaries = [];
  for (const model of models)
    for (const condition of conditions) {
      const selected = trials.filter(item => item.model === model && item.condition === condition);
      if (!selected.length) continue;
      const completed = selected.filter(item => item.status === 'completed'),
        passed = completed.filter(item => item.passed);
      summaries.push({
        model,
        condition,
        total: selected.length,
        completed: completed.length,
        passed: passed.length,
        failed: completed.length - passed.length,
        pending: selected.length - completed.length,
        passRate: completed.length ? passed.length / completed.length : null,
        knownWallCount: completed.filter(item => item.wallMs !== null).length,
        medianWallMs: median(completed.map(item => item.wallMs).filter(value => value !== null)),
        medianPassingWallMs: median(passed.map(item => item.wallMs).filter(value => value !== null)),
        ...measures(client, completed),
      });
    }
  return summaries;
}

/** Kodo minus plain for the v1 pair fields; null unless both cells completed and are measured. */
export function pairedDeltas(trials) {
  const deltas = [];
  for (const plain of trials.filter(item => item.condition === 'plain')) {
    const kodo = trials.find(item => item.condition === 'kodo' && item.pairKey === plain.pairKey);
    if (!kodo) continue;
    const ready = plain.status === 'completed' && kodo?.status === 'completed';
    const delta = key =>
      ready && plain.metrics[key] !== null && kodo.metrics[key] !== null
        ? kodo.metrics[key] - plain.metrics[key]
        : null;
    deltas.push({
      pairKey: plain.pairKey,
      fixture: plain.fixture,
      model: plain.model,
      repeat: plain.repeat,
      complete: ready,
      plainPassed: plain.passed,
      kodoPassed: kodo?.passed ?? null,
      kodoMinusPlainWallMs: ready && kodo.wallMs !== null && plain.wallMs !== null ? kodo.wallMs - plain.wallMs : null,
      kodoMinusPlainToolSteps: delta('toolSteps'),
      kodoMinusPlainTotalTokens:
        ready && plain.metrics.usage.totalTokens !== null && kodo.metrics.usage.totalTokens !== null
          ? kodo.metrics.usage.totalTokens - plain.metrics.usage.totalTokens
          : null,
    });
  }
  return deltas;
}

/** Every pair with each condition's outcome and the differences between conditions. */
export function pairSummaries(trials, client, conditions) {
  const keys = [...new Set(trials.map(item => item.pairKey))];
  return keys.map(pairKey => {
    const cells = Object.fromEntries(
      conditions.map(condition => [
        condition,
        trials.find(item => item.pairKey === pairKey && item.condition === condition),
      ]),
    );
    const first = Object.values(cells).find(Boolean);
    const view = cell =>
      cell
        ? {
            status: cell.status,
            passed: cell.passed,
            wallMs: cell.wallMs,
            totalTokens: cell.metrics.usage.totalTokens,
            cacheHitRate: cacheHitRate(client, [cell.metrics.usage]),
            sessions: cell.metrics.sessions,
            toolSteps: cell.metrics.toolSteps,
            shellCalls: cell.metrics.shellCalls ?? null,
            shellCommands: cell.metrics.shellCommands ?? null,
          }
        : null;
    const difference = (a, b, read) => {
      const left = cells[a],
        right = cells[b];
      if (left?.status !== 'completed' || right?.status !== 'completed') return null;
      const x = read(left),
        y = read(right);
      return x === null || y === null ? null : x - y;
    };
    const deltas = {};
    for (const [a, b] of [
      ['kodo', 'plain'],
      ['kodo-minimal', 'plain'],
      ['kodo-minimal', 'kodo'],
    ])
      if (cells[a] && cells[b])
        deltas[`${a}-minus-${b}`] = {
          wallMs: difference(a, b, cell => cell.wallMs),
          totalTokens: difference(a, b, cell => cell.metrics.usage.totalTokens),
        };
    return {
      pairKey,
      fixture: first.fixture,
      model: first.model,
      repeat: first.repeat,
      conditions: Object.fromEntries(conditions.map(condition => [condition, view(cells[condition])])),
      deltas,
    };
  });
}
