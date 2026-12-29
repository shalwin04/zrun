import { createWorkspace } from '../../src/workspace/workspace.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeAttention } from '../../src/board/attention.js';
import { buildRows, listFiles } from '../../src/board/files.js';
import { renderScreen, visible } from '../../src/board/render.js';
import type { BoardAgent, BoardState } from '../../src/board/types.js';
import { boardRows, initialView, reduce } from '../../src/board/view.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { startTerm } from '../../src/term/session.js';
import { TmuxEngine } from '../../src/term/tmux.js';
import { FakeEngine } from '../helpers/fake-engine.js';

const agent = (o: Partial<BoardAgent> = {}): BoardAgent => ({
  id: 'a', label: 'claude#aaaa', agent: 'claude', role: 'builder', phase: 'working', task: 'do the thing', waiting: false, limit: false,
  turn: 1, gate: { tries: 0, gaveUp: false, failed: [] }, reviewRound: 0, files: [], held: 0, idleSec: 5, pane: { socket: 's', id: '%1' }, ...o,
});
const ctx = { maxRounds: 2, lastVerdict: () => undefined as 'approve' | 'changes' | undefined, budgetOver: () => false };

test('attention: only decisions and blockages, most urgent first', () => {
  assert.deepEqual(computeAttention([agent()], ctx), [], 'a working agent needs nothing');
  const items = computeAttention(
    [
      agent({ id: 'b', label: 'claude#bbbb', limit: true }),
      agent({ id: 'c', label: 'claude#cccc', gate: { tries: 3, gaveUp: true, failed: ['test'] } }),
      agent({ id: 'd', label: 'claude#dddd', waiting: true }),
      agent({ id: 'e', label: 'claude#eeee', phase: 'idle', reviewRound: 2 }),
      agent({ id: 'f', label: 'claude#ffff' }),
    ],
    { maxRounds: 2, lastVerdict: (l) => (l === 'claude#eeee' ? 'changes' : undefined), budgetOver: (a) => a.id === 'f' },
  );
  assert.deepEqual(items.map((i) => i.who), ['claude#bbbb', 'claude#cccc', 'claude#dddd', 'claude#eeee', 'claude#ffff']);
  assert.equal(items.at(-1)!.level, 'soon');
  assert.match(items[1]!.text, /test passing after 3 tries/);
  assert.match(items[3]!.text, /round limit/);
  // a reviewer is only listed when it is out of quota
  assert.equal(computeAttention([agent({ role: 'reviewer', waiting: true })], ctx).length, 0);
  assert.equal(computeAttention([agent({ role: 'reviewer', limit: true })], ctx).length, 1);
});

const state = (o: Partial<BoardState> = {}): BoardState => ({
  root: '/p/app', name: 'app', projects: [{ root: '/p/app', name: 'app', agents: 1 }, { root: '/p/api', name: 'api', agents: 0 }],
  agents: [agent()], claims: [{ pattern: 'src/a.ts', owner: 'claude#aaaa', intent: '' }], attention: [], pipelines: [], activity: [], reviewMode: 'manual', testerMode: 'off', receipts: [], unseen: 0, autonomy: 'supervised', at: 0, ...o,
});

test('files: tree rows with status, collapsed folders, holders', () => {
  const rows = buildRows(['src/a.ts', 'src/b.ts', 'README.md', 'docs/x.md'], new Map([['src/a.ts', 'M'], ['docs/x.md', '?']]), state().claims, new Set());
  assert.deepEqual(rows.map((r) => r.path), ['docs', 'src', 'README.md']);
  assert.equal(rows.find((r) => r.path === 'src')!.changed, 1);
  const open = buildRows(['src/a.ts', 'src/b.ts'], new Map([['src/a.ts', 'M']]), state().claims, new Set(['src']));
  assert.deepEqual(open.map((r) => r.path), ['src', 'src/a.ts', 'src/b.ts']);
  assert.equal(open[1]!.status, 'M');
  assert.equal(open[1]!.holder, 'claude#aaaa');
  assert.equal(open[0]!.holder, 'claude#aaaa', 'a folder shows who holds something inside it');
});

