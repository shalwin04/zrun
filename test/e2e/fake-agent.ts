/**
 * A scripted stand-in for Claude Code, used by the end-to-end test.
 *
 * It does what Claude Code does with the flags zrun passes: reads --settings and runs the configured hook
 * commands (with the same JSON on stdin, honouring exit code 2), honours permissions.deny, starts the MCP server
 * from --mcp-config and calls tools over JSON-RPC, and takes prompts typed or pasted into its terminal.
 * What it does for each prompt comes from a plan file (FAKE_PLAN); what happened is appended to FAKE_LOG.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

type Action =
  | { type: 'edit'; file: string; content: string }
  | { type: 'bash'; command: string }
  | { type: 'tool'; name: string; args: Record<string, unknown> };
interface Rule {
  match: string;
  /** actions per occurrence of this rule (the last entry repeats) */
  runs: Action[][];
  /** saved with update_state when the Stop hook asks for it */
  state?: Record<string, unknown>;
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const settings = JSON.parse(fs.readFileSync(flag('--settings')!, 'utf8'));
const mcpCfg = JSON.parse(fs.readFileSync(flag('--mcp-config')!, 'utf8'));
const systemPrompt = flag('--append-system-prompt') ?? '';
const role = /You are the reviewer/.test(systemPrompt) ? 'reviewer' : 'builder';
const plan = JSON.parse(fs.readFileSync(process.env.FAKE_PLAN!, 'utf8'))[role] as { rules: Rule[] };
const logFile = process.env.FAKE_LOG!;
const cwd = process.cwd();
const denied: string[] = settings.permissions?.deny ?? [];

function log(o: Record<string, unknown>): void {
  fs.appendFileSync(logFile, JSON.stringify({ role, ...o }) + '\n');
}

function runHooks(event: string, tool: string | undefined, payload: Record<string, unknown>): { status: number; out: string; err: string } {
  let status = 0;
  let out = '';
  let err = '';
  for (const entry of (settings.hooks?.[event] ?? []) as { matcher?: string; hooks: { command: string }[] }[]) {
    if (entry.matcher && entry.matcher !== '*') {
      if (!tool || !new RegExp(`^(${entry.matcher})$`).test(tool)) continue;
    } else if (entry.matcher === '*' && !tool) continue;
    for (const h of entry.hooks) {
      const r = spawnSync('sh', ['-c', h.command], {
        input: JSON.stringify({ hook_event_name: event, tool_name: tool, cwd, ...payload }),
        encoding: 'utf8',
        env: process.env,
        cwd,
      });
      out += r.stdout ?? '';
      err += r.stderr ?? '';
      if (r.status === 2) status = 2;
      // the documented JSON form for Stop hooks: exit 0 with {"decision":"block","reason":...}
      if (event === 'Stop' && r.status === 0) {
        try {
          const j = JSON.parse((r.stdout ?? '').trim().split('\n').pop() ?? '');
          if (j?.decision === 'block') (status = 2), (err += String(j.reason ?? ''));
        } catch {
          /* plain output */
        }
      }
    }
  }
  return { status, out, err };
}

