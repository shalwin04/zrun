import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectDiagnose, diagnoseHooks, runDiagnose } from '../../src/agent/diagnose.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zrun-diag-'));
const call = (name: string, p = 'src/a.ts') => ({ id: '1', name, args: { path: p } });

test('detects only checks that are installed', () => {
  const d = tmp();
  assert.equal(detectDiagnose(d), undefined);
  fs.writeFileSync(path.join(d, 'tsconfig.json'), '{}');
  assert.equal(detectDiagnose(d), undefined); // no local tsc
  fs.mkdirSync(path.join(d, 'node_modules/.bin'), { recursive: true });
  fs.writeFileSync(path.join(d, 'node_modules/.bin/tsc'), '');
  assert.match(detectDiagnose(d)!, /tsc --noEmit/);
  const r = tmp();
  fs.writeFileSync(path.join(r, 'Cargo.toml'), '');
  assert.match(detectDiagnose(r)!, /cargo check/);
});

test('shows only problems that are new since the start, even when old ones move', async () => {
  const d = tmp();
  const f = path.join(d, 'out.txt');
  fs.writeFileSync(f, 'src/old.ts(3,1): error TS2322: old problem\n');
  const h = diagnoseHooks({ cmd: `cat ${f}; exit 1`, cwd: d });
  await h.prime();
  // nothing changed (only the line number moved): not reported
  fs.writeFileSync(f, 'src/old.ts(9,1): error TS2322: old problem\n');
  assert.equal(await h.afterTool!(call('edit'), { text: 'ok' }), undefined);
  // a new problem is
  fs.appendFileSync(f, 'src/a.ts(1,5): error TS2304: Cannot find name foo\n');
  const r = (await h.afterTool!(call('write'), { text: 'ok' })) as { append: string };
  assert.match(r.append, /1 new problem/);
  assert.match(r.append, /Cannot find name foo/);
  assert.doesNotMatch(r.append, /old problem/);
  // fixed: says so once, then stays quiet
  fs.writeFileSync(f, 'src/old.ts(9,1): error TS2322: old problem\n');
  assert.match(((await h.afterTool!(call('replace'), { text: 'ok' })) as { append: string }).append, /no new problems/);
  assert.equal(await h.afterTool!(call('replace'), { text: 'ok' }), undefined);
});

test('ignores reads, failed edits, docs and clean runs', async () => {
  const d = tmp();
  let runs = 0;
  const h = diagnoseHooks({ cmd: 'x', cwd: d, run: async () => (runs++, { code: 1, out: 'a.ts: error boom', timedOut: false, ms: 1 }) });
  await h.prime();
  const base = runs;
  assert.equal(await h.afterTool!(call('read'), { text: 'ok' }), undefined);
  assert.equal(await h.afterTool!(call('edit'), { text: 'x', isError: true }), undefined);
  assert.equal(await h.afterTool!(call('write', 'README.md'), { text: 'ok' }), undefined);
  assert.equal(runs, base);
  const clean = diagnoseHooks({ cmd: 'x', cwd: d, run: async () => ({ code: 0, out: '', timedOut: false, ms: 1 }) });
  await clean.prime();
  assert.equal(await clean.afterTool!(call('edit'), { text: 'ok' }), undefined);
});

test('a check that is too slow switches itself off', async () => {
  const d = tmp();
  const notes: string[] = [];
  const h = diagnoseHooks({ cmd: 'sleep 5', cwd: d, timeoutMs: 100, note: (s) => notes.push(s) });
  await h.prime();
  assert.equal(h.enabled(), false);
  assert.match(notes[0]!, /diagnostics off/);
  assert.equal(await h.afterTool!(call('edit'), { text: 'ok' }), undefined);
  const r = await runDiagnose('sleep 5', d, 100);
  assert.equal(r.timedOut, true);
});
