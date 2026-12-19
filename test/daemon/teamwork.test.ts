import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';

async function withDaemon(fn: (rpc: (m: string, p: Record<string, unknown>, token?: string) => Promise<any>, root: string) => Promise<void>) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlw-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  fs.writeFileSync(path.join(root, 'b.txt'), 'y');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore() });
  try {
    await fn((m, p, token) => call<any>(m, p, { socket, token }), root);
  } finally {
    await d.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('files are released when the agent turn ends, so the other agent can proceed', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const b = await rpc('register', { agent: 'claude', cwd: root });
    const f = path.join(root, 'a.txt');
    assert.equal((await rpc('check_edit', { path: f }, a.token)).allow, true);
    assert.equal((await rpc('check_edit', { path: f }, b.token)).allow, false);
    assert.deepEqual((await rpc('turn_end', {}, a.token)).released, ['a.txt']);
    assert.equal((await rpc('check_edit', { path: f }, b.token)).allow, true);
    // and the other agent hears about it
    assert.match((await rpc('inbox', {}, b.token)).text, /finished its turn\. Released: a\.txt/);
  });
});

test('marking work done releases files; explicit claims survive a turn end', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const b = await rpc('register', { agent: 'codex', cwd: root });
    await rpc('check_edit', { path: path.join(root, 'a.txt') }, a.token);
    await rpc('claim', { pattern: 'b.txt', intent: 'long refactor' }, a.token);
    await rpc('turn_end', {}, a.token);
    assert.equal((await rpc('check_edit', { path: path.join(root, 'a.txt') }, b.token)).allow, true);
    assert.equal((await rpc('check_edit', { path: path.join(root, 'b.txt') }, b.token)).allow, false, 'explicit claim stays');
    await rpc('state_put', { state: { goal: 'g', status: 'done', plan: [], next_action: 'n' } }, a.token);
    // explicit claim is still there until released or expired
    assert.equal((await rpc('check_edit', { path: path.join(root, 'b.txt') }, b.token)).allow, false);
    await rpc('release', { pattern: 'b.txt' }, a.token);
    assert.equal((await rpc('check_edit', { path: path.join(root, 'b.txt') }, b.token)).allow, true);
  });
});

test('prompt context: alone, then with another agent and their announced intent', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    assert.match((await rpc('prompt_context', {}, a.token)).text, /no other agents are active/);
    const b = await rpc('register', { agent: 'codex', cwd: root });
    await rpc('set_intent', { summary: 'dark tech-forward styling', files: ['a.txt'] }, b.token);
    const t = (await rpc('prompt_context', {}, a.token)).text as string;
    assert.match(t, /codex#\w+ \(working; plans: "dark tech-forward styling"\)/);
    assert.match(t, /a\.txt/);
    assert.match(t, /joined the project/);
    assert.match(t, /agree who does what/);
    assert.equal((await rpc('check_edit', { path: path.join(root, 'a.txt') }, a.token)).allow, false, 'announced files are claimed');
  });
});

test('directed notes reach only their addressee; departures are announced', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const b = await rpc('register', { agent: 'claude', cwd: root });
    const c = await rpc('register', { agent: 'codex', cwd: root });
    for (const x of [a, b, c]) await rpc('inbox', {}, x.token); // drain join events
    await rpc('note_add', { text: 'please release layout.tsx', to: b.label }, a.token);
    assert.match((await rpc('inbox', {}, b.token)).text, /please release layout\.tsx/);
    assert.doesNotMatch((await rpc('inbox', {}, c.token)).text, /please release/);
    await rpc('end', {}, a.token);
    assert.match((await rpc('inbox', {}, b.token)).text, /left/);
  });
});

test('late joiner sees the working agent task; the working agent hears about the newcomer and their task', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    // A is given a task and starts editing, never calling announce
    assert.match((await rpc('prompt_context', { prompt: 'build the portfolio site in light minimal style' }, a.token)).text, /no other agents/);
    await rpc('check_edit', { path: path.join(root, 'a.txt') }, a.token);
    await rpc('record_edit', { path: path.join(root, 'a.txt') }, a.token);

    // B joins late and receives a prompt of its own
    const b = await rpc('register', { agent: 'codex', cwd: root });
    const forB = (await rpc('prompt_context', { prompt: 'make it dark and tech-forward' }, b.token)).text as string;
    assert.match(forB, /claude#\w+ \(working; asked: "build the portfolio site in light minimal style"; changed: a\.txt\)/);
    assert.match(forB, /Files currently held: a\.txt/);
    assert.match(forB, /conflicts/);

    // A learns about B (who they are and what they were asked) at its next tool call
    const forA = (await rpc('inbox', {}, a.token)).text as string;
    assert.match(forA, /joined the project/);
    assert.match(forA, /codex#\w+ was asked: "make it dark and tech-forward"/);
  });
});

test('when an agent finishes, others hear what it changed, its status and what is left', async () => {
  await withDaemon(async (rpc, root) => {
    const a = await rpc('register', { agent: 'claude', cwd: root });
    const b = await rpc('register', { agent: 'codex', cwd: root });
    await rpc('prompt_context', { prompt: 'add the nav' }, a.token);
    await rpc('inbox', {}, b.token);
    const f = path.join(root, 'a.txt');
    await rpc('check_edit', { path: f }, a.token);
    await rpc('record_edit', { path: f }, a.token);
    assert.equal((await rpc('stop_check', {}, a.token)).needsUpdate, true);
    await rpc('state_put', { state: { goal: 'nav', status: 'in_progress', plan: [], next_action: 'style the footer' } }, a.token);
    assert.equal((await rpc('stop_check', {}, a.token)).needsUpdate, false);
    await rpc('turn_end', {}, a.token);
    const t = (await rpc('inbox', {}, b.token)).text as string;
    assert.match(t, /finished "add the nav"/);
    assert.match(t, /Changed: a\.txt/);
    assert.match(t, /Next: style the footer/);
    assert.match(t, /Released: a\.txt/);
    // a later prompt for B shows A as idle
    assert.match((await rpc('prompt_context', { prompt: 'continue' }, b.token)).text, /claude#\w+ \(idle/);
  });
});