class Mcp {
  private child: ChildProcess;
  private pending = new Map<number, (v: any) => void>();
  private next = 1;
  constructor() {
    const s = mcpCfg.mcpServers.zrun as { command: string; args: string[] };
    this.child = spawn(s.command, s.args, { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
    readline.createInterface({ input: this.child.stdout! }).on('line', (line) => {
      try {
        const m = JSON.parse(line);
        this.pending.get(m.id)?.(m);
      } catch {
        /* ignore */
      }
    });
  }
  request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init(): Promise<void> {
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-agent', version: '0' } });
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  async tool(name: string, a: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const r = await this.request('tools/call', { name, arguments: a });
    return { isError: !!r.result?.isError, text: r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? {}) };
  }
  stop(): void {
    this.child.kill();
  }
}

const mcp = new Mcp();

function contextFrom(out: string): string[] {
  const found: string[] = [];
  for (const line of out.split('\n')) {
    try {
      const j = JSON.parse(line);
      const c = j?.hookSpecificOutput?.additionalContext;
      if (typeof c === 'string') found.push(c);
    } catch {
      /* not json */
    }
  }
  return found;
}

function postHooks(tool: string, input: Record<string, unknown>): void {
  const specific = runHooks('PostToolUse', tool, { tool_input: input });
  for (const c of contextFrom(specific.out)) log({ ev: 'pushed-context', text: c.slice(0, 600) });
}

function doEdit(file: string, content: string): void {
  const abs = path.resolve(cwd, file);
  const tool = 'Edit';
  // FAKE_IGNORE_DENY lets a test exercise the pre-edit hook as the second line of defence
  if (denied.includes(tool) && !process.env.FAKE_IGNORE_DENY) return log({ ev: 'edit-denied-by-settings', file });
  const pre = runHooks('PreToolUse', tool, { tool_input: { file_path: abs } });
  if (pre.status === 2) return log({ ev: 'edit-blocked', file, reason: pre.err.trim() });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  postHooks(tool, { file_path: abs });
  log({ ev: 'edit-ok', file });
}

function doBash(command: string): void {
  const pre = runHooks('PreToolUse', 'Bash', { tool_input: { command } });
  if (pre.status === 2) return log({ ev: 'bash-blocked', command, reason: pre.err.trim() });
  const r = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' });
  postHooks('Bash', { command });
  log({ ev: 'bash-ok', command, status: r.status, stderr: (r.stderr ?? '').slice(0, 200) });
}

const counts = new Map<string, number>();

async function turn(prompt: string): Promise<void> {
  log({ ev: 'prompt', text: prompt.slice(0, 1500) });
  const p = runHooks('UserPromptSubmit', undefined, { prompt });
  log({ ev: 'prompt-context', text: p.out.slice(0, 1500) });
  const rule = plan.rules.find((r) => new RegExp(r.match).test(prompt));
  if (rule) {
    const n = counts.get(rule.match) ?? 0;
    counts.set(rule.match, n + 1);
    for (const a of rule.runs[Math.min(n, rule.runs.length - 1)] ?? []) {
      if (a.type === 'edit') doEdit(a.file, a.content);
      else if (a.type === 'bash') doBash(a.command);
      else {
        const r = await mcp.tool(a.name, a.args);
        log({ ev: 'tool', name: a.name, isError: r.isError, text: r.text.slice(0, 300) });
      }
    }
  }
  let stop = runHooks('Stop', undefined, { stop_hook_active: false });
  if (stop.status === 2) {
    log({ ev: 'stop-asked-for-state', text: stop.err.trim().slice(0, 300) });
    if (rule?.state) await mcp.tool('update_state', rule.state);
    stop = runHooks('Stop', undefined, { stop_hook_active: true });
  }
  log({ ev: 'turn-done', stopStatus: stop.status });
}

async function main(): Promise<void> {
  await mcp.init();
  const start = runHooks('SessionStart', undefined, {});
  log({ ev: 'session-start', text: start.out.slice(0, 300) });
  log({ ev: 'ready', deny: denied });
  process.stdout.write(`fake ${role} ready\n`);

  // prompts arrive as typed or pasted lines; a short pause ends one prompt
  const queue: string[] = [];
  let buf: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  const drain = async () => {
    if (busy) return;
    busy = true;
    while (queue.length) await turn(queue.shift()!);
    busy = false;
  };
  readline.createInterface({ input: process.stdin }).on('line', (l) => {
    buf.push(l.replace(/\x1b\[20[01]~/g, ''));
    clearTimeout(timer);
    timer = setTimeout(() => {
      const text = buf.join('\n').trim();
      buf = [];
      if (text) {
        queue.push(text);
        void drain();
      }
    }, 600);
  });
  process.on('SIGTERM', () => (mcp.stop(), process.exit(0)));
  process.on('SIGHUP', () => (mcp.stop(), process.exit(0)));
}

void main();
