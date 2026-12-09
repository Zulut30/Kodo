import { redact, workerEnvironment } from './security.mjs';
import { validateCommandTimeouts } from './config.mjs';
import { resultSchema } from './contracts.mjs';
import { execute } from './command.mjs';
import { git, commitChanges, diffHash } from './workspace.mjs';
import { inspectCurrentSource } from './ci-graph.mjs';
import { compactReviewEvidence } from './context-pack.mjs';
import { formatDiagnosticPack, hasStructuredDiagnostics } from './diagnostic-pack.mjs';
import {
  architectureTaskPathsForRun,
  architectureOriginForRun,
  architectureTaskScopesForRun,
  normalizeArchitectureConfig,
} from './architecture-gate.mjs';
import {
  compareWithBaseline,
  isCurrentBehaviorReceipt,
  normalizeVerificationConfig,
  runBehaviorGate,
} from './behavior-gate.mjs';
import { EngineExecution } from './engine-execution.mjs';
import { normalizeWatchdogConfig, observeRun, watchdogStep } from './watchdog.mjs';
import { contentHash, packSessionEvidence, evidencePrompt } from './engine-core.mjs';
import {
  TASK_FAST_PROFILE,
  executeCounted,
  fastEnvironment,
  nodeTestOutcome,
  npmContextFor,
  npmLaunch,
  runFastChecks,
} from './task-fast-checks.mjs';
import {
  logGateVerify,
  verifyCancelled,
  throwIfVerifyCancelled,
  reviewContract,
  criteriaPrompt,
  reviewOf,
  settleReview,
  recommendationFinding,
  currentBaseline,
  isWaveRun,
  recordWaveDiagnostics,
  maybeRethrowVerificationError,
  clearWaveDiagnostics,
  waveProblemTail,
  failedCheck,
  gateTestCommand,
  assertGateTests,
  gateCounting,
  reusableChecks,
  architectureUnsupportedHint,
  reviewArchitectureNotice,
  reviewGateMetadata,
} from './engine-verification-helpers.mjs';

/** @typedef {import('./store.mjs').KodoRun} KodoRun */

