import type { FileRow } from './files.js';
import type { BoardAgent, BoardState, PipelineStage, StageState } from './types.js';
import { fmtTokens } from '../core/usage.js';
import { boardRows, matchCommands, type ViewState } from './view.js';

const esc = (c: string, on: boolean) => (s: string) => (on ? `\u001b[${c}m${s}\u001b[0m` : s);

export interface Size {
  cols: number;
  rows: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

function age(sec: number): string {
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
}

function agentLine(a: BoardAgent, risk?: 'low' | 'medium' | 'high'): string {
  const state = a.waiting ? 'waiting' : a.limit ? 'LIMIT' : a.phase === 'working' ? `working ${age(a.idleSec)}` : `idle ${age(a.idleSec)}`;
  const bits = [state];
  if (a.role === 'builder') {
    if (a.workspace) bits.push(`ws ${a.workspace}`);
    bits.push(a.maxTurns ? `turn ${a.turn}/${a.maxTurns}` : `turn ${a.turn}`);
    bits.push(a.gate.gaveUp ? 'gate FAILED' : a.gate.tries ? `gate retry ${a.gate.tries}` : 'gate ok');
    if (a.reviewRound) bits.push(`review r${a.reviewRound}`);
    if (risk === 'high' || risk === 'medium') bits.push(`risk ${risk}`);
    if (a.held) bits.push(`${a.held} file${a.held > 1 ? 's' : ''}`);
  } else bits.push(a.role);
  return bits.join(' · ');
}

export interface CheckpointRow {
  id: string;
  at: number;
  label: string;
  note: string;
}

export interface Extra {
  checkpoints?: CheckpointRow[];
}

/** Draw the whole screen as lines (no trailing newline). Pure, so it is tested without a terminal. */
export function renderScreen(state: BoardState, v: ViewState, files: FileRow[], size: Size, color = true, extra: Extra = {}): string[] {
  const b = esc('1', color);
  const dim = esc('2', color);
  const red = esc('31;1', color);
  const yel = esc('33', color);
  const grn = esc('32', color);
  const inv = esc('7', color);
  const cyan = esc('36', color);
  const out: string[] = [];
  const W = size.cols;
  const needs = state.attention.filter((a) => a.level === 'now').length;

  const tab = (name: string, on: boolean) => (on ? inv(` ${name} `) : dim(` ${name} `));
  const head = `${b('zrun')} ${state.name}  ${tab('1 Board', v.tab === 'board')}${tab('2 Files', v.tab === 'files')}${tab(`3 Receipts${state.unseen ? ` ·${state.unseen}` : ''}`, v.tab === 'receipts')}`;
  const right0 = needs ? red(`${needs} need${needs === 1 ? 's' : ''} you`) : grn('all clear');
  const right = right0 + dim(`  ${state.autonomy}`);
  out.push(head + ' '.repeat(Math.max(1, W - visible(head) - visible(right))) + right);
  out.push(dim('─'.repeat(W)));

  if (v.mode !== 'normal') {
    const sel = (on: boolean) => (on ? cyan('›') : ' ');
    if (v.mode === 'palette') {
      out.push(b('COMMAND ') + v.query + inv(' '));
      out.push('');
      const list = matchCommands(v.query);
      if (!list.length) out.push(dim('  no matching command'));
      list.slice(0, Math.max(3, size.rows - 8)).forEach((c, i) => out.push(`${sel(i === v.palSel)} ${clip(c.label, W - 4)}`));
    } else if (v.mode === 'rewind') {
      out.push(b('REWIND') + dim('  pick a checkpoint: the working tree as it was when that turn began'));
      out.push('');
      const ck = extra.checkpoints ?? [];
      if (!ck.length) out.push(dim('  no checkpoints yet. One is taken at the start of each agent turn.'));
      ck.slice(0, Math.max(3, size.rows - 8)).forEach((c, i) => out.push(`${sel(i === v.ckSel)} ${age(Math.round((Date.now() - c.at) / 1000)).padEnd(5)} ${c.label.padEnd(16)} ${clip(c.note, W - 28)}`));
    } else if (v.mode === 'confirm') {
      out.push(b('REWIND PREVIEW'));
      out.push('');
      const pv = v.preview;
      if (!pv) out.push(dim('  working out what would change...'));
      else if (pv.error) out.push(red(`  ${pv.error}`));
      else if (!pv.restore.length && !pv.remove.length) out.push(dim('  nothing differs: the tree already matches that checkpoint.'));
      else {
        for (const f of pv.restore.slice(0, size.rows - 9)) out.push(`  ${yel('restore')}  ${clip(f, W - 12)}`);
        for (const f of pv.remove.slice(0, Math.max(0, size.rows - 9 - pv.restore.length))) out.push(`  ${red('delete ')}  ${clip(f, W - 12)}`);
        out.push('');
        out.push(dim('  This also reverts your own edits to those files. A safety checkpoint is taken first, so it can be undone.'));
      }
    } else {
      for (const l of v.output.slice(0, size.rows - 4)) out.push(clip(l, W));
      if (v.output.length > size.rows - 4) out.push(dim(`… ${v.output.length - (size.rows - 4)} more lines (run it in a shell to see all)`));
    }
    const foot2 =
      v.mode === 'palette' ? 'type to filter · ↑/↓ choose · enter run · esc cancel'
      : v.mode === 'rewind' ? 'j/k choose · enter preview · esc back'
      : v.mode === 'confirm' ? 'y apply the rewind · any other key goes back'
      : 'any key to close';
    while (out.length < size.rows - 2) out.push('');
    out.length = Math.min(out.length, Math.max(0, size.rows - 2));
    out.push(v.message ? yel(clip(v.message, W)) : '');
    out.push(dim(clip(foot2, W)));
    return out;
  }

  if (v.tab === 'board') {
    const mark = (i: number) => (i === v.sel ? cyan('›') : ' ');
    const sym = (st: StageState) =>
      st === 'active' ? cyan('●') : st === 'pass' ? grn('✓') : st === 'fail' ? red('✗') : st === 'skip' ? dim('–') : dim('○');
    const stageText = (x: PipelineStage) => (x.state === 'skip' ? dim(x.label) : x.state === 'pending' ? dim(x.label) : x.state === 'fail' ? red(x.label) : x.state === 'active' ? b(x.label) : x.label);
    const section = (title: string, n: number | null, width: number) => {
      const t = ` ${title}${n === null ? '' : ` ${n}`} `;
      return b(t) + dim('─'.repeat(Math.max(1, width - t.length)));
    };

    // workspaces on their way into the base branch
    const ints = state.integrations ?? [];
    if (ints.length) {
      out.push(section('LANDING', ints.length, W));
      for (const i of ints.slice(0, 4)) {
        const sym2 = i.state === 'landed' ? grn('✓') : i.state === 'merging' ? cyan('●') : i.state === 'ready' ? yel('○') : red('!');
        out.push(` ${sym2} ${b(i.workspace)}  ${dim(clip(i.detail, W - i.workspace.length - 8))}`);
      }
    }
    // the flow of each change in progress: who is doing what, and where it was sent back
    for (const p of state.pipelines.slice(0, 3)) {
      const loop = p.loops ? yel(`↺ round ${p.loops + 1}`) : '';
      const head1 = ` ${dim('FLOW')}  ${b(p.builder)}  ${p.task ? dim(clip(p.task, Math.max(10, W - p.builder.length - 26))) : ''}`;
      out.push(head1 + (loop ? ' '.repeat(Math.max(1, W - visible(head1) - visible(loop) - 1)) + loop : ''));
      out.push('       ' + p.stages.map((x) => `${sym(x.state)} ${stageText(x)}`).join(dim(' ─▶ ')));
      const notes = p.stages.filter((x) => x.detail && (x.state === 'active' || x.state === 'fail')).map((x) => `${x.label}: ${x.detail}`);
      if (notes.length) out.push(dim(`       ${clip(notes.join(' · '), W - 8)}`));
    }
    if (state.pipelines.length) out.push('');

    const wide = W >= 110;
    const LW = wide ? Math.floor(W * 0.6) : W;
    const RW = wide ? W - LW - 2 : W;
    const left: string[] = [];
    const right: string[] = [];
    let i = 0;
    left.push(section('NEEDS YOU', state.attention.length || null, LW));
    if (!state.attention.length) left.push(dim('  nothing. Agents are doing their jobs.'));
    for (const a of state.attention) {
      const sig = a.level === 'now' ? red('!') : yel('~');
      left.push(`${mark(i++)} ${sig} ${b(a.who)} ${clip(a.text, LW - a.who.length - 8)}`);
      if (a.actions?.length && i - 1 === v.sel) left.push(`      ${a.actions.map((x) => `${cyan(x.key)} ${dim(x.label)}`).join(dim('  ·  '))}${a.pane ? dim('  ·  ') + cyan('enter') + dim(' open its pane') : ''}`);
      else left.push(dim(`      ${clip(a.actions?.length ? `${a.hint}: select it to see the keys` : a.hint, LW - 8)}`));
    }
    left.push('');
    left.push(section('AGENTS', state.agents.length, LW));
    if (!state.agents.length) left.push(dim('  none yet. Start one: zrun run claude'));
    for (const a of state.agents) {
      left.push(`${mark(i++)}   ${b(a.label)}  ${clip(agentLine(a, state.receipts.find((r) => r.builder === a.label)?.risk), LW - a.label.length - 8)}`);
      if (a.task) left.push(dim(`        ${clip(a.task, LW - 10)}`));
    }
    right.push(section('FILES HELD', state.claims.length || null, RW));
    if (!state.claims.length) right.push(dim('  none'));
    const pw = Math.max(10, RW - 22);
    for (const c of state.claims.slice(0, 8)) right.push(`  ${clip(c.pattern, pw).padEnd(pw)} ${dim(clip(c.owner, 18))}`);
    if (state.claims.length > 8) right.push(dim(`  … ${state.claims.length - 8} more`));
    right.push('');
    right.push(section('ACTIVITY', null, RW));
    if (!state.activity.length) right.push(dim('  quiet'));
    for (const e of state.activity.slice(-6)) right.push(dim(`  ${clip(e, RW - 3)}`));

    if (wide) {
      const n = Math.max(left.length, right.length);
      for (let k = 0; k < n; k++) {
        const l = left[k] ?? '';
        out.push(l + ' '.repeat(Math.max(0, LW - visible(l))) + '  ' + (right[k] ?? ''));
      }
    } else {
      out.push(...left, '', ...right);
    }
  } else if (v.tab === 'receipts') {
    out.push(b('TURN RECEIPTS ') + dim(`${state.receipts.length} recent · ${state.unseen} unseen`));
    out.push('');
    if (!state.receipts.length) out.push(dim('  nothing finished yet'));
    const pill = (label: string, val: string) => {
      const ok = ['pass', 'approve', 'waived'].includes(val);
      const bad = ['fail', 'changes'].includes(val);
      const txt = `${label}:${val}`;
      return bad ? red(txt) : ok ? grn(txt) : val === 'pending' ? yel(txt) : dim(txt);
    };
    state.receipts.forEach((r, i) => {
      const t = new Date(r.at).toTimeString().slice(0, 5);
      const dot = r.seen ? ' ' : cyan('●');
      const line = `${dot} ${t} ${r.builder} ${clip(r.task || 'turn', 28)}  ${r.files.length} file${r.files.length === 1 ? '' : 's'} +${r.lines}  ${pill('checks', r.checks)} ${pill('tests', r.tests)} ${pill('review', r.review)}${r.risk === 'high' ? ' ' + red('risk:high') : r.risk === 'medium' ? ' ' + yel('risk:medium') : ''}${r.tokens ? dim(`  ${fmtTokens(r.tokens)} tok${r.helperTokens ? ` +${fmtTokens(r.helperTokens)}` : ''}`) : ''}`;
      out.push(`${i === v.recSel ? cyan('›') : ' '} ${clip(line, W - 2)}`);
    });
    const cur = state.receipts[Math.min(v.recSel, Math.max(0, state.receipts.length - 1))];
    if (cur) {
      out.push('');
      out.push(b('FILES ') + dim(cur.checkpoint ? `rewind point ${cur.checkpoint}` : 'no checkpoint'));
      for (const f of cur.files.slice(0, Math.max(3, size.rows - out.length - 4))) out.push('  ' + clip(f, W - 4));
    }
  } else {
    const names = state.projects.map((p, idx) => (idx === v.project ? inv(` ${p.name}${p.agents ? ` ·${p.agents}` : ''} `) : dim(` ${p.name}${p.agents ? ` ·${p.agents}` : ''} `)));
    out.push(b('WORKING FOLDERS ') + (names.join('') || dim('none yet')));
    out.push(dim(clip(state.root, W)));
    out.push('');
    if (!files.length) out.push(dim('  no files'));
    const room = Math.max(3, size.rows - out.length - 3);
    const start = Math.max(0, Math.min(v.fileSel - Math.floor(room / 2), Math.max(0, files.length - room)));
    for (let k = start; k < Math.min(files.length, start + room); k++) {
      const f = files[k]!;
      const arrow = f.dir ? (f.open ? '▾' : '▸') : ' ';
      const st = f.dir ? (f.changed ? yel(`${f.changed}`) : '') : f.status ? (f.status === '?' ? grn('?') : yel(f.status)) : '';
      const holder = f.holder ? dim(` ← ${f.holder}`) : '';
      const line = `${'  '.repeat(f.depth)}${arrow} ${f.name}${f.dir ? '/' : ''} ${st}${holder}`;
      out.push(`${k === v.fileSel ? cyan('›') : ' '} ${line}`);
    }
    if (files.length > start + room) out.push(dim(`  … ${files.length - start - room} more`));
  }

  // footer pinned to the bottom
  const ws = (() => {
    const row = boardRows(state)[v.sel];
    return !!state.agents.find((a) => a.id === row?.sessionId && a.workspace) && v.sel >= state.attention.length;
  })();
  const foot =
    v.tab === 'board'
      ? `j/k move · enter jump · h handoff · r review · w rewind · x release${ws ? ' · l land · v check' : ''} · : commands · tab · q quit`
      : v.tab === 'receipts'
      ? 'j/k move (marks seen) · d seen · D all seen · w rewind to before this turn · : commands · tab board · q quit'
      : 'j/k move · enter open file / fold · e edit · [ ] folder · : commands · tab board · q quit';
  while (out.length < size.rows - 2) out.push('');
  out.length = Math.min(out.length, Math.max(0, size.rows - 2));
  out.push(v.message ? yel(clip(v.message, W)) : '');
  out.push(dim(clip(foot, W)));
  return out;
}

/** Visible width: strip ANSI escapes. */
export function visible(s: string): number {
  return s.replace(/\u001b\[[0-9;]*m/g, '').length;
}
