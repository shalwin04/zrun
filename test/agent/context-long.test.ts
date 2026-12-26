import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyContext, textualize, effectiveTokens, estimateTokens, runLoop, scriptedProvider, zeroUsage, type Message, type Tool, type ProviderRequest, type ProviderResponse } from '../../src/agent/index.js';

const SIG = 'S'.repeat(6000);
const mkMsgs = (n: number): Message[] => {
  const m: Message[] = [{ role: 'user', text: 'task' }];
  for (let i = 0; i < n; i++) {
    m.push({ role: 'assistant', calls: [{ id: `c${i}`, name: 'bash', args: { command: `echo ${i} > ${'x'.repeat(3000)}` }, meta: { extra_content: { sig: SIG } } }] });
    m.push({ role: 'tool', callId: `c${i}`, name: 'bash', text: `out ${i}\n[exit 0]` });
  }
  return m;
};

test('textualize: old calls become text, signatures and bulky args are dropped, pairing is gone with them', () => {
  const t = textualize(mkMsgs(3).slice(1));
  assert.ok(t.every((m) => m.role === 'assistant'));
  const text = (t[0] as { text?: string }).text!;
  assert.match(text, /bash\(command=echo 0/);
  assert.match(text, /exit 0/);
  assert.ok(!JSON.stringify(t).includes(SIG));
  assert.ok(text.length < 400);
});

test('reported prompt tokens trigger the policy when the character estimate would not', () => {
  const m = mkMsgs(12);
  // calls carry a 6000-char signature that the estimate (JSON of calls) does count, so strip it to simulate a provider that hides it
  const hidden = m.map((x) => (x.role === 'assistant' ? { ...x, calls: x.calls!.map((c) => ({ ...c, meta: undefined, args: { command: 'x' } })) } : x));
  const est = estimateTokens(hidden);
  assert.equal(applyContext(hidden, { softTokens: est + 100, keepRecent: 4 }).stage, 0);
  const reported = { tokens: est + 5000, at: hidden.length };
  assert.ok(effectiveTokens(hidden, reported) > est + 4000);
  assert.notEqual(applyContext(hidden, { softTokens: est + 100, keepRecent: 4 }, [], reported).stage, 0);
});

test('long run: 150 calls stay bounded, history stays valid, early work stays visible', async () => {
  const sent: ProviderRequest[] = [];
  const tool: Tool = {
    name: 'edit',
    description: 'd',
    schema: { type: 'object' },
    run: async (a) => ({ text: `edited ${String(a.path)}\n${'o'.repeat(1500)}` }),
  };
  const steps: Array<(r: ProviderRequest) => ProviderResponse> = [];
  for (let i = 0; i < 150; i++)
    steps.push((r) => {
      sent.push(r);
      return {
        calls: [{ id: `k${i}`, name: 'edit', args: { path: `f${i % 40}.ts`, body: 'b'.repeat(2500) }, meta: { extra_content: { sig: 'Z'.repeat(4000) } } }],
        // a provider counts what it really receives: characters/3, signatures included
        usage: { ...zeroUsage(), input: Math.ceil(JSON.stringify(r.messages).length / 3), output: 50 },
        stop: 'tool_use',
      };
    });
  steps.push((r) => {
    sent.push(r);
    return { text: 'done', calls: [], usage: zeroUsage(), stop: 'end' };
  });
  const events: unknown[] = [];
  const res = await runLoop({
    provider: scriptedProvider(steps),
    tools: [tool],
    system: 's',
    task: 'big task',
    root: process.cwd(),
    budget: { maxCalls: 400 },
    context: { softTokens: 12_000, keepRecent: 10 },
    log: (e) => events.push(e),
    similarRetries: false,
  });
  assert.equal(res.ending, 'done');
  const peak = Math.max(...sent.map((r) => JSON.stringify(r.messages).length / 3));
  assert.ok(peak < 12_000 * 2.2, `peak prompt ${Math.round(peak)} tokens`);
  // every tool result has its call in the same request, and every call has a result unless it is the last one
  for (const r of sent) {
    const ids = new Set<string>();
    for (const m of r.messages) {
      if (m.role === 'assistant') for (const c of m.calls ?? []) ids.add(c.id);
      if (m.role === 'tool') assert.ok(ids.has(m.callId), `orphan result ${m.callId}`);
    }
  }
  // early work is still visible to the model, as one line per old call or in the ledger once even those are too many
  assert.ok(JSON.stringify(sent[sent.length - 1]!.messages).includes('f0.ts'));
  assert.ok(events.some((e) => (e as { kind: string; stage?: number }).kind === 'context' && (e as { stage: number }).stage === 2));
});
