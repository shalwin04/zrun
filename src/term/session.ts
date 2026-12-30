import path from 'node:path';
import { loadConfig } from '../core/config.js';
import { hasCommits, listWorkspaces } from '../workspace/workspace.js';
import { selfCommand, projectIdFor, projectRoot, tmuxSocket } from '../core/paths.js';
import { ensureDaemon } from '../daemon/client.js';
import type { PaneEngine } from './pane.js';
import { TMUX_INSTALL_HINT, TmuxEngine } from './tmux.js';
import { openInNewTerminal } from './window.js';

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function termSessionName(cwd: string): string {
  const root = projectRoot(cwd);
  return `zrun-${path.basename(root).replace(/[^\w-]/g, '_')}-${projectIdFor(root).slice(0, 6)}`;
}

export function agentCommand(agent: string, extra = ''): string {
  return `${selfCommand(q)} ${extra}${agent}`.trim();
}

/** Single-quote a word for the shell (the pane command runs through one). */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The pane command that starts zrun code: `zrun run [--workspace=name] code <args>`, every argument quoted. */
export function codeCommand(workspace: string | undefined, args: string[]): string {
  return `${agentCommand('code', workspace ? `run --workspace=${workspace} ` : 'run ')} ${args.map(shellQuote).join(' ')}`.trim();
}

export function boardCommand(): string {
  return `${selfCommand(q)} board`;
}

export function defaultEngine(): TmuxEngine {
  return new TmuxEngine(tmuxSocket());
}

/** Open (or reattach to) the project's tmux session with one pane per agent. Returns the exit code. */
export async function startTerm(
  cwd: string,
  agents: string[],
  engine: PaneEngine = defaultEngine(),
  opts: { here?: boolean; open?: (cmd: string) => boolean; workspaces?: boolean } = {},
): Promise<number> {
  const avail = engine.available();
  if (!avail.ok) {
    process.stderr.write(`zrun: ${avail.reason}\n${TMUX_INSTALL_HINT}\n`);
    return 1;
  }
  await ensureDaemon();
  const session = termSessionName(cwd);
  if (!engine.hasSession(session)) {
    // window "board": the control surface. window "agents": the agents side by side. Reviewers split from their builder.
    engine.spawn({ session, cwd, newWindow: 'board', command: boardCommand() });
    let first: string | undefined;
    // workspaces: each builder gets its own git worktree (named after its agent), so they cannot touch each other's files
    const mode = loadConfig(cwd).workspace.mode;
    let useWs = opts.workspaces ?? (mode === 'always' || (mode === 'auto' && agents.length > 1));
    if (useWs && !hasCommits(projectRoot(cwd))) {
      process.stderr.write('zrun: workspaces need at least one commit to branch from, and this repository has none yet, so the agents share one tree for now.\n  Run: git add -A && git commit -m init   (then restart with zrun term stop, zrun term ...)\n');
      useWs = false;
    }
    const seen = new Map<string, number>();
    const runCmd = (agent: string) => {
      const n = (seen.get(agent) ?? 0) + 1;
      seen.set(agent, n);
      return agentCommand(agent, useWs ? `run --workspace=${n > 1 ? `${agent}-${n}` : agent} ` : 'run ');
    };
    agents.forEach((agent, i) => {
      const id = engine.spawn(
        i === 0
          ? { session, cwd, newWindow: 'agents', command: runCmd(agent) }
          : { session, cwd, window: 'agents', from: first, split: 'left', command: runCmd(agent) },
      );
      if (i === 0) first = id;
    });
    engine.configureSession(session);
  }
  else if (agents.length) {
    // a session is already running: the agents asked for join it as new builders (own workspace each), nothing is duplicated
    const mode = loadConfig(cwd).workspace.mode;
    const taken = new Set(listWorkspaces(projectRoot(cwd)).map((w) => w.name));
    let first: string | undefined = engine.list(session).find((p) => !p.dead && p.command.includes(' run '))?.id;
    for (const agent of agents) {
      let flag = 'run ';
      if (mode !== 'never' && hasCommits(projectRoot(cwd))) {
        let name = agent;
        for (let n = 2; taken.has(name); n++) name = `${agent}-${n}`;
        taken.add(name);
        flag = `run --workspace=${name} `;
      }
      const id = engine.spawn({ session, cwd, window: 'agents', from: first, split: 'left', command: agentCommand(agent, flag), detached: true });
      first ??= id;
      console.log(`zrun: added ${agent} to the running session${flag.includes('--workspace') ? ` in workspace ${/--workspace=(\S+)/.exec(flag)![1]}` : ''}.`);
    }
    engine.configureSession(session);
    if ((engine.clients?.(session) ?? 0) > 0) {
      engine.selectWindow(session, 'agents');
      console.log('zrun: the session is already open in another terminal: switch to its agents tab.');
      return 0;
    }
  }
  const cfg = loadConfig(cwd);
  if (cfg.review.mode === 'manual' && cfg.tester.mode === 'off') {
    console.log('zrun: no reviewer or tester runs on their own (autonomy: supervised). To get them after every turn: zrun autonomy gated  (reviewer) or zrun autonomy autonomous  (tests, then review).');
  }
  // land where the work is: on the agents when there are some, otherwise on the board
  engine.selectWindow(session, agents.length ? 'agents' : 'board');
  // The developer's terminal stays theirs: the agents live in a new tab/window. --here attaches in place instead.
  if (!opts.here) {
    const open = opts.open ?? openInNewTerminal;
    if (open(engine.attachCommand(session))) {
      console.log(`zrun: opened the agents in a new terminal ${process.env.TERM_PROGRAM === 'iTerm.app' ? 'tab' : 'window'}. This terminal is yours.`);
      return 0;
    }
    console.log('zrun: could not open a separate terminal here (supported: iTerm2, macOS Terminal); attaching in this one. Use "zrun term --here" to skip this note.');
  }
  return engine.attach(session);
}

export function stopTerm(cwd: string, engine: PaneEngine = defaultEngine()): void {
  const session = termSessionName(cwd);
  for (const p of engine.list(session)) engine.kill(p.id);
}
