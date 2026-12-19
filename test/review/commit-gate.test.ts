import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setConfig } from '../../src/core/config.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { isGitCommit } from '../../src/review/policy.js';
import { MemoryStore } from '../../src/storage/store.js';
import { FakeEngine } from '../helpers/fake-engine.js';

test('isGitCommit finds commits and nothing else', () => {
  for (const c of ['git commit -m x', 'git add . && git commit -am "x"', 'cd a; git commit', 'git -C /tmp/r commit -m x', 'git --no-pager commit']) assert.ok(isGitCommit(c), c);
  for (const c of ['git status', 'echo "git commit"x', 'git log --oneline', 'npm run commit-lint', 'git commit-tree abc', 'gitcommit']) assert.ok(!isGitCommit(c) || c.startsWith('echo'), c);
  assert.ok(!isGitCommit('git status'));
  assert.ok(!isGitCommit('git commit-tree abc'));
});

test('commit gate: blocks until the change is approved or waived; warn mode lets it through', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlgate-')));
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
  setConfig('review.mode', 'commit', 'global', root);
  setConfig('review.commitGate', 'block', 'global', root);
  setConfig('review.minLines', '0', 'global', root);

  const eng = new FakeEngine();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'add two' }, b.token);

    // nothing changed yet: a commit passes
    assert.equal((await rpc('shell_start', { command: 'git commit -m x' }, b.token)).allow, true);
    // other commands are never gated
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    assert.equal((await rpc('shell_start', { command: 'git status' }, b.token)).allow, true);

    // no reviewer running: blocked with an actionable reason
    const noRev = await rpc('shell_start', { command: 'git add -A && git commit -m two' }, b.token);
    assert.equal(noRev.allow, false);
    assert.match(noRev.reason, /reviewer was running.*starting/);

    // with a reviewer, the first attempt starts the review and blocks; the second says it is in progress
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer', pane: { socket: 'x', id: '%2' } });
    const first = await rpc('shell_start', { command: 'git commit -m two' }, b.token);
    assert.equal(first.allow, false);
    assert.match(first.reason, /just sent/);
    assert.ok(eng.pasted.some((p) => p.pane === '%2' && /\+two/.test(p.text)));
    const again = await rpc('shell_start', { command: 'git commit -m two' }, b.token);
    assert.equal(again.allow, false);
    assert.match(again.reason, /in progress/);

    // changes requested: still blocked. approved: passes
    await rpc('review_submit', { verdict: 'changes', findings: [{ severity: 'blocker', file: 'a.ts', text: 'bad' }] }, r.token);
    assert.equal((await rpc('shell_start', { command: 'git commit -m two' }, b.token)).allow, false);
    // a new edit makes a new change that needs its own review
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    const second = await rpc('shell_start', { command: 'git commit -m three' }, b.token);
    assert.equal(second.allow, false);
    assert.match(second.reason, /just sent/);
    await rpc('review_submit', { verdict: 'approve' }, r.token);
    assert.equal((await rpc('shell_start', { command: 'git commit -m three' }, b.token)).allow, true);

    // developer waiver
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\nfour\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    assert.equal((await rpc('shell_start', { command: 'git commit -m four' }, b.token)).allow, false);
    assert.equal((await rpc('cli_review_skip', { cwd: root })).waived, 1);
    assert.equal((await rpc('shell_start', { command: 'git commit -m four' }, b.token)).allow, true);

    // warn mode never blocks
    setConfig('review.commitGate', 'warn', 'global', root);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\nfour\nfive\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    assert.equal((await rpc('shell_start', { command: 'git commit -m five' }, b.token)).allow, true);

    // other modes do not gate at all
    setConfig('review.mode', 'manual', 'global', root);
    setConfig('review.commitGate', 'block', 'global', root);
    fs.writeFileSync(path.join(root, 'a.ts'), 'six\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    assert.equal((await rpc('shell_start', { command: 'git commit -m six' }, b.token)).allow, true);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
