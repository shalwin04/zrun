import { buildRows, type FileRow } from './files.js';
import type { BoardState } from './types.js';

export type Tab = 'board' | 'files' | 'receipts';
/** normal = the tabs; palette = command search; rewind = pick a checkpoint; confirm = preview a rewind; output = text from a command. */
export type Mode = 'normal' | 'palette' | 'rewind' | 'confirm' | 'output';

export interface RewindPreview {
  id: string;
  restore: string[];
  remove: string[];
  error?: string;
}

export interface ViewState {
  tab: Tab;
  sel: number;
  fileSel: number;
  open: Set<string>;
  /** Index into BoardState.projects of the folder shown in Files. */
  project: number;
  message: string;
  mode: Mode;
  query: string;
  palSel: number;
  ckSel: number;
  recSel: number;
  preview?: RewindPreview;
  output: string[];
}

export const initialView = (): ViewState => ({ tab: 'board', sel: 0, fileSel: 0, open: new Set(), project: 0, message: '', mode: 'normal', query: '', palSel: 0, ckSel: 0, recSel: 0, output: [] });

export interface Command {
  id: string;
  label: string;
  /** Run `zrun <args>` and show what it prints. */
  args?: string[];
  /** Or a built-in: review now, or the rewind picker. */
  builtin?: 'review' | 'rewind';
}

/** Everything the developer can do from the board, found by typing. */
export const COMMANDS: Command[] = [
  { id: 'handoff-codex', label: 'Hand the work off to Codex', args: ['handoff', 'codex'] },
  { id: 'handoff-claude', label: 'Hand the work off to Claude', args: ['handoff', 'claude'] },
  { id: 'test-now', label: 'Send the latest change to the tester now', args: ['test'] },
  { id: 'tester-auto', label: 'Tester: write and run new tests before every review', args: ['config', 'set', 'tester.mode', 'auto'] },
  { id: 'tester-off', label: 'Tester: off', args: ['config', 'set', 'tester.mode', 'off'] },
  { id: 'review-now', label: 'Review the latest change now', builtin: 'review' },
  { id: 'review-skip', label: 'Waive review of the current changes (commits pass)', args: ['review', 'skip'] },
  { id: 'review-status', label: 'Show review status', args: ['review', 'status'] },
  { id: 'review-turn', label: 'Review automatically after every turn', args: ['review', 'turn'] },
  { id: 'review-commit', label: 'Review automatically before commits', args: ['review', 'commit'] },
  { id: 'review-manual', label: 'Review only when I ask', args: ['review', 'manual'] },
  { id: 'review-off', label: 'Turn review off', args: ['review', 'off'] },
  { id: 'autonomy-supervised', label: 'Autonomy: supervised (you ask for review)', args: ['autonomy', 'supervised'] },
  { id: 'autonomy-gated', label: 'Autonomy: gated (review every turn, commits wait)', args: ['autonomy', 'gated'] },
  { id: 'autonomy-autonomous', label: 'Autonomy: autonomous (tests, then review, commits wait)', args: ['autonomy', 'autonomous'] },
  { id: 'integrate', label: 'Land every workspace that has changes (merge, check, move the branch)', args: ['integrate'] },
  { id: 'integrate-auto', label: 'Workspaces: land by themselves when simple, ask me when complex', args: ['config', 'set', 'workspace.integrate', 'auto'] },
  { id: 'integrate-suggest', label: 'Workspaces: tell me when one is ready, I land it', args: ['config', 'set', 'workspace.integrate', 'suggest'] },
  { id: 'integrate-manual', label: 'Workspaces: only land when I run integrate', args: ['config', 'set', 'workspace.integrate', 'manual'] },
  { id: 'receipts', label: 'List turn receipts', args: ['receipts'] },
  { id: 'rewind', label: 'Rewind to a checkpoint…', builtin: 'rewind' },
  { id: 'checkpoints', label: 'List checkpoints', args: ['checkpoints'] },
  { id: 'release', label: 'Release all file claims', args: ['release'] },
  { id: 'checks', label: 'Run the project checks now', args: ['harness', 'check'] },
  { id: 'report', label: 'Report: what the agents did (7 days)', args: ['report', '7d'] },
  { id: 'status', label: 'Status: agents, claims, notes', args: ['status'] },
  { id: 'doctor', label: 'Doctor: check the setup', args: ['doctor'] },
];

export function matchCommands(query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return COMMANDS.filter((c) => words.every((w) => c.label.toLowerCase().includes(w) || c.id.includes(w)));
}

/** The selectable rows of the Board tab: attention items first, then every agent. */
export function boardRows(s: BoardState): { kind: 'attention' | 'agent'; label: string; pane?: { socket: string; id: string }; sessionId?: string }[] {
  const rows: { kind: 'attention' | 'agent'; label: string; pane?: { socket: string; id: string }; sessionId?: string }[] = [];
  for (const a of s.attention) rows.push({ kind: 'attention', label: a.who, pane: a.pane, sessionId: a.sessionId });
  for (const a of s.agents) rows.push({ kind: 'agent', label: a.label, pane: a.pane, sessionId: a.id });
  return rows;
}