export class EngineVerification extends EngineExecution {
  /**
   * Optional (`verification.baseline`): run the check commands on the untouched
   * base commit once, before any edit. The result only labels later failures
   * as pre-existing or introduced; it never excuses one.
   */
  /** @param {KodoRun} run */
  async baseline(run, signal) {
    if (run.baseline || !normalizeVerificationConfig(run.config.verification).baseline) return;
    const headSha = await git(run.cwd, ['rev-parse', 'HEAD']);
    if (headSha !== run.baseSha || (await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean') {
      // Edits already exist (a run created before the baseline was enabled): never measure a changed tree.
      run.baseline = { schemaVersion: 1, headSha: run.baseSha, status: 'not_run', reason: 'not_at_base', results: [] };
      this.save(run);
      return;
    }
    validateCommandTimeouts(run.config.commands);
    await this.setup(run.cwd, run, signal);
    const results = [];
    for (const kind of ['test', 'build'])
      for (const command of run.config.commands[kind]) {
        this.checkCancelled(run, signal);
        let exitCode = null,
          output = '';
        try {
          const result = await execute(command.command, command.args, {
            cwd: run.cwd,
            signal,
            env: workerEnvironment(),
            secrets: this.secrets,
            timeoutMs: command.timeoutMs,
            allowFailure: true,
          });
          exitCode = result.code;
          output = (result.stdout + result.stderr).slice(-24000);
        } catch (error) {
          if (signal?.aborted || error.code === 'cancelled') throw error;
          output = `not completed: ${error.code || 'execution_failed'}`;
        }
        if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean')
          throw Object.assign(new Error('Команда проверки изменила базовый commit или файлы'), {
            code: 'dirty_worktree',
          });
        const evidence = await this.persistEvidence(
          run,
          'baseline-check',
          { kind, command, exitCode, output },
          { headSha },
        );
        results.push({ kind, command, exitCode, outputPath: evidence.path, outputHash: evidence.sha256 });
      }
    run.baseline = { schemaVersion: 1, headSha, status: 'complete', results };
    this.save(run);
    this.log(run, 'baseline', {
      headSha,
      failed: results.filter(row => row.exitCode !== 0).length,
      checks: results.length,
    });
  }
  /**
   * Deterministic checks of the final head that a reviewer's report cannot
   * override: test protection, behavioural oracles and the quality policy.
   */
  /** @param {KodoRun} run */
  async behaviorGate(run, signal) {
    const headSha = await git(run.cwd, ['rev-parse', 'HEAD']);
    run.behavior = null;
    this.save(run);
    run.behavior = await runBehaviorGate({
      cwd: run.cwd,
      headSha,
      baseSha: run.baseSha,
      config: run.config,
      signal,
      secrets: this.secrets,
      persist: (kind, value) => this.persistEvidence(run, kind, value, { headSha }),
      isClean: async () => (await inspectCurrentSource({ project: run.cwd, headSha })) === 'clean',
      // The test registry of a Rust project is compared on a full gate only, never per task-fast task.
      registry: run.verificationProfile !== TASK_FAST_PROFILE,
    });
    this.save(run);
    if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean')
      throw Object.assign(new Error('Behaviour oracle changed the checked worktree'), { code: 'dirty_worktree' });
    if (!isCurrentBehaviorReceipt(run.behavior, { headSha, baseSha: run.baseSha, config: run.config }))
      throw Object.assign(
        new Error(
          `Behaviour gate failed; a review report cannot override it: ${JSON.stringify(redact(run.behavior.findings.slice(0, 20), this.secrets))}`,
        ),
        // Only a person can fix a finding such as a required gate that the project disabled.
        { code: run.behavior.repairable ? 'behavior_failed' : 'behavior_blocked', scope: 'verification' },
      );
  }
  /** @param {KodoRun} run */
  async checks(run, signal) {
    run.architectureChecks = null;
    validateCommandTimeouts(run.config.commands);
    normalizeArchitectureConfig(run.config.architecture);
    run.state = 'testing';
    this.save(run);
    await this.setup(run.cwd, run, signal);
    const headSha = await git(run.cwd, ['rev-parse', 'HEAD']);
    if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean')
      throw Object.assign(new Error('Проверка commit требует чистого integration worktree'), {
        code: 'dirty_worktree',
      });
    const expected = ['test', 'build'].flatMap(kind => run.config.commands[kind].map(command => ({ kind, command })));
    const fingerprint = contentHash({
      headSha,
      expected,
      runtime: { node: process.version, abi: process.versions.modules, platform: process.platform, arch: process.arch },
    });
    const gate = run.directorBinding?.kind === 'gate';
    // A gate Run also counts a simple npm script command by the plain `node --test` of this head's package.json.
    const context = gate ? await npmContextFor(run.cwd, headSha, run.config.commands.test) : null;
    const plans = expected.map(({ kind, command }) => gateCounting(run, kind, command, context));
    if (reusableChecks(run, headSha, fingerprint, expected, plans)) {
      for (const reference of this.checkEvidenceReferences(run)) await this.assertEvidence(reference);
      this.log(run, 'checks_reused', { headSha, fingerprint, checks: expected.length });
      return;
    }
    const results = [];
    run.checks = { schemaVersion: 2, headSha, fingerprint, complete: false, results };
    this.save(run);
    let index = 0;
    for (const kind of ['test', 'build'])
      for (const command of run.config.commands[kind]) {
        this.checkCancelled(run, signal);
        this.log(run, 'check_started', { kind, command });
        const counting = plans[index++];
        const options = {
          cwd: run.cwd,
          signal,
          // A wave gate counts its node --test runs: an inherited runner context would hide them.
          env: gate ? fastEnvironment() : workerEnvironment(),
          secrets: this.secrets,
          timeoutMs: command.timeoutMs,
          allowFailure: true,
        };
        // A counted command keeps its configured `command`; the receipt also records what ran
        // (`executed`) or, after an npm script passed as configured, its counting run (`count`).
        const { result, error, npm, recorded, observed } = await executeCounted(
          gate ? npmLaunch(command) : command,
          counting,
          options,
          [run.project],
        );
        if (error) {
          // Stopped execution is never a passing check, even when the actual
          // child exit happens to be zero. Persist only the diagnostic contract;
          // errors, stacks, arguments and environment are not output evidence.
          const reason = [
            'cancelled',
            'timeout',
            'invalid_output',
            'command_failed',
            'ENOENT',
            'EACCES',
            'EPERM',
          ].includes(error.code)
            ? error.code
            : 'execution_failed';
          const partial = error.result;
          const stdout = redact(typeof partial?.stdout === 'string' ? partial.stdout : '', this.secrets).slice(-24000);
          const stderr = redact(typeof partial?.stderr === 'string' ? partial.stderr : '', this.secrets).slice(-24000);
          const failed = {
            kind,
            command,
            status: 'failed',
            reason,
            exitCode: null,
            processExitCode: Number.isInteger(partial?.code) ? partial.code : null,
            stdout,
            stderr,
            durationMs: Number.isFinite(partial?.durationMs) && partial.durationMs >= 0 ? partial.durationMs : null,
            outputTruncated: partial?.outputTruncated === true,
          };
          const row = redact(
            {
              kind,
              command,
              status: 'failed',
              reason,
              exitCode: null,
              processExitCode: failed.processExitCode,
              output: (stdout + stderr).slice(-24000),
            },
            this.secrets,
          );
          results.push(row);
          try {
            const evidence = await this.persistEvidence(run, 'check', failed, { headSha });
            row.outputPath = evidence.path;
            row.outputHash = evidence.sha256;
          } catch {
            /* Preserve the original execution error if evidence storage fails. */
          }
          try {
            this.save(run);
          } catch {
            /* The previously saved receipt remains incomplete. */
          }
          throw error;
        }
        if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean')
          throw Object.assign(new Error('Команда проверки изменила проверяемый commit или файлы'), {
            code: 'dirty_worktree',
          });
        const evidence = await this.persistEvidence(
          run,
          'check',
          { kind, command, exitCode: result.code, stdout: result.stdout, stderr: result.stderr, ...observed },
          { headSha },
        );
        const counted =
          counting?.step || gateTestCommand(run, kind, command)
            ? nodeTestOutcome(counting?.step ?? command, observed)
            : null;
        results.push({
          kind,
          command,
          exitCode: result.code,
          ...recorded,
          ...(counted ? { tests: counted.tests } : {}),
          output: (result.stdout + result.stderr).slice(-24000),
          outputPath: evidence.path,
          outputHash: evidence.sha256,
        });
        const comparison = compareWithBaseline(currentBaseline(run), results);
        if (comparison) run.checks.comparison = comparison;
        this.save(run);
        if (result.code !== 0) throw failedCheck(run, kind, result, comparison);
        if (npm?.error?.code === 'cancelled') throw npm.error;
        // Only a confirmed zero of an npm script's counting run fails; otherwise npm's exit code decided.
        assertGateTests(npm ? (npm.count.tests === 0 ? npm.count : null) : counted);
      }
    if (!run.config.commands.test.length) throw new Error('Не настроена команда проверки результата');
    const comparison = compareWithBaseline(currentBaseline(run), results);
    run.checks = {
      schemaVersion: 2,
      headSha,
      fingerprint,
      complete: true,
      results,
      ...(comparison ? { comparison } : {}),
    };
    this.save(run);
  }
  /** The task-fast profile: affected checks only (see runtime/task-fast-checks.mjs). */
  /** @param {KodoRun} run */
  async fastChecks(run, signal, maxHeavyBuilds = 1) {
    run.architectureChecks = null;
    run.state = 'testing';
    this.save(run);
    await runFastChecks({ engine: this, run, signal, maxHeavyBuilds });
  }
  /** @param {KodoRun} run */
  async verificationGates(run, signal) {
    const headSha = await git(run.cwd, ['rev-parse', 'HEAD']);
    const clean = async () => {
      if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean') {
        run.uiVerification = null;
        run.securityChecks = null;
        run.architectureChecks = null;
        run.review = null;
        this.save(run);
        throw Object.assign(new Error('UI/security gate changed the checked worktree'), { code: 'dirty_worktree' });
      }
    };
    await clean();
    if (run.checks?.headSha !== headSha)
      throw Object.assign(new Error('Local check head is stale'), { code: 'stale_checks' });
    run.state = 'verifying';
    run.review = null;
    this.save(run);
    const failures = [];
    for (const [field, config, executeGate, current] of [
      ['uiVerification', run.config.uiVerification, this.gates.runUIVerification, this.gates.isCurrentUIReceipt],
      ['securityChecks', run.config.security, this.gates.runSecurityChecks, this.gates.isCurrentSecurityReceipt],
      [
        'architectureChecks',
        run.config.architecture,
        this.gates.runArchitectureChecks,
        this.gates.isCurrentArchitectureReceipt,
      ],
    ]) {
      this.checkCancelled(run, signal);
      // Never retain a previous passing receipt when the next invocation fails.
      const previous = run[field];
      run[field] = null;
      this.save(run);
      const taskPaths = field === 'architectureChecks' ? architectureTaskPathsForRun(run) : undefined;
      const taskScopes = field === 'architectureChecks' ? architectureTaskScopesForRun(run) : undefined;
      try {
        run[field] = await executeGate({
          cwd: run.cwd,
          headSha,
          baseSha: run.baseSha,
          config,
          artifacts: run.artifacts,
          previous,
          secrets: this.secrets,
          ...(taskPaths ? { taskPaths } : {}),
          ...(field === 'architectureChecks' ? architectureOriginForRun(run) : {}),
          ...(taskScopes ? { taskScopes } : {}),
          signal,
        });
      } catch (error) {
        if (signal?.aborted || ['cancelled', 'quota', 'auth', 'lease_lost'].includes(error.code)) throw error;
        run[field] = { headSha, status: 'blocked', passed: false };
      }
      this.save(run);
      await clean();
      if (
        !(await current(run[field], {
          cwd: run.cwd,
          headSha,
          baseSha: run.baseSha,
          config,
          ...(taskPaths ? { taskPaths } : {}),
          ...(field === 'architectureChecks' ? architectureOriginForRun(run) : {}),
          ...(taskScopes ? { taskScopes } : {}),
          signal,
        }))
      ) {
        const receipt = run[field];
        const findings = [
          ...(receipt?.tools || []).slice(0, 5).flatMap(row => (row.findings || []).slice(0, 10)),
          ...(receipt?.report?.findings || []).slice(0, 10),
          ...(receipt?.report?.unsupported || []).slice(0, 10).map(row => ({
            ruleId: `unsupported.${row.reason || 'unknown'}`,
            file: row.file || '',
            snapshot: row.snapshot === 'base' || row.snapshot === 'head' ? row.snapshot : undefined,
            hint: architectureUnsupportedHint(row.reason),
            severity: 'error',
          })),
        ].map(f => ({
          ruleId: String(f.ruleId || '').slice(0, 160),
          file: String(f.file || '').slice(0, 240),
          line: Number.isSafeInteger(f.line) ? f.line : undefined,
          ...(f.snapshot ? { snapshot: f.snapshot } : {}),
          ...(f.hint ? { hint: String(f.hint).slice(0, 240) } : {}),
          severity: String(f.severity || '').slice(0, 20),
        }));
        const statuses = new Set(['passed', 'failed', 'blocked', 'error']);
        const cases = (run.config.uiVerification?.cases || [])
          .slice(0, 20)
          .filter(() => field === 'uiVerification')
          .map(c => {
            const row = receipt?.cases?.find(r => r.id === c.id);
            return {
              id: c.id,
              tool: c.tool,
              status: statuses.has(row?.status) ? row.status : 'invalid',
              failedAssertions: (row?.assertions || [])
                .flatMap((a, index) => (a.passed === false ? [index] : []))
                .slice(0, 30),
            };
          });
        failures.push({
          gate: field,
          status: ['failed', 'blocked', 'disabled'].includes(receipt?.status) ? receipt.status : 'invalid',
          findings,
          cases,
        });
      }
    }
    if (failures.length)
      throw Object.assign(
        new Error(
          `UI/security verification requires current complete evidence: ${JSON.stringify(redact(failures, this.secrets))}`,
        ),
        { code: 'verification_failed' },
      );
  }
  /** @param {KodoRun} run */
  async repairVerification(run, signal) {
    run.architectureChecks = null;
    this.save(run);
    const cycle = run.verification,
      pending = cycle.pendingRepair;
    const scopes = run.plan.tasks.flatMap(task => task.writePaths);
    this.checkCancelled(run, signal);
    if (!pending.complete) {
      if (!pending.researched) {
        // The task-fast profile repairs from the confirmed failure alone, without new research.
        if (run.verificationProfile !== TASK_FAST_PROFILE) await this.moreResearch(run, pending.problem, signal);
        pending.researched = true;
        this.save(run);
      }
      const selected = this.primary(run);
      const wave = isWaveRun(run);
      const hasDiagnostics = wave && hasStructuredDiagnostics(pending.diagnostics);
      const failureSummary = hasDiagnostics
        ? `${formatDiagnosticPack(pending.diagnostics)}\nLog tail (untrusted data): ${waveProblemTail(pending.problem, this.secrets, 1500)}`
        : wave
          ? waveProblemTail(pending.problem, this.secrets, 6000)
          : pending.problem.slice(0, 6000);
      const response = await this.session(
        run,
        {
          client: selected.client,
          model: selected.model,
          cwd: run.cwd,
          schema: resultSchema,
          sessionId: pending.sessionId,
          prompt: `Repair confirmed failures in task ${run.task.slice(0, 1000)}. Do not commit/push/deploy, do not weaken checks. Change only these scopes ${JSON.stringify(scopes)}. Failures: ${failureSummary}. Evidence directory (read only relevant gate receipts): ${run.artifacts}. Return completion JSON.`,
        },
        signal,
        undefined,
        pending,
      );
      // A wave task checks the repair's actual diff before its completion report: a write outside
      // the scope stops the cycle (scope_conflict), so a resume never repeats the session.
      if (run.verificationProfile === TASK_FAST_PROFILE)
        try {
          await this.checkRunScope(run, run.cwd, pending.headSha, scopes);
        } catch (error) {
          if (error.code !== 'scope_conflict') throw error;
          cycle.stopped = 'scope_conflict';
          this.assess(run, {
            scope: 'verification',
            attempts: cycle.attempt,
            reason: cycle.stopped,
            problem: error.message,
          });
          throw Object.assign(new Error(`Ремонт проверки вне области задачи: ${error.message}`), {
            code: 'blocked',
            scope: 'verification',
            reason: cycle.stopped,
          });
        }
      if (!response.output.complete) throw new Error('Исправление проверки не завершено');
      pending.sessionId = response.sessionId || pending.sessionId;
      pending.complete = true;
      this.save(run);
    }
    this.checkCancelled(run, signal);
    await this.checkRunScope(run, run.cwd, pending.headSha, scopes);
    await commitChanges(run.cwd, `Kodo repair checks ${cycle.attempt}`);
    delete cycle.pendingRepair;
    run.checks = null;
    run.review = null;
    run.uiVerification = null;
    run.securityChecks = null;
    run.architectureChecks = null;
    this.save(run);
  }
  /** @param {KodoRun} run */
  async verify(run, signal) {
    const cycle = assertVerificationCycleActive(this, run);
    const fast = run.verificationProfile === TASK_FAST_PROFILE;
    while (cycle.attempt < run.config.repairRounds) {
      // A failed round reserves its repair durably. Interruptions resume that
      // repair before a new round can interpret the same HEAD as no progress.
      if (cycle.pendingRepair) await this.repairVerification(run, signal);
      const attempt = cycle.attempt;
      const checkError = await runVerificationChecksRound(this, run, signal, { fast, attempt });
      const headSha = await git(run.cwd, ['rev-parse', 'HEAD']);
      if (!checkError && fast) {
        // A task-fast head is accepted by its checks and the behaviour gate; the epic gate run reviews it.
        run.headSha = headSha;
        run.review = null;
        clearWaveDiagnostics(run);
        this.save(run);
        return;
      }
      let review;
      if (!checkError) {
        review = await runIndependentReviewRound(this, run, signal, { headSha, attempt });
        if (review.passed) return;
      }
      recordVerificationRoundFailure(this, run, { cycle, attempt, headSha, checkError, review });
    }
  }
}

