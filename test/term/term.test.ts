import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { currentPane } from '../../src/agents/run.js';
import { TermMonitor, renderBadge } from '../../src/term/monitor.js';
import { TmuxEngine, parseTmuxVersion } from '../../src/term/tmux.js';
import { analyzeOutput } from '../../src/term/watchers.js';
import { FakeEngine } from '../helpers/fake-engine.js';

test('watchers read limits and prompts from the end of the screen only', () => {
  assert.equal(analyzeOutput('work...\nYou have reached your usage limit. Resets at 5pm').limit, true);
  assert.equal(analyzeOutput('Do you want to proceed? (y/n)').waiting, true);
  const old = 'rate limit exceeded\n' + 'ok\n'.repeat(30);
  assert.equal(analyzeOutput(old).limit, false, 'old output is history');
  assert.equal(analyzeOutput('all tests pass\n$ ').waiting, false);
});

test('tmux version parsing and pane discovery from env', () => {
  assert.deepEqual(parseTmuxVersion('tmux 3.2a'), { major: 3, minor: 2 });
  assert.deepEqual(parseTmuxVersion('tmux next-3.5'), { major: 3, minor: 5 });
  assert.deepEqual(currentPane({ TMUX: '/tmp/s.sock,123,0', TMUX_PANE: '%4' }), { socket: '/tmp/s.sock', id: '%4' });
  assert.equal(currentPane({}), undefined);
});

test('monitor: output changes count as activity, limit and waiting are flagged, badge is set', () => {
  const eng = new FakeEngine();
  let t = 1000;
  const mon = new TermMonitor(() => eng, () => t);
  const s: any = { id: 's_ab12', agent: 'claude', projectId: 'p', pane: { socket: 'x', id: '%1' } };
  eng.screens.set('%1', 'thinking...');
  mon.tick([s], () => []);
  assert.equal(s.lastActivity, 1000);
  t = 5000;
  mon.tick([s], () => []);
  assert.equal(s.lastActivity, 1000, 'unchanged screen is not activity');
  eng.screens.set('%1', 'Continue? (y/n)');
  t = 6000;
  mon.tick([s], () => []);
  assert.equal(s.lastActivity, 6000);
  assert.equal(s.waiting, true);
  eng.screens.set('%1', 'Your usage limit was reached');
  mon.tick([s], () => []);
  assert.equal(s.limitHit, true);
  assert.match(eng.status.get('%1')!, /LIMIT/);
  assert.match(renderBadge([s], [{ projectId: 'p', pattern: 'a.ts', owner: 's_ab12', ownerLabel: 'x', intent: '', expiresAt: 9e9 }]), /1f/);
});

