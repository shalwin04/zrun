import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { joinZrun } from '../../src/agent/zrun.js';
import { chainHooks, defaultPolicy, defaultTools, runLoop, scriptedProvider, zeroUsage, type ProviderResponse } from '../../src/agent/index.js';

/** A stand-in for the zrun daemon: same line protocol, records every call, answers from a table. */
async function fakeDaemon(answer: (method: string, params: any) => unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zd-'));
  const socket = path.join(dir, 's.sock');
  const calls: Array<{ method: string; params: any; token?: string }> = [];
  const srv = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += String(d);
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        calls.push({ method: req.method, params: req.params, token: req.token });
        try {
          c.write(JSON.stringify({ id: req.id, ok: true, result: answer(req.method, req.params) }) + '\n');
        } catch (e) {
          c.write(JSON.stringify({ id: req.id, ok: false, error: String(e) }) + '\n');
        }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(socket, () => r()));
  return { socket, calls, close: () => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('joins the zrun session, asks before edits, records edits and reads, passes on updates, releases at the end', async () => {
  const held = new Set(['/work/locked.ts']);
  const d = await fakeDaemon((m, p) => {
    if (m === 'register') return { token: 'tok1', label: 'zrun-code-1', sessionId: 's1' };
    if (m === 'check_edit') return held.has(p.path) ? { allow: false, reason: 'claude-1 is editing locked.ts' } : { allow: true };
    if (m === 'shell_start') return { allow: !/forbidden/.test(p.command) };
    if (m === 'inbox') return { text: m === 'inbox' && d.calls.filter((c) => c.method === 'inbox').length === 1 ? 'claude-1 changed api.ts' : '' };
    return {};
  });
  try {
    const s = await joinZrun('/work', { socket: d.socket });
    assert.ok(!('error' in s));
    if ('error' in s) return;
    assert.equal(s.label, 'zrun-code-1');
    const before = (name: string, args: Record<string, unknown>) => s.hooks.beforeTool!({ id: 'x', name, args }, undefined) as Promise<{ action: string; reason?: string }>;
    assert.equal((await before('write', { path: 'free.ts', content: '' })).action, 'allow');
    const denied = await before('replace', { path: 'locked.ts', old_text: 'a', new_text: 'b' });
    assert.equal(denied.action, 'deny');
    assert.match(denied.reason ?? '', /claude-1 is editing/);
    assert.equal((await before('bash', { command: 'echo ok' })).action, 'allow');
    assert.equal((await before('bash', { command: 'forbidden thing' })).action, 'deny');
    assert.equal((await before('grep', { pattern: 'x' })).action, 'allow');
    const r1 = await s.hooks.afterTool!({ id: 'y', name: 'write', args: { path: 'free.ts' } }, { text: 'ok' });
    assert.deepEqual(r1, { append: '[zrun] claude-1 changed api.ts' });
    await s.hooks.afterTool!({ id: 'y', name: 'read', args: { path: 'a.ts' } }, { text: 'ok' });
    await s.hooks.afterTool!({ id: 'y', name: 'write', args: { path: 'failed.ts' } }, { text: 'bad', isError: true }); // a failed edit is not recorded
    await s.end();
    const methods = d.calls.map((c) => c.method);
    const { pane: _pane, ...regParams } = d.calls.find((c) => c.method === 'register')!.params;
    assert.deepEqual(regParams, { agent: 'zrun-code', cwd: '/work', role: 'builder' });
    assert.ok(d.calls.filter((c) => c.method !== 'register').every((c) => c.token === 'tok1'));
    assert.deepEqual(d.calls.filter((c) => c.method === 'record_edit').map((c) => c.params.path), ['/work/free.ts']);
    assert.deepEqual(d.calls.filter((c) => c.method === 'record_read').map((c) => c.params.path), ['/work/a.ts']);
    assert.equal(methods[methods.length - 1], 'turn_end');
  } finally {
    d.close();
  }
});

test('a daemon that is gone never breaks the agent: joining reports an error, calls after that fail open', async () => {
  const s = await joinZrun('/work', { socket: '/nonexistent/zrun.sock' });
  assert.ok('error' in s && /could not join zrun/.test(s.error));
  const d = await fakeDaemon((m) => (m === 'register' ? { token: 't', label: 'l' } : {}));
  const joined = await joinZrun('/work', { socket: d.socket });
  d.close(); // daemon dies after joining
  assert.ok(!('error' in joined));
  if ('error' in joined) return;
  assert.equal(((await joined.hooks.beforeTool!({ id: '1', name: 'write', args: { path: 'a.ts' } }, undefined)) as { action: string }).action, 'allow');
  await joined.end();
});

test('through the loop: a claimed file is refused with the holder named, updates reach the model, policy still applies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrl-'));
  const d = await fakeDaemon((m, p) => {
    if (m === 'register') return { token: 't', label: 'zrun-code-1' };
    if (m === 'check_edit') return p.path.endsWith('claimed.txt') ? { allow: false, reason: 'claude-1 is editing claimed.txt' } : { allow: true };
    if (m === 'inbox') return { text: 'codex-1 says: tests are green' };
    return {};
  });
  try {
    const s = await joinZrun(dir, { socket: d.socket });
    if ('error' in s) throw new Error(s.error);
    const u = zeroUsage();
    const step = (name: string, args: Record<string, unknown>): ProviderResponse => ({ calls: [{ id: name, name, args }], usage: u, stop: 'tool_use' });
    const r = await runLoop({
      system: 's', task: 't', root: dir, tools: defaultTools(), hooks: chainHooks(s.hooks, defaultPolicy({ root: dir })),
      provider: scriptedProvider([step('write', { path: 'claimed.txt', content: 'x' }), step('write', { path: 'free.txt', content: 'y' }), { text: 'done', calls: [], usage: u, stop: 'end' }]),
    });
    assert.equal(r.ending, 'done');
    const tools = r.messages.filter((m) => m.role === 'tool') as Array<{ text: string; isError?: boolean }>;
    assert.match(tools[0]!.text, /refused: claude-1 is editing claimed\.txt/);
    assert.ok(!fs.existsSync(path.join(dir, 'claimed.txt')));
    assert.match(tools[1]!.text, /created free\.txt[\s\S]*\[zrun\] codex-1 says: tests are green/);
    assert.equal(fs.readFileSync(path.join(dir, 'free.txt'), 'utf8'), 'y');
  } finally {
    d.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a turn starts with the task (the daemon answers what the others do), and questions to the developer are reported while they wait', async () => {
  const d = await fakeDaemon((m) => (m === 'register' ? { token: 'tok2', label: 'zrun-code-2', sessionId: 's2' } : m === 'prompt_context' ? { text: 'zrun: you are zrun-code-2. claude-1 asked: "fix login"' } : {}));
  try {
    const s = await joinZrun('/work', { socket: d.socket });
    if ('error' in s) throw new Error(s.error);
    const text = await s.start('add rate limiting');
    assert.match(text, /claude-1 asked/);
    await s.asking('install: npm install left-pad');
    await s.answered();
    await s.end();
    assert.deepEqual(d.calls.find((c) => c.method === 'prompt_context')!.params, { prompt: 'add rate limiting' });
    const signals = d.calls.filter((c) => c.method === 'signal').map((c) => c.params);
    assert.deepEqual(signals, [{ kind: 'asking', text: 'install: npm install left-pad' }, { kind: 'answered' }]);
    const order = d.calls.map((c) => c.method).filter((m) => m !== 'register');
    assert.deepEqual(order, ['prompt_context', 'signal', 'signal', 'turn_end']);
  } finally {
    d.close();
  }
});