test('files: reads a real git folder, including untracked and modified files', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlfiles-')));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.ts'), '1\n');
  g('add', '-A');
  g('commit', '-qm', 'i');
  fs.writeFileSync(path.join(dir, 'a.ts'), '2\n');
  fs.writeFileSync(path.join(dir, 'new.ts'), 'n\n');
  const { files, status } = listFiles(dir);
  assert.ok(files.includes('a.ts') && files.includes('new.ts'));
  assert.equal(status.get('a.ts'), 'M');
  assert.equal(status.get('new.ts'), '?');
});

test('view: keys move, switch tabs, jump, open folders, switch working folder', () => {
  const st = state({ attention: [{ level: 'now', who: 'claude#aaaa', text: 'is waiting', hint: 'h', sessionId: 'a', pane: { socket: 's', id: '%1' } }] });
  assert.equal(boardRows(st).length, 2);
  let v = initialView();
  let r = reduce(v, 'j', { state: st, files: [] });
  assert.equal(r.view.sel, 1);
  r = reduce(r.view, 'j', { state: st, files: [] });
  assert.equal(r.view.sel, 1, 'clamped');
  r = reduce(r.view, '\r', { state: st, files: [] });
  assert.deepEqual(r.action, { type: 'jump', pane: { socket: 's', id: '%1' }, label: 'claude#aaaa' });
  assert.equal(reduce(v, 'r', { state: st, files: [] }).action.type, 'review');
  assert.equal(reduce(v, 'q', { state: st, files: [] }).action.type, 'quit');
  const noPane = state({ agents: [agent({ pane: undefined })] });
  assert.match(reduce(v, '\r', { state: noPane, files: [] }).view.message, /not running in a zrun tmux pane/);

  v = reduce(v, '2', { state: st, files: [] }).view;
  assert.equal(v.tab, 'files');
  const rows = buildRows(['src/a.ts'], new Map(), [], new Set());
  v = reduce(v, '\r', { state: st, files: rows }).view;
  assert.ok(v.open.has('src'));
  v = reduce(v, ' ', { state: st, files: rows }).view;
  assert.ok(!v.open.has('src'));
  const sw = reduce(v, ']', { state: st, files: rows });
  assert.deepEqual(sw.action, { type: 'project', index: 1 });
  assert.equal(reduce(sw.view, '[', { state: st, files: rows }).action.type, 'project');
  assert.equal(reduce(v, '\t', { state: st, files: [] }).view.tab, 'receipts');
});