test('daemon: registered pane is logged and monitored; live handoff pastes into the target pane', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlt-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const socket = path.join(tmp, 's.sock');
  const eng = new FakeEngine();
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 50 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const oldHome = process.env.ZRUN_HOME;
  process.env.ZRUN_HOME = tmp;
  try {
    const a = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    const b = await rpc('register', { agent: 'codex', cwd: root, pane: { socket: 'x', id: '%2' } });
    assert.ok(eng.logs.get('%1')?.endsWith('.log'));
    await rpc('state_put', { state: { goal: 'ship', status: 'in_progress', plan: [], next_action: 'go' } }, a.token);

    const r = await rpc('cli_handoff_live', { cwd: root, to: 'codex' });
    assert.equal(r.delivered, true);
    assert.equal(eng.pasted[0]!.pane, '%2');
    assert.equal(eng.pasted[0]!.enter, true);
    assert.ok(eng.pasted[0]!.text.includes('ship'));

    assert.equal((await rpc('cli_handoff_live', { cwd: root, to: 'claude' })).delivered, true);
    await rpc('end', {}, b.token);
    assert.equal((await rpc('cli_handoff_live', { cwd: root, to: 'codex' })).delivered, false);

    eng.screens.set('%1', 'usage limit reached');
    await new Promise((res) => setTimeout(res, 200));
    assert.equal((await rpc('offer_check', {}, a.token)).offer.reason, 'limit');
  } finally {
    process.env.ZRUN_HOME = oldHome;
    if (oldHome === undefined) delete process.env.ZRUN_HOME;
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const tmuxOk = new TmuxEngine('/nonexistent').available().ok;

test('real tmux: spawn, capture, send, paste, log, status', { skip: !tmuxOk }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zlx-'));
  const eng = new TmuxEngine(path.join(dir, 't.sock'));
  try {
    assert.equal(eng.hasSession('s1'), false);
    const p1 = eng.spawn({ session: 's1', cwd: dir, command: "sh -c 'echo hello-zrun; cat'" });
    const p2 = eng.spawn({ session: 's1', cwd: dir, command: 'cat', split: 'right', env: { ZL_TEST: 'yes' } });
    assert.match(p1, /^%\d+$/);
    assert.notEqual(p1, p2);
    assert.equal(eng.hasSession('s1'), true);
    assert.equal(eng.list('s1').length, 2);

    const wait = async (fn: () => boolean) => { for (let i = 0; i < 40 && !fn(); i++) await new Promise((r) => setTimeout(r, 50)); };
    await wait(() => eng.capture(p1, 20).includes('hello-zrun'));
    assert.ok(eng.capture(p1, 20).includes('hello-zrun'));

    const log = path.join(dir, 'pane.log');
    eng.logTo(p2, log);
    eng.send(p2, 'typed-text', true);
    eng.paste(p2, 'line one\nline two', true);
    await wait(() => eng.capture(p2, 20).includes('line two'));
    const screen = eng.capture(p2, 20);
    assert.ok(screen.includes('typed-text'), screen);
    assert.ok(screen.includes('line one') && screen.includes('line two'), screen);
    await wait(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('typed-text'));
    assert.ok(fs.readFileSync(log, 'utf8').includes('typed-text'));

    eng.setStatus(p1, 'zrun | claude#ab12 2f');
    eng.kill(p2);
    assert.equal(eng.list('s1').length, 1);
  } finally {
    eng.killServer();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

import { detectOpener, openerScript } from '../../src/term/window.js';

test('window: new tab/window opener is chosen from the terminal program', () => {
  assert.equal(detectOpener({ TERM_PROGRAM: 'iTerm.app' }, 'darwin'), 'iterm');
  assert.equal(detectOpener({ TERM_PROGRAM: 'Apple_Terminal' }, 'darwin'), 'terminal');
  assert.equal(detectOpener({ TERM_PROGRAM: 'iTerm.app' }, 'linux'), null);
  assert.equal(detectOpener({}, 'darwin'), null);
  assert.match(openerScript('iterm', 'tmux -S "a" attach'), /create tab with default profile command "tmux -S \\"a\\" attach"/);
  assert.match(openerScript('terminal', 'x'), /do script "x"/);
});

test('term: opens a separate terminal unless --here, and falls back to attaching', async () => {
  const { startTerm } = await import('../../src/term/session.js');
  process.env.ZRUN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'zlterm-'));
  const eng = new FakeEngine();
  let opened = '';
  const code = await startTerm(process.cwd(), ['claude'], eng, { open: (c) => ((opened = c), true) });
  assert.equal(code, 0);
  assert.match(opened, /^attach zrun-/);
  let called = false;
  await startTerm(process.cwd(), ['claude'], eng, { here: true, open: () => ((called = true), true) });
  assert.equal(called, false);
});

test('spawn code: the pane command quotes every argument so a task with quotes, spaces and $ reaches zrun code intact', async () => {
  const { execFileSync } = await import('node:child_process');
  const { codeCommand, shellQuote } = await import('../../src/term/session.js');
  const args = ['fix the "login" bug; it\'s $HOME related', '--scope', 'src/auth,tests/auth', '--check', 'npm test'];
  const cmd = codeCommand('code-2', args);
  assert.match(cmd, / run --workspace=code-2 code /);
  assert.match(codeCommand(undefined, ['x']), / run code 'x'$/);
  // run the quoted words through a real shell and compare what it hands over
  const out = execFileSync('sh', ['-c', `printf '%s\\n' ${args.map(shellQuote).join(' ')}`], { encoding: 'utf8' }).split('\n').slice(0, -1);
  assert.deepEqual(out, args);
});
