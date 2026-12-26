import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RetryWatch, similarity, runLoop, scriptedProvider, defaultTools, zeroUsage, type ProviderResponse, type ToolCall } from '../../src/agent/index.js';

const bash = (command: string): ToolCall => ({ id: 'x', name: 'bash', args: { command } });
const usage = { ...zeroUsage(), input: 1, output: 1 };
const call = (id: string, name: string, args: Record<string, unknown>): ProviderResponse => ({ calls: [{ id, name, args }], usage, stop: 'tool_use' });
const end = (): ProviderResponse => ({ text: 'done', calls: [], usage, stop: 'end' });
const R = (i: number) => `Rscript -e 'source("ars.R"); s <- ars(dnorm, n=${i}); cat(mean(s))'`;

test('similarity: small edits are similar, different commands are not', () => {
  assert.ok(similarity(R(10), R(1000)) > 0.7);
  assert.ok(similarity('npm test', 'npm test -- foo') >= 0.6);
  assert.ok(similarity('ls -la src', 'cat package.json') < 0.3);
});

test('similar failures nudge at the 4th and stop at the 8th', () => {
  const w = new RetryWatch();
  const v = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => w.observe(bash(R(i)), true).verdict);
  assert.deepEqual(v, ['ok', 'ok', 'ok', 'nudge', 'ok', 'nudge', 'ok', 'stuck']);
});

test('a successful edit, or a successful command that writes a file, starts a new attempt', () => {
  const w = new RetryWatch();
  for (let i = 1; i <= 3; i++) w.observe(bash(R(i)), true);
  w.observe({ id: 'e', name: 'edit', args: { path: 'ars.R' } }, false);
  assert.equal(w.observe(bash(R(4)), true).count, 1);
  for (let i = 5; i <= 7; i++) w.observe(bash(R(i)), true);
  w.observe(bash("cat > ars.R <<'EOF'\nf <- 1\nEOF"), false);
  assert.equal(w.observe(bash(R(8)), true).count, 1);
});

test('stderr redirects and read-only successes do not count as changing the project', () => {
  const w = new RetryWatch();
  for (let i = 1; i <= 3; i++) w.observe(bash(R(i) + ' 2>&1'), true);
  w.observe(bash('ls -la'), false);
  w.observe(bash('cat ars.R 2>&1 | head -5'), false);
  assert.equal(w.observe(bash(R(4) + ' 2>&1'), true).count, 4);
});

test('failures of unrelated commands do not add up', () => {
  const w = new RetryWatch();
  const cmds = ['cat missing.txt', 'ls nope/', 'grep -q zzz a.txt', 'python3 -c "import nothere"', 'node -e "throw 1"', 'make nothing'];
  for (const c of cmds) assert.equal(w.observe(bash(c), true).verdict, 'ok');
});

test('loop: nudge text reaches the model on the 4th similar failure and the run ends stuck on the 8th', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zret-'));
  try {
    const script: ProviderResponse[] = [];
    for (let i = 1; i <= 10; i++) script.push(call(String(i), 'bash', { command: `echo attempt ${i} variant; exit 1` }));
    const r = await runLoop({ provider: scriptedProvider(script), tools: defaultTools(), system: 's', task: 't', root: d });
    assert.equal(r.ending, 'stuck');
    assert.match(r.reason ?? '', /similar failed attempts/);
    const tools = r.messages.filter((m) => m.role === 'tool');
    assert.equal(tools.length, 8);
    assert.doesNotMatch(tools[2]!.text, /zrun: this is the/);
    assert.match(tools[3]!.text, /zrun: this is the 4th similar attempt/);
    assert.match(tools[5]!.text, /6th/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('loop: similarRetries false turns it off', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zret-'));
  try {
    const script: ProviderResponse[] = [];
    for (let i = 1; i <= 9; i++) script.push(call(String(i), 'bash', { command: `echo try number ${i} please; exit 1` }));
    script.push(end());
    const r = await runLoop({ provider: scriptedProvider(script), tools: defaultTools(), system: 's', task: 't', root: d, similarRetries: false, stuckLimit: 99 });
    assert.equal(r.ending, 'done');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
