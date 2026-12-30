import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLoop, workerTool, defaultTools, WORKER_SYSTEM, type Provider, type ProviderRequest, type ProviderResponse, type ToolCall } from '../../src/agent/index.js';

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env }).trim();

function repo(): { dir: string; done: () => void } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zw-')));
  const dir = path.join(base, 'proj');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'lib', 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return { dir, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** A parent that makes the given worker calls, and workers that run the given steps (keyed by their task text). */
function scripted(parentCalls: ToolCall[], steps: Record<string, ToolCall[]>): Provider {
  const seen = new Map<string, number>();
  return {
    name: 'fake',
    async complete(req: ProviderRequest): Promise<ProviderResponse> {
      const worker = req.system.startsWith(WORKER_SYSTEM);
      const task = String((req.messages[0] as { text: string }).text);
      const key = `${worker ? 'w' : 'p'}:${task}`;
      const step = seen.get(key) ?? 0;
      seen.set(key, step + 1);
      if (!worker) return step === 0 ? { calls: parentCalls, usage, stop: 'tool_use' } : { text: 'parent done', calls: [], usage, stop: 'end' };
      const mine = steps[task] ?? [];
      return step === 0 && mine.length ? { calls: mine, usage, stop: 'tool_use' } : { text: `report for ${task}`, calls: [], usage, stop: 'end' };
    },
  };
}

const run = (dir: string, provider: Provider, extra: Partial<Parameters<typeof workerTool>[0]> = {}) =>
  runLoop({ provider, tools: [...defaultTools(), workerTool({ provider, root: dir, ...extra })], system: 'parent', task: 'go', root: dir });
const results = (r: Awaited<ReturnType<typeof run>>) => r.messages.filter((m) => m.role === 'tool') as Array<{ text: string; isError?: boolean }>;
const branches = (dir: string) => git(dir, 'branch', '--list', 'zrun/worker-*');

test('worker: edits in its own worktree, inside its scope, and the result is merged into the parent tree and cleaned up', async () => {
  const r0 = repo();
  try {
    const provider = scripted([{ id: 'c1', name: 'worker', args: { task: 'add a util', scope: ['lib/'] } }], { 'add a util': [{ id: 'w1', name: 'write', args: { path: 'lib/util.ts', content: 'export const x = 1;\n' } }] });
    const r = await run(r0.dir, provider);
    assert.equal(r.ending, 'done');
    const res = results(r)[0]!;
    assert.equal(res.isError, undefined);
    assert.match(res.text, /Merged into your tree: lib\/util\.ts/);
    assert.match(res.text, /report for add a util/);
    assert.equal(fs.readFileSync(path.join(r0.dir, 'lib', 'util.ts'), 'utf8'), 'export const x = 1;\n');
    assert.match(git(r0.dir, 'log', '--oneline', '-3'), /worker w\d+: add a util/);
    assert.equal(branches(r0.dir), '', 'the worker branch is removed after the merge');
    assert.equal(fs.existsSync(`${r0.dir}-workers`) ? fs.readdirSync(`${r0.dir}-workers`).length : 0, 0, 'its worktree is removed');
    // usage of the worker counts (parent 2 calls x 10 + worker 2 calls x 10)
    assert.equal(r.usage.input, 40);
    assert.equal(r.calls, 4);
  } finally {
    r0.done();
  }
});

test('worker: an edit outside the scope is refused, and a change made another way (a shell command) stops the merge and keeps the branch', async () => {
  const r0 = repo();
  try {
    const provider = scripted([{ id: 'c1', name: 'worker', args: { task: 'sneaky', scope: ['lib/'] } }], {
      sneaky: [
        { id: 'w1', name: 'write', args: { path: 'README.md', content: 'nope\n' } },
        { id: 'w2', name: 'bash', args: { command: 'echo leaked > outside.txt' } },
        { id: 'w3', name: 'write', args: { path: 'lib/ok.ts', content: 'ok\n' } },
      ],
    });
    const r = await run(r0.dir, provider);
    const res = results(r)[0]!;
    assert.equal(res.isError, true);
    assert.match(res.text, /Not merged: the worker changed files outside its scope \(lib\/\): outside\.txt/);
    assert.match(res.text, /kept at/);
    assert.equal(fs.existsSync(path.join(r0.dir, 'outside.txt')), false);
    assert.equal(fs.existsSync(path.join(r0.dir, 'lib', 'ok.ts')), false, 'nothing from this worker reached the parent tree');
    assert.equal(fs.readFileSync(path.join(r0.dir, 'README.md'), 'utf8'), 'hi\n');
    assert.match(branches(r0.dir), /zrun\/worker-w\d+/);
    // the refused write was reported to the worker as a denial
    assert.match(JSON.stringify(r.messages), /sneaky/);
  } finally {
    r0.done();
  }
});

test('worker: parallel workers with separate scopes both merge; an overlapping scope is refused at once', async () => {
  const r0 = repo();
  try {
    const provider = scripted(
      [
        { id: 'c1', name: 'worker', args: { task: 'part a', scope: ['lib/a/'] } },
        { id: 'c2', name: 'worker', args: { task: 'part b', scope: ['lib/b/'] } },
        { id: 'c3', name: 'worker', args: { task: 'part c', scope: ['lib/a/x.ts'] } },
      ],
      {
        'part a': [{ id: 'w1', name: 'write', args: { path: 'lib/a/one.ts', content: '1\n' } }],
        'part b': [{ id: 'w2', name: 'write', args: { path: 'lib/b/two.ts', content: '2\n' } }],
        'part c': [{ id: 'w3', name: 'write', args: { path: 'lib/a/x.ts', content: 'x\n' } }],
      },
    );
    const r = await run(r0.dir, provider);
    const res = results(r);
    assert.equal(res.length, 3);
    assert.match(res[0]!.text, /Merged into your tree: lib\/a\/one\.ts/);
    assert.match(res[1]!.text, /Merged into your tree: lib\/b\/two\.ts/);
    assert.equal(res[2]!.isError, true);
    assert.match(res[2]!.text, /scope overlaps worker w\d+/);
    assert.ok(fs.existsSync(path.join(r0.dir, 'lib', 'a', 'one.ts')));
    assert.ok(fs.existsSync(path.join(r0.dir, 'lib', 'b', 'two.ts')));
    assert.equal(fs.existsSync(path.join(r0.dir, 'lib', 'a', 'x.ts')), false);
    assert.equal(branches(r0.dir), '');
  } finally {
    r0.done();
  }
});

test('worker: a failing contract keeps the work out of the parent tree', async () => {
  const r0 = repo();
  try {
    const provider = scripted([{ id: 'c1', name: 'worker', args: { task: 'broken', scope: ['lib/'] } }], { broken: [{ id: 'w1', name: 'write', args: { path: 'lib/bad.ts', content: 'bad\n' } }] });
    const r = await run(r0.dir, provider, { gate: () => async () => 'tests failed: 1 failing' });
    const res = results(r)[0]!;
    assert.equal(res.isError, true);
    assert.match(res.text, /Not merged: the worker did not finish \(gated-out/);
    assert.equal(fs.existsSync(path.join(r0.dir, 'lib', 'bad.ts')), false);
    assert.match(branches(r0.dir), /zrun\/worker-/);
  } finally {
    r0.done();
  }
});

test('worker: when the parent tree has uncommitted changes to the same file, git refuses the merge and the branch is kept', async () => {
  const r0 = repo();
  try {
    fs.writeFileSync(path.join(r0.dir, 'lib', 'a.txt'), 'parent edit in progress\n');
    const provider = scripted([{ id: 'c1', name: 'worker', args: { task: 'edit a', scope: ['lib/a.txt'] } }], { 'edit a': [{ id: 'w1', name: 'write', args: { path: 'lib/a.txt', content: 'worker edit\n' } }] });
    const r = await run(r0.dir, provider);
    const res = results(r)[0]!;
    assert.equal(res.isError, true);
    assert.match(res.text, /Not merged/);
    assert.equal(fs.readFileSync(path.join(r0.dir, 'lib', 'a.txt'), 'utf8'), 'parent edit in progress\n', 'the parent edit is untouched');
    assert.match(branches(r0.dir), /zrun\/worker-/);
    assert.equal(git(r0.dir, 'status', '--porcelain', '--', 'lib/a.txt'), 'M lib/a.txt');
  } finally {
    r0.done();
  }
});

test('worker: needs a git repository and a scope', async () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zw-nogit-')));
  try {
    const provider = scripted([{ id: 'c1', name: 'worker', args: { task: 't', scope: ['lib/'] } }], {});
    const r = await run(d, provider);
    assert.match(results(r)[0]!.text, /need a git repository/);
    const r1 = repo();
    try {
      const p2 = scripted([{ id: 'c1', name: 'worker', args: { task: 't', scope: [] } }], {});
      assert.match(results(await run(r1.dir, p2))[0]!.text, /scope is required/);
    } finally {
      r1.done();
    }
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