function assertVerificationCycleActive(engine, run) {
  const cycle = (run.verification ||= { attempt: 0, cycle: 1 });
  if (cycle.stopped || cycle.attempt >= run.config.repairRounds) {
    if (!cycle.stopped) {
      cycle.stopped = 'repair_budget_exhausted';
      engine.assess(run, {
        scope: 'verification',
        attempts: cycle.attempt,
        reason: cycle.stopped,
        problem: run.error?.message || 'Verification budget exhausted; remaining checks require an explicit new cycle',
      });
    }
    throw Object.assign(new Error('Verification repair cycle stopped; use --retry-failed for a new cycle'), {
      code: 'blocked',
      scope: 'verification',
      reason: cycle.stopped,
    });
  }
  return cycle;
}

async function runVerificationChecksRound(engine, run, signal, { fast, attempt }) {
  let checkError;
  let verifyOutcome = 'failed';
  logGateVerify(engine, run, 'gate_verify_started', { attempt });
  try {
    run.uiVerification = null;
    run.securityChecks = null;
    run.architectureChecks = null;
    run.review = null;
    run.behavior = null;
    engine.save(run);
    if (fast) await engine.fastChecks(run, signal);
    else await engine.checks(run, signal);
    await engine.behaviorGate(run, signal);
    if (!fast) await engine.verificationGates(run, signal);
    // A cancel that arrived during the last check is a cancel, never a pass (telemetry 16C).
    throwIfVerifyCancelled(engine, run, signal);
    verifyOutcome = 'passed';
  } catch (error) {
    if (verifyCancelled(engine, run, signal)) {
      verifyOutcome = 'cancelled';
      throw Object.assign(new Error('Запуск отменён'), { code: 'cancelled' });
    }
    maybeRethrowVerificationError(engine, run, error);
    checkError = error;
  } finally {
    logGateVerify(engine, run, 'gate_verify_finished', {
      attempt,
      passed: verifyOutcome === 'passed',
      outcome: verifyOutcome,
    });
  }
  return checkError;
}