test('with no daemon answers, start returns nothing and never throws', async () => {
  const d = await fakeDaemon((m) => {
    if (m === 'register') return { token: 'tok3', label: 'zrun-code-3', sessionId: 's3' };
    throw new Error('daemon busy');
  });
  try {
    const s = await joinZrun('/work', { socket: d.socket });
    if ('error' in s) throw new Error(s.error);
    assert.equal(await s.start('task'), '');
    await s.asking('x');
    await s.answered();
    await s.end();
  } finally {
    d.close();
  }
});

test('with a scope, edits outside it are refused before they reach the daemon, edits inside go through; conflicts come back when the reservation is refused', async () => {
  const d = await fakeDaemon((m, p) => {
    if (m === 'register') return { token: 'tok4', label: 'zrun-code-4', sessionId: 's4' };
    if (m === 'reserve_scope') return p.scope.includes('src/auth/') && !p.force ? { ok: false, conflicts: [{ kind: 'scope', with: 'claude#aaaa', path: 'src/auth/' }] } : { ok: true, scope: p.scope, conflicts: [] };
    if (m === 'check_edit') return { allow: true };
    return {};
  });
  try {
    const s = await joinZrun('/work', { socket: d.socket });
    if ('error' in s) throw new Error(s.error);
    const refused = await s.reserve(['src/auth/']);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /claude#aaaa reserved src\/auth\//);
    // refused: no scope is set, so nothing is held to it
    assert.equal(((await s.hooks.beforeTool!({ id: 'x', name: 'write', args: { path: 'anywhere.ts' } }, undefined)) as { action: string }).action, 'allow');

    const ok = await s.reserve(['src/ui/', 'README.md']);
    assert.equal(ok.ok, true);
    const before = (path: string) => s.hooks.beforeTool!({ id: 'x', name: 'write', args: { path } }, undefined) as Promise<{ action: string; reason?: string }>;
    assert.equal((await before('src/ui/button.ts')).action, 'allow');
    assert.equal((await before('README.md')).action, 'allow');
    const out = await before('src/server/index.ts');
    assert.equal(out.action, 'deny');
    assert.match(out.reason ?? '', /outside the scope you were given \(src\/ui\/, README\.md\)/);
    assert.equal(d.calls.filter((c) => c.method === 'check_edit').length, 3, 'the denied edit never asked the daemon');
    assert.equal(((await s.hooks.beforeTool!({ id: 'x', name: 'read', args: { path: 'src/server/index.ts' } }, undefined)) as { action: string }).action, 'allow', 'reading is not limited');
  } finally {
    d.close();
  }
});
