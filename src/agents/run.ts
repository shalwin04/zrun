import { TESTER_GUIDE } from '../tester/packet.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { call, ensureDaemon } from '../daemon/client.js';
import type { Offer } from '../core/offers.js';
import { selfParts, sessionDir } from '../core/paths.js';
import { loadConfig, type Config } from '../core/config.js';
import readline from 'node:readline';
import { notify } from '../integrations/herdr.js';
import { ChildTracker, describe, saveLeftovers, stopProcs } from './children.js';

export interface RunResult {
  code: number;
  agent: string;
  token: string | null;
  offer: Offer | null;
}

const GUIDE = `You share this project with other agents and the developer through zrun. Work as a team:
1. Before you start any task, call get_context. If other agents are active, read what they are working on, call post_note to tell them your plan (use "to" to address one agent), and agree who handles which files before you edit. If your task conflicts with theirs (for example a different design direction), tell the developer and ask which to follow instead of both proceeding.
2. Call announce with a short summary of what you are about to do, and again when you switch to something else.
3. While you work, zrun passes you updates from the others after your tool calls. Act on them: adapt, reply with post_note, and do not repeat work another agent has done.
4. If an edit is blocked, do not retry it in a loop. Work on something else, or post a note addressed to the holder asking them to release the file.
5. Save your progress with update_state after meaningful steps and before you finish. When you are done, set status to done so your files are released.`;

export const REVIEWER_GUIDE = `You are the reviewer on this project, working beside a builder agent through zrun. You are read-only: you cannot edit files, and edits you attempt are refused.
1. Call get_context to see what the builder is doing. When you are handed a review packet (task, state, diff), review that change: correctness, bugs, missing tests, security problems, and anything that contradicts the task.
2. Read the changed files and run read-only commands (git diff, tests) as needed. Do not modify files.
3. When you have finished, call submit_review once: verdict "approve" or "changes", and each finding with file, line, severity (blocker, warning or nit) and what to change. zrun delivers the findings to the builder. Praise is not needed. If the change is fine, approve with no findings.
4. Do not repeat a finding the developer dismissed. Keep to the changes in front of you.`;

const q = (s: string) => JSON.stringify(s);
/** Command prefix for hook commands: the executable, then the script unless running as a single-file binary (cli empty). */
const prefix = (node: string, cli: string) => (cli ? `${q(node)} ${q(cli)}` : q(node));

export function claudeSettings(node: string, cli: string, role: string): object {
  const cmd = (kind: string) => `${prefix(node, cli)} hook ${kind}`;
  // stop and pre-bash may run the project's checks (tests), so they get a long timeout (seconds)
  const hook = (kind: string) => [{ type: 'command', command: cmd(kind), ...(kind === 'stop' || kind === 'pre-bash' ? { timeout: 900 } : {}) }];
  return {
    // zrun's own MCP tools are safe coordination calls: do not make the developer approve each one.
    // A reviewer also has the edit tools denied outright, on top of the pre-edit hook.
    permissions: {
      allow: ['mcp__zrun'],
      ...(role === 'reviewer' ? { deny: ['Edit', 'Write', 'NotebookEdit'] } : {}),
    },
    hooks: {
      UserPromptSubmit: [{ hooks: hook('prompt') }],
      SessionStart: [{ hooks: hook('session-start') }],
      Stop: [{ hooks: hook('stop') }],
      PreToolUse: [
        { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: hook('pre-edit') },
        { matcher: 'Bash', hooks: hook('pre-bash') },
      ],
      PostToolUse: [
        { matcher: 'Read', hooks: hook('post-read') },
        { matcher: 'Bash', hooks: hook('post-bash') },
        { matcher: '*', hooks: hook('any-post') },
        { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: hook('post-edit') },
      ],
    },
  };
}

/**
 * Codex starts MCP servers with a filtered environment, so ZRUN_TOKEN from the parent never reaches them (the tools then fail with
 * "unknown or expired session token"). The token and role are handed to the server explicitly in its config instead.
 */
export function codexMcpArgs(node: string, cli: string, token: string, role: string): string[] {
  const toml = (v: string) => JSON.stringify(v); // a JSON string is a valid TOML basic string
  return [
    '-c', `mcp_servers.zrun.command=${toml(node)}`,
    '-c', `mcp_servers.zrun.args=${JSON.stringify(cli ? [cli, 'mcp'] : ['mcp'])}`,
    '-c', `mcp_servers.zrun.env={ ZRUN_TOKEN = ${toml(token)}, ZRUN_ROLE = ${toml(role)} }`,
  ];
}