test('render: board and files screens fit the terminal and show the essentials', () => {
  const st = state({
    attention: [{ level: 'now', who: 'claude#aaaa', text: 'could not get test passing after 3 tries', hint: 'open it', sessionId: 'a' }],
    agents: [agent({ gate: { tries: 3, gaveUp: true, failed: ['test'] }, maxTurns: 8, turn: 3, reviewRound: 1, held: 2 })],
  });
  const lines = renderScreen(st, initialView(), [], { cols: 80, rows: 24 }, false);
  const text = lines.join('\n');
  assert.ok(lines.length <= 24);
  assert.ok(lines.every((l) => visible(l) <= 80), 'no line wider than the terminal');
  assert.match(text, /zrun app/);
  assert.match(text, /1 needs you/);
  assert.match(text, /NEEDS YOU 1/);
  assert.match(text, /turn 3\/8 · gate FAILED · review r1 · 2 files/);
  assert.match(text, /FILES HELD[\s\S]*src\/a\.ts/);
  assert.match(renderScreen(state(), initialView(), [], { cols: 80, rows: 24 }, false).join('\n'), /all clear/);

  const v = { ...initialView(), tab: 'files' as const };
  const rows = buildRows(['src/a.ts', 'README.md'], new Map([['src/a.ts', 'M']]), st.claims, new Set(['src']));
  const f = renderScreen(st, v, rows, { cols: 80, rows: 24 }, false).join('\n');
  assert.match(f, /WORKING FOLDERS .*app.*api/);
  assert.match(f, /▾ src\/ 1/);
  assert.match(f, /a\.ts M ← claude#aaaa/);
});

test('daemon: cli_board reports agents, claims, attention, and working folders', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlbd-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    assert.deepEqual((await rpc('cli_board', { cwd: root })).agents, []);
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'work on it' }, b.token);
    await rpc('check_edit', { path: path.join(root, 'a.ts') }, b.token);
    const s = await rpc('cli_board', { cwd: root });
    assert.equal(s.agents.length, 1);
    assert.equal(s.agents[0].task, 'work on it');
    assert.equal(s.agents[0].turn, 1);
    assert.equal(s.agents[0].pane.id, '%1');
    assert.equal(s.claims[0].pattern, 'a.ts');
    assert.deepEqual(s.attention, []);
    assert.equal(s.projects[0].root, root);
    assert.equal(s.projects[0].agents, 1);
    // the gate gives up: that is now something the developer must look at
    fs.mkdirSync(path.join(root, '.zrun'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'test', run: 'false', on: 'turn' }], gateRetries: 0 }));
    await rpc('gate_report', { failed: ['test'] }, b.token);
    const s2 = await rpc('cli_board', { cwd: root });
    assert.equal(s2.attention[0].level, 'now');
    assert.match(s2.attention[0].text, /test/);
  } finally {
    await d.close();
  }
});

test('multiplexer layout: board window first, agents window beside it, lands on the agents', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zlmx-'));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const eng = new FakeEngine();
  await startTerm(tmp, ['claude', 'codex'], eng, { open: () => true });
  const s = eng.spawned;
  assert.equal(s[0]!.newWindow, 'board');
  assert.match(s[0]!.command, / board$/);
  assert.equal(s[1]!.newWindow, 'agents');
  assert.equal(s[2]!.window, 'agents');
  assert.equal(s[2]!.split, 'left', 'new panes open on the left');
  assert.ok(s[2]!.from, 'the second agent splits from the first');
  assert.equal(eng.configured.length, 1);
  assert.match(eng.selected[0]!, /:agents$/);
});

const tmuxOk = new TmuxEngine('/nonexistent').available().ok;
test('real tmux: windows, split into a named window, focus, configure', { skip: !tmuxOk }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlmw-'));
  const eng = new TmuxEngine(path.join(dir, 't.sock'));
  try {
    const board = eng.spawn({ session: 'm1', cwd: dir, newWindow: 'board', command: 'cat' });
    const a1 = eng.spawn({ session: 'm1', cwd: dir, newWindow: 'agents', command: 'cat' });
    const a2 = eng.spawn({ session: 'm1', cwd: dir, window: 'agents', from: a1, split: 'right', command: 'cat' });
    const r = eng.spawn({ session: 'm1', cwd: dir, window: 'agents', split: 'down', detached: true, command: 'cat' });
    assert.equal(new Set([board, a1, a2, r]).size, 4);
    const out = execFileSync('tmux', ['-S', path.join(dir, 't.sock'), 'list-panes', '-s', '-t', '=m1', '-F', '#{window_name}:#{pane_id}'], { encoding: 'utf8' });
    const byWin = (w: string) => out.split('\n').filter((l) => l.startsWith(`${w}:`)).length;
    assert.equal(byWin('board'), 1);
    assert.equal(byWin('agents'), 3, 'splits stayed in the agents window');
    eng.configureSession('m1');
    eng.selectWindow('m1', 'agents');
    eng.focus(board);
    const wins = execFileSync('tmux', ['-S', path.join(dir, 't.sock'), 'list-windows', '-t', '=m1', '-F', '#{window_active} #{window_name}'], { encoding: 'utf8' });
    assert.match(wins, /^1 board$/m, 'focus() brought the board window to the front');
    eng.focus(a2);
    const wins2 = execFileSync('tmux', ['-S', path.join(dir, 't.sock'), 'list-windows', '-t', '=m1', '-F', '#{window_active} #{window_name}'], { encoding: 'utf8' });
    assert.match(wins2, /^1 agents$/m);
    assert.match(eng.attachCommand('m1'), /attach-session/);
  } finally {
    eng.killServer();
  }
});

