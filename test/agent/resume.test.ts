import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { runLoop, scriptedProvider, stateFromLog, VERIFY_PROMPT, defaultTools, zeroUsage, runCode, applyContext, type AgentEvent, type PlanItem, type ProviderResponse } from '../../src/agent/index.js';

const u = zeroUsage();
const call = (id: string, name: string, args: Record<string, unknown>): ProviderResponse => ({ calls: [{ id, name, args }], usage: u, stop: 'tool_use' });
const end = (t = 'done'): ProviderResponse => ({ text: t, calls: [], usage: u, stop: 'end' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zres-'));

test('todo tool keeps the plan and the plan survives context trimming', async () => {
  const plan: PlanItem[] = [];
  const events: AgentEvent[] = [];
  await runLoop({
    system: 's', task: 't', root: process.cwd(), tools: defaultTools([], { plan }), plan, log: (e) => events.push(e),
    provider: scriptedProvider([call('1', 'todo', { items: [{ text: 'a', status: 'done' }, { text: 'b', status: 'doing' }, 'c'] }), end()]),
  });
  assert.deepEqual(plan.map((p) => `${p.status}:${p.text}`), ['done:a', 'doing:b', 'todo:c']);
  const msgs = [{ role: 'user' as const, text: 'task' }];
  for (let i = 0; i < 30; i++) {
    msgs.push({ role: 'assistant' as never, calls: [{ id: `x${i}`, name: 'bash', args: { command: 'c' } }] } as never, { role: 'tool' as const, callId: `x${i}`, name: 'bash', text: 'y'.repeat(3000) } as never);
  }
  const r = applyContext(msgs, { softTokens: 300, keepRecent: 4 }, ['n1', 'Plan:', '  [doing] b']);
  assert.equal(r.stage, 3);
  assert.match((r.messages[0] as { text: string }).text, /\[doing\] b/);
});

test('stateFromLog rebuilds messages, notes and plan; closes a call that never finished', () => {
  const ev: AgentEvent[] = [
    { kind: 'start', task: 'do it' },
    { kind: 'response', n: 1, response: { calls: [{ id: '1', name: 'note', args: { text: 'use pnpm' } }, { id: '2', name: 'todo', args: { items: [{ text: 'x', status: 'doing' }] } }], usage: u, stop: 'tool_use' } },
    { kind: 'tool', n: 1, call: { id: '1', name: 'note', args: { text: 'use pnpm' } }, text: 'noted (1)', ms: 1 },
    { kind: 'tool', n: 1, call: { id: '2', name: 'todo', args: { items: [{ text: 'x', status: 'doing' }] } }, text: '[doing] x', ms: 1 },
    { kind: 'response', n: 2, response: { calls: [{ id: '3', name: 'bash', args: { command: 'sleep 100' } }], usage: u, stop: 'tool_use' } },
    // killed here: no tool event for call 3
  ];
  const st = stateFromLog(ev, VERIFY_PROMPT);
  assert.ok(typeof st !== 'string');
  if (typeof st === 'string') return;
  assert.deepEqual(st.notes, ['use pnpm']);
  assert.equal(st.plan[0]!.text, 'x');
  const last = st.messages[st.messages.length - 1]!;
  assert.ok(last.role === 'tool' && last.callId === '3' && last.isError && /interrupted/.test(last.text));
  assert.equal(st.messages[0]!.role, 'user');
  assert.match(String(stateFromLog([{ kind: 'end', ending: 'done', usage: u, calls: 0 }], VERIFY_PROMPT)), /no start record/);
});

test('a run can be resumed from its own log (loop level)', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'hi');
    const ev: AgentEvent[] = [];
    await runLoop({ system: 's', task: 'task', root: d, tools: defaultTools(), log: (e) => ev.push(e), provider: scriptedProvider([call('1', 'read', { path: 'a.txt' }), call('2', 'read', { path: 'a.txt' }), end('first')]), budget: { maxCalls: 2 } });
    const st = stateFromLog(ev, VERIFY_PROMPT);
    assert.ok(typeof st !== 'string');
    if (typeof st === 'string') return;
    let sawHistory = 0;
    const r = await runLoop({
      system: 's', task: st.task, root: d, tools: defaultTools(), initial: [...st.messages, { role: 'user', text: 'keep going' }],
      provider: scriptedProvider([(req) => { sawHistory = req.messages.length; return end('finished'); }]),
    });
    assert.equal(r.ending, 'done');
    assert.ok(sawHistory >= 5);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('cli --resume continues from a log and sends the history to the model', async () => {
  const d = tmp();
  const seen: any[] = [];
  const srv = http.createServer((q, res) => {
    let b = '';
    q.on('data', (c) => (b += c));
    q.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'all good' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const log = path.join(d, 'old.jsonl');
    const ev: AgentEvent[] = [
      { kind: 'start', task: 'original task' },
      { kind: 'response', n: 1, response: { calls: [{ id: 'c1', name: 'note', args: { text: 'remember me' } }], usage: u, stop: 'tool_use' } },
      { kind: 'tool', n: 1, call: { id: 'c1', name: 'note', args: { text: 'remember me' } }, text: 'noted (1)', ms: 1 },
    ];
    fs.writeFileSync(log, ev.map((e) => JSON.stringify(e)).join('\n') + '\n');
    let err = '';
    const code = await runCode(['--resume', log, 'now finish', '--model', 'm', '--base-url', url, '--no-stream', '--cwd', d, '--log', path.join(d, 'new.jsonl')], { out: () => {}, err: (x) => (err += x) }, { OPENAI_API_KEY: 'k' });
    assert.equal(code, 0);
    assert.match(err, /resuming old\.jsonl/);
    const msgs = seen[0].messages;
    assert.equal(msgs[1].content, 'original task');
    assert.ok(msgs.some((m: any) => m.role === 'tool' && m.content === 'noted (1)'));
    assert.equal(msgs[msgs.length - 1].content, 'now finish');
    const first = fs.readFileSync(path.join(d, 'new.jsonl'), 'utf8').split('\n')[0]!;
    assert.match(first, /"kind":"start".*"resumedFrom"/);
    assert.equal(await runCode(['--resume', path.join(d, 'nope.jsonl'), '--model', 'm'], { out: () => {}, err: () => {} }, { OPENAI_API_KEY: 'k' }), 2);
  } finally { srv.close(); fs.rmSync(d, { recursive: true, force: true }); }
});
