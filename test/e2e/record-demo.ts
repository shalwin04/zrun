/**
 * Records a real zrun run for the website: two real Claude Code TUIs in real tmux panes, driven by zrun's
 * real hooks, daemon and review loop. Only the model is scripted (a stand-in API), so the run repeats exactly.
 *
 *   npm run build && node dist/test/e2e/record-demo.js ../zrun-web/public/demo/review-loop.json
 *
 * To record with a real model instead, run `zrun term claude` under `asciinema rec` (or any recorder) and
 * convert it; the site player reads the frame format written here.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setConfig } from '../../src/core/config.js';
import { termSessionName } from '../../src/term/session.js';
import { TmuxEngine } from '../../src/term/tmux.js';
import { lastToolName, lastUserText, startMockApi, systemText, type Block } from './mock-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../../src/cli.js');
const out = process.argv[2] ?? 'review-loop.json';
const KEY = 'sk-ant-fake-key-abcdefghijklmnopqrstuvwxyz';
const TASK = 'Add retry with backoff to the API client in src/api/client.ts';

const BAD = `export async function request(url: string, init?: RequestInit) {
  let attempt = 0;
  for (;;) {
    try {
      return await fetch(url, init);
    } catch (err) {
      attempt += 1;
      await new Promise((r) => setTimeout(r, 2 ** attempt * 100));
    }
  }
}
`;
const GOOD = BAD.replace('      attempt += 1;', '      attempt += 1;\n      if (attempt >= 5) throw err;');

const call = (name: string, input: Record<string, unknown>): Block[] => [{ type: 'tool_use', name, input }];
const text = (t: string): Block[] => [{ type: 'text', text: t }];
const STATE = { goal: 'Add retry with backoff to the API client', status: 'in_progress', plan: [{ step: 'write src/api/client.ts', state: 'done' }], next_action: 'wait for review' };

async function main() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zdemo-')));
  const proj = path.join(base, 'app');
  const fakeHome = path.join(base, 'h');
  const zhome = path.join(base, 'zhome');
  const sock = path.join(base, 't.sock');
  fs.mkdirSync(path.join(proj, 'src', 'api'), { recursive: true });
  fs.mkdirSync(fakeHome);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: proj, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 'dev@example.com'); g('config', 'user.name', 'dev');
  fs.writeFileSync(path.join(proj, 'package.json'), '{ "name": "app", "type": "module" }\n');
  fs.writeFileSync(path.join(proj, 'src', 'api', 'index.ts'), 'export * from "./client.js";\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: { [proj]: { hasTrustDialogAccepted: true } } }));

  const file = path.join(proj, 'src', 'api', 'client.ts');
  const api = await startMockApi((req) => {
    const sys = systemText(req);
    if (/You are the reviewer/.test(sys)) {
      if (/Review request/.test(lastUserText(req)) && lastToolName(req) === undefined) {
        const round2 = /Review request \(round 2/.test(lastUserText(req));
        return round2
          ? call('mcp__zrun__submit_review', { verdict: 'approve' })
          : call('mcp__zrun__submit_review', { verdict: 'changes', findings: [{ file: 'src/api/client.ts', line: 3, severity: 'blocker', text: 'The retry loop has no cap, so a server that is down is retried forever. Stop after a fixed number of attempts and rethrow.' }] });
      }
      return text(lastToolName(req) === 'mcp__zrun__submit_review' ? 'Review submitted.' : 'Waiting for a change to review.');
    }
    const said = lastUserText(req);
    const tool = lastToolName(req);
    if (/Review by/.test(said) && tool === undefined) return call('Write', { file_path: file, content: GOOD });
    if (/Add retry with backoff/.test(said) && tool === undefined) return call('Write', { file_path: file, content: BAD });
    if (/update_state/.test(said) && tool === undefined) return call('mcp__zrun__update_state', { state: STATE });
    if (tool === 'Write') return text(/attempt >= 5/.test(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') ? 'Capped the retries at 5 attempts.' : 'Added retry with exponential backoff to src/api/client.ts.');
    if (tool === 'mcp__zrun__update_state') return text('Working state saved.');
    return text('Done.');
  });

  const saved = { ...process.env };
  Object.assign(process.env, { HOME: fakeHome, ZRUN_HOME: zhome, ZRUN_TMUX_SOCKET: sock, ZRUN_NO_SETUP: '1', ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: KEY, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', TERM: 'xterm-256color' });
  setConfig('review.mode', 'turn', 'global', proj);
  setConfig('review.minLines', '0', 'global', proj);
  setConfig('review.wake', 'paste', 'global', proj);

  const engine = new TmuxEngine(sock);
  const session = termSessionName(proj);
  const tmux = (...a: string[]) => spawnSync('tmux', ['-S', sock, ...a], { encoding: 'utf8' });
  const runlog = () => {
    const files: string[] = [];
    const walk = (d: string) => fs.existsSync(d) && fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name === 'runlog.jsonl' && files.push(path.join(d, e.name))));
    walk(zhome);
    return files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  };

  const builder = engine.spawn({ session, cwd: proj, command: `'${process.execPath}' '${cli}' run claude --dangerously-skip-permissions` });
  tmux('resize-window', '-t', session, '-x', '176', '-y', '30');
  for (let i = 0; i < 300 && !/❯/.test(engine.capture(builder, 40)); i++) await new Promise((r) => setTimeout(r, 200));

  const NOISE = /Auto-update failed|claude doctor|focus-events|stop hook problem/;
  type Snap = { w: number; h: number; lines: string[] };
  type Raw = { t: number; b?: Snap; r?: Snap };
  const raws: Raw[] = [];
  const home = (s: string) => s.split(base).join('~').replace(/\/private~/g, '~');
  const snap = (id: string): Snap => {
    const meta = tmux('display-message', '-p', '-t', id, '#{pane_width} #{pane_height}').stdout.trim().split(' ').map(Number);
    const lines = (tmux('capture-pane', '-p', '-e', '-t', id).stdout as string).split('\n');
    return { w: meta[0] ?? 80, h: meta[1] ?? 24, lines: lines.slice(0, meta[1] ?? 24).map((l) => (NOISE.test(l) ? '' : home(l.replace(/\s+$/, '')))) };
  };
  const panes = () => (tmux('list-panes', '-s', '-t', session, '-F', '#{pane_id} #{pane_left}').stdout as string).trim().split('\n').filter(Boolean).map((l) => l.split(' ')[0]!);

  const t0 = Date.now();
  const frame = () => {
    const ids = panes();
    const rev = ids.find((i) => i !== builder);
    raws.push({ t: Date.now() - t0, b: snap(builder), r: rev ? snap(rev) : undefined });
  };
  frame();
  await new Promise((r) => setTimeout(r, 800));
  engine.paste(builder, TASK, true);

  let done = 0;
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    frame();
    const ev = runlog();
    const approved = ev.some((e) => e.kind === 'review' && e.verdict === 'approve');
    if (approved && !done) done = Date.now();
    if (done && Date.now() - done > 4500) break;
  }
  const ev = runlog();
  const mark = (pred: (e: any) => boolean) => (ev.find(pred)?.t ?? 0) - (t0 - 0);
  const marks = {
    task: 0,
    turnEnd: mark((e) => e.kind === 'turn_end'),
    blocker: mark((e) => e.kind === 'review' && e.verdict === 'changes'),
    approve: mark((e) => e.kind === 'review' && e.verdict === 'approve'),
  };
  const firstReviewer = raws.find((r) => r.r)?.t ?? 0;

  // drop repeated frames, cap long waits so the recording does not sit still
  const kept: Raw[] = [];
  const same = (a?: Snap, b?: Snap) => (!a && !b) || (!!a && !!b && a.w === b.w && a.h === b.h && a.lines.join('\n') === b.lines.join('\n'));
  for (const r of raws) {
    const p = kept[kept.length - 1];
    if (p && same(p.b, r.b) && same(p.r, r.r)) continue;
    kept.push(r);
  }
  const GAP = 1400;
  const remap: number[] = [];
  let acc = 0;
  kept.forEach((r, i) => {
    if (i > 0) acc += Math.min(GAP, r.t - kept[i - 1]!.t);
    remap.push(acc);
  });
  const toNew = (t: number) => {
    let idx = 0;
    kept.forEach((r, i) => { if (r.t <= t) idx = i; });
    return remap[idx] ?? 0;
  };

  // delta-encode: only the lines that changed since the previous frame of the same pane
  const enc = (prev: Snap | undefined, cur?: Snap) => {
    if (!cur) return null;
    const changed: Record<number, string> = {};
    cur.lines.forEach((l, i) => { if (!prev || prev.lines[i] !== l) changed[i] = l; });
    return { w: cur.w, h: cur.h, l: changed };
  };
  let pb: Snap | undefined, pr: Snap | undefined;
  const frames = kept.map((r, i) => {
    const f = { t: remap[i], b: enc(pb, r.b), r: enc(pr, r.r) };
    pb = r.b; pr = r.r;
    return f;
  });

  const chapters = [
    { t: 0, label: 'You give the builder a task.' },
    { t: toNew(marks.turnEnd), label: 'The turn ends. zrun records exactly what changed.' },
    { t: toNew(firstReviewer), label: 'A reviewer opens beside the builder. Your focus stays where it was.' },
    { t: toNew(marks.blocker), label: 'The reviewer sends a blocker back to the builder.' },
    { t: toNew(marks.approve), label: 'The builder fixes it and the reviewer approves.' },
  ].filter((c, i, a) => i === 0 || c.t > a[i - 1]!.t);

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ version: 1, duration: remap[remap.length - 1] ?? 0, chapters, frames }));
  console.log(`wrote ${out}: ${frames.length} frames, ${((remap[remap.length - 1] ?? 0) / 1000).toFixed(1)}s, ${(fs.statSync(out).size / 1024).toFixed(0)} KB, chapters ${chapters.map((c) => (c.t / 1000).toFixed(1)).join(', ')}`);

  Object.keys(process.env).forEach((k) => !(k in saved) && delete process.env[k]);
  Object.assign(process.env, saved);
  spawnSync(process.execPath, [cli, 'daemon', 'stop'], { cwd: proj });
  engine.killServer();
  await api.close();
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