import { matchCommands, splitKeys } from '../../src/board/view.js';

test('board actions: h hands off to the other agent, x releases, w opens the rewind picker', () => {
  const st = state();
  const k = (v: ReturnType<typeof initialView>, key: string, checkpoints: string[] = []) => reduce(v, key, { state: st, files: [], checkpoints });
  assert.deepEqual(k(initialView(), 'h').action, { type: 'cli', args: ['handoff', 'codex'], label: 'handoff to codex' });
  const codex = state({ agents: [agent({ agent: 'codex' })] });
  assert.deepEqual(reduce(initialView(), 'h', { state: codex, files: [] }).action, { type: 'cli', args: ['handoff', 'claude'], label: 'handoff to claude' });
  assert.deepEqual(k(initialView(), 'x').action, { type: 'cli', args: ['release'], label: 'release claims' });
  assert.equal(k(initialView(), 'w').view.mode, 'rewind');
});

test('rewind flow: pick, preview, confirm with y, anything else goes back', () => {
  const st = state();
  const ctx = (checkpoints: string[]) => ({ state: st, files: [], checkpoints });
  let v = reduce(initialView(), 'w', ctx(['c1', 'c2'])).view;
  v = reduce(v, 'j', ctx(['c1', 'c2'])).view;
  assert.equal(v.ckSel, 1);
  let r = reduce(v, '\r', ctx(['c1', 'c2']));
  assert.deepEqual(r.action, { type: 'rewind_plan', id: 'c2' });
  assert.equal(r.view.mode, 'confirm');
  // y without a preview does nothing; with one it applies
  assert.equal(reduce(r.view, 'y', ctx([])).action.type, 'none');
  const withPreview = { ...r.view, preview: { id: 'c2', restore: ['a.ts'], remove: [] } };
  assert.deepEqual(reduce(withPreview, 'y', ctx([])).action, { type: 'rewind_apply', id: 'c2' });
  assert.equal(reduce(withPreview, 'n', ctx([])).view.mode, 'rewind');
  assert.equal(reduce({ ...withPreview, preview: { id: 'c2', restore: [], remove: [], error: 'x' } }, 'y', ctx([])).action.type, 'none');
  assert.equal(reduce(initialView(), 'w', ctx([])).view.mode, 'rewind');
  assert.match(reduce({ ...initialView(), mode: 'rewind' }, '\r', ctx([])).view.message, /no checkpoints/);
  assert.equal(reduce({ ...initialView(), mode: 'rewind' }, '\u001b', ctx([])).view.mode, 'normal');
});

test('palette: type to filter, run a command, escape closes', () => {
  const ctx = { state: state(), files: [] as never[] };
  assert.ok(matchCommands('codex').some((c) => c.id === 'handoff-codex'));
  assert.ok(matchCommands('review auto').length >= 2);
  assert.equal(matchCommands('zzzz').length, 0);
  let v = reduce(initialView(), ':', ctx).view;
  assert.equal(v.mode, 'palette');
  for (const ch of 'skip') v = reduce(v, ch, ctx).view;
  assert.equal(v.query, 'skip');
  let r = reduce(v, '\r', ctx);
  assert.deepEqual(r.action, { type: 'cli', args: ['review', 'skip'], label: 'Waive review of the current changes (commits pass)' });
  assert.equal(r.view.mode, 'normal');
  v = reduce(reduce(initialView(), ':', ctx).view, 'r', ctx).view;
  v = reduce(v, 'e', ctx).view;
  v = reduce(v, 'v', ctx).view;
  assert.equal(reduce(v, '\u007f', ctx).view.query, 're');
  // built-ins
  v = reduce(reduce(initialView(), ':', ctx).view, 'r', ctx).view;
  for (const ch of 'ewind') v = reduce(v, ch, ctx).view;
  assert.equal(reduce(v, '\r', ctx).view.mode, 'rewind');
  v = reduce(initialView(), ':', ctx).view;
  for (const ch of 'review now') v = reduce(v, ch, ctx).view;
  assert.equal(reduce(v, '\r', ctx).action.type, 'review');
  assert.equal(reduce(reduce(initialView(), ':', ctx).view, '\u001b', ctx).view.mode, 'normal');
  // output overlay closes on any key
  assert.equal(reduce({ ...initialView(), mode: 'output', output: ['x'] }, 'a', ctx).view.mode, 'normal');
});

