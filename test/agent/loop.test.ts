import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VERIFY_PROMPT, costOf, parsePrice, runLoop, scriptedProvider, replayProvider, defaultTools, capOutput, lineHash, safePath, zeroUsage, type AgentEvent, type ProviderResponse } from '../../src/agent/index.js';

const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zagent-'));
const usage = { ...zeroUsage(), input: 10, output: 5 };
const call = (id: string, name: string, args: Record<string, unknown>): ProviderResponse => ({ calls: [{ id, name, args }], usage, stop: 'tool_use' });
const end = (text = 'done'): ProviderResponse => ({ text, calls: [], usage, stop: 'end' });
const base = (root: string) => ({ system: 's', task: 't', root, tools: defaultTools() });

test('capOutput keeps head and tail', () => {
  const s = 'a'.repeat(5000) + 'b'.repeat(5000);
  const c = capOutput(s, 1000);
  assert.ok(c.length < 1200);
  assert.ok(c.startsWith('aaa') && c.endsWith('bbb') && c.includes('omitted'));
  assert.equal(capOutput('short', 1000), 'short');
});

test('safePath refuses escapes', () => {
  const d = tmp();
  try {
    assert.throws(() => safePath(d, '../x'));
    assert.throws(() => safePath(d, '/etc/passwd'));
    assert.doesNotThrow(() => safePath(d, 'new/file.txt'));
    assert.equal(safePath(d, '/etc/hosts', true), '/etc/hosts');
  } finally { rm(d); }
});

test('loop runs tools then finishes; usage and events recorded', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'hello\nworld');
    const events: AgentEvent[] = [];
    const r = await runLoop({ ...base(d), provider: scriptedProvider([call('1', 'read', { path: 'a.txt', hashes: true }), end()]), log: (e) => events.push(e) });
    assert.equal(r.ending, 'done');
    assert.equal(r.calls, 2);
    assert.equal(r.usage.input, 20);
    const tool = events.find((e) => e.kind === 'tool');
    assert.ok(tool && tool.kind === 'tool' && tool.text.includes(`1#${lineHash('hello')}|hello`));
  } finally { rm(d); }
});

test('hash-checked edit applies, and refuses when stale', async () => {
  const d = tmp();
  try {
    const f = path.join(d, 'a.txt');
    fs.writeFileSync(f, 'one\ntwo\nthree');
    const edit = (h: string) => call('e', 'edit', { path: 'a.txt', start: 2, end: 2, startHash: h, endHash: h, text: 'TWO' });
    await runLoop({ ...base(d), provider: scriptedProvider([edit(lineHash('two')), end()]) });
    assert.equal(fs.readFileSync(f, 'utf8'), 'one\nTWO\nthree');
    const r = await runLoop({ ...base(d), provider: scriptedProvider([edit(lineHash('two')), end()]) });
    assert.equal(fs.readFileSync(f, 'utf8'), 'one\nTWO\nthree');
    const msg = r.messages.find((m) => m.role === 'tool');
    assert.ok(msg && msg.role === 'tool' && msg.isError && msg.text.includes('changed'));
  } finally { rm(d); }
});

test('gate: failing contract sends feedback, then passes', async () => {
  const d = tmp();
  try {
    let n = 0;
    const r = await runLoop({ ...base(d), provider: scriptedProvider([end(), end()]), gate: async () => (++n < 2 ? 'tests fail' : null) });
    assert.equal(r.ending, 'passed');
    assert.ok(r.messages.some((m) => m.role === 'user' && m.text.includes('tests fail')));
  } finally { rm(d); }
});

test('gate: out of retries ends gated-out', async () => {
  const d = tmp();
  try {
    const r = await runLoop({ ...base(d), provider: scriptedProvider([end(), end(), end(), end()]), gate: async () => 'nope', gateRetries: 1 });
    assert.equal(r.ending, 'gated-out');
  } finally { rm(d); }
});

test('budget stops the run', async () => {
  const d = tmp();
  try {
    const steps = Array.from({ length: 10 }, (_, i) => call(String(i), 'find', { contains: String(i) }));
    const r = await runLoop({ ...base(d), provider: scriptedProvider(steps), budget: { maxCalls: 3 } });
    assert.equal(r.ending, 'budget-out');
    assert.equal(r.calls, 3);
  } finally { rm(d); }
});

test('identical repeated call ends as stuck', async () => {
  const d = tmp();
  try {
    const steps = Array.from({ length: 10 }, (_, i) => call(String(i), 'find', {}));
    const r = await runLoop({ ...base(d), provider: scriptedProvider(steps), stuckLimit: 3 });
    assert.equal(r.ending, 'stuck');
  } finally { rm(d); }
});

