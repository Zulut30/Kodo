import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeUIConfig } from './ui-verification.mjs';
import { normalizeSecurityConfig } from './security-gates.mjs';
import { normalizeArchitectureConfig } from './architecture-gate.mjs';
import { normalizeMode } from './modes.mjs';
import { normalizeVerificationConfig } from './behavior-gate.mjs';
import { normalizeWatchdogConfig } from './watchdog.mjs';
// Read-time provenance only: Engine persists the explicit choice on a new run.
// The default 2 must not become an explicit override of quick's default 1.
export const configuredConcurrency = Symbol('configuredConcurrency');
export function normalizeConcurrency(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 5)
    throw new TypeError('Некорректная конфигурация Kodo: invalid concurrency, expected an integer from 1 to 5');
  return value;
}
const budgetLimits = { sessions: [1, 1000], contextBytes: [4096, 4194304] };
/**
 * Optional explicit caps of one run. Absent means no cap; a cap is persisted
 * with the run and never widens on resume.
 * @param {unknown} value
 */
export function normalizeBudgets(value) {
  if (value === undefined) return undefined;
  const invalid = () => new Error('Некорректная конфигурация Kodo: budgets');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  for (const [key, limit] of Object.entries(value)) {
    const range = budgetLimits[key];
    if (!range || !Number.isSafeInteger(limit) || limit < range[0] || limit > range[1]) throw invalid();
  }
  return value;
}
/** Worker harness profiles. Absent means `full`, the established prompt and tool set. */
export const harnessProfiles = Object.freeze(['full', 'minimal']);
/** The effective worker harness of a configuration or a saved run config. */
export const harnessOf = config => config?.harness ?? 'full';
export const defaults = {
  schemaVersion: 1,
  repository: null,
  baseBranch: 'main',
  client: 'codex',
  primaryModel: null,
  models: { codex: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra'], 'claude-code': ['opus', 'sonnet'] },
  concurrency: 2,
  repairRounds: 5,
  researchBudget: 40,
  uiVerification: normalizeUIConfig(),
  security: normalizeSecurityConfig(),
  architecture: normalizeArchitectureConfig(),
  commands: { test: [{ command: 'npm', args: ['test'] }], build: [], deploy: [], smoke: [] },
  checks: ['check (ubuntu-latest, 24)', 'check (windows-latest, 24)'],
  delivery: { enabled: false, release: false, firstVersion: '0.2.0' },
};
export const FAST_CHECK_TIMEOUT_MS = 120000;
/**
 * The hard per-command timeout of the profile.
 * @param {{ fastChecks?: { timeoutMs?: number }, config?: any }} run
 * @param {number} defaultMs
 * @returns {number}
 */
export function fastCheckTimeout(run, defaultMs = FAST_CHECK_TIMEOUT_MS) {
  const settings = run.fastChecks === undefined ? run.config?.fastChecks : run.fastChecks;
  const invalid = () =>
    Object.assign(new Error('Некорректный fastChecks.timeoutMs: требуется целое число от 1 до 2147483647 мс'), {
      code: 'configuration',
    });
  if (settings === undefined) return defaultMs;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw invalid();
  if (Object.keys(settings).some(key => key !== 'timeoutMs')) throw invalid();
  const value = settings.timeoutMs;
  if (value === undefined) return defaultMs;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw invalid();
  return value;
}

export function validateCommandTimeouts(commands) {
  for (const kind of ['test', 'build', 'deploy', 'smoke'])
    for (const [index, command] of (commands[kind] || []).entries()) {
      const timeout = command.timeoutMs;
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 0 || timeout > 2147483647)) {
        throw Object.assign(
          new Error(`Некорректный commands.${kind}[${index}].timeoutMs: требуется целое число от 0 до 2147483647 мс`),
          { code: 'configuration' },
        );
      }
    }
}
/**
 * Optional limit from a native client start to its first event; absent means the 120000 ms default.
 * At most 600000 ms: strictly below the 1800000 ms session limit, so the startup limit can fire.
 */