test('render: palette, rewind picker, preview and output overlays', () => {
  const st = state();
  const size = { cols: 80, rows: 24 };
  const pal = renderScreen(st, { ...initialView(), mode: 'palette', query: 'rev' }, [], size, false).join('\n');
  assert.match(pal, /COMMAND rev/);
  assert.match(pal, /Review the latest change now/);
  assert.doesNotMatch(pal, /Hand the work off to Codex/);
  const rw = renderScreen(st, { ...initialView(), mode: 'rewind' }, [], size, false, { checkpoints: [{ id: 'c1', at: Date.now() - 120_000, label: 'claude#aaaa', note: 'add login' }] }).join('\n');
  assert.match(rw, /REWIND/);
  assert.match(rw, /claude#aaaa\s+add login/);
  const pv = renderScreen(st, { ...initialView(), mode: 'confirm', preview: { id: 'c1', restore: ['a.ts'], remove: ['n.ts'] } }, [], size, false).join('\n');
  assert.match(pv, /restore\s+a\.ts/);
  assert.match(pv, /delete\s+n\.ts/);
  assert.match(pv, /y apply the rewind/);
  const out = renderScreen(st, { ...initialView(), mode: 'output', output: ['zrun report', '', 'line'] }, [], size, false).join('\n');
  assert.match(out, /zrun report/);
  assert.ok(renderScreen(st, { ...initialView(), mode: 'palette' }, [], size, false).every((l) => visible(l) <= 80));
});

test('keys: a fast chunk is split into single keys, escape sequences stay whole', () => {
  assert.deepEqual(splitKeys('status'), ['s', 't', 'a', 't', 'u', 's']);
  assert.deepEqual(splitKeys('j\u001b[Bk'), ['j', '\u001b[B', 'k']);
  assert.deepEqual(splitKeys('\r'), ['\r']);
  assert.deepEqual(splitKeys(':rev\r'), [':', 'r', 'e', 'v', '\r']);
});

test('attention: two builders in one tree get a soon-level pointer to workspaces; workspaces or mode never silence it', () => {
  const ctx = { maxRounds: 2, lastVerdict: () => undefined, budgetOver: () => false, workspaceMode: 'auto' as const };
  const two = [agent({ id: 'a', label: 'claude#aaaa' }), agent({ id: 'b', label: 'codex#bbbb' })];
  const items = computeAttention(two, ctx);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.level, 'soon');
  assert.match(items[0]!.text, /shares the working tree with claude#aaaa/);
  assert.equal(computeAttention(two, { ...ctx, workspaceMode: 'never' }).length, 0);
  assert.equal(computeAttention([two[0]!, { ...two[1]!, workspace: 'codex' }], ctx).length, 0);
});

test('term with two builders (even the same agent) gives each its own, differently named workspace', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlmx2-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
  g('add', '-A'); g('commit', '-qm', 'init');
  const eng = new FakeEngine();
  await startTerm(repo, ['claude', 'claude', 'codex'], eng, { open: () => true });
  const cmds = eng.spawned.filter((s) => s.window === 'agents' || s.newWindow === 'agents').map((s) => s.command);
  assert.match(cmds[0]!, /--workspace=claude /);
  assert.match(cmds[1]!, /--workspace=claude-2 /);
  assert.match(cmds[2]!, /--workspace=codex /);
  // a single agent stays in the main tree
  const eng2 = new FakeEngine();
  await startTerm(fs.mkdtempSync(path.join(os.tmpdir(), 'zlmx3-')), ['claude'], eng2, { open: () => true });
  assert.doesNotMatch(eng2.spawned.find((s) => s.newWindow === 'agents')!.command, /--workspace/);
});

