import path from 'node:path';
import { call, ensureDaemon } from '../daemon/client.js';
import type { Hooks } from './core/permissions.js';
import type { ToolCall } from './core/types.js';
import { describeConflict, inScope, parseScope, resolveScope, type ScopeConflict } from '../core/scope.js';

/**
 * The only place zrun code touches zrun term's coordination (the daemon: sessions, file claims, notes between agents).
 * Everything goes through hooks, so the loop itself stays standalone. Every failure here fails open: coordination must never
 * break the agent.
 */
export interface ZrunSession {
  hooks: Hooks;
  token: string;
  label: string;
  /** A turn starts with this task: the daemon records it, takes the checkpoint, and returns what the others are doing (text to show the model). */
  start(task: string): Promise<string>;
  /** Reserve paths before the run starts. Conflicts come back unless force is set; once reserved, edits outside the scope are refused. */
  reserve(scope: string[], force?: boolean): Promise<{ ok: boolean; conflicts: ScopeConflict[]; text: string }>;
  /** The developer is being asked something (shown on the board as waiting) / has answered. */
  asking(text: string): Promise<void>;
  answered(): Promise<void>;
  /** Release claims and tell the others the turn is over. */
  end(): Promise<void>;
}

/** The tmux pane this process runs in, if any (tmux sets TMUX, socket path first, and TMUX_PANE). */
const currentPane = (env = process.env): { socket: string; id: string } | undefined => {
  const socket = env.TMUX?.split(',')[0];
  const id = env.TMUX_PANE;
  return socket && id ? { socket, id } : undefined;
};

const EDITS = new Set(['write', 'replace', 'edit']);
const pathOf = (cwd: string, c: ToolCall): string | undefined => (typeof c.args.path === 'string' && c.args.path ? path.resolve(cwd, c.args.path) : undefined);

export async function joinZrun(cwd: string, o: { agent?: string; socket?: string } = {}): Promise<ZrunSession | { error: string }> {
  const opts = (token?: string) => ({ token, socket: o.socket });
  let token: string;
  let label: string;
  try {
    if (!o.socket) await ensureDaemon();
    const reg = await call<{ token: string; label: string }>('register', { agent: o.agent ?? 'zrun-code', cwd, role: 'builder', pane: currentPane() }, opts());
    token = reg.token;
    label = reg.label;
  } catch (e) {
    return { error: `could not join zrun: ${e instanceof Error ? e.message : String(e)}` };
  }
  const safe = async <T>(f: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await f();
    } catch {
      return undefined;
    }
  };
  let scope: string[] | undefined;
  const hooks: Hooks = {
    async beforeTool(c) {
      const p = EDITS.has(c.name) ? pathOf(cwd, c) : undefined;
      if (p && scope) {
        const rel = path.relative(cwd, p).split(path.sep).join('/');
        if (!inScope(scope, rel)) return { action: 'deny', reason: `${rel} is outside the scope you were given (${scope.join(', ')}). Keep to it, or finish and say that the task needs more of the project` };
      }
      if (p) {
        const r = await safe(() => call<{ allow: boolean; reason?: string }>('check_edit', { path: p }, opts(token)));
        if (r && !r.allow) return { action: 'deny', reason: r.reason ?? 'another agent is editing this file right now. Work on something else, or wait and try again later' };
      }
      if (c.name === 'bash') {
        const r = await safe(() => call<{ allow?: boolean; reason?: string }>('shell_start', { command: String(c.args.command ?? '') }, opts(token)));
        if (r && r.allow === false) return { action: 'deny', reason: r.reason ?? 'this command is not allowed right now' };
      }
      return { action: 'allow' };
    },
    async afterTool(c, result) {
      if (c.name === 'bash') await safe(() => call('shell_end', {}, opts(token)));
      else if (c.name === 'read' && !result.isError) {
        const p = pathOf(cwd, c);
        if (p) await safe(() => call('record_read', { path: p }, opts(token)));
      } else if (EDITS.has(c.name) && !result.isError) {
        const p = pathOf(cwd, c);
        if (p) await safe(() => call('record_edit', { path: p }, opts(token)));
      }
      // what the other agents did or said since the last call, as Claude Code agents get it
      const inbox = await safe(() => call<{ text: string }>('inbox', {}, opts(token)));
      return inbox?.text ? { append: `[zrun] ${inbox.text}` } : undefined;
    },
  };
  return {
    hooks,
    token,
    label,
    reserve: async (want, force) => {
      const list = resolveScope(cwd, parseScope(want));
      const r = await safe(() => call<{ ok: boolean; conflicts: ScopeConflict[] }>('reserve_scope', { scope: list, force: !!force }, opts(token)));
      if (!r) return { ok: true, conflicts: [], text: '' }; // coordination never blocks the agent when zrun is unreachable
      if (r.ok) scope = list;
      return { ...r, text: r.conflicts.map(describeConflict).join('\n') };
    },
    start: async (task) => (await safe(() => call<{ text: string }>('prompt_context', { prompt: task }, opts(token))))?.text ?? '',
    asking: async (text) => void (await safe(() => call('signal', { kind: 'asking', text }, opts(token)))),
    answered: async () => void (await safe(() => call('signal', { kind: 'answered' }, opts(token)))),
    end: async () => void (await safe(() => call('turn_end', {}, opts(token)))),
  };
}
