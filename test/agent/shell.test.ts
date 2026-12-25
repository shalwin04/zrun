import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLoop, scriptedProvider, makeShellTools, zeroUsage, type ProviderResponse } from '../../src/agent/index.js';

const rm = (d: string) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zshell-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readPid = (f: string) => Number(fs.readFileSync(f, 'utf8').trim());
const usage = { ...zeroUsage(), input: 1, output: 1 };
const call = (id: string, name: string, args: Record<string, unknown>): ProviderResponse => ({ calls: [{ id, name, args }], usage, stop: 'tool_use' });
const end = (): ProviderResponse => ({ text: 'done', calls: [], usage, stop: 'end' });

test('a command past its timeout is stopped, with everything it started', async () => {
  const d = tmp();
  const [bash] = makeShellTools(false);
  try {
    const t0 = Date.now();
    const r = await bash!.run({ command: 'echo $$ > pid; sleep 60', timeout_seconds: 0.4 }, { root: d });
    assert.ok(Date.now() - t0 < 6000);
    assert.equal(r.isError, true);
    assert.match(r.text, /timed out after/);
    assert.match(r.text, /background:true/);
    await sleep(2500);
    assert.equal(alive(readPid(path.join(d, 'pid'))), false);
  } finally { rm(d); }
});

test('a command that leaves a background process behind still returns', async () => {
  const d = tmp();
  const [bash] = makeShellTools(false);
  try {
    const t0 = Date.now();
    const r = await bash!.run({ command: 'sleep 4 & echo hi' }, { root: d });
    assert.ok(Date.now() - t0 < 3000);
    assert.match(r.text, /hi/);
    assert.match(r.text, /\[exit 0\]/);
  } finally { rm(d); }
});

test('background job: start, wait, see output and exit code', async () => {
  const d = tmp();
  const [bash, job] = makeShellTools(false);
  try {
    const s = await bash!.run({ command: 'echo start; sleep 0.5; echo finished', background: true }, { root: d });
    assert.match(s.text, /started job j1/);
    const running = await job!.run({ id: 'j1' }, { root: d });
    assert.match(running.text, /running/);
    const r = await job!.run({ id: 'j1', wait_seconds: 5 }, { root: d });
    assert.match(r.text, /exited 0/);
    assert.match(r.text, /finished/);
    assert.equal(r.isError, false);
    const list = await job!.run({}, { root: d });
    assert.match(list.text, /j1: exited 0/);
    job!.dispose?.();
  } finally { rm(d); }
});

test('job kill stops a running job; unknown ids are errors', async () => {
  const d = tmp();
  const [bash, job] = makeShellTools(false);
  try {
    await bash!.run({ command: 'echo $$ > pid; sleep 60', background: true }, { root: d });
    await sleep(300);
    const r = await job!.run({ id: 'j1', kill: true }, { root: d });
    assert.match(r.text, /exited/);
    assert.equal(alive(readPid(path.join(d, 'pid'))), false);
    const bad = await job!.run({ id: 'nope' }, { root: d });
    assert.equal(bad.isError, true);
    job!.dispose?.();
  } finally { rm(d); }
});

test('the loop stops background jobs when the run ends and does not cut off self-timed tools', async () => {
  const d = tmp();
  try {
    const tools = makeShellTools(false);
    const r = await runLoop({
      provider: scriptedProvider([
        call('1', 'bash', { command: 'echo $$ > pid; sleep 60', background: true }),
        call('2', 'bash', { command: 'sleep 0.6; echo slow-ok' }),
        end(),
      ]),
      tools,
      system: 's',
      task: 't',
      root: d,
      toolTimeoutMs: 100,
    });
    assert.equal(r.ending, 'done');
    const slow = r.messages.find((m) => m.role === 'tool' && m.callId === '2');
    assert.ok(slow && slow.role === 'tool' && slow.text.includes('slow-ok'));
    await sleep(500);
    assert.equal(alive(readPid(path.join(d, 'pid'))), false);
  } finally { rm(d); }
});

test('the install guard also covers background commands', async () => {
  const d = tmp();
  const [bash] = makeShellTools(true);
  try {
    const r = await bash!.run({ command: 'npm install left-pad', background: true }, { root: d });
    assert.equal(r.isError, true);
    assert.match(r.text, /refused/);
  } finally { rm(d); }
});