export type Action =
  | { type: 'quit' }
  | { type: 'cli'; args: string[]; label: string }
  | { type: 'open'; path: string }
  | { type: 'rewind_plan'; id: string }
  | { type: 'seen'; id: string }
  | { type: 'rewind_apply'; id: string }
  | { type: 'jump'; pane: { socket: string; id: string }; label: string }
  | { type: 'review' }
  | { type: 'project'; index: number }
  | { type: 'none' };

export interface KeyContext {
  state: BoardState;
  files: FileRow[];
  /** Checkpoint ids, newest first (only needed in rewind mode). */
  checkpoints?: string[];
}

export const KEYS = { up: ['k', '\u001b[A'], down: ['j', '\u001b[B'], enter: ['\r', '\n'] };

/** Pure key handling: returns the next view and, when the key asks for a side effect, the action to perform. */
export function reduce(v: ViewState, key: string, ctx: KeyContext): { view: ViewState; action: Action } {
  const none: Action = { type: 'none' };
  const ESC = '\u001b';
  const upKey = KEYS.up.includes(key) || key === '\u0010';
  const downKey = KEYS.down.includes(key) || key === '\u000e';
  if (key === '\u0003') return { view: v, action: { type: 'quit' } };

  if (v.mode === 'output') return { view: { ...v, mode: 'normal', output: [] }, action: none };

  if (v.mode === 'palette') {
    const list = matchCommands(v.query);
    if (key === ESC) return { view: { ...v, mode: 'normal', query: '', palSel: 0 }, action: none };
    if (key === '\u001b[A') return { view: { ...v, palSel: Math.max(0, v.palSel - 1) }, action: none };
    if (key === '\u001b[B') return { view: { ...v, palSel: Math.min(Math.max(0, list.length - 1), v.palSel + 1) }, action: none };
    if (key === '\u007f' || key === '\b') return { view: { ...v, query: v.query.slice(0, -1), palSel: 0 }, action: none };
    if (KEYS.enter.includes(key)) {
      const c = list[Math.min(v.palSel, list.length - 1)];
      const base = { ...v, mode: 'normal' as Mode, query: '', palSel: 0 };
      if (!c) return { view: { ...base, message: 'no such command' }, action: none };
      if (c.builtin === 'review') return { view: { ...base, message: 'sending the latest change to the reviewer...' }, action: { type: 'review' } };
      if (c.builtin === 'rewind') return { view: { ...base, mode: 'rewind', ckSel: 0 }, action: none };
      return { view: { ...base, message: `running: zrun ${c.args!.join(' ')}` }, action: { type: 'cli', args: c.args!, label: c.label } };
    }
    if (key.length === 1 && key >= ' ') return { view: { ...v, query: v.query + key, palSel: 0 }, action: none };
    return { view: v, action: none };
  }

  if (v.mode === 'rewind') {
    const ids = ctx.checkpoints ?? [];
    if (key === ESC || key === 'q') return { view: { ...v, mode: 'normal' }, action: none };
    if (upKey || downKey) return { view: { ...v, ckSel: Math.max(0, Math.min(Math.max(0, ids.length - 1), v.ckSel + (upKey ? -1 : 1))) }, action: none };
    if (KEYS.enter.includes(key)) {
      const id = ids[Math.min(v.ckSel, ids.length - 1)];
      if (!id) return { view: { ...v, mode: 'normal', message: 'no checkpoints yet' }, action: none };
      return { view: { ...v, mode: 'confirm', preview: undefined }, action: { type: 'rewind_plan', id } };
    }
    return { view: v, action: none };
  }

  if (v.mode === 'confirm') {
    if (key === 'y' && v.preview && !v.preview.error && v.preview.restore.length + v.preview.remove.length > 0) {
      return { view: { ...v, mode: 'normal', message: 'rewinding...' }, action: { type: 'rewind_apply', id: v.preview.id } };
    }
    return { view: { ...v, mode: 'rewind', preview: undefined }, action: none };
  }

  if (key === ':' || key === '\u000b') return { view: { ...v, mode: 'palette', query: '', palSel: 0, message: '' }, action: none };
  if (key === 'w' && v.tab === 'board') return { view: { ...v, mode: 'rewind', ckSel: 0, message: '' }, action: none };
  if (key === 'h' && v.tab === 'board') {
    const row = boardRows(ctx.state)[v.sel];
    const a = ctx.state.agents.find((x) => x.id === row?.sessionId);
    const to = a?.agent === 'codex' ? 'claude' : 'codex';
    return { view: { ...v, message: `handing off to ${to}...` }, action: { type: 'cli', args: ['handoff', to], label: `handoff to ${to}` } };
  }
  if (key === 'x' && v.tab === 'board') return { view: { ...v, message: 'releasing claims...' }, action: { type: 'cli', args: ['release'], label: 'release claims' } };
  if (key === 'q') return { view: v, action: { type: 'quit' } };
  if (key === '1') return { view: { ...v, tab: 'board', message: '' }, action: none };
  if (key === '2') return { view: { ...v, tab: 'files', message: '' }, action: none };
  if (key === '3') return { view: { ...v, tab: 'receipts', message: '' }, action: none };
  if (key === '\t') {
    const order: Tab[] = ['board', 'files', 'receipts'];
    return { view: { ...v, tab: order[(order.indexOf(v.tab) + 1) % order.length]!, message: '' }, action: none };
  }

  const move = KEYS.up.includes(key) ? -1 : KEYS.down.includes(key) ? 1 : 0;

  if (v.tab === 'board') {
    const rows = boardRows(ctx.state);
    if (move) return { view: { ...v, sel: Math.max(0, Math.min(rows.length - 1, v.sel + move)), message: '' }, action: none };
    if (KEYS.enter.includes(key)) {
      const r = rows[Math.min(v.sel, rows.length - 1)];
      if (!r) return { view: { ...v, message: 'nothing selected' }, action: none };
      if (!r.pane) return { view: { ...v, message: `${r.label} is not running in a zrun tmux pane` }, action: none };
      return { view: { ...v, message: '' }, action: { type: 'jump', pane: r.pane, label: r.label } };
    }
    // decisions on a NEEDS YOU item: one key each, shown under the item
    const sel = Math.min(v.sel, rows.length - 1);
    const item = sel >= 0 && sel < ctx.state.attention.length ? ctx.state.attention[sel] : undefined;
    const act = item?.actions?.find((x) => x.key === key);
    const agentRow = ctx.state.agents.find((x) => x.id === rows[sel]?.sessionId && sel >= ctx.state.attention.length);
    if (!act && agentRow?.workspace && (key === 'l' || key === 'v')) {
      const args = key === 'l' ? ['integrate', agentRow.workspace, '--commit'] : ['integrate', agentRow.workspace, '--check'];
      return { view: { ...v, message: `${key === 'l' ? 'landing' : 'checking'} ${agentRow.workspace}...` }, action: { type: 'cli', args, label: key === 'l' ? `land ${agentRow.workspace}` : `check ${agentRow.workspace}` } };
    }
    if (act) return { view: { ...v, message: `${act.label}...` }, action: { type: 'cli', args: act.args, label: act.label } };
    if (key === 'r') return { view: { ...v, message: 'sending the latest change to the reviewer...' }, action: { type: 'review' } };
    return { view: v, action: none };
  }

  if (v.tab === 'receipts') {
    const recs = ctx.state.receipts;
    const cur = recs[Math.min(v.recSel, Math.max(0, recs.length - 1))];
    if (move) {
      const i = Math.max(0, Math.min(Math.max(0, recs.length - 1), v.recSel + move));
      const next = recs[i];
      return { view: { ...v, recSel: i, message: '' }, action: next && !next.seen ? { type: 'seen', id: next.id } : none };
    }
    if (key === 'd' && cur) return { view: v, action: { type: 'seen', id: cur.id } };
    if (key === 'D') return { view: { ...v, message: 'all marked seen' }, action: { type: 'seen', id: 'all' } };
    if (key === 'w' && cur) {
      if (!cur.checkpoint) return { view: { ...v, message: 'this turn has no checkpoint' }, action: none };
      return { view: { ...v, mode: 'confirm', preview: undefined, message: '' }, action: { type: 'rewind_plan', id: cur.checkpoint } };
    }
    return { view: v, action: none };
  }

  // files tab
  if (move) return { view: { ...v, fileSel: Math.max(0, Math.min(ctx.files.length - 1, v.fileSel + move)), message: '' }, action: none };
  if (KEYS.enter.includes(key) || key === ' ') {
    const row = ctx.files[v.fileSel];
    if (row?.dir) {
      const open = new Set(v.open);
      if (!open.delete(row.path)) open.add(row.path);
      return { view: { ...v, open }, action: none };
    }
    if (row && key !== ' ') return { view: { ...v, message: `opening ${row.path}...` }, action: { type: 'open', path: row.path } };
    return { view: v, action: none };
  }
  if (key === 'e') {
    const row = ctx.files[v.fileSel];
    if (row && !row.dir) return { view: { ...v, message: `opening ${row.path}...` }, action: { type: 'open', path: row.path } };
    return { view: v, action: none };
  }
  if (key === ']' || key === '[') {
    const n = ctx.state.projects.length;
    if (!n) return { view: v, action: none };
    const index = (v.project + (key === ']' ? 1 : n - 1)) % n;
    return { view: { ...v, project: index, fileSel: 0, open: new Set(), message: '' }, action: { type: 'project', index } };
  }
  return { view: v, action: none };
}

/** Files rows for the current view (kept here so tests and the TUI build them the same way). */
export function fileRowsFor(files: string[], status: Map<string, string>, state: BoardState, open: Set<string>): FileRow[] {
  return buildRows(files, status, state.claims, open);
}

/** A terminal delivers fast typing or a paste as one chunk: split it into single keys, keeping escape sequences whole. */
export function splitKeys(chunk: string): string[] {
  return chunk.match(/\u001b\[[0-9;]*[A-Za-z~]|\u001b[\s\S]|[\s\S]/gu) ?? [];
}
