import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { renderPacket } from '../../src/review/packet.js';
import { countChangedLines, diffBetween, snapshotTree } from '../../src/review/snapshot.js';
import { MemoryStore } from '../../src/storage/store.js';

function repo() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlsnap-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\n');
  fs.writeFileSync(path.join(root, 'b.ts'), 'keep\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  return { tmp, root };
}

test('snapshot diff shows only this turn and does not touch the index', () => {
  const { tmp, root } = repo();
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n'); // change from before the turn
  const start = snapshotTree(root)!;
  assert.ok(start);
  fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(root, 'new.ts'), 'fresh\n');
  fs.writeFileSync(path.join(root, 'b.ts'), 'other agent edit\n'); // not in the touched list
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'x.js'), 'ignored');
  const end = snapshotTree(root)!;

  const d = diffBetween(root, start, end, ['a.ts', path.join(root, 'new.ts')]);
  assert.deepEqual(d.files.sort(), ['a.ts', 'new.ts']);
  assert.ok(d.text.includes('+three') && d.text.includes('+fresh'));
  assert.ok(!d.text.includes('+two'), 'pre-turn change is not part of this turn');
  assert.ok(!d.text.includes('other agent edit'), 'untouched files are excluded');
  assert.equal(d.changedLines, 2);
  // the real index is unchanged: new.ts is still untracked
  const st = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  assert.match(st, /\?\? new\.ts/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('non-git folder gives no snapshot; empty file list gives an empty diff', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlnog-')));
  assert.equal(snapshotTree(tmp), null);
  assert.equal(diffBetween(tmp, 'a', 'b', []).text, '');
  assert.equal(countChangedLines('--- a\n+++ b\n+x\n-y\n z\n'), 2);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('daemon records the last turn on turn_end and serves a review packet', async () => {
  const { tmp, root } = repo();
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const b = await rpc('register', { agent: 'claude', cwd: root });
    await rpc('prompt_context', { prompt: 'add three to a.ts' }, b.token);
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\nthree\n');
    await rpc('record_edit', { path: path.join(root, 'a.ts') }, b.token);
    await rpc('turn_end', {}, b.token);

    const t = await rpc('cli_last_turn', { cwd: root });
    assert.equal(t.found, true);
    assert.deepEqual(t.files, ['a.ts']);
    assert.match(t.packet, /add three to a\.ts/);
    assert.match(t.packet, /\+three/);

    // a reviewer's turns are never reviewed
    const r = await rpc('register', { agent: 'claude', cwd: root, role: 'reviewer' });
    await rpc('prompt_context', { prompt: 'review' }, r.token);
    await rpc('turn_end', {}, r.token);
    assert.equal((await rpc('cli_last_turn', { cwd: root })).builder, t.builder);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('packet names the builder and the instructions', () => {
  const p = renderPacket({ at: 0, builder: 'claude#ab12', task: 't', diff: { text: '+x', files: ['f.ts'], changedLines: 1, truncated: false } }, 2);
  assert.match(p, /round 2/);
  assert.match(p, /submit_review/);
  assert.match(p, /claude#ab12/);
});
