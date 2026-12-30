import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anthropicProvider, openaiProvider, toAnthropicMessages, toOpenAIMessages, runLoop, defaultTools, applyContext, buildLedger, estimateTokens, parseCodeArgs, makeProvider, runCode, inspectLog, noNewFailures, type Message } from '../../src/agent/index.js';

const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function server(handler: (body: any, url: string, n: number) => { status?: number; json: unknown }): Promise<{ url: string; seen: any[]; close: () => void }> {
  const seen: any[] = [];
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        const body = JSON.parse(b || '{}');
        seen.push({ url: req.url, headers: req.headers, body });
        const r = handler(body, req.url ?? '', seen.length);
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.json));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(s.address() as any).port}`, seen, close: () => s.close() }));
  });
}

const conv: Message[] = [
  { role: 'user', text: 'task' },
  { role: 'assistant', text: 'ok', calls: [{ id: 'a', name: 'read', args: { path: 'x' } }, { id: 'b', name: 'find', args: {} }] },
  { role: 'tool', callId: 'a', name: 'read', text: 'AAA' },
  { role: 'tool', callId: 'b', name: 'find', text: 'BBB', isError: true },
];

test('anthropic translation merges tool results and marks cache', () => {
  const m = toAnthropicMessages(conv, true);
  assert.equal(m.length, 3);
  assert.equal(m[2]!.content.length, 2);
  assert.equal(m[2]!.content[1]!.is_error, true);
  assert.deepEqual(m[2]!.content[1]!.cache_control, { type: 'ephemeral' });
});

test('openai translation', () => {
  const m = toOpenAIMessages('sys', conv);
  assert.equal(m[0]!.role, 'system');
  assert.equal((m[2] as any).tool_calls.length, 2);
  assert.equal(m[3]!.role, 'tool');
});

test('anthropic provider end to end against a local server', async () => {
  const s = await server((_b, _u, n) =>
    n === 1
      ? { json: { content: [{ type: 'tool_use', id: 't1', name: 'find', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 50 } } }
      : { json: { content: [{ type: 'text', text: 'all done' }], stop_reason: 'end_turn', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 150 } } },
  );
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const r = await runLoop({ provider: anthropicProvider({ apiKey: 'k', model: 'm', baseUrl: s.url }), tools: defaultTools(), system: 'sys', task: 'go', root: d });
    assert.equal(r.ending, 'done');
    assert.equal(r.usage.cacheRead, 150);
    assert.equal(r.usage.cacheWrite, 50);
    assert.equal(s.seen[0].headers['x-api-key'], 'k');
    assert.equal(s.seen[0].body.tools.at(-1).cache_control.type, 'ephemeral');
  } finally { s.close(); rm(d); }
});

test('openai provider: tool call, cached tokens, retry on 429', async () => {
  const s = await server((_b, _u, n) => {
    if (n === 1) return { status: 429, json: { error: 'slow down' } };
    if (n === 2) return { json: { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'find', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } } };
    return { json: { choices: [{ message: { content: 'fin' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } } };
  });
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: s.url, baseDelayMs: 1 }), tools: defaultTools(), system: 's', task: 't', root: d });
    assert.equal(r.ending, 'done');
    assert.equal(r.usage.cacheRead, 40);
    assert.equal(r.usage.input, 60 + 10);
  } finally { s.close(); rm(d); }
});

test('provider failure after retries ends the run as error', async () => {
  const s = await server(() => ({ status: 401, json: { error: 'bad key' } }));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: s.url }), tools: [], system: 's', task: 't', root: d });
    assert.equal(r.ending, 'error');
    assert.ok(r.reason?.includes('401'));
  } finally { s.close(); rm(d); }
});

test('context: stage 1 stubs old output, stage 2 builds a ledger and keeps pairing', () => {
  const msgs: Message[] = [{ role: 'user', text: 'task' }];
  for (let i = 0; i < 20; i++) {
    msgs.push({ role: 'assistant', calls: [{ id: `r${i}`, name: i % 2 ? 'bash' : 'read', args: i % 2 ? { command: `t${i}` } : { path: `f${i}.ts` } }] });
    msgs.push({ role: 'tool', callId: `r${i}`, name: 'x', text: (i % 2 ? '[exit 1]' : 'x'.repeat(2000)) });
  }
  assert.ok(estimateTokens(msgs) > 4000);
  const s1 = applyContext(msgs, { softTokens: 3000, keepRecent: 6 });
  assert.equal(s1.stage, 1);
  assert.ok(s1.messages.some((m) => m.role === 'tool' && m.text.startsWith('[output elided')));
  const s2 = applyContext(msgs, { softTokens: 500, keepRecent: 6 }, ['use pnpm']);
  assert.equal(s2.stage, 3);
  assert.ok(s2.messages.length < msgs.length);
  assert.notEqual(s2.messages[1]!.role, 'tool');
  const first = s2.messages[0]!;
  assert.ok(first.role === 'user' && first.text.includes('Earlier work') && first.text.includes('use pnpm'));
  assert.ok(buildLedger(msgs).includes('Read:'));
});

test('cli: arg parsing and provider selection', () => {
  const a = parseCodeArgs(['fix', 'the', 'bug', '--model', 'm', '--check', 'npm test', '--max-calls', '5']);
  assert.ok(typeof a !== 'string' && a.task === 'fix the bug' && a.check === 'npm test' && a.maxCalls === 5);
  assert.match(parseCodeArgs(['--model', 'm']) as string, /^a task is required/);
  assert.equal(typeof parseCodeArgs(['--model', 'm', '--chat']), 'object');
  assert.match(String(parseCodeArgs(['x', '--nope', '1'])), /unknown option/);
  const v = parseCodeArgs(['t', '--model', 'm', '--verify']);
  assert.ok(typeof v !== 'string' && v.verify === true);
  const ok = parseCodeArgs(['t', '--model', 'm']) as any;
  assert.match(String(makeProvider(ok, {})), /OPENAI_API_KEY/);
  assert.equal(typeof makeProvider(ok, { ANTHROPIC_API_KEY: 'k' }), 'object');
  assert.equal(typeof makeProvider({ ...ok, baseUrl: 'http://localhost:11434/v1' }, {}), 'object');
  const g = makeProvider(ok, { GEMINI_API_KEY: 'g' });
  assert.ok(typeof g === 'object' && g.name === 'openai:m');
  assert.equal(typeof makeProvider({ ...ok, provider: 'gemini' }, { GOOGLE_API_KEY: 'g' }), 'object');
  assert.match(String(makeProvider({ ...ok, provider: 'gemini' }, {})), /GEMINI_API_KEY/);
  assert.match(String(makeProvider({ ...ok, model: undefined }, { ANTHROPIC_API_KEY: 'k' })), /model is required/);
  // OpenRouter and Ollama
  const or = makeProvider({ ...ok, provider: 'openrouter', model: 'anthropic/claude-x' }, { OPENROUTER_API_KEY: 'k' });
  assert.ok(typeof or === 'object' && or.name === 'openrouter:anthropic/claude-x');
  assert.match(String(makeProvider({ ...ok, provider: 'openrouter' }, {})), /OPENROUTER_API_KEY/);
  const auto = makeProvider(ok, { OPENROUTER_API_KEY: 'k' });
  assert.ok(typeof auto === 'object' && auto.name === 'openrouter:m'); // only an OpenRouter key: use it
  const both = makeProvider(ok, { OPENROUTER_API_KEY: 'k', OPENAI_API_KEY: 'o' });
  assert.ok(typeof both === 'object' && both.name === 'openai:m'); // an OpenAI key present: openai stays the default
  const ol = makeProvider({ ...ok, provider: 'ollama', model: 'qwen' }, {});
  assert.ok(typeof ol === 'object' && ol.name === 'ollama:qwen');
  assert.match(String(makeProvider({ ...ok, provider: 'nope' }, {})), /openrouter or ollama/);
});

test('cli: full run edits a file and the check gates it', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'bad');
    const crypto = await import('node:crypto');
    const h = crypto.createHash('sha1').update('bad').digest('hex').slice(0, 4);
    const s = await server((_b, _u, n) =>
      n === 1
        ? { json: { choices: [{ message: { content: null, tool_calls: [{ id: 'e', function: { name: 'edit', arguments: JSON.stringify({ path: 'a.txt', start: 1, end: 1, startHash: h, endHash: h, text: 'good' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 1 } } }
        : { json: { choices: [{ message: { content: 'fixed it' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } } },
    );
    let out = '', err = '';
    const log = path.join(d, '..', `zc-${Date.now()}.jsonl`);
    const code = await runCode(['make a.txt say good', '--model', 'm', '--base-url', s.url, '--no-stream', '--cwd', d, '--check', 'grep -q good a.txt', '--log', log], { out: (x) => (out += x), err: (x) => (err += x) }, { OPENAI_API_KEY: 'k' });
    s.close();
    assert.equal(code, 0, err);
    assert.match(out, /fixed it/);
    assert.match(err, /passed/);
    assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'good');
    assert.ok(fs.readFileSync(log, 'utf8').includes('"kind":"gate"'));
    fs.rmSync(log, { force: true });
  } finally { rm(d); }
});

test('openai provider echoes provider extras (Gemini thought signature) back on the next turn', async () => {
  const sig = { google: { thought_signature: 'SIG123' } };
  const s = await server((_b, _u, n) =>
    n === 1
      ? { json: { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', extra_content: sig, function: { name: 'find', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }
      : { json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } },
  );
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: s.url }), tools: defaultTools(), system: 's', task: 't', root: d });
    assert.equal(r.ending, 'done');
    const sent = s.seen[1].body.messages.find((m: any) => m.tool_calls);
    assert.deepEqual(sent.tool_calls[0].extra_content, sig);
  } finally { s.close(); rm(d); }
});

test('inspect renders a recorded run', () => {
  const t = inspectLog([
    { kind: 'response', n: 1, response: { calls: [{ id: 'a', name: 'find', args: {} }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }, stop: 'tool_use' } },
    { kind: 'tool', n: 1, call: { id: 'a', name: 'find', args: {} }, text: 'a.txt', ms: 3 },
    { kind: 'end', ending: 'budget-out', usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }, calls: 1, reason: '1 model calls' },
  ]);
  assert.match(t, /#1 model: find/);
  assert.match(t, /-> a.txt/);
  assert.match(t, /END budget-out/);
});

test('cli: contract is checked before the run and a failing baseline is told to the model', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const s = await server(() => ({ json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }));
    let err = '';
    await runCode(['do it', '--model', 'm', '--base-url', s.url, '--no-stream', '--cwd', d, '--check', 'echo missing script >&2; exit 1', '--max-calls', '1', '--log', path.join(d, 'l.jsonl')], { out: () => {}, err: (x) => (err += x) }, { OPENAI_API_KEY: 'k' });
    s.close();
    assert.match(err, /contract fails before any change/);
    const first = s.seen[0].body.messages.find((m: any) => m.role === 'user').content;
    assert.match(first, /Before you started it failed/);
    assert.match(first, /missing script/);
  } finally { rm(d); }
});

test('bash guard refuses installs unless inside a container', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const guarded = defaultTools([], { guardInstalls: true }).find((t) => t.name === 'bash')!;
    const r = await guarded.run({ command: 'npm install left-pad' }, { root: d });
    assert.ok(r.isError && r.text.startsWith('refused'));
    const ok = await guarded.run({ command: 'echo fine' }, { root: d });
    assert.ok(!ok.isError);
    const open = defaultTools([], { guardInstalls: false }).find((t) => t.name === 'bash')!;
    const r2 = await open.run({ command: 'echo npm install' }, { root: d });
    assert.ok(!r2.isError);
  } finally { rm(d); }
});

test('baseline: same failure passes, a new failure does not', () => {
  const before = '\u001b[31mFAIL\u001b[0m tests/A.test.tsx (47 tests) 2518ms\nAssertionError: expected 0 to be greater than 0\n';
  assert.ok(noNewFailures(before, 'FAIL tests/A.test.tsx (48 tests) 2790ms\nAssertionError: expected 0 to be greater than 0\n'));
  assert.ok(noNewFailures(before, before + '✓ tests/new.test.ts (1 test) 1ms\n'));
  assert.ok(!noNewFailures(before, 'FAIL tests/A.test.tsx (48 tests) 9ms\nFAIL tests/B.test.tsx\nAssertionError: expected 0 to be greater than 0\n'));
});

test('grep and find skip build output; read rejects backwards ranges', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    fs.mkdirSync(path.join(d, '.next'));
    fs.writeFileSync(path.join(d, '.next', 'x.js'), 'export const needle = 1');
    fs.writeFileSync(path.join(d, 'a.ts'), 'export const needle = 2\nline2');
    const by = (n: string) => defaultTools().find((t) => t.name === n);
    const [read, find, grep] = [by('read'), by('find'), by('grep')];
    assert.equal((await grep!.run({ pattern: 'needle' }, { root: d })).text, 'a.ts:1:export const needle = 2');
    assert.equal((await find!.run({}, { root: d })).text, 'a.ts');
    const r = await read!.run({ path: 'a.ts', start: 2, end: 1 }, { root: d });
    assert.ok(r.isError);
  } finally { rm(d); }
});

test('a spending-cap 429 is not retried, an ordinary one is', async () => {
  const cap = await server(() => ({ status: 429, json: { error: { message: 'Your project is temporarily rate-limited to prevent exceeding its monthly spending cap.' } } }));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-'));
  try {
    const r = await runLoop({ provider: openaiProvider({ model: 'm', baseUrl: cap.url, baseDelayMs: 1 }), tools: [], system: 's', task: 't', root: d });
    assert.equal(r.ending, 'error');
    assert.match(r.reason ?? '', /budget exhausted/);
    assert.equal(cap.seen.length, 1);
  } finally { cap.close(); rm(d); }
});
