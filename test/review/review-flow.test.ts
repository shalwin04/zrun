import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setConfig } from '../../src/core/config.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { normalizeFindings, passesStrictness, renderFindings, shouldReview } from '../../src/review/policy.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

test('policy: strictness, guards and finding normalisation', () => {
  assert.equal(passesStrictness('nit', 'blockers'), false);
  assert.equal(passesStrictness('warning', 'warnings'), true);
  assert.equal(passesStrictness('nit', 'all'), true);
  const cfg: any = { minLines: 10, maxPerHour: 2 };
  const d = (files: string[], n: number): any => ({ files, changedLines: n, text: 'x', truncated: false });
  assert.equal(shouldReview(cfg, d(['a.ts'], 20), []).ok, true);
  assert.equal(shouldReview(cfg, d(['a.ts'], 3), []).ok, false);
  assert.equal(shouldReview(cfg, d(['README.md', 'pnpm-lock.yaml'], 50), []).ok, false);
  assert.equal(shouldReview(cfg, d(['a.ts'], 50), [Date.now(), Date.now()]).ok, false);
  assert.equal(shouldReview(cfg, d(['a.ts'], 50), [Date.now() - 2 * 3_600_000]).ok, true);
  const f = normalizeFindings([{ text: 'x', severity: 'bogus' }, { text: '' }, 5, { message: 'm', file: 'f', line: 3.7, severity: 'blocker' }]);
  assert.equal(f.length, 2);
  assert.equal(f[0]!.severity, 'warning');
  assert.equal(f[1]!.line, 3);
  assert.match(renderFindings('r', 'changes', f, 1, 2, 2), /no further automatic review/);
});

test('review flow: manual and automatic review, findings reach the builder, guards hold', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlrev-')));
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

  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const turn = async (b: any, content: string, prompt: string) => {
    await rpc('prompt_context', { prompt }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), content);
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('state_put', { state: { goal: 'g', status: 'in_progress', plan: [], next_action: 'n' } }, b.token);
    await rpc('turn_end', {}, b.token);
  };
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    // no reviewer yet
    await turn(b, 'one\ntwo\n', 'add two');
    assert.equal((await rpc('cli_review', { cwd: root })).started, false);
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer', pane: { socket: 'x', id: '%2' } });

    // manual review pastes the packet into the reviewer pane
    const started = await rpc('cli_review', { cwd: root });
    assert.equal(started.started, true);
    const packet = eng.pasted.find((p) => p.pane === '%2');
    assert.ok(packet && /add two/.test(packet.text) && /\+two/.test(packet.text));
    assert.equal((await rpc('cli_review', { cwd: root })).started, false, 'the same turn is not sent twice');

    // only the reviewer may submit
    await assert.rejects(rpc('review_submit', { verdict: 'approve' }, b.token), /only the reviewer/);

    // default strictness is blockers: the nit is held back
    const res = await rpc('review_submit', { verdict: 'changes', findings: [{ file: 'a.ts', line: 2, severity: 'blocker', text: 'two is wrong' }, { file: 'a.ts', severity: 'nit', text: 'style' }] }, r.token);
    assert.equal(res.sent, 1);
    assert.equal(res.held, 1);
    const toBuilder = eng.pasted.find((p) => p.pane === '%1');
    assert.ok(toBuilder && /two is wrong/.test(toBuilder.text) && !/style/.test(toBuilder.text), 'idle builder is woken with the findings');
    const inbox = await rpc('inbox', {}, b.token);
    assert.match(inbox.text, /two is wrong/);
    const list = await rpc('cli_reviews', { cwd: root });
    assert.equal(list.reviews.length, 1);
    assert.equal(list.reviews[0].verdict, 'changes');

    // automatic mode: small changes are skipped by the size guard, big ones are sent
    setConfig('review.mode', 'turn', 'global', root);
    const before = eng.pasted.filter((p) => p.pane === '%2').length;
    await turn(b, 'one\ntwo\nthree\n', 'add three');
    assert.equal(eng.pasted.filter((p) => p.pane === '%2').length, before, 'under minLines: no automatic review');
    setConfig('review.minLines', '0', 'global', root);
    await turn(b, 'one\ntwo\nthree\nfour\n', 'add four');
    assert.equal(eng.pasted.filter((p) => p.pane === '%2').length, before + 1, 'automatic review sent');

    // approval resets the round counter
    await rpc('review_submit', { verdict: 'approve' }, r.token);
    const last = (await rpc('cli_reviews', { cwd: root })).reviews.at(-1);
    assert.equal(last.verdict, 'approve');
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
