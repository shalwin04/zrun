import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyAutonomy } from '../../src/core/autonomy.js';
import { setConfig } from '../../src/core/config.js';
import { termSessionName } from '../../src/term/session.js';
import { TmuxEngine } from '../../src/term/tmux.js';
import { lastToolName, lastUserText, startMockApi, systemText, type Block } from './mock-api.js';

/**
 * Phase A, full loop with two REAL Claude Code TUIs in real tmux panes, driven by a scripted API:
 * builder edits, the review opens a reviewer pane by itself, the reviewer submits findings through the
 * zrun MCP tool, the findings are typed into the builder, the builder fixes, the reviewer approves.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../../src/cli.js');
const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
const tmuxOk = new TmuxEngine('/nonexistent').available().ok;

async function waitFor<T>(what: string, fn: () => T | undefined | false, ms = 60_000, onFail?: () => string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}${onFail ? `\n${onFail()}` : ''}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const BAD = 'export const g = 2;\n';
const GOOD = 'export const g = 3;\n';
const KEY = 'sk-ant-fake-key-abcdefghijklmnopqrstuvwxyz';


type Reply = (req: any) => Block[];

interface Rig {
  proj: string;
  feature: string;
  events: () => any[];
  zrun: (...a: string[]) => ReturnType<typeof spawnSync>;
  start: () => Promise<string>;
  engine: TmuxEngine;
  another: () => Promise<string>;
  screen: () => string;
  finish: () => Promise<void>;
  api: Awaited<ReturnType<typeof startMockApi>>;
}

/** A throwaway project, a scripted API, and a real tmux server whose panes inherit the fake HOME and API url. */
async function rig(reply: Reply, configure: (proj: string) => void): Promise<Rig> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlpipe-')));
  const proj = path.join(tmp, 'proj');
  const home = path.join(tmp, 'zhome');
  const fakeHome = path.join(tmp, 'h');
  const tmuxSock = path.join(tmp, 't.sock');
  fs.mkdirSync(proj);
  fs.mkdirSync(fakeHome);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: proj, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(proj, 'README.txt'), 'hi\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  // first-run dialogs of the real TUI: onboarding, API key approval, folder trust
  fs.writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: { [proj]: { hasTrustDialogAccepted: true } } }));
  const api = await startMockApi(reply);
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: fakeHome, ZRUN_HOME: home, ZRUN_TMUX_SOCKET: tmuxSock, ZRUN_NO_SETUP: '1', ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: KEY, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', TERM: 'xterm-256color' });
  configure(proj);
  const engine = new TmuxEngine(tmuxSock);
  const zrun = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { cwd: proj, encoding: 'utf8' });
  const events = () => {
    const files: string[] = [];
    const walk = (d: string) => fs.existsSync(d) && fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name === 'runlog.jsonl' && files.push(path.join(d, e.name))));
    walk(home);
    return files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  };
  let builder = '';
  const screen = () => `--- builder ---\n${builder ? engine.capture(builder, 40) : ''}\n--- log ---\n${events().map((e) => `${e.kind}:${e.verdict ?? e.what ?? ''}`).join(' ')}`;
  const start = async () => {
    builder = engine.spawn({ session: termSessionName(proj), cwd: proj, command: `'${process.execPath}' '${cli}' run claude --dangerously-skip-permissions` });
    await waitFor('builder TUI ready', () => /❯/.test(engine.capture(builder, 40)), 60_000, screen);
    return builder;
  };
  const finish = async () => {
    Object.keys(process.env).forEach((k) => !(k in saved) && delete process.env[k]);
    Object.assign(process.env, saved);
    zrun('daemon', 'stop');
    engine.killServer();
    await api.close();
  };
  const another = async () => {
    const id = engine.spawn({ session: termSessionName(proj), cwd: proj, command: `'${process.execPath}' '${cli}' run claude --dangerously-skip-permissions`, split: 'down' });
    await waitFor('second builder TUI ready', () => /❯/.test(engine.capture(id, 40)), 60_000, screen);
    return id;
  };
  (rig as any).engine = engine;
  return { proj, feature: path.join(proj, 'feature.ts'), events, zrun, start, engine, another, screen, finish, api };
}

