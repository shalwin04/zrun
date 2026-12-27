import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLoop, delegateTool, defaultTools, HELPER_SYSTEM, inspectLog, type AgentEvent, type Provider, type ProviderRequest, type ProviderResponse } from '../../src/agent/index.js';

const usage = (input: number) => ({ input, output: 5, cacheRead: 0, cacheWrite: 0 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zdel-'));

/** One provider for both parent and helpers: the system prompt tells them apart. */
function fake(): { provider: Provider; helperTools: string[][]; parentTools: string[][] } {
  const helperTools: string[][] = [];
  const parentTools: string[][] = [];
  const seen = new Map<string, number>();
  const provider: Provider = {
    name: 'fake',
    async complete(req: ProviderRequest): Promise<ProviderResponse> {
      const isHelper = req.system === HELPER_SYSTEM;
      (isHelper ? helperTools : parentTools).push(req.tools.map((t) => t.name));
      const q = String((req.messages[0] as { text: string }).text);
      const key = `${isHelper ? 'h' : 'p'}:${q}`;
      const step = seen.get(key) ?? 0;
      seen.set(key, step + 1);
      if (isHelper) {
        if (step === 0) return { calls: [{ id: 'g', name: 'grep', args: { pattern: 'needle' } }], usage: usage(100), stop: 'tool_use' };
        return { text: `found in a.txt:1 (${q})`, calls: [], usage: usage(100), stop: 'end' };
      }
      if (step === 0)
        return {
          calls: [
            { id: 'd1', name: 'delegate', args: { question: 'where is needle' } },
            { id: 'd2', name: 'delegate', args: { question: 'where is thread' } },
          ],
          usage: usage(10),
          stop: 'tool_use',
        };
      return { text: 'all done', calls: [], usage: usage(10), stop: 'end' };
    },
  };
  return { provider, helperTools, parentTools };
}

test('delegate: helpers read in their own conversation, answers come back, usage is counted, helpers cannot edit or nest', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'needle here\nthread there');
    const { provider, helperTools } = fake();
    const events: AgentEvent[] = [];
    const tools = [...defaultTools(), delegateTool({ provider, root: d, log: (e) => events.push(e) })];
    const r = await runLoop({ provider, tools, system: 'parent', task: 'investigate', root: d, log: (e) => events.push(e) });
    assert.equal(r.ending, 'done');
    // parent: 2 own calls + 2 helpers x 2 calls each
    assert.equal(r.calls, 2 + 4);
    // usage: parent 20 input + helpers 4 x 100
    assert.equal(r.usage.input, 20 + 400);
    const results = r.messages.filter((m) => m.role === 'tool');
    assert.equal(results.length, 2);
    assert.match(String((results[0] as { text: string }).text), /found in a\.txt:1 \(where is needle\)\n\[helper h\d+: 2 calls, done\]/);
    // helpers saw only read tools
    for (const names of helperTools) assert.deepEqual([...names].sort(), ['find', 'grep', 'read']);
    // the helpers' file reads never entered the parent's conversation
    assert.ok(!r.messages.some((m) => m.role === 'tool' && /needle here/.test(String((m as { text: string }).text))));
    // sub-events are logged with their agent id and show up in inspect
    assert.ok(events.some((e) => e.kind === 'sub' && e.event.kind === 'end'));
    assert.match(inspectLog(events), /\[helper h\d+: done, 2 calls\]/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('delegate: the call budget of the parent includes helper calls', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'needle');
    const { provider } = fake();
    const r = await runLoop({ provider, tools: [...defaultTools(), delegateTool({ provider, root: d })], system: 'parent', task: 'x', root: d, budget: { maxCalls: 3 } });
    assert.equal(r.ending, 'budget-out');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('delegate: an empty question is refused', async () => {
  const { provider } = fake();
  const t = delegateTool({ provider, root: process.cwd() });
  const r = await t.run({ question: '  ' }, { root: process.cwd() });
  assert.ok(r.isError);
});
