import { collectGarbage } from './gc.mjs';
export async function gcCli(argv) {
  const seen = new Set();
  let project = process.cwd();
  let minAgeMinutes;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (
      !['--project', '--worktrees', '--branches', '--refs', '--apply', '--json', '--min-age-minutes'].includes(flag) ||
      seen.has(flag)
    )
      throw new Error('Invalid or duplicate gc option');
    seen.add(flag);
    if (flag === '--project') {
      project = argv[++i];
      if (!project || project.startsWith('-')) throw new Error('Missing --project path');
    }
    if (flag === '--min-age-minutes') {
      const raw = argv[++i];
      if (!raw || !/^(0|[1-9]\d*)$/.test(raw) || Number(raw) > 525600)
        throw new Error('Invalid --min-age-minutes value');
      minAgeMinutes = Number(raw);
    }
  }
  const defaults = !['--worktrees', '--branches', '--refs'].some(flag => seen.has(flag));
  const report = await collectGarbage({
    project,
    apply: seen.has('--apply'),
    worktrees: defaults || seen.has('--worktrees'),
    branches: defaults || seen.has('--branches'),
    refs: seen.has('--refs'),
    minAgeMinutes,
  });
  const failed = report.worktrees.failed.length + report.branches.failed.length;
  return {
    output: JSON.stringify(report, null, seen.has('--json') ? undefined : 2),
    exitCode: failed > 0 ? 1 : 0,
    report,
  };
}
