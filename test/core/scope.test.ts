import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inScope, parseScope, scopesOverlap } from '../../src/core/scope.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { createWorkspace } from '../../src/workspace/workspace.js';
import { FakeEngine } from '../helpers/fake-engine.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

test('scope: parsing, membership and overlap', () => {
  assert.deepEqual(parseScope('src/auth, tests/auth/**,,src/auth'), ['src/auth', 'tests/auth/']);
  assert.deepEqual(parseScope(['a.ts,b/', 'a.ts']), ['a.ts', 'b/']);
  assert.equal(inScope(['src/auth/'], 'src/auth/login.ts'), true);
  assert.equal(inScope(['src/auth/'], 'src/authz/x.ts'), false);
  assert.equal(inScope(['a.ts'], 'a.ts'), true);
  assert.equal(inScope(['a.ts'], 'a.tsx'), false);
  assert.deepEqual(scopesOverlap(['src/'], ['src/auth/']), [['src/', 'src/auth/']]);
  assert.deepEqual(scopesOverlap(['src/a/'], ['src/b/']), []);
});

test('daemon: a scope is refused when another agent reserved it, is editing it, or an unlanded workspace changed it; --force takes it anyway', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-scope-')));
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, 'src', 'auth'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'src', 'auth', 'login.ts'), 'x\n');
  fs.writeFileSync(path.join(root, 'src', 'ui.ts'), 'x\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'zrun-code', cwd: root, role: 'builder' });
    const first = await rpc('reserve_scope', { scope: ['src/auth'] }, a.token);
    assert.equal(first.ok, true);
    assert.deepEqual(first.scope, ['src/auth/']);

    // a second agent asking for the same area (or one inside it) is told who holds it
    const b = await rpc('register', { agent: 'zrun-code', cwd: root, role: 'builder' });
    const clash = await rpc('reserve_scope', { scope: ['src/auth/login.ts'] }, b.token);
    assert.equal(clash.ok, false);
    assert.equal(clash.conflicts[0].kind, 'scope');
    assert.match(clash.conflicts[0].with, /zrun-code/);
    // elsewhere is fine
    assert.equal((await rpc('reserve_scope', { scope: ['src/ui.ts'] }, b.token)).ok, true);

    // the other agent's context shows the scope
    const ctx = await rpc('prompt_context', { prompt: 'look around' }, b.token);
    assert.match(ctx.text, /scope: src\/auth/);

    // files another agent is editing right now
    await rpc('check_edit', { path: path.join(root, 'src', 'ui.ts') }, b.token);
    await rpc('record_edit', { path: path.join(root, 'src', 'ui.ts') }, b.token);
    const c = await rpc('register', { agent: 'zrun-code', cwd: root, role: 'builder' });
    const editing = await rpc('reserve_scope', { scope: ['src/'] }, c.token);
    assert.equal(editing.ok, false);
    assert.ok(editing.conflicts.some((x: any) => x.kind === 'editing' && x.path === 'src/ui.ts'));

    // an unlanded workspace that already changed a file in the area
    const ws = createWorkspace(root, 'feature');
    fs.writeFileSync(path.join(ws.dir, 'src', 'auth', 'login.ts'), 'changed\n');
    git(ws.dir, 'commit', '-q', '-am', 'change login');
    const e = await rpc('register', { agent: 'zrun-code', cwd: root, role: 'builder' });
    const unlanded = await rpc('reserve_scope', { scope: ['src/auth/'] }, e.token);
    assert.equal(unlanded.ok, false);
    assert.ok(unlanded.conflicts.some((x: any) => x.kind === 'unlanded' && x.with === 'feature' && x.path === 'src/auth/login.ts'));

    // force: reserved anyway, conflicts still reported
    const forced = await rpc('reserve_scope', { scope: ['src/auth/'], force: true }, e.token);
    assert.equal(forced.ok, true);
    assert.ok(forced.conflicts.length > 0);

    // the turn ending frees the reservation
    await rpc('turn_end', {}, a.token);
    assert.equal((await rpc('reserve_scope', { scope: ['src/auth/login.ts'] }, c.token)).conflicts.some((x: any) => x.kind === 'scope' && x.with !== undefined && x.path === 'src/auth/'), true, 'the forced agent still holds src/auth/');
    assert.equal((await rpc('reserve_scope', { scope: [] }, c.token).catch(() => 'empty')), 'empty');
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
