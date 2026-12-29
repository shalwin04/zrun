import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTool, writeTool, replaceTool, findTool, grepTool, inspectTokens, runLoop, scriptedProvider, zeroUsage, defaultTools, type AgentEvent } from '../../src/agent/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-'));
const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true });

test('read: line numbers by default, hashes on request', async () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo');
    assert.equal((await readTool.run({ path: 'a.txt' }, { root: d })).text, '1|one\n2|two');
    assert.match((await readTool.run({ path: 'a.txt', hashes: true }, { root: d })).text, /^1#[0-9a-f]{4}\|one\n2#/);
  } finally { rm(d); }
});

test('write creates folders and overwrites; stays inside the root', async () => {
  const d = tmp();
  try {
    const r = await writeTool.run({ path: 'x/y/z.txt', content: 'a\nb' }, { root: d });
    assert.match(r.text, /created x\/y\/z.txt \(2 lines\)/);
    assert.match((await writeTool.run({ path: 'x/y/z.txt', content: 'c' }, { root: d })).text, /overwrote/);
    assert.equal(fs.readFileSync(path.join(d, 'x/y/z.txt'), 'utf8'), 'c');
    await assert.rejects(writeTool.run({ path: '../out.txt', content: 'no' }, { root: d }), /outside/);
  } finally { rm(d); }
});

test('replace: exact, unique unless replace_all, clear errors', async () => {
  const d = tmp();
  try {
    const f = path.join(d, 'a.ts');
    fs.writeFileSync(f, 'let a = 1;\nlet b = 1;\n  keep($1)\n');
    const run = (x: Record<string, unknown>) => replaceTool.run({ path: 'a.ts', ...x }, { root: d });
    assert.equal((await run({ old_text: 'let a = 1;', new_text: 'let a = 2;' })).isError, undefined);
    assert.match((await run({ old_text: '= 1', new_text: '= 3' })).text, /matches 1 places|replaced 1/);
    fs.writeFileSync(f, 'x x x');
    const many = await run({ old_text: 'x', new_text: 'y' });
    assert.ok(many.isError && /matches 3/.test(many.text));
    assert.match((await run({ old_text: 'x', new_text: 'y', replace_all: true })).text, /replaced 3/);
    assert.equal(fs.readFileSync(f, 'utf8'), 'y y y');
    assert.ok((await run({ old_text: 'zzz', new_text: 'q' })).isError);
    fs.writeFileSync(f, 'price $& and $1');
    await run({ old_text: 'price', new_text: '$& $1' });
    assert.equal(fs.readFileSync(f, 'utf8'), '$& $1 $& and $1'); // replacement text is literal
  } finally { rm(d); }
});

test('find and grep: path, glob, limits, context, files_only, long lines', async () => {
  const d = tmp();
  try {
    fs.mkdirSync(path.join(d, 'src/deep'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src/a.ts'), 'alpha\nNeedle one\nomega\n');
    fs.writeFileSync(path.join(d, 'src/deep/b.ts'), 'needle two\n' + 'z'.repeat(1000) + ' needle\n');
    fs.writeFileSync(path.join(d, 'c.md'), 'needle md\n');
    const ctx = { root: d };
    assert.equal((await findTool.run({ glob: '*.ts' }, ctx)).text, 'src/a.ts\nsrc/deep/b.ts');
    assert.equal((await findTool.run({ path: 'src/deep' }, ctx)).text, 'src/deep/b.ts');
    assert.match((await findTool.run({ limit: 1 }, ctx)).text, /more not shown/);
    const g = await grepTool.run({ pattern: 'needle', ignore_case: true, glob: '*.ts' }, ctx);
    assert.ok(!g.text.includes('c.md') && g.text.includes('src/a.ts:2:Needle one'));
    assert.match(g.text, /\.\.\. \(1007 chars\)/);
    assert.equal((await grepTool.run({ pattern: 'needle', files_only: true }, ctx)).text, 'c.md\nsrc/deep/b.ts');
    assert.match((await grepTool.run({ pattern: 'Needle', context: 1 }, ctx)).text, /src\/a.ts-1-alpha\nsrc\/a.ts:2:Needle one\nsrc\/a.ts-3-omega/);
    assert.match((await grepTool.run({ pattern: 'needle', max_results: 1 }, ctx)).text, /more matches not shown/);
  } finally { rm(d); }
});

test('the request log carries a per-request breakdown and inspect --tokens prints it', async () => {
  const d = tmp();
  try {
    const events: AgentEvent[] = [];
    const u = { ...zeroUsage(), input: 500, cacheRead: 100 };
    await runLoop({
      system: 'sys', task: 'task', root: d, tools: defaultTools(), log: (e) => events.push(e),
      provider: scriptedProvider([
        { calls: [{ id: '1', name: 'write', args: { path: 'a.txt', content: 'hi' }, meta: { extra_content: { sig: 'S'.repeat(2000) } } }], usage: u, stop: 'tool_use' },
        { text: 'done', calls: [], usage: u, stop: 'end' },
      ]),
    });
    const reqs = events.filter((e) => e.kind === 'request');
    assert.ok(reqs.length === 2 && reqs[1]!.kind === 'request' && (reqs[1]!.chars?.signatures ?? 0) > 2000);
    const t = inspectTokens(events);
    assert.match(t, /billed prompt tokens over the run: 1200/);
    assert.match(t, /signatures \d+%/);
  } finally { rm(d); }
});
