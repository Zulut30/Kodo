import { collectGarbage } from './gc.mjs';
export async function gcCli(argv) {
  const seen = new Set();
  let project = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--project', '--worktrees', '--branches', '--refs', '--apply', '--json'].includes(flag) || seen.has(flag))
      throw new Error('Invalid or duplicate gc option');
    seen.add(flag);
    if (flag === '--project') {
      project = argv[++i];
      if (!project || project.startsWith('-')) throw new Error('Missing --project path');
    }
  }
  const defaults = !['--worktrees', '--branches', '--refs'].some(flag => seen.has(flag));
  const report = await collectGarbage({
    project,
    apply: seen.has('--apply'),
    worktrees: defaults || seen.has('--worktrees'),
    branches: defaults || seen.has('--branches'),
    refs: seen.has('--refs'),
  });
  return JSON.stringify(report, null, seen.has('--json') ? undefined : 2);
}