export function validateStartupTimeout(value) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 10000 || value > 600000))
    throw Object.assign(new Error('Некорректный startupTimeoutMs: требуется целое число от 10000 до 600000 мс'), {
      code: 'configuration',
    });
}
export async function readConfig(project, overrides = {}) {
  let file = {};
  try {
    file = JSON.parse(await readFile(path.join(project, 'kodo.config.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return normalizeConfig(file, overrides);
}
/**
 * The validated configuration of a parsed `kodo.config.json` (`{}` when the file is absent),
 * exactly as `readConfig` returns it. Wave Runs use it for the file of a commit.
 * @param {any} file
 * @param {any} [overrides]
 */
export function normalizeConfig(file, overrides = {}) {
  const config = {
    ...defaults,
    ...file,
    ...overrides,
    models: { ...defaults.models, ...file.models },
    commands: { ...defaults.commands, ...file.commands },
    delivery: { ...defaults.delivery, ...file.delivery },
  };
  if (
    overrides.client &&
    overrides.client !== (file.client || defaults.client) &&
    !Object.hasOwn(overrides, 'primaryModel')
  )
    config.primaryModel = file.primaryModels?.[overrides.client] || null;
  fastCheckTimeout({ config });
  const rust = config.rust;
  if (
    rust !== undefined &&
    (!rust ||
      typeof rust !== 'object' ||
      Array.isArray(rust) ||
      Object.keys(rust).some(k => k !== 'sccache') ||
      ('sccache' in rust && ![true, false, 'auto'].includes(rust.sccache)))
  )
    throw Object.assign(
      new Error('Некорректная настройка rust: допустим только sccache со значением true, false или "auto"'),
      { code: 'configuration' },
    );
  normalizeConcurrency(config.concurrency);
  Object.defineProperty(config, configuredConcurrency, {
    value: Object.hasOwn(overrides, 'concurrency') || Object.hasOwn(file, 'concurrency') ? config.concurrency : null,
  });
  if (
    config.schemaVersion !== 1 ||
    !['codex', 'claude-code'].includes(config.client) ||
    !Number.isInteger(config.repairRounds) ||
    config.repairRounds < 1 ||
    config.repairRounds > 5 ||
    !Number.isInteger(config.researchBudget) ||
    config.researchBudget < 0 ||
    config.researchBudget > 40 ||
    !Array.isArray(config.checks)
  )
    throw new Error('Некорректная конфигурация Kodo');
  // Optional: absent means the full worker harness.
  const harness = /** @type {any} */ (config).harness;
  if (harness !== undefined && !harnessProfiles.includes(harness))
    throw new Error('Некорректная конфигурация Kodo: harness must be "full" or "minimal"');
  // Optional: absent means the legacy in-run dispatcher.
  const scheduler = /** @type {any} */ (config).scheduler;
  if (scheduler !== undefined && !['legacy', 'durable'].includes(scheduler))
    throw new Error('Некорректная конфигурация Kodo: scheduler must be "legacy" or "durable"');
  normalizeBudgets(/** @type {any} */ (config).budgets);
  // Validated only: defaults are applied where the block is read, so saved configs keep their shape.
  normalizeVerificationConfig(/** @type {any} */ (config).verification);
  normalizeWatchdogConfig(/** @type {any} */ (config).watchdog);
  normalizeMode(config.executionMode);
  if (
    config.maxTasks !== undefined &&
    (!Number.isSafeInteger(config.maxTasks) || config.maxTasks < 1 || config.maxTasks > 24)
  )
    throw new Error('Некорректный лимит maxTasks');
  config.uiVerification = normalizeUIConfig(config.uiVerification);
  config.security = normalizeSecurityConfig(config.security);
  config.architecture = normalizeArchitectureConfig(config.architecture);
  for (const kind of ['test', 'build', 'deploy', 'smoke'])
    if (
      !Array.isArray(config.commands[kind]) ||
      config.commands[kind].some(
        item =>
          typeof item.command !== 'string' ||
          !Array.isArray(item.args) ||
          item.args.some(arg => typeof arg !== 'string'),
      )
    )
      throw new Error(`Некорректные команды ${kind}`);
  validateCommandTimeouts(config.commands);
  validateStartupTimeout(/** @type {any} */ (config).startupTimeoutMs);
  return config;
}
export async function initConfig(project, overrides = {}) {
  const config = { ...defaults, ...overrides };
  await writeFile(path.join(project, 'kodo.config.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return config;
}
