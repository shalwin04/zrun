import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMcpConfig, startMcp, mcpTools, mcpPrompt, searchTools, defaultPolicy, runLoop, scriptedProvider, zeroUsage, type McpToolInfo } from '../../src/agent/index.js';

// A tiny MCP server over stdio, written to a temp file: two tools, one of which fails.
const SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const tools = [
  { name: 'get_weather', description: 'Current weather for a city', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  { name: 'send_email', description: 'Send an email message to someone', inputSchema: { type: 'object', properties: { to: { type: 'string' } } } },
  { name: 'boom', description: 'Always fails', inputSchema: { type: 'object' } },
];
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  else if (m.method === 'tools/list') send({ id: m.id, result: { tools } });
  else if (m.method === 'tools/call') {
    if (m.params.name === 'boom') send({ id: m.id, result: { isError: true, content: [{ type: 'text', text: 'it broke' }] } });
    else send({ id: m.id, result: { content: [{ type: 'text', text: 'sunny in ' + m.params.arguments.city }] } });
  } else if (m.id !== undefined) send({ id: m.id, error: { message: 'unknown method' } });
});
console.log('server log line that is not json');
`;

const setup = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zmcp-'));
  fs.writeFileSync(path.join(d, 'server.js'), SERVER);
  fs.mkdirSync(path.join(d, '.zrun'));
  fs.writeFileSync(path.join(d, '.zrun', 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [path.join(d, 'server.js')] }, bad: { command: process.execPath, args: ['-e', 'process.exit(3)'] } } }));
  return d;
};

test('config loading: project file, bad entries skipped', () => {
  const d = setup();
  try {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zmcph-'));
    const c = loadMcpConfig(d, home);
    assert.deepEqual(Object.keys(c).sort(), ['bad', 'demo']);
    assert.deepEqual(loadMcpConfig(home, home), {});
    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('start, search, call; a server that dies is reported, not fatal', async () => {
  const d = setup();
  const set = await startMcp(loadMcpConfig(d, '/nonexistent'), d);
  try {
    assert.equal(set.clients.length, 1);
    assert.equal(set.failed.length, 1);
    assert.match(set.failed[0]!, /^bad:/);
    assert.equal(set.tools.length, 3);
    assert.match(mcpPrompt(set), /demo: 3 tools/);
    const [search, call] = mcpTools(set);
    const hit = await search!.run({ query: 'what is the weather in Paris' }, { root: d });
    assert.match(hit.text, /^demo__get_weather: Current weather/);
    assert.match(hit.text, /"city"/);
    assert.match((await search!.run({ query: 'zzzz' }, { root: d })).text, /no tools match/);
    const r = await call!.run({ tool: 'demo__get_weather', arguments: { city: 'Paris' } }, { root: d });
    assert.equal(r.text, 'sunny in Paris');
    assert.ok(!r.isError);
    const bad = await call!.run({ tool: 'demo__boom', arguments: {} }, { root: d });
    assert.ok(bad.isError && bad.text === 'it broke');
    assert.ok((await call!.run({ tool: 'demo__nope' }, { root: d })).isError);
  } finally {
    for (const c of set.clients) c.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('searchTools ranks name hits above description hits', () => {
  const t = (name: string, description: string): McpToolInfo => ({ server: 's', name, description, schema: {} });
  const r = searchTools([t('list_files', 'show things'), t('other', 'list the files in a folder'), t('weather', 'rain')], 'list files');
  assert.equal(r[0]!.name, 'list_files');
  assert.equal(r.length, 2);
});

test('an MCP call asks first (kind mcp), and --allow mcp approves it', async () => {
  const call = { id: '1', name: 'tool_call', args: { tool: 'demo__send_email', arguments: { to: 'a@b.c' } } };
  const d = defaultPolicy({ root: '/p' }).beforeTool!(call, undefined) as { action: string; kind?: string; summary?: string };
  assert.equal(d.action, 'ask');
  assert.equal(d.kind, 'mcp');
  assert.match(d.summary ?? '', /demo__send_email/);
  assert.equal((defaultPolicy({ root: '/p', allow: ['mcp'] }).beforeTool!(call, undefined) as { action: string }).action, 'allow');
});

test('through the loop: tool_search then tool_call work end to end, and the servers are closed at the end', async () => {
  const d = setup();
  const set = await startMcp(loadMcpConfig(d, '/nonexistent'), d);
  const u = zeroUsage();
  try {
    const r = await runLoop({
      system: 's', task: 'weather?', root: d, tools: mcpTools(set), hooks: defaultPolicy({ root: d, allow: ['mcp'] }),
      provider: scriptedProvider([
        { calls: [{ id: '1', name: 'tool_search', args: { query: 'weather' } }], usage: u, stop: 'tool_use' },
        { calls: [{ id: '2', name: 'tool_call', args: { tool: 'demo__get_weather', arguments: { city: 'Oslo' } } }], usage: u, stop: 'tool_use' },
        { text: 'done', calls: [], usage: u, stop: 'end' },
      ]),
    });
    assert.equal(r.ending, 'done');
    assert.match(JSON.stringify(r.messages), /sunny in Oslo/);
  } finally {
    for (const c of set.clients) c.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});
