// Worker harness profiles (ADR 0018). `full` keeps the established guidance: the default skill
// policy, the tool catalogue and the coordinator contract. `minimal` gives executor sessions a
// short brief and, for Claude Code, only Bash and Read (Read stays for images). Planner and
// reviewer sessions and every coordinator gate keep the full harness in both profiles.
import { harnessOf } from './config.mjs';
import { redact } from './security.mjs';

/** The coordinator contract every worker receives, in both profiles. */
export const coordinatorContract =
  'Coordinator contract: your completion report concerns the assigned scoped deliverable. Run targeted requirement and regression checks for that deliverable. Do not run repository-wide test/build/pack/release suites in a worker sandbox: the coordinator runs those gates after all changes and current main are integrated, in its own execution environment. Record targeted results and independently confirmed unrelated/environment failures separately; never change or skip unrelated tests. Do not mark the overall pipeline published or deployed.\n';

/**
 * The harness of one native session: `minimal` only for an executor (a write-capable session
 * outside planning) of a run saved with `harness: "minimal"`.
 * @param {any} run
 * @param {string} stage
 * @param {{ readOnly?: boolean }} request
 * @returns {'full' | 'minimal'}
 */
export function sessionHarness(run, stage, request) {
  return harnessOf(run.config) === 'minimal' && !request.readOnly && stage !== 'plan' ? 'minimal' : 'full';
}

const command = item =>
  [item.command, ...item.args].map(part => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ');
const commands = list => (list?.length ? list.map(command).join('; ') : 'none configured');

/**
 * The short executor brief of the minimal harness. The node contract with the task, acceptance
 * criteria and write scope follows it in the session prompt.
 * @param {any} run
 * @param {string} cwd
 */
export function minimalGuidance(run, cwd) {
  return [
    'Kodo worker (minimal harness). Implement the assigned deliverable described below in this isolated git worktree.',
    `Working directory: ${cwd}`,
    'You have a shell. rg, the project linters and its test commands are on PATH. Batch related commands into one shell call, and change several files with one script when that is simpler.',
    `Project test commands: ${commands(run.config.commands?.test)}. Build: ${commands(run.config.commands?.build)}.`,
    'The task, its acceptance criteria and your write scope are in the node contract below; edit only inside that scope.',
    coordinatorContract,
  ].join('\n');
}

/** The provider request field of a harness: only `minimal` is sent, so full requests are unchanged. */
export const harnessRequest = harness => (harness === 'minimal' ? { harness } : {});

/**
 * The guidance that opens a native session prompt. The skill decisions are recorded for audit in
 * both profiles (`engine.policy`); the minimal profile omits their text and the tool catalogue.
 * @param {any} engine
 * @param {any} run
 * @param {string} stage
 * @param {{ readOnly?: boolean, cwd: string }} request
 * @param {any[]} tools
 */
export async function workerGuidance(engine, run, stage, request, tools) {
  const harness = sessionHarness(run, stage, request);
  const skills = await engine.policy(run, stage);
  const text =
    harness === 'minimal'
      ? minimalGuidance(run, request.cwd)
      : `${skills}\n${await engine.toolContext(run, stage, tools)}\n${coordinatorContract}`;
  return { harness, guidance: redact(text, engine.secrets) };
}