const call = (name: string, input: Record<string, unknown>): Block[] => [{ type: 'tool_use', name, input }];
const text = (t: string): Block[] => [{ type: 'text', text: t }];
const STATE = { goal: 'add feature', status: 'in_progress', plan: [{ step: 'write', state: 'done' }], next_action: 'wait for review' };

/** Names of the tools this session called since its last user message matching `re`. */
function toolsSince(req: any, re: RegExp): string[] {
  const msgs: any[] = req.messages ?? [];
  let from = -1;
  msgs.forEach((m, i) => {
    if (m.role !== 'user') return;
    const t = typeof m.content === 'string' ? m.content : (m.content ?? []).map((c: any) => (c.type === 'text' ? c.text : '')).join('\n');
    if (re.test(t)) from = i;
  });
  const out: string[] = [];
  for (const m of msgs.slice(from + 1)) for (const c of Array.isArray(m.content) ? m.content : []) if (c.type === 'tool_use') out.push(c.name);
  return out;
}

function builderReply(feature: string, fixOn: RegExp): Reply {
  return (req) => {
    const said = lastUserText(req);
    const tool = lastToolName(req);
    if (fixOn.test(said) && tool === undefined) return call('Write', { file_path: feature, content: GOOD });
    if (/add the feature/.test(said) && tool === undefined) return call('Write', { file_path: feature, content: BAD });
    if (/update_state/.test(said) && tool === undefined) return call('mcp__zrun__update_state', { state: STATE });
    if (tool === 'Write') return text('feature written');
    if (tool === 'mcp__zrun__update_state') return text('state saved');
    return text('ok');
  };
}

