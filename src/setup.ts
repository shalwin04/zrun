import readline from 'node:readline';
import { DEFAULT_CONFIG, hasGlobalConfig, setConfig } from './core/config.js';
import { spawnSync } from 'node:child_process';

interface Question {
  key: string;
  text: string;
  options: { value: string; label: string }[];
  def: string;
}

export const QUESTIONS: Question[] = [
  {
    key: 'review.mode',
    text: 'Code review by a second agent?',
    def: DEFAULT_CONFIG.review.mode,
    options: [
      { value: 'off', label: 'Off' },
      { value: 'manual', label: 'On request (zrun review)' },
      { value: 'turn', label: 'After each turn (runs in the background, uses your agent quota)' },
      { value: 'commit', label: 'Before git commit' },
    ],
  },
  {
    key: 'review.strictness',
    text: 'How strict should the reviewer be?',
    def: DEFAULT_CONFIG.review.strictness,
    options: [
      { value: 'blockers', label: 'Blockers only' },
      { value: 'warnings', label: 'Blockers and warnings' },
      { value: 'all', label: 'Everything, including nits' },
    ],
  },
  {
    key: 'tester.mode',
    text: 'Tester agent? (writes and runs new tests for each change before review)',
    def: DEFAULT_CONFIG.tester.mode,
    options: [
      { value: 'off', label: 'Off (only when you run "zrun test")' },
      { value: 'auto', label: 'Before every review (uses your agent quota)' },
    ],
  },
  {
    key: 'review.pane',
    text: 'Reviewer pane',
    def: DEFAULT_CONFIG.review.pane,
    options: [
      { value: 'on-demand', label: 'Open when needed, close after' },
      { value: 'keep', label: 'Keep one open' },
    ],
  },
];

export function installedAgents(): string[] {
  return ['claude', 'codex'].filter((a) => spawnSync('which', [a], { stdio: 'ignore' }).status === 0);
}

/** Apply defaults without asking (non-interactive, or --yes). */
export function applyDefaults(cwd: string): void {
  for (const q of QUESTIONS) setConfig(q.key, q.def, 'global', cwd);
  setConfig('review.reviewer', 'same', 'global', cwd);
}

export async function runSetup(cwd: string, opts: { yes?: boolean } = {}): Promise<void> {
  const interactive = !opts.yes && process.stdin.isTTY && process.stderr.isTTY;
  if (!interactive) {
    applyDefaults(cwd);
    process.stderr.write('zrun: saved default settings (review: on request). Change with "zrun config".\n');
    return;
  }
  const agents = installedAgents();
  process.stderr.write(`zrun setup (agents found: ${agents.length ? agents.join(', ') : 'none'})\n`);
  process.stderr.write('The reviewer is a fresh read-only session of the same agent; the tester is a session that can only write test files. Press Enter to accept the default.\n\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const ask = (p: string) => new Promise<string>((r) => rl.question(p, r));
  try {
    for (const q of QUESTIONS) {
      process.stderr.write(`${q.text}\n`);
      q.options.forEach((o, i) => process.stderr.write(`  [${i + 1}] ${o.label}${o.value === q.def ? ' (default)' : ''}\n`));
      let chosen = q.def;
      for (;;) {
        const a = (await ask('> ')).trim();
        if (!a) break;
        const n = Number(a);
        const byNum = Number.isInteger(n) ? q.options[n - 1] : undefined;
        const byName = q.options.find((o) => o.value === a);
        const hit = byNum ?? byName;
        if (hit) {
          chosen = hit.value;
          break;
        }
        process.stderr.write('  pick a number from the list, or press Enter\n');
      }
      setConfig(q.key, chosen, 'global', cwd);
      process.stderr.write('\n');
    }
    setConfig('review.reviewer', 'same', 'global', cwd);
  } finally {
    rl.close();
  }
  process.stderr.write('Saved. Change any time with "zrun config review <off|manual|turn|commit>", "zrun tester <off|auto>" or "zrun config set <key> <value>".\n');
}

/** Run the wizard once, the first time zrun is used, when a person is at the keyboard. */
export async function firstRunSetup(cwd: string): Promise<void> {
  if (hasGlobalConfig() || process.env.ZRUN_NO_SETUP) return;
  await runSetup(cwd);
}