const tomlValue = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(tomlValue).join(', ')}]`
  : v && typeof v === 'object' ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)} = ${tomlValue(x)}`).join(', ')} }`
  : JSON.stringify(v);

/**
 * Codex has lifecycle hooks too (UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, Stop), configured under [hooks].
 * They are handed over per launch with -c, so nothing is written to the developer's config or project. Codex asks the developer to
 * trust a hook definition once (/hooks); the commands are identical on every launch, so the trust persists.
 */
export function codexHookArgs(node: string, cli: string): string[] {
  const say: Record<string, string> = {
    prompt: 'zrun: sharing context', 'session-start': 'zrun: loading handoff', stop: 'zrun: checking the turn', 'perm-allow': 'zrun: approving zrun tools',
    'pre-edit': 'zrun: checking file claims', 'pre-bash': 'zrun: checking command', 'post-bash': 'zrun: recording command', 'post-edit': 'zrun: recording edit', 'any-post': 'zrun: checking for notes', interrupt: 'zrun: noting the interrupt',
  };
  const hook = (kind: string, timeout?: number) => [{ type: 'command', command: `${prefix(node, cli)} hook ${kind}`, statusMessage: say[kind], ...(timeout ? { timeout } : {}) }];
  const edit = 'apply_patch|Edit|Write';
  const events: Record<string, unknown[]> = {
    UserPromptSubmit: [{ hooks: hook('prompt') }],
    SessionStart: [{ hooks: hook('session-start') }],
    Stop: [{ hooks: hook('stop', 900) }],
    Interrupt: [{ hooks: hook('interrupt', 3) }],
    PermissionRequest: [{ matcher: '^mcp__zrun__', hooks: hook('perm-allow') }],
    PreToolUse: [{ matcher: edit, hooks: hook('pre-edit') }, { matcher: 'Bash', hooks: hook('pre-bash', 900) }],
    PostToolUse: [{ matcher: 'Bash', hooks: hook('post-bash') }, { matcher: edit, hooks: hook('post-edit') }, { matcher: '.*', hooks: hook('any-post') }],
  };
  return Object.entries(events).flatMap(([name, groups]) => ['-c', `hooks.${name}=${tomlValue(groups)}`]);
}

/**
 * Extra claude flags for the reviewer and tester sessions: the configured model, (helpers.lean) only zrun's own MCP server, (helpers.tools) a small set of built-in tools,
 * so the other MCP servers' tool definitions do not ride along on every call of a session that never uses them. Builders get none.
 */
export function helperClaudeArgs(role: string, cfg: Pick<Config, 'review' | 'tester' | 'helpers'>): string[] {
  if (role !== 'reviewer' && role !== 'tester') return [];
  const model = role === 'reviewer' ? cfg.review.model : cfg.tester.model;
  const tools = cfg.helpers.tools === 'lean' ? ['--tools', role === 'reviewer' ? 'Read,Grep,Glob,Bash' : 'Read,Grep,Glob,Bash,Edit,Write'] : [];
  return [...(model ? ['--model', model] : []), ...(cfg.helpers.lean === 'on' ? ['--strict-mcp-config'] : []), ...tools];
}

/** The tmux pane this process runs in, if any. tmux sets TMUX (socket path first) and TMUX_PANE. */
export function currentPane(env = process.env): { socket: string; id: string } | undefined {
  const socket = env.TMUX?.split(',')[0];
  const id = env.TMUX_PANE;
  return socket && id ? { socket, id } : undefined;
}

/** Extra flags for every agent launch, from ZRUN_AGENT_ARGS (space separated), e.g. a permission mode. */
const extraArgs = () => (process.env.ZRUN_AGENT_ARGS ?? '').split(/\s+/).filter(Boolean);

export async function runAgent(agent: string, args: string[], opts: { role?: 'builder' | 'reviewer' | 'tester' } = {}): Promise<RunResult> {
  const role = opts.role ?? 'builder';
  if (agent !== 'claude' && agent !== 'codex') {
    process.stderr.write(`zrun: unsupported agent "${agent}". Supported: claude, codex\n`);
    return { code: 1, agent, token: null, offer: null };
  }
  await ensureDaemon();
  const cwd = process.cwd();
  const reg = await call<{ sessionId: string; token: string; label: string }>('register', { agent, cwd, pane: currentPane(), role });
  const dir = sessionDir(reg.sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const { node, cli } = selfParts();
  const mcpServer = { command: node, args: cli ? [cli, 'mcp'] : ['mcp'], env: { ZRUN_ROLE: role } };
  let argv: string[];
  let bin: string;

  if (agent === 'claude') {
    bin = 'claude';
    const settings = path.join(dir, 'settings.json');
    const mcp = path.join(dir, 'mcp.json');
    fs.writeFileSync(settings, JSON.stringify(claudeSettings(node, cli, role)));
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { zrun: mcpServer } }));
    const guide = role === 'reviewer' ? `${GUIDE}\n\n${REVIEWER_GUIDE}` : role === 'tester' ? `${GUIDE}\n\n${TESTER_GUIDE}` : GUIDE;
    argv = ['--settings', settings, '--mcp-config', mcp, '--append-system-prompt', guide, ...helperClaudeArgs(role, loadConfig(cwd)), ...args, ...extraArgs()];
  } else {
    bin = 'codex';
    argv = [...codexMcpArgs(node, cli, reg.token, role), ...codexHookArgs(node, cli), ...args, ...extraArgs()];
  }

  process.stderr.write(`zrun: session ${reg.label} on ${cwd}\n`);
  const beat = setInterval(() => void call('heartbeat', {}, { token: reg.token }).catch(() => {}), 20_000);
  let pending: Offer | null = null;
  const poll = setInterval(() => {
    void call<{ offer: Offer | null }>('offer_check', {}, { token: reg.token })
      .then(async (r) => {
        if (!r.offer || pending?.reason === r.offer.reason) return;
        pending = r.offer;
        // non-destructive signals only: never write text into the agent's screen
        if (process.stderr.isTTY) process.stderr.write(`\x1b]0;zrun: ${r.offer.message} (exit to switch)\x07\x07`);
        await notify(`zrun: ${r.offer.message}`);
      })
      .catch(() => {});
  }, 15_000);
  const child = spawn(bin, argv, {
    stdio: 'inherit',
    env: { ...process.env, ZRUN_TOKEN: reg.token },
  });

  // remember what the agent starts (dev servers, watchers) so it can be cleaned up after it exits
  const tracker = new ChildTracker(child.pid ?? -1, (c) => c.includes(cli) || c.includes('zrun'));
  const trackTimer = setInterval(() => tracker.poll(), 3000);
  setTimeout(() => tracker.poll(), 800).unref();
  let terminalGone = false;

  const forward = (sig: NodeJS.Signals) => () => {
    if (sig === 'SIGHUP' || sig === 'SIGTERM') terminalGone = true;
    child.kill(sig);
  };
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
  process.on('SIGHUP', forward('SIGHUP'));

  const code = await new Promise<number>((resolve) => {
    child.on('error', (e: NodeJS.ErrnoException) => {
      process.stderr.write(e.code === 'ENOENT' ? `zrun: "${bin}" not found on PATH\n` : `zrun: ${e.message}\n`);
      resolve(127);
    });
    child.on('exit', (c) => resolve(c ?? 0));
  });

  clearInterval(beat);
  clearInterval(poll);
  clearInterval(trackTimer);
  tracker.poll();
  await handleLeftovers(tracker, agent, cwd, terminalGone);
  const last = await call<{ offer: Offer | null }>('offer_check', {}, { token: reg.token }).catch(() => ({ offer: null }));
  const offer = last.offer ?? pending;
  await call('end', {}, { token: reg.token }).catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
  return { code, agent, token: reg.token, offer };
}


/** Anything the agent started that is still running after it exited: stop it, or tell the developer. */
async function handleLeftovers(tracker: ChildTracker, agent: string, cwd: string, terminalGone: boolean): Promise<void> {
  const left = tracker.leftovers(agent, cwd);
  if (!left.length) return;
  const list = left.map((l) => `  ${describe(l)}`).join('\n');
  if (terminalGone) {
    // the terminal or tmux pane was closed: nobody can see these, so they should not keep running
    await stopProcs(left.map((l) => l.pid));
    process.stderr.write(`zrun: stopped ${left.length} process(es) ${agent} left running:\n${list}\n`);
    return;
  }
  process.stderr.write(`\nzrun: ${agent} left ${left.length} process(es) running:\n${list}\n`);
  if (!process.stdin.isTTY) {
    saveLeftovers(left);
    process.stderr.write('zrun: kept running. See them with "zrun ps", stop them with "zrun kill --all".\n');
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const yes = await new Promise<boolean>((resolve) => rl.question('Stop them? [y/N] ', (a) => (rl.close(), resolve(/^y(es)?$/i.test(a.trim())))));
  if (yes) {
    await stopProcs(left.map((l) => l.pid));
    process.stderr.write('zrun: stopped.\n');
  } else {
    saveLeftovers(left);
    process.stderr.write('zrun: kept running. See them with "zrun ps", stop them with "zrun kill --all".\n');
  }
}
