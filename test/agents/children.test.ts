import assert from 'node:assert/strict';
import { test } from 'node:test';
import { descendants, isAlive } from '../../src/agents/children.js';

test('descendants walks the whole process tree below the agent, and only that', () => {
  const procs = [
    { pid: 1, ppid: 0, command: 'init' },
    { pid: 10, ppid: 1, command: 'claude' },
    { pid: 11, ppid: 10, command: 'zsh -c npm run dev' },
    { pid: 12, ppid: 11, command: 'npm run dev' },
    { pid: 13, ppid: 12, command: 'next-server' },
    { pid: 20, ppid: 1, command: 'someone else' },
  ];
  assert.deepEqual(descendants(10, procs).map((p) => p.pid).sort(), [11, 12, 13]);
  assert.deepEqual(descendants(20, procs), []);
});

test('isAlive: this process yes, an impossible pid no', () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(2 ** 22 + 12345), false);
});
