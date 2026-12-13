import { execFileSync } from 'node:child_process';
import net from 'node:net';

/**
 * Optional herdr integration. herdr owns the terminals; zrun only asks it to open a pane
 * or show a notification. Every call is best-effort and never throws: without herdr,
 * zrun falls back to plain terminal behaviour.
 * Method names come from herdr's published CLI and socket docs (pane split/run, notification.show).
 */
export function inHerdr(env = process.env): boolean {
  return env.HERDR_ENV === '1' && !!env.HERDR_PANE_ID;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Split the current pane to the right and run a command in the new pane. Returns true on success. */
export function openPane(command: string, env = process.env): boolean {
  if (!inHerdr(env)) return false;
  try {
    const out = execFileSync('herdr', ['pane', 'split', env.HERDR_PANE_ID!, '--direction', 'right'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const id = out.match(/w\d+:p\d+/)?.[0];
    if (!id) return false;
    execFileSync('herdr', ['pane', 'run', id, command], { timeout: 5000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Show a herdr notification via its socket. Resolves false if herdr is absent or rejects it. */
export function notify(message: string, env = process.env): Promise<boolean> {
  const sock = env.HERDR_SOCKET_PATH;
  if (!inHerdr(env) || !sock) return Promise.resolve(false);
  return new Promise((resolve) => {
    const c = net.connect(sock);
    const done = (ok: boolean) => (c.destroy(), resolve(ok));
    c.setTimeout(1500, () => done(false));
    c.on('error', () => done(false));
    c.on('connect', () => c.write(JSON.stringify({ id: 'zrun_offer', method: 'notification.show', params: { message } }) + '\n'));
    c.on('data', (d) => done(!/"error"/.test(String(d))));
  });
}

export { shellQuote };

// ---- zrun up: launch a herdr workspace laid out for coordinated agents ------

export const INSTALL_HINT = `herdr is not installed. Install it, then run "zrun up" again:
  brew install herdr
  curl -fsSL https://herdr.dev/install.sh | sh
zrun does not install it for you.`;

export function herdrInstalled(): boolean {
  try {
    execFileSync('herdr', ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

const PANE_ID = /w\d+:p\d+/;

function herdr(args: string[]): string {
  return execFileSync('herdr', args, { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
}

export interface UpPlan {
  cwd: string;
  label: string;
  agents: string[]; // e.g. ['claude', 'codex']
  zrun: string; // shell-quoted command prefix that invokes zrun
}

/**
 * Create a workspace, start one agent per pane, and a live status pane.
 * Returns the pane ids it started. Throws with a readable message when herdr output is not as expected.
 */
export function up(plan: UpPlan): string[] {
  const created = herdr(['workspace', 'create', '--cwd', plan.cwd, '--label', plan.label]);
  const first = created.match(PANE_ID)?.[0];
  if (!first) throw new Error(`could not read the new pane id from herdr output: ${created.trim().slice(0, 200)}`);

  const panes: string[] = [];
  let target = first;
  plan.agents.forEach((agent, i) => {
    if (i > 0) {
      const out = herdr(['pane', 'split', target, '--direction', 'right']);
      const id = out.match(PANE_ID)?.[0];
      if (!id) throw new Error(`could not read the new pane id from herdr output: ${out.trim().slice(0, 200)}`);
      target = id;
    }
    herdr(['pane', 'run', target, `${plan.zrun} run ${agent}`]);
    panes.push(target);
  });

  const out = herdr(['pane', 'split', target, '--direction', 'down']);
  const statusPane = out.match(PANE_ID)?.[0];
  if (statusPane) {
    herdr(['pane', 'run', statusPane, `${plan.zrun} status --watch`]);
    panes.push(statusPane);
  }
  return panes;
}