test(
  'real claude x2 in tmux: edit, auto-spawned reviewer, findings back to the builder, fix',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 240_000 },
  async () => {
    let feature = '';
    const builder = (req: any) => builderReply(feature, /Review by/)(req);
    const r = await rig(
      (req) => {
        if (/You are the reviewer/.test(systemText(req))) {
          if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_review', { verdict: 'changes', findings: [{ file: 'feature.ts', line: 1, severity: 'blocker', text: 'g must be 3' }] });
          return text(lastToolName(req) === 'mcp__zrun__submit_review' ? 'review submitted' : 'waiting');
        }
        return builder(req);
      },
      (proj) => {
        setConfig('review.mode', 'turn', 'global', proj);
        setConfig('review.minLines', '0', 'global', proj);
        setConfig('review.wake', 'paste', 'global', proj);
      },
    );
    feature = r.feature;
    try {
      const pane = await r.start();
      ((rig as any).engine as TmuxEngine).paste(pane, 'please add the feature', true);
      await waitFor('feature written', () => fs.existsSync(feature) && fs.readFileSync(feature, 'utf8') === BAD, 60_000, r.screen);
      await waitFor('reviewer verdict logged', () => r.events().find((e) => e.kind === 'review' && e.verdict === 'changes'), 120_000, r.screen);
      await waitFor('builder fixed after the findings', () => fs.readFileSync(feature, 'utf8') === GOOD, 90_000, r.screen);
      assert.match(r.zrun('review', 'status').stdout as string, /changes|approve|round/i);
      assert.ok(r.events().some((e) => e.kind === 'turn_end'), 'turns were recorded');
      assert.ok(r.api.requests.some((q) => /You are the reviewer/.test(systemText(q))), 'a real reviewer session ran');
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude x3 in tmux: tester writes tests (only under test paths), a failure goes back, fix, tests pass, then review approves',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 300_000 },
  async () => {
    let feature = '';
    const builder = (req: any) => builderReply(feature, /wrote tests for your change/)(req);
    const r = await rig(
      (req) => {
        const sys = systemText(req);
        if (/You are the tester/.test(sys)) {
          const round = Number(/Test request \(round (\d)/.exec(lastUserText(req))?.[1] ?? '0');
          const used = toolsSince(req, /Test request/);
          // the round's request is the latest user text only until the first tool result arrives, so read the round from the conversation
          const msgs = JSON.stringify(req.messages ?? []);
          const rounds = [...msgs.matchAll(/Test request \(round (\d)/g)].map((m) => Number(m[1]));
          const cur = round || rounds[rounds.length - 1] || 1;
          if (used.length === 0) return call('Write', { file_path: r_feature(), content: 'tampered' }); // must be refused: not a test path
          if (used.length === 1) return call('Write', { file_path: path.join(path.dirname(r_feature()), 'test', 'feature.test.ts'), content: `// round ${cur}\n` });
          if (used.length === 2) return call('mcp__zrun__submit_tests', cur === 1 ? { verdict: 'fail', summary: 'g is wrong', files: ['test/feature.test.ts'], failures: [{ test: 'g is 3', message: 'expected 3, got 2' }] } : { verdict: 'pass', summary: 'ok', files: ['test/feature.test.ts'] });
          return text('tests submitted');
        }
        if (/You are the reviewer/.test(sys)) {
          if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_review', { verdict: 'approve' });
          return text('done');
        }
        return builder(req);
      },
      (proj) => {
        applyAutonomy('autonomous', 'global', proj);
        setConfig('review.minLines', '0', 'global', proj);
        setConfig('review.wake', 'paste', 'global', proj);
      },
    );
    feature = r.feature;
    function r_feature() { return feature; }
    try {
      const pane = await r.start();
      ((rig as any).engine as TmuxEngine).paste(pane, 'please add the feature', true);
      await waitFor('tester reported a failure', () => r.events().find((e) => e.kind === 'tests' && e.verdict === 'fail'), 150_000, r.screen);
      await waitFor('builder fixed after the failing test', () => fs.readFileSync(feature, 'utf8') === GOOD, 90_000, r.screen);
      await waitFor('tests pass on the second round', () => r.events().find((e) => e.kind === 'tests' && e.verdict === 'pass'), 150_000, r.screen);
      await waitFor('review approves after the tests', () => r.events().find((e) => e.kind === 'review' && e.verdict === 'approve'), 150_000, r.screen);
      assert.equal(fs.readFileSync(feature, 'utf8'), GOOD, 'the tester never changed the code under test');
      assert.ok(fs.existsSync(path.join(r.proj, 'test', 'feature.test.ts')), 'the tester wrote its test file under test/');
      assert.ok(r.events().some((e) => e.kind === 'block' && e.what === 'edit'), 'the tester edit outside the test paths was refused');
      const ev = r.events().filter((e) => e.kind === 'tests' || e.kind === 'review');
      const lastTests = ev.map((e) => e.kind).lastIndexOf('tests');
      const approve = ev.findIndex((e) => e.kind === 'review' && e.verdict === 'approve');
      assert.ok(approve > lastTests, 'every test round finishes before review approves');
    } finally {
      await r.finish();
    }
  },
);

const whoAmI = (req: any) => {
  for (const m of req.messages ?? []) {
    const t = typeof m.content === 'string' ? m.content : (m.content ?? []).map((c: any) => (c.type === 'text' ? c.text : '')).join('\n');
    const hit = /^agent([AB]) /m.exec(t);
    if (m.role === 'user' && hit) return hit[1];
  }
  return '?';
};

test(
  'real claude x2 builders: the second is refused a file the first holds, and told who holds it',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 200_000 },
  async () => {
    let shared = '';
    const r = await rig(
      (req) => {
        const tool = lastToolName(req);
        const who = whoAmI(req);
        if (who === 'A') {
          if (tool === undefined) return call('mcp__zrun__claim', { pattern: 'shared.ts', intent: 'rewriting shared.ts', ttl_seconds: 300 });
          return text('claimed');
        }
        if (who === 'B') {
          if (tool === undefined) return call('Write', { file_path: shared, content: 'from B\n' });
          return text('blocked, will wait');
        }
        return text('ok');
      },
      () => {},
    );
    shared = path.join(r.proj, 'shared.ts');
    try {
      const a = await r.start();
      r.engine.paste(a, 'agentA take shared.ts', true);
      await waitFor('A holds the claim', () => /shared\.ts/.test(r.zrun('claims').stdout as string), 60_000, r.screen);
      const b = await r.another();
      r.engine.paste(b, 'agentB edit shared.ts', true);
      await waitFor('B was blocked', () => r.events().find((e) => e.kind === 'block' && e.what === 'claim'), 60_000, r.screen);
      assert.equal(fs.existsSync(shared), false, 'B did not write the file');
      const seen = JSON.stringify(r.api.requests[r.api.requests.length - 1]?.messages ?? []);
      assert.match(seen, /claude#/, 'the refusal named the holder');
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude: git commit waits for review (commit gate), and goes through once the review approves',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 240_000 },
  async () => {
    let feature = '';
    const r = await rig(
      (req) => {
        const sys = systemText(req);
        if (/You are the reviewer/.test(sys)) {
          if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_review', { verdict: 'approve' });
          return text('done');
        }
        const said = lastUserText(req);
        const tool = lastToolName(req);
        const msgs = JSON.stringify(req.messages ?? []);
        if (tool === undefined && /add the feature/.test(said)) return call('Write', { file_path: feature, content: BAD });
        if (tool === undefined && /update_state/.test(said)) return call('mcp__zrun__update_state', { state: STATE });
        if (tool === undefined && /commit it/.test(said)) return call('Bash', { command: 'git add -A && git commit -qm feat', description: 'commit' });
        if (tool === 'Write') return text('written');
        if (tool === 'mcp__zrun__update_state') return text('saved');
        if (tool === 'Bash') return text(/commit it/.test(msgs) ? 'commit attempted' : 'ok');
        return text('ok');
      },
      (proj) => {
        setConfig('review.mode', 'commit', 'global', proj);
        setConfig('review.commitGate', 'block', 'global', proj);
        setConfig('review.minLines', '0', 'global', proj);
      },
    );
    feature = r.feature;
    const commits = () => execFileSync('git', ['log', '--oneline'], { cwd: r.proj, encoding: 'utf8' }).trim().split('\n').length;
    try {
      const a = await r.start();
      r.engine.paste(a, 'please add the feature', true);
      await waitFor('feature written', () => fs.existsSync(feature), 60_000, r.screen);
      await waitFor('turn recorded', () => r.events().find((e) => e.kind === 'turn_end'), 60_000, r.screen);
      r.engine.paste(a, 'now commit it', true);
      await waitFor('commit blocked by the gate', () => r.events().find((e) => e.kind === 'block' && e.what === 'commit'), 60_000, r.screen);
      assert.equal(commits(), 1, 'no commit while the review is outstanding');
      assert.equal(r.zrun('review', 'now').status, 0);
      await waitFor('review approved', () => r.events().find((e) => e.kind === 'review' && e.verdict === 'approve'), 120_000, r.screen);
      r.engine.paste(a, 'commit it again', true);
      await waitFor('commit went through', () => commits() === 2, 60_000, r.screen);
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude: "zrun spawn tester" opens a pane that is handed the latest change (not left blank)',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 200_000 },
  async () => {
    let feature = '';
    const r = await rig(
      (req) => {
        const sys = systemText(req);
        if (/You are the tester/.test(sys)) {
          const used = toolsSince(req, /Test request/);
          if (used.length === 0) return call('Write', { file_path: path.join(path.dirname(feature), 'test', 'feature.test.ts'), content: '// t\n' });
          if (used.length === 1) return call('mcp__zrun__submit_tests', { verdict: 'pass', summary: 'ok', files: ['test/feature.test.ts'] });
          return text('submitted');
        }
        return builderReply(feature, /never/)(req);
      },
      (proj) => {
        setConfig('review.mode', 'manual', 'global', proj);
        setConfig('tester.mode', 'off', 'global', proj);
      },
    );
    feature = r.feature;
    try {
      const pane = await r.start();
      r.engine.paste(pane, 'please add the feature', true);
      await waitFor('turn recorded', () => r.events().find((e) => e.kind === 'turn_end'), 60_000, r.screen);
      const out = r.zrun('spawn', 'tester');
      assert.equal(out.status, 0, String(out.stderr));
      assert.match(String(out.stdout), /gets the latest change/);
      await waitFor('tester reported', () => r.events().find((e) => e.kind === 'tests' && e.verdict === 'pass'), 90_000, r.screen);
      assert.ok(fs.existsSync(path.join(r.proj, 'test', 'feature.test.ts')));
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude: "zrun term claude claude" opens two builders, each in its own workspace, with no collisions',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 200_000 },
  async () => {
    const { startTerm } = await import('../../src/term/session.js');
    const r = await rig(
      (req) => {
        const who = whoAmI(req);
        const tool = lastToolName(req);
        const base = path.join(path.dirname(r_proj()), 'proj-workspaces');
        if (tool === undefined && who === 'A') return call('Write', { file_path: path.join(base, 'claude', 'a.ts'), content: 'export const a = 1;\n' });
        if (tool === undefined && who === 'B') return call('Write', { file_path: path.join(base, 'claude-2', 'b.ts'), content: 'export const b = 2;\n' });
        if (tool === undefined && /update_state/.test(lastUserText(req))) return call('mcp__zrun__update_state', { state: STATE });
        return text('ok');
      },
      () => {},
    );
    function r_proj() {
      return r.proj;
    }
    try {
      const code = await startTerm(r.proj, ['claude', 'claude'], r.engine, { open: () => true });
      assert.equal(code, 0);
      const tmuxSock = process.env.ZRUN_TMUX_SOCKET!;
      const panes = () =>
        spawnSync('tmux', ['-S', tmuxSock, 'list-panes', '-a', '-F', '#{pane_id} #{pane_start_command}'], { encoding: 'utf8' })
          .stdout.split('\n')
          .filter(Boolean)
          .map((l) => ({ id: l.split(' ')[0]!, cwd: l.split(' ').slice(1).join(' ') }));
      const wsPane = (n: string) => () => panes().find((p) => p.cwd.includes(`--workspace=${n} `) || p.cwd.endsWith(`--workspace=${n}`));
      const pa = await waitFor('first builder pane in its workspace', wsPane('claude'), 30_000, r.screen);
      const pb = await waitFor('second builder pane in its own workspace', wsPane('claude-2'), 30_000, r.screen);
      await waitFor('first TUI ready', () => /❯/.test(r.engine.capture(pa.id, 40)), 60_000, r.screen);
      await waitFor('second TUI ready', () => /❯/.test(r.engine.capture(pb.id, 40)), 60_000, r.screen);
      r.engine.paste(pa.id, 'agentA write a.ts', true);
      r.engine.paste(pb.id, 'agentB write b.ts', true);
      const base = path.join(path.dirname(r.proj), 'proj-workspaces');
      await waitFor('both files written', () => fs.existsSync(path.join(base, 'claude', 'a.ts')) && fs.existsSync(path.join(base, 'claude-2', 'b.ts')), 60_000, r.screen);
      assert.equal(fs.existsSync(path.join(r.proj, 'a.ts')), false, 'the main checkout is untouched');
      assert.equal(fs.existsSync(path.join(base, 'claude', 'b.ts')), false, 'no cross-over');
      const status = String(r.zrun('status').stdout);
      assert.equal((status.match(/claude#/g) ?? []).length >= 2, true, `both builders listed on one board: ${status}`);
      assert.equal(r.events().filter((e) => e.kind === 'session').length >= 2, true, 'both sessions registered under one project');
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude: two workspaces switch to gated by themselves, each turn is reviewed, and both changes land on the base branch on their own',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 300_000 },
  async () => {
    const { startTerm } = await import('../../src/term/session.js');
    let base = '';
    const r = await rig(
      (req) => {
        if (/You are the reviewer/.test(systemText(req))) {
          if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_review', { verdict: 'approve', findings: [] });
          return text(lastToolName(req) === 'mcp__zrun__submit_review' ? 'review submitted' : 'waiting');
        }
        const who = whoAmI(req);
        const tool = lastToolName(req);
        if (tool === undefined && who === 'A') return call('Write', { file_path: path.join(base, 'claude', 'a.ts'), content: 'export const a = 1;\n' });
        if (tool === undefined && who === 'B') return call('Write', { file_path: path.join(base, 'claude-2', 'b.ts'), content: 'export const b = 2;\n' });
        return text('ok');
      },
      (proj) => {
        setConfig('review.minLines', '0', 'global', proj);
        setConfig('review.wake', 'paste', 'global', proj);
      },
    );
    base = path.join(path.dirname(r.proj), 'proj-workspaces');
        process.env.ZRUN_AGENT_ARGS = '--dangerously-skip-permissions'; // panes started by `term` carry no flags of their own
    try {
      await startTerm(r.proj, ['claude', 'claude'], r.engine, { open: () => true });
      const tmuxSock = process.env.ZRUN_TMUX_SOCKET!;
      const panes = () =>
        spawnSync('tmux', ['-S', tmuxSock, 'list-panes', '-a', '-F', '#{pane_id} #{pane_start_command}'], { encoding: 'utf8' })
          .stdout.split('\n').filter(Boolean).map((l) => ({ id: l.split(' ')[0]!, cmd: l.split(' ').slice(1).join(' ') }));
      const wsPane = (n: string) => () => panes().find((p) => new RegExp(`--workspace=${n}(\\s|'|$)`).test(p.cmd));
      const pa = await waitFor('first builder pane', wsPane('claude'), 30_000, r.screen);
      const pb = await waitFor('second builder pane', wsPane('claude-2'), 30_000, r.screen);
      await waitFor('first TUI ready', () => /❯/.test(r.engine.capture(pa.id, 40)), 60_000, r.screen);
      await waitFor('second TUI ready', () => /❯/.test(r.engine.capture(pb.id, 40)), 60_000, r.screen);
      assert.match(String(r.zrun('autonomy').stdout), /supervised/, 'the configured level is still supervised');
      r.engine.paste(pa.id, 'agentA write a.ts', true);
      r.engine.paste(pb.id, 'agentB write b.ts', true);
      await waitFor('both reviews approved', () => r.events().filter((e) => e.kind === 'review' && e.verdict === 'approve').length >= 2, 150_000, () => `${r.screen()}\nA:\n${r.engine.capture(pa.id, 30)}\nB:\n${r.engine.capture(pb.id, 30)}\nfiles: ${fs.existsSync(base) ? JSON.stringify(fs.readdirSync(base).map((d) => [d, fs.readdirSync(path.join(base, d)).filter((x) => !x.startsWith('.'))])) : 'none'}\nboard: ${String(r.zrun('status').stdout)}`);
      const inBase = (f: string) => spawnSync('git', ['ls-files', '--', f], { cwd: r.proj, encoding: 'utf8' }).stdout.trim() === f;
      await waitFor('both changes landed on the base branch', () => inBase('a.ts') && inBase('b.ts'), 120_000, () => `${r.screen()}\n${String(r.zrun('status').stdout)}\nworkspaces:\n${String(r.zrun('workspace', 'list').stdout)}\nintegrate --check:\n${String(r.zrun('integrate', '--check').stdout)}${String(r.zrun('integrate', '--check').stderr)}\nreceipts:\n${String(r.zrun('receipts').stdout)}`);
      assert.doesNotMatch(String(r.zrun('claims').stdout), /outside edit/, 'landing is not mistaken for an IDE edit');
      assert.equal(spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: r.proj, encoding: 'utf8' }).stdout.trim(), '', 'the main checkout is clean');
    } finally {
      await r.finish();
    }
  },
);

test(
  'real claude: autonomous with two workspaces: each change is tested, then reviewed, in order, and both land on the base branch',
  { skip: (!hasClaude && 'claude is not installed') || (!tmuxOk && 'tmux 3.2+ not available'), timeout: 300_000 },
  async () => {
    const { startTerm } = await import('../../src/term/session.js');
    let base = '';
    const r = await rig(
      (req) => {
        if (/You are the tester/.test(systemText(req))) {
          if (/Test request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_tests', { verdict: 'pass', summary: 'ok', files: [] });
          return text(lastToolName(req) === 'mcp__zrun__submit_tests' ? 'tests submitted' : 'waiting');
        }
        if (/You are the reviewer/.test(systemText(req))) {
          if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) return call('mcp__zrun__submit_review', { verdict: 'approve', findings: [] });
          return text(lastToolName(req) === 'mcp__zrun__submit_review' ? 'review submitted' : 'waiting');
        }
        const who = whoAmI(req);
        const tool = lastToolName(req);
        if (tool === undefined && who === 'A') return call('Write', { file_path: path.join(base, 'claude', 'a.ts'), content: 'export const a = 1;\n' });
        if (tool === undefined && who === 'B') return call('Write', { file_path: path.join(base, 'claude-2', 'b.ts'), content: 'export const b = 2;\n' });
        return text('ok');
      },
      (proj) => {
        applyAutonomy('autonomous', 'global', proj);
        setConfig('review.minLines', '0', 'global', proj);
        setConfig('review.wake', 'paste', 'global', proj);
      },
    );
    base = path.join(path.dirname(r.proj), 'proj-workspaces');
        process.env.ZRUN_AGENT_ARGS = '--dangerously-skip-permissions'; // panes started by `term` carry no flags of their own
    try {
      await startTerm(r.proj, ['claude', 'claude'], r.engine, { open: () => true });
      const tmuxSock = process.env.ZRUN_TMUX_SOCKET!;
      const panes = () =>
        spawnSync('tmux', ['-S', tmuxSock, 'list-panes', '-a', '-F', '#{pane_id} #{pane_start_command}'], { encoding: 'utf8' })
          .stdout.split('\n').filter(Boolean).map((l) => ({ id: l.split(' ')[0]!, cmd: l.split(' ').slice(1).join(' ') }));
      const wsPane = (n: string) => () => panes().find((p) => new RegExp(`--workspace=${n}(\\s|'|$)`).test(p.cmd));
      const pa = await waitFor('first builder pane', wsPane('claude'), 30_000, r.screen);
      const pb = await waitFor('second builder pane', wsPane('claude-2'), 30_000, r.screen);
      await waitFor('first TUI ready', () => /❯/.test(r.engine.capture(pa.id, 40)), 60_000, r.screen);
      await waitFor('second TUI ready', () => /❯/.test(r.engine.capture(pb.id, 40)), 60_000, r.screen);
      r.engine.paste(pa.id, 'agentA write a.ts', true);
      r.engine.paste(pb.id, 'agentB write b.ts', true);
      await waitFor('both test runs passed', () => r.events().filter((e) => e.kind === 'tests' && e.verdict === 'pass').length >= 2, 150_000, r.screen);
      await waitFor('both reviews approved', () => r.events().filter((e) => e.kind === 'review' && e.verdict === 'approve').length >= 2, 150_000, () => `${r.screen()}\nA:\n${r.engine.capture(pa.id, 30)}\nB:\n${r.engine.capture(pb.id, 30)}\nfiles: ${fs.existsSync(base) ? JSON.stringify(fs.readdirSync(base).map((d) => [d, fs.readdirSync(path.join(base, d)).filter((x) => !x.startsWith('.'))])) : 'none'}\nboard: ${String(r.zrun('status').stdout)}`);
      const inBase = (f: string) => spawnSync('git', ['ls-files', '--', f], { cwd: r.proj, encoding: 'utf8' }).stdout.trim() === f;
      await waitFor('both changes landed on the base branch', () => inBase('a.ts') && inBase('b.ts'), 120_000, () => `${r.screen()}\n${String(r.zrun('status').stdout)}\nworkspaces:\n${String(r.zrun('workspace', 'list').stdout)}\nintegrate --check:\n${String(r.zrun('integrate', '--check').stdout)}${String(r.zrun('integrate', '--check').stderr)}\nreceipts:\n${String(r.zrun('receipts').stdout)}`);
      const usage = r.events().filter((e) => e.kind === 'usage');
      assert.ok(usage.some((e) => e.role === 'builder'), 'builder tokens were read from the agent transcript');
      assert.ok(usage.some((e) => e.role === 'reviewer' && e.for), 'reviewer tokens are attributed to the builder it reviewed');
      assert.match(String(r.zrun('receipts').stdout), /tok/, 'receipts show tokens');
      assert.match(String(r.zrun('report').stdout), /zrun tax/, 'the report shows the helpers\' share');
      assert.doesNotMatch(String(r.zrun('claims').stdout), /outside edit/, 'landing is not mistaken for an IDE edit');
      assert.equal(spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: r.proj, encoding: 'utf8' }).stdout.trim(), '', 'the main checkout is clean');
    } finally {
      await r.finish();
    }
  },
);