test('unknown tool and provider errors are reported, not thrown', async () => {
  const d = tmp();
  try {
    const r = await runLoop({ ...base(d), provider: scriptedProvider([call('1', 'nope', {}), end()]) });
    const m = r.messages.find((x) => x.role === 'tool');
    assert.ok(m && m.role === 'tool' && m.isError);
    const r2 = await runLoop({ ...base(d), provider: scriptedProvider([]) });
    assert.equal(r2.ending, 'error');
  } finally { rm(d); }
});

test('bash tool reports exit code; output is capped', async () => {
  const d = tmp();
  try {
    const events: AgentEvent[] = [];
    await runLoop({ ...base(d), outputCap: 300, provider: scriptedProvider([call('1', 'bash', { command: 'seq 1 5000; exit 3' }), end()]), log: (e) => events.push(e) });
    const t = events.find((e) => e.kind === 'tool');
    assert.ok(t && t.kind === 'tool' && t.isError && t.text.includes('omitted') && t.text.includes('[exit 3]'));
  } finally { rm(d); }
});

test('recorded run replays deterministically and detects divergence', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'x');
    const events: AgentEvent[] = [];
    await runLoop({ ...base(d), provider: scriptedProvider([call('1', 'read', { path: 'a.txt' }), end()]), log: (e) => events.push(e) });
    const rp = replayProvider(events);
    const r = await runLoop({ ...base(d), provider: rp });
    assert.equal(r.ending, 'done');
    assert.deepEqual(rp.divergences, []);
    const rp2 = replayProvider(events);
    await runLoop({ ...base(d), system: 'different', provider: rp2 });
    assert.ok(rp2.divergences.length > 0);
  } finally { rm(d); }
});

test('cost: price parsing, cost math and dollar budget', async () => {
  assert.equal(typeof parsePrice('1'), 'string');
  assert.equal(typeof parsePrice('a,b'), 'string');
  const p = parsePrice('3,15,0.3,3.75');
  assert.ok(typeof p === 'object');
  assert.equal(costOf({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 }, p), 3 + 15 + 0.3 + 3.75);
  const d = tmp();
  try {
    const big = { ...usage, input: 1_000_000 };
    const steps = Array.from({ length: 5 }, (_, i) => ({ ...call(String(i), 'find', { contains: String(i) }), usage: big }));
    const r = await runLoop({ ...base(d), provider: scriptedProvider(steps), price: { input: 1, output: 1 }, budget: { maxCost: 2.5 } });
    assert.equal(r.ending, 'budget-out');
    assert.equal(r.calls, 3);
  } finally { rm(d); }
});

test('verify: one extra round before the run may end', async () => {
  const d = tmp();
  try {
    const events: AgentEvent[] = [];
    const r = await runLoop({ ...base(d), verify: true, provider: scriptedProvider([end('done'), call('v', 'find', {}), end('checked')]), log: (e) => events.push(e) });
    assert.equal(r.ending, 'done');
    assert.equal(r.calls, 3);
    assert.ok(r.messages.some((m) => m.role === 'user' && m.text === VERIFY_PROMPT));
    assert.equal(events.filter((e) => e.kind === 'verify').length, 1);
    const off = await runLoop({ ...base(d), provider: scriptedProvider([end('done')]) });
    assert.equal(off.calls, 1);
  } finally { rm(d); }
});

test('read-only calls in one response overlap; state-changing calls run alone and in order', async () => {
  let running = 0;
  let peak = 0;
  const order: string[] = [];
  const mk = (name: string, readOnly: boolean): import('../../src/agent/index.js').Tool => ({
    name,
    description: 'd',
    schema: { type: 'object' },
    readOnly,
    run: async (a) => {
      running++;
      peak = Math.max(peak, running);
      order.push(`${name}:${String(a.i)}`);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return { text: 'ok' };
    },
  });
  const r = await runLoop({
    system: 's',
    task: 't',
    root: process.cwd(),
    tools: [mk('read', true), mk('write', false)],
    provider: scriptedProvider([
      { calls: [1, 2, 3].map((i) => ({ id: `r${i}`, name: 'read', args: { i } })), usage, stop: 'tool_use' },
      end(),
    ]),
  });
  assert.equal(r.ending, 'done');
  assert.equal(peak, 3);
  peak = 0;
  order.length = 0;
  await runLoop({
    system: 's',
    task: 't',
    root: process.cwd(),
    tools: [mk('read', true), mk('write', false)],
    provider: scriptedProvider([
      { calls: [{ id: 'a', name: 'read', args: { i: 1 } }, { id: 'b', name: 'write', args: { i: 2 } }, { id: 'c', name: 'write', args: { i: 3 } }, { id: 'd', name: 'read', args: { i: 4 } }], usage, stop: 'tool_use' },
      end(),
    ]),
  });
  assert.equal(peak, 1);
  assert.deepEqual(order, ['read:1', 'write:2', 'write:3', 'read:4']);
});
