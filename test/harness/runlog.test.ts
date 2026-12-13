import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { projectIdFor } from '../../src/core/paths.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { logEvent, readEvents } from '../../src/runlog/log.js';
import { parseSince, renderReport, summarize } from '../../src/runlog/report.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

test('report: aggregates turns, gate first-pass and retries, reviews and blocks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zlrl-'));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const id = 'p1';
  const L = 'claude#aaaa';
  logEvent(id, { kind: 'session', agent: 'claude', role: 'builder', label: L }, 1000);
  logEvent(id, { kind: 'turn_end', label: L, ms: 20_000, files: 2, lines: 30 }, 2000);
  logEvent(id, { kind: 'gate', label: L, failed: [], attempt: 1, giveUp: false }, 2100);
  logEvent(id, { kind: 'turn_end', label: L, ms: 40_000, files: 1, lines: 10 }, 3000);
  logEvent(id, { kind: 'gate', label: L, failed: ['test'], attempt: 1, giveUp: false }, 3100);
  logEvent(id, { kind: 'gate', label: L, failed: ['test'], attempt: 2, giveUp: true }, 3200);
  logEvent(id, { kind: 'review', builder: L, reviewer: 'claude-reviewer#bbbb', verdict: 'changes', round: 1, blockers: 1, warnings: 1, nits: 2, sent: 1 }, 3300);
  logEvent(id, { kind: 'block', label: L, what: 'command', reason: 'blocked by the harness: reset --hard' }, 3400);
  logEvent(id, { kind: 'block', label: L, what: 'command', reason: 'blocked by the harness: reset --hard' }, 3500);
  fs.appendFileSync(path.join(tmp, 'home', 'projects', id, 'runlog.jsonl'), '{torn line\n');

  const events = readEvents(id);
  assert.equal(events.length, 9, 'a torn line is skipped');
  assert.equal(readEvents(id, 3000).length, 6, 'since filter');
  const r = summarize(events);
  const a = r.agents[0]!;
  assert.equal(a.turns, 2);
  assert.equal(a.avgTurnSec, 30);
  assert.equal(a.filesChanged, 3);
  assert.equal(a.gateRuns, 2);
  assert.equal(a.gateFirstPass, 1);
  assert.equal(a.gateRetries, 1);
  assert.equal(a.gateGaveUp, 1);
  assert.equal(a.blocks, 2);
  assert.deepEqual(r.review, { rounds: 1, approved: 0, changes: 1, blockers: 1, warnings: 1, nits: 2, sent: 1, reviewedBuilders: { [L]: 1 } });
  assert.deepEqual(r.topBlocks[0], { reason: 'blocked by the harness: reset --hard', n: 2 });
  const text = renderReport(r, 'all time');
  assert.match(text, /claude#aaaa\s+2\s+30s/);
  assert.match(text, /50%/);
  assert.match(renderReport(summarize([])), /no runs recorded/);
  assert.equal(parseSince('7d'), 7 * 86_400_000);
  assert.equal(parseSince('x'), null);
});

test('daemon writes the run log as agents work', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlrd-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root });
    await rpc('prompt_context', { prompt: 'work' }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('shell_start', { command: 'git reset --hard' }, b.token);
    await rpc('turn_end', {}, b.token);
    const kinds = readEvents(projectIdFor(root)).map((e) => e.kind);
    for (const k of ['session', 'checkpoint', 'turn_start', 'block', 'turn_end']) assert.ok(kinds.includes(k as any), k);
    const r = summarize(readEvents(projectIdFor(root)));
    assert.equal(r.agents[0]!.turns, 1);
    assert.ok(r.agents[0]!.linesChanged >= 2);
    assert.equal(r.blocks.command, 1);
  } finally {
    await d.close();
  }
});
