import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { herdrInstalled, up } from '../../src/integrations/herdr.js';

/** A fake `herdr` on PATH that records its arguments and hands out pane ids. */
function fakeHerdr(): { dir: string; log: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-'));
  const log = path.join(dir, 'calls.log');
  const script = `#!/bin/sh
echo "$@" >> "${log}"
case "$1 $2" in
  "workspace create") echo "workspace w1 created, pane w1:p1" ;;
  "pane split") n=$(grep -c "pane split" "${log}"); echo "pane w1:p$((n+1))" ;;
  "--version "*) echo "herdr 0.9.5" ;;
esac
[ "$1" = "--version" ] && echo "herdr 0.9.5"
exit 0
`;
  fs.writeFileSync(path.join(dir, 'herdr'), script, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  return { dir, log, restore: () => (process.env.PATH = old) };
}

test('zrun up lays out one pane per agent plus a status pane', () => {
  const f = fakeHerdr();
  try {
    assert.equal(herdrInstalled(), true);
    const panes = up({ cwd: '/proj', label: 'zrun:proj', agents: ['claude', 'codex'], zrun: 'zrun' });
    assert.deepEqual(panes, ['w1:p1', 'w1:p2', 'w1:p3']);
    const calls = fs.readFileSync(f.log, 'utf8');
    assert.match(calls, /workspace create --cwd \/proj --label zrun:proj/);
    assert.match(calls, /pane run w1:p1 zrun run claude/);
    assert.match(calls, /pane run w1:p2 zrun run codex/);
    assert.match(calls, /pane run w1:p3 zrun status --watch/);
  } finally {
    f.restore();
  }
});

test('missing herdr is detected and unreadable output fails with a clear message', () => {
  const old = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    assert.equal(herdrInstalled(), false);
  } finally {
    process.env.PATH = old;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-'));
  fs.writeFileSync(path.join(dir, 'herdr'), '#!/bin/sh\necho unexpected\n', { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${old}`;
  try {
    assert.throws(() => up({ cwd: '/p', label: 'l', agents: ['claude'], zrun: 'zrun' }), /could not read the new pane id/);
  } finally {
    process.env.PATH = old;
  }
});