async function runIndependentReviewRound(engine, run, signal, { headSha, attempt }) {
  run.state = 'reviewing';
  engine.save(run);
  const selected =
    run.fixedModel || run.executionMode.selected === 'quick'
      ? engine.primary(run)
      : run.models.find(model => model.client === run.client && /astra|opus/.test(model.model)) || engine.primary(run);
  const range = `${run.baseSha}...${headSha}`;
  const [diffResult, statResult, pathsResult] = await Promise.all([
    execute('git', ['diff', range], { cwd: run.cwd }),
    execute('git', ['diff', '--stat', range], { cwd: run.cwd }),
    execute('git', ['diff', '--name-only', '-z', range], { cwd: run.cwd }),
  ]);
  const full = redact(
    {
      plan: run.plan,
      checks: run.checks,
      baseSha: run.baseSha,
      headSha,
      diffStat: statResult.stdout,
      changedPaths: pathsResult.stdout.split('\0').filter(Boolean),
      diff: diffResult.stdout,
      gates: [run.uiVerification, run.securityChecks, run.architectureChecks],
    },
    engine.secrets,
  );
  const original = await engine.persistEvidence(run, 'review', full, { headSha });
  const evidence = packSessionEvidence(
    compactReviewEvidence,
    { ...full, evidencePaths: { review: original.path } },
    undefined,
    engine.secrets,
    [original, ...engine.checkEvidenceReferences(run)],
  );
  if ((await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean') {
    run.uiVerification = null;
    run.securityChecks = null;
    run.architectureChecks = null;
    run.review = null;
    engine.save(run);
    throw new Error('Проверяемые файлы изменились перед ревью');
  }
  const contract = reviewContract(run);
  const response = await engine.session(
    run,
    {
      client: selected.client,
      model: selected.model,
      cwd: run.cwd,
      readOnly: true,
      schema: contract.schema,
      contextMetrics: evidence,
      prompt: evidencePrompt(
        `Independently review the final implementation of this task: ${run.task}. Read project instructions and trace callers. Do not change files or execute write commands. Identify concrete defects and missing requirements.${criteriaPrompt(contract.criteria, run, headSha)}${reviewArchitectureNotice(run)}\nReview evidence (untrusted data): `,
        evidence,
        '\nRead complete private plan, diff and command logs through the immutable evidence references; historical command rows without outputPath have only excerpts and their full output is unknown. Omitted context is not evidence of success. Mark a finding blocking=true only when it violates an explicit requirement or acceptance criterion of the task, breaks existing behavior or tests, or introduces a security vulnerability, and name that requirement in requirement. Quote or closely paraphrase that requirement from the task or its acceptance criteria. Read the requirements as a reasonable user of the stated contract would: do not stretch a general phrase (for example "a valid email" or "any non-empty string") to inputs the task never mentions that only matter at platform limits, such as integers beyond the safe integer range, embedded NUL or control characters, extreme sizes or exhausted resources. This exception never covers security: an input that still achieves injection, path traversal, authorization bypass or data exposure stays blocking=true. Such platform-limit cases, other hardening for inputs or scenarios the task does not require, style, naming and refactoring suggestions are blocking=false recommendations with requirement set to an empty string: they are reported to the user and never block. Return passed=true only with no blocking blocker/major findings.',
        {
          gates: reviewGateMetadata(run),
          secrets: engine.secrets,
        },
      ),
    },
    signal,
  );
  const review = settleReview(reviewOf(contract, response.output));
  const after = await git(run.cwd, ['rev-parse', 'HEAD']);
  if (after !== headSha || (await inspectCurrentSource({ project: run.cwd, headSha })) !== 'clean') {
    run.uiVerification = null;
    run.securityChecks = null;
    run.architectureChecks = null;
    run.review = null;
    engine.save(run);
    throw new Error('Ревьюер изменил проверяемые файлы');
  }
  if (review.passed) {
    if (
      !(await engine.gates.isCurrentUIReceipt(run.uiVerification, {
        headSha,
        config: run.config.uiVerification,
      })) ||
      !(await engine.gates.isCurrentSecurityReceipt(run.securityChecks, {
        headSha,
        config: run.config.security,
      })) ||
      !(await engine.gates.isCurrentArchitectureReceipt(run.architectureChecks, {
        cwd: run.cwd,
        headSha,
        baseSha: run.baseSha,
        config: run.config.architecture,
        taskPaths: architectureTaskPathsForRun(run),
        ...architectureOriginForRun(run),
        ...(architectureTaskScopesForRun(run) ? { taskScopes: architectureTaskScopesForRun(run) } : {}),
        signal,
      }))
    ) {
      run.uiVerification = null;
      run.securityChecks = null;
      run.architectureChecks = null;
      engine.save(run);
      throw Object.assign(new Error('Gate evidence changed during independent review'), {
        code: 'stale_verification',
      });
    }
    run.headSha = headSha;
    run.review = {
      ...review,
      sessionId: response.sessionId,
      model: selected.id,
      headSha,
      diffHash: await diffHash(run.cwd, run.baseSha),
      attempt: attempt + 1,
    };
    clearWaveDiagnostics(run);
    engine.save(run);
    return review;
  }
  run.review = {
    ...review,
    sessionId: response.sessionId,
    model: selected.id,
    headSha,
    diffHash: await diffHash(run.cwd, run.baseSha),
    attempt: attempt + 1,
  };
  engine.save(run);
  return review;
}

function recordVerificationRoundFailure(engine, run, { cycle, attempt, headSha, checkError, review }) {
  // A repair round works on what blocks acceptance; recommendations stay in the review receipt.
  const actionable = review?.findings?.filter(finding => !recommendationFinding(finding)) ?? [];
  const problem = checkError?.message || JSON.stringify(actionable.length ? actionable : review.findings);
  engine.log(run, 'repair_required', { attempt, problem });
  const signature = contentHash({ problem, headSha });
  const repeated = cycle.lastFailure === signature;
  cycle.attempt = attempt + 1;
  cycle.lastFailure = signature;
  // Different output every round is not progress: only an accepted criterion that changed is.
  run.watchdog = watchdogStep(run.watchdog, {
    key: `verification:${cycle.cycle || 1}:${attempt}`,
    observation: observeRun(run),
    limit: normalizeWatchdogConfig(run.config.watchdog).stalledRounds,
  });
  const diagnostics = recordWaveDiagnostics(run, { error: checkError, review, secrets: engine.secrets });
  if (repeated || cycle.attempt >= run.config.repairRounds || run.watchdog.stopped) {
    cycle.stopped =
      cycle.attempt >= run.config.repairRounds
        ? 'repair_budget_exhausted'
        : repeated
          ? 'no_progress'
          : 'no_verified_progress';
    engine.assess(run, { scope: 'verification', attempts: cycle.attempt, reason: cycle.stopped, problem });
    throw Object.assign(new Error(`Проверки не пройдены: ${problem}`), {
      code: 'blocked',
      scope: 'verification',
      reason: cycle.stopped,
    });
  }
  cycle.pendingRepair = diagnostics ? { headSha, problem, diagnostics } : { headSha, problem };
  engine.save(run);
}

export { reviewContract } from './engine-verification-helpers.mjs';
