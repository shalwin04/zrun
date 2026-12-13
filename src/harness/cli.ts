import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../core/paths.js';
import { applyRewind, listCheckpoints, planRewind } from './checkpoint.js';
import { renderFailures, runChecks } from './checks.js';
import { loadHarness, policyPath, sanitizeTask, taskPath, type CheckSpec } from './policy.js';

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

/** Checks worth proposing, read from the project's own scripts. */
export function detectChecks(root: string): CheckSpec[] {
  const out: CheckSpec[] = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const scripts = pkg.scripts ?? {};
    const pm = fs.existsSync(path.join(root, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(root, 'yarn.lock')) ? 'yarn' : 'npm run';
    const run = (n: string) => (pm === 'npm run' ? `npm run ${n}` : `${pm} ${n}`);
    if (scripts.typecheck) out.push({ name: 'typecheck', run: run('typecheck'), on: 'turn' });
    else if (scripts.lint && /tsc/.test(String(scripts.lint))) out.push({ name: 'typecheck', run: run('lint'), on: 'turn' });
    if (scripts.lint && !/tsc/.test(String(scripts.lint))) out.push({ name: 'lint', run: run('lint'), on: 'turn' });
    if (scripts.test) out.push({ name: 'test', run: pm === 'npm run' ? 'npm test' : `${pm} test`, on: 'both', timeoutSec: 300 });
  } catch {
    /* not a node project */
  }
  if (!out.length && fs.existsSync(path.join(root, 'pyproject.toml'))) out.push({ name: 'test', run: 'pytest -q', on: 'both', timeoutSec: 300 });
  if (!out.length && fs.existsSync(path.join(root, 'Cargo.toml'))) out.push({ name: 'test', run: 'cargo test', on: 'both', timeoutSec: 600 });
  if (!out.length && fs.existsSync(path.join(root, 'go.mod'))) out.push({ name: 'test', run: 'go test ./...', on: 'both', timeoutSec: 300 });
  return out;
}

function flagValues(args: string[], flag: string): string[] {
  const v: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) v.push(args[++i]!);
  return v;
}

export async function runHarnessCommand(cmd: string, rest: string[], cwd: string): Promise<number> {
  const root = projectRoot(cwd);
  if (cmd === 'harness') {
    const sub = rest[0] ?? 'show';
    if (sub === 'init') {
      const file = policyPath(root);
      if (fs.existsSync(file)) {
        console.log(`${path.relative(cwd, file)} already exists; edit it directly.`);
        return 0;
      }
      const checks = detectChecks(root);
      const policy = { checks, gateRetries: 2, protectedPaths: ['.env*', '.zrun/harness.json'], guardDestructive: true };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(policy, null, 2) + '\n');
      console.log(`wrote ${path.relative(cwd, file)} with ${checks.length} check(s)${checks.length ? ': ' + checks.map((c) => c.name).join(', ') : ''}.\nCommit it so every agent and teammate runs under the same rules.`);
      return 0;
    }
    if (sub === 'check') {
      const h = loadHarness(root);
      if (!h.checks.length) {
        console.log('no checks configured. Run "zrun harness init".');
        return 0;
      }
      const results = runChecks(h.checks, root);
      for (const r of results) console.log(`${r.ok ? 'pass' : 'FAIL'}  ${r.name}  (${(r.ms / 1000).toFixed(1)}s)`);
      if (results.some((r) => !r.ok)) {
        console.log('\n' + renderFailures(results, 1, 0, 'commit'));
        return 1;
      }
      return 0;
    }
    if (sub === 'show') {
      const h = loadHarness(root);
      console.log(JSON.stringify(h, null, 2));
      return 0;
    }
    process.stderr.write('usage: zrun harness [show|init|check]\n');
    return 1;
  }

  if (cmd === 'task') {
    if (rest[0] === 'clear') {
      fs.rmSync(taskPath(root), { force: true });
      console.log('task contract cleared');
      return 0;
    }
    const goal = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1]!.startsWith('--') && rest[i - 1] !== '--')).join(' ').trim();
    if (!goal) {
      const h = loadHarness(root);
      console.log(h.task ? JSON.stringify(h.task, null, 2) : 'no task contract. Set one: zrun task "goal" --allow "src/**" --done "tests pass" --max-turns 8');
      return 0;
    }
    const num = (f: string) => {
      const v = flagValues(rest, f)[0];
      return v ? Number(v) : undefined;
    };
    const task = sanitizeTask({ goal, allowedPaths: flagValues(rest, '--allow'), done: flagValues(rest, '--done'), maxTurns: num('--max-turns'), maxMinutes: num('--max-minutes') });
    if (!task) {
      process.stderr.write('zrun: a task needs a goal\n');
      return 1;
    }
    fs.mkdirSync(path.dirname(taskPath(root)), { recursive: true });
    fs.writeFileSync(taskPath(root), JSON.stringify(task, null, 2) + '\n');
    console.log(`task set: ${task.goal}${task.allowedPaths?.length ? `\n  edit only: ${task.allowedPaths.join(', ')}` : ''}${task.maxTurns ? `\n  budget: ${task.maxTurns} turns` : ''}\nAgents see this on their next prompt and edits outside it are refused.`);
    return 0;
  }

  if (cmd === 'checkpoints') {
    const list = listCheckpoints(root, 20);
    if (!list.length) {
      console.log('no checkpoints yet. One is taken at the start of every agent turn in a git project.');
      return 0;
    }
    for (const c of list) console.log(`${c.id}  ${ago(c.at).padEnd(8)} ${c.label.padEnd(18)} ${c.note.slice(0, 70)}`);
    console.log('\nzrun rewind <id>          show what would change\nzrun rewind <id> --apply  restore those files');
    return 0;
  }

  if (cmd === 'rewind') {
    const id = rest.find((a) => !a.startsWith('--'));
    if (!id) {
      process.stderr.write('usage: zrun rewind <checkpoint id> [--apply]   (see "zrun checkpoints")\n');
      return 1;
    }
    const plan = planRewind(root, id);
    if ('error' in plan) {
      process.stderr.write(`zrun: ${plan.error}\n`);
      return 1;
    }
    const total = plan.restore.length + plan.remove.length;
    console.log(`rewinding to ${plan.checkpoint.id} (${ago(plan.checkpoint.at)}, ${plan.checkpoint.label}: ${plan.checkpoint.note.slice(0, 60)})`);
    for (const f of plan.restore) console.log(`  restore  ${f}`);
    for (const f of plan.remove) console.log(`  delete   ${f}  (did not exist then)`);
    if (!total) {
      console.log('nothing differs; the working tree already matches that checkpoint.');
      return 0;
    }
    if (!rest.includes('--apply')) {
      console.log('\nThis also reverts your own edits to those files since then. Re-run with --apply to do it.');
      return 0;
    }
    const { safety } = applyRewind(root, plan);
    console.log(`\nrestored ${total} file(s).${safety ? ` To undo this rewind: zrun rewind ${safety.id} --apply` : ''}`);
    return 0;
  }
  return 1;
}