test('a repository with no commits: workspaces are skipped with a clear message instead of agents crashing', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlmx4-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
  const eng = new FakeEngine();
  await startTerm(repo, ['claude', 'claude'], eng, { open: () => true });
  assert.ok(eng.spawned.filter((s) => s.window === 'agents' || s.newWindow === 'agents').every((s) => !/--workspace/.test(s.command)), 'both agents share the tree');
  assert.throws(() => createWorkspace(repo, 'x'), /none yet/);
});

test('board: a NEEDS YOU item offers one-key decisions that run the matching command', () => {
  const st = state({ attention: [{ level: 'now', who: 'claude#aaaa', text: 'review round limit reached (2); findings are still open', hint: 'you decide', actions: [{ key: 's', label: 'waive the review', args: ['review', 'skip'] }, { key: 'c', label: 'one more review round', args: ['review', 'now'] }] }] });
  const ctx = { state: st, files: [], checkpoints: [] };
  const r = reduce(initialView(), 's', ctx);
  assert.deepEqual(r.action, { type: 'cli', args: ['review', 'skip'], label: 'waive the review' });
  assert.deepEqual(reduce(initialView(), 'c', ctx).action, { type: 'cli', args: ['review', 'now'], label: 'one more review round' });
  // the keys are shown under the selected item
  assert.match(renderScreen(st, initialView(), [], { cols: 120, rows: 24 }, false).join('\n'), /s waive the review.*c one more review round/);
  // with an agent selected instead, the keys do nothing
  const onAgent = { ...initialView(), sel: 1 };
  assert.equal(reduce(onAgent, 's', ctx).action.type, 'none');
});

test('board: l and v on an agent row that has a workspace land or check it', () => {
  const st = state({ agents: [agent({ workspace: 'claude-2' })] });
  const ctx = { state: st, files: [], checkpoints: [] };
  assert.deepEqual(reduce(initialView(), 'l', ctx).action, { type: 'cli', args: ['integrate', 'claude-2', '--commit'], label: 'land claude-2' });
  assert.deepEqual(reduce(initialView(), 'v', ctx).action, { type: 'cli', args: ['integrate', 'claude-2', '--check'], label: 'check claude-2' });
  assert.match(renderScreen(st, initialView(), [], { cols: 120, rows: 24 }, false).join('\n'), /l land · v check/);
  assert.equal(reduce(initialView(), 'l', { ...ctx, state: state({ agents: [agent()] }) }).action.type, 'none');
});

test('a self-reporting agent (zrun code) shows what it asks on the board while it waits, and stops showing it once answered', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-ask-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'zrun-code', cwd: root, role: 'builder' });
    await rpc('prompt_context', { prompt: 'add rate limiting' }, b.token);
    assert.deepEqual((await rpc('cli_board', { cwd: root })).attention, []);
    await rpc('signal', { kind: 'asking', text: 'install: npm install left-pad' }, b.token);
    const s = await rpc('cli_board', { cwd: root });
    assert.equal(s.agents[0].agent, 'zrun-code');
    assert.equal(s.agents[0].waiting, true);
    assert.equal(s.attention[0].level, 'now');
    assert.match(s.attention[0].text, /install: npm install left-pad/);
    await rpc('signal', { kind: 'answered' }, b.token);
    const s2 = await rpc('cli_board', { cwd: root });
    assert.equal(s2.agents[0].waiting, false);
    assert.deepEqual(s2.attention, []);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
