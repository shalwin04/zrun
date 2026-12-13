import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mainRepoOf, projectRoot, worktreeRoot } from '../../src/core/paths.js';
import { call } from '../../src/daemon/client.js';
import { startDaemon } from '../../src/daemon/server.js';
import { MemoryStore } from '../../src/storage/store.js';
import { behindBase, createWorkspace, integrate, syncWorkspace, listWorkspaces, removeWorkspace, workspacesDir } from '../../src/workspace/workspace.js';
import { setConfig } from '../../src/core/config.js';
import { startTerm } from '../../src/term/session.js';
import { FakeEngine } from '../helpers/fake-engine.js';

function repo(files: Record<string, string> = { 'lib.js': 'exports.greet = () => "hi";\n', 'use.js': 'const { greet } = require("./lib");\nconsole.log(greet());\n' }) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlws-')));
  const main = path.join(tmp, 'app');
  fs.mkdirSync(main);
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g(main, 'init', '-q', '-b', 'main');
  g(main, 'config', 'user.email', 't@t');
  g(main, 'config', 'user.name', 't');
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(main, f), c);
  g(main, 'add', '-A');
  g(main, 'commit', '-qm', 'init');
  return { tmp, main, g };
}

test('a workspace is a worktree that belongs to the main project', () => {
  const { main } = repo();
  const w = createWorkspace(main, 'alpha');
  assert.equal(w.created, true);
  assert.equal(w.dir, path.join(workspacesDir(main), 'alpha'));
  assert.equal(worktreeRoot(w.dir), w.dir, 'the agent works in the worktree');
  assert.equal(mainRepoOf(w.dir), main);
  assert.equal(projectRoot(path.join(w.dir)), main, 'but the project (policy, board, config) is the main checkout');
  assert.equal(createWorkspace(main, 'alpha').created, false, 'creating again reuses it');
  assert.throws(() => createWorkspace(main, 'Bad Name'));
  assert.deepEqual(listWorkspaces(main).map((x) => [x.name, x.dirty, x.ahead]), [['alpha', false, 0]]);
});

test('remove refuses unmerged or dirty work unless forced', () => {
  const { main } = repo();
  const w = createWorkspace(main, 'a');
  fs.writeFileSync(path.join(w.dir, 'new.js'), 'x\n');
  assert.match(removeWorkspace(main, 'a', false).reason ?? '', /uncommitted/);
  assert.equal(removeWorkspace(main, 'a', true).removed, true);
  assert.equal(fs.existsSync(w.dir), false);
});

test('integrate: a clean merge lands on the base branch after the checks pass, and nothing else moves', () => {
  const { main, g } = repo();
  fs.mkdirSync(path.join(main, '.zrun'));
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'smoke', run: 'node use.js' }] }));
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'policy');
  const a = createWorkspace(main, 'a');
  fs.writeFileSync(path.join(a.dir, 'extra.js'), 'module.exports = 1;\n');
  const dirty = integrate(main, 'a');
  assert.equal(dirty.ok, false);
  assert.match(dirty.steps.join('\n'), /uncommitted changes/);
  const r = integrate(main, 'a', { commit: true });
  assert.equal(r.ok, true, r.steps.join('\n'));
  assert.ok(fs.existsSync(path.join(main, 'extra.js')), 'the base branch has the change');
  assert.match(g(main, 'log', '--oneline', '-1'), /Integrate workspace a/);
  assert.equal(listWorkspaces(main).find((w) => w.name === 'a')?.ahead, 0);
  assert.equal(fs.readdirSync(workspacesDir(main)).filter((f) => f.startsWith('.integrate')).length, 0, 'scratch worktree removed');
});

test('integrate: a textual conflict is reported and the base is untouched', () => {
  const { main, g } = repo();
  const a = createWorkspace(main, 'a');
  fs.writeFileSync(path.join(a.dir, 'lib.js'), 'exports.greet = () => "hello from a";\n');
  g(a.dir, 'commit', '-qam', 'a edits');
  fs.writeFileSync(path.join(main, 'lib.js'), 'exports.greet = () => "hello from main";\n');
  g(main, 'commit', '-qam', 'main edits');
  const before = g(main, 'rev-parse', 'HEAD');
  const r = integrate(main, 'a');
  assert.equal(r.ok, false);
  assert.deepEqual(r.conflicts, ['lib.js']);
  assert.deepEqual(r.overlap, ['lib.js']);
  assert.equal(g(main, 'rev-parse', 'HEAD'), before);
  assert.equal(g(main, 'status', '--porcelain'), '');
});

test('integrate: a merge that is textually clean but breaks the project is caught by the checks, base untouched', () => {
  const { main, g } = repo();
  fs.mkdirSync(path.join(main, '.zrun'));
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'smoke', run: 'node use.js' }] }));
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'policy');
  const a = createWorkspace(main, 'renamer');
  const b = createWorkspace(main, 'user');
  // A renames greet in lib.js (use.js untouched), B adds a second caller of the old name in a new file
  fs.writeFileSync(path.join(a.dir, 'lib.js'), 'exports.hello = () => "hi";\n');
  fs.writeFileSync(path.join(a.dir, 'use.js'), 'const { hello } = require("./lib");\nconsole.log(hello());\n');
  g(a.dir, 'commit', '-qam', 'rename greet to hello');
  fs.writeFileSync(path.join(b.dir, 'second.js'), 'const { greet } = require("./lib");\nconsole.log(greet().toUpperCase());\n');
  g(b.dir, 'add', '-A'); g(b.dir, 'commit', '-qm', 'add a second caller');
  assert.equal(integrate(main, 'renamer').ok, true, 'the rename alone is fine');
  const before = g(main, 'rev-parse', 'HEAD');
  // the project check only runs use.js; extend it so the new caller is exercised too
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'smoke', run: 'node use.js && node second.js' }] }));
  g(main, 'commit', '-qam', 'check both callers');
  const before2 = g(main, 'rev-parse', 'HEAD');
  const r = integrate(main, 'user');
  assert.equal(r.ok, false, r.steps.join('\n'));
  assert.deepEqual(r.conflicts, [], 'no textual conflict');
  assert.deepEqual(r.failedChecks, ['smoke']);
  assert.equal(g(main, 'rev-parse', 'HEAD'), before2, 'base untouched');
  assert.notEqual(before, before2);
});

test('integrate --check only tests the merge', () => {
  const { main, g } = repo();
  const a = createWorkspace(main, 'a');
  fs.writeFileSync(path.join(a.dir, 'n.js'), '1\n');
  g(a.dir, 'add', '-A'); g(a.dir, 'commit', '-qm', 'n');
  const before = g(main, 'rev-parse', 'HEAD');
  const r = integrate(main, 'a', { dryRun: true });
  assert.equal(r.ok, true);
  assert.equal(g(main, 'rev-parse', 'HEAD'), before);
  assert.ok(!fs.existsSync(path.join(main, 'n.js')));
});

test('daemon: workspace sessions share the project; claims only collide inside a workspace', async () => {
  const { tmp, main } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const a = createWorkspace(main, 'a');
  const b = createWorkspace(main, 'b');
  const socket = path.join(tmp, 's.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 60_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const sa = await rpc('register', { agent: 'claude', cwd: a.dir });
    const sb = await rpc('register', { agent: 'codex', cwd: b.dir });
    const sm = await rpc('register', { agent: 'claude', cwd: main });
    assert.equal(sa.projectId, sb.projectId);
    assert.equal(sa.projectId, sm.projectId, 'one project, one board');
    // same relative file in two workspaces: no conflict
    const e1 = await rpc('check_edit', { path: path.join(a.dir, 'lib.js') }, sa.token);
    const e2 = await rpc('check_edit', { path: path.join(b.dir, 'lib.js') }, sb.token);
    assert.equal(e1.allow, true);
    assert.equal(e2.allow, true, 'a different workspace is a different copy of the file');
    // an explicit claim in A does not block B, but blocks a second agent inside A
    await rpc('claim', { pattern: 'use.js', intent: 'a owns it' }, sa.token);
    const c = await rpc('claim', { pattern: 'use.js', intent: 'b too' }, sb.token);
    assert.equal(c.ok, true);
    const sa2 = await rpc('register', { agent: 'codex', cwd: a.dir });
    const c2 = await rpc('claim', { pattern: 'use.js' }, sa2.token);
    assert.equal(c2.ok, false, 'inside one workspace the claim still holds');
    const board = await rpc('cli_board', { cwd: a.dir });
    assert.equal(board.root, main, 'the board for a workspace is the project board');
    assert.equal(board.agents.length, 4);
  } finally {
    await d.close();
  }
});

test('installed dependencies are linked into workspaces and the scratch merge, and never committed', () => {
  const { main, g } = repo();
  fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules/\n'); // a trailing slash does not match a symlink
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'ignore');
  fs.mkdirSync(path.join(main, 'node_modules'));
  fs.writeFileSync(path.join(main, 'node_modules', 'dep.txt'), 'installed\n');
  fs.mkdirSync(path.join(main, '.zrun'));
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'deps', run: 'test -f node_modules/dep.txt' }] }));
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'policy');
  const a = createWorkspace(main, 'a');
  assert.ok(fs.lstatSync(path.join(a.dir, 'node_modules')).isSymbolicLink());
  assert.equal(g(a.dir, 'status', '--porcelain'), '', 'the link is not shown as an untracked file');
  fs.writeFileSync(path.join(a.dir, 'feature.js'), 'x\n');
  const r = integrate(main, 'a', { commit: true });
  assert.equal(r.ok, true, r.steps.join('\n'));
  assert.ok(!g(main, 'ls-files').split('\n').includes('node_modules'), 'node_modules was not committed');
  assert.equal(g(main, 'ls-files', '--', 'feature.js'), 'feature.js');
});

test('integrate: a check that already fails on the base branch does not block the merge, a new failure does', () => {
  const { main, g } = repo();
  fs.mkdirSync(path.join(main, '.zrun'));
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'old', run: 'echo broken; exit 1' }, { name: 'nofoo', run: '! test -f foo.txt' }] }));
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'policy');
  const a = createWorkspace(main, 'a');
  fs.writeFileSync(path.join(a.dir, 'ok.js'), 'x\n');
  const r = integrate(main, 'a', { commit: true });
  assert.equal(r.ok, true, r.steps.join('\n'));
  assert.deepEqual(r.preexisting, ['old']);
  const b = createWorkspace(main, 'b');
  fs.writeFileSync(path.join(b.dir, 'foo.txt'), 'x\n');
  const r2 = integrate(main, 'b', { commit: true });
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.failedChecks, ['nofoo']);
  assert.ok(!fs.existsSync(path.join(main, 'foo.txt')));
});

test('term: agents asked for while a session runs join it as new builders in their own workspaces, with no second terminal', async () => {
  const { main, g } = repo();
  const eng = new FakeEngine();
  await startTerm(main, ['claude'], eng, { open: () => true });
  const before = eng.spawned.length;
  eng.attached = 1;
  let opened = 0;
  const code = await startTerm(main, ['claude'], eng, { open: () => (opened++, true) });
  assert.equal(code, 0);
  assert.equal(opened, 0, 'no duplicate tab when the session is already open');
  const added = eng.spawned.slice(before);
  assert.equal(added.length, 1);
  assert.ok(added[0]);
  assert.match(added[0]!.command, /--workspace=claude/);
  assert.ok(added[0]!.detached);
  void g;
});

test('integrate --auto: a simple change lands, a big one or one overlapping the base is verified but left for a human', () => {
  const { main, g } = repo();
  const a = createWorkspace(main, 'small');
  fs.writeFileSync(path.join(a.dir, 'one.js'), 'x\n');
  const r = integrate(main, 'small', { commit: true, auto: { maxFiles: 2, maxLines: 50 } });
  assert.equal(r.ok, true, r.steps.join('\n'));
  assert.deepEqual(r.needsHuman, []);
  assert.equal(g(main, 'ls-files', '--', 'one.js'), 'one.js', 'landed');
  const b = createWorkspace(main, 'big');
  for (const f of ['a', 'b', 'c']) fs.writeFileSync(path.join(b.dir, `${f}.js`), 'x\n');
  const r2 = integrate(main, 'big', { commit: true, auto: { maxFiles: 2, maxLines: 50 } });
  assert.equal(r2.ok, true);
  assert.match(r2.needsHuman.join(), /3 files/);
  assert.equal(g(main, 'ls-files', '--', 'a.js'), '', 'not landed');
  // both sides changed lib.js
  const c = createWorkspace(main, 'overlap');
  fs.writeFileSync(path.join(c.dir, 'lib.js'), 'exports.greet = () => "hello";\n');
  g(c.dir, 'commit', '-qam', 'lib in workspace');
  fs.writeFileSync(path.join(main, 'lib.js'), 'exports.greet = () => "hi";\n// base side\n');
  g(main, 'commit', '-qam', 'lib on base');
  const r3 = integrate(main, 'overlap', { auto: { maxFiles: 20, maxLines: 500 } });
  assert.match(r3.needsHuman.join(), /also changed lib\.js/);
});

test('integrate --auto: tests the tester wrote do not count toward the size limit', () => {
  const { main, g } = repo();
  const w = createWorkspace(main, 'withtests');
  fs.writeFileSync(path.join(w.dir, 'feature.js'), 'x\n');
  fs.mkdirSync(path.join(w.dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'tests', 'big.test.js'), 'y\n'.repeat(300));
  const r = integrate(main, 'withtests', { commit: true, auto: { maxFiles: 2, maxLines: 50 } });
  assert.deepEqual(r.needsHuman, [], r.needsHuman.join());
  assert.equal(g(main, 'ls-files', '--', 'tests/big.test.js'), 'tests/big.test.js');
});

test('daemon: with two workspaces running, supervised becomes gated (review every turn, commits wait); one alone stays supervised', async () => {
  const { tmp, main } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const a = createWorkspace(main, 'a');
  const b = createWorkspace(main, 'b');
  const sock = path.join(tmp, 'g.sock');
  const d = await startDaemon({ socket: sock, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 100_000 });
  try {
    await call('register', { cwd: a.dir, agent: 'claude' }, { socket: sock });
    const one = await call<{ autonomy: string }>('cli_board', { cwd: main }, { socket: sock });
    assert.equal(one.autonomy, 'supervised');
    await call('register', { cwd: b.dir, agent: 'claude' }, { socket: sock });
    const two = await call<{ autonomy: string }>('cli_board', { cwd: main }, { socket: sock });
    assert.equal(two.autonomy, 'gated');
  } finally {
    await d.close();
  }
});

test('daemon: a workspace whose turn passed its gates lands by itself; a complex one is held and shown on the board as needing you', async () => {
  const { tmp, main, g } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  setConfig('workspace.maxFiles', '2', 'project', main);
  const w = createWorkspace(main, 'w');
  const socket = path.join(tmp, 'auto.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 100 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  const turn = async (token: string, files: Record<string, string>) => {
    await rpc('prompt_context', { prompt: 'work' }, token);
    for (const [f, c] of Object.entries(files)) {
      fs.writeFileSync(path.join(w.dir, f), c);
      await rpc('record_edit', { path: path.join(w.dir, f) }, token);
    }
    await rpc('turn_end', {}, token);
  };
  const waitFor = async (pred: (b: any) => boolean) => {
    for (let i = 0; i < 150; i++) {
      const b = await rpc('cli_board', { cwd: main });
      if (pred(b)) return b;
      await new Promise((r) => setTimeout(r, 200));
    }
    return rpc('cli_board', { cwd: main });
  };
  try {
    const s = await rpc('register', { agent: 'claude', cwd: w.dir, pane: { socket: 'x', id: '%1' } });
    await turn(s.token, { 'small.js': 'x\n' });
    const landed = await waitFor((b) => b.integrations?.some((i: any) => i.state === 'landed'));
    assert.ok(landed.integrations.some((i: any) => i.state === 'landed'), JSON.stringify(landed.integrations));
    assert.equal(g(main, 'ls-files', '--', 'small.js'), 'small.js');
    await turn(s.token, { 'a.js': 'x\n', 'b.js': 'x\n', 'c.js': 'x\n' });
    const held = await waitFor((b) => b.integrations?.some((i: any) => i.state === 'needs-you'));
    assert.ok(held.integrations.some((i: any) => i.state === 'needs-you'), JSON.stringify(held.integrations));
    assert.ok(held.attention.some((a: any) => a.level === 'now' && /3 files/.test(a.text)), 'the board asks for a human');
    assert.equal(g(main, 'ls-files', '--', 'a.js'), '', 'not landed');
  } finally {
    await d.close();
  }
});

test('turn gate: a check that already fails on the committed state, with the same output, does not send the agent back; a new failure does', async () => {
  const { tmp, main, g } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  fs.mkdirSync(path.join(main, '.zrun'));
  fs.writeFileSync(path.join(main, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'lint', run: 'echo "src/a.ts:12:3 error old problem"; exit 1' }, { name: 'nofoo', run: '! test -f foo.txt' }] }));
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'policy');
  const { preexistingFailures } = await import('../../src/workspace/workspace.js');
  const { runChecks } = await import('../../src/harness/checks.js');
  const specs = [{ name: 'lint', run: 'echo "src/a.ts:99:7 error old problem"; exit 1' }, { name: 'nofoo', run: '! test -f foo.txt' }];
  // the committed state has the same lint failure (only the line number moved): not the change's doing
  const specsAtHead = [{ name: 'lint', run: 'echo "src/a.ts:12:3 error old problem"; exit 1' }, specs[1]!];
  fs.writeFileSync(path.join(main, 'foo.txt'), 'x');
  const failing = runChecks(specs, main).filter((r) => !r.ok);
  assert.deepEqual(failing.map((f) => f.name).sort(), ['lint', 'nofoo']);
  const sha = g(main, 'rev-parse', 'HEAD');
  assert.deepEqual(preexistingFailures(main, sha, specsAtHead.map((s) => ({ ...s })), failing), ['lint']);
});

test('a workspace behind the base branch is synced when clean, left alone when it has uncommitted work or the merge conflicts', () => {
  const { main, g } = repo();
  const a = createWorkspace(main, 'a');
  const b = createWorkspace(main, 'b');
  fs.writeFileSync(path.join(main, 'landed.js'), 'x\n');
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'landed');
  const info = behindBase(main, 'a');
  assert.equal(info.behind, 1);
  assert.deepEqual(info.files, ['landed.js']);
  const r = syncWorkspace(main, 'a');
  assert.equal(r.synced, true);
  assert.ok(fs.existsSync(path.join(a.dir, 'landed.js')));
  assert.equal(syncWorkspace(main, 'a').reason, 'already up to date');
  fs.writeFileSync(path.join(b.dir, 'wip.js'), 'x\n');
  assert.match(syncWorkspace(main, 'b').reason ?? '', /uncommitted/);
  // conflict: both changed lib.js
  g(b.dir, 'add', '-A'); g(b.dir, 'commit', '-qm', 'wip');
  fs.writeFileSync(path.join(b.dir, 'lib.js'), 'exports.greet = () => "b";\n');
  g(b.dir, 'commit', '-qam', 'b lib');
  fs.writeFileSync(path.join(main, 'lib.js'), 'exports.greet = () => "main";\n');
  g(main, 'commit', '-qam', 'main lib');
  const c = syncWorkspace(main, 'b');
  assert.equal(c.synced, false);
  assert.match(c.reason ?? '', /conflicts/);
  assert.equal(g(b.dir, 'status', '--porcelain'), '', 'the workspace was left clean');
});

test('a note addressed to an idle builder wakes it (pasted into its pane), at most 3 times in ten minutes; busy builders and helpers are not pasted into', async () => {
  const { tmp, main } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const eng = new FakeEngine();
  const socket = path.join(tmp, 'n.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 100_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: main, pane: { socket: 'x', id: '%1' } });
    const b = await rpc('register', { agent: 'claude', cwd: main, pane: { socket: 'x', id: '%2' } });
    const bLabel = (await rpc('cli_board', { cwd: main })).agents.find((x: any) => x.id === b.sessionId || x.pane?.id === '%2')?.label as string;
    assert.ok(bLabel, 'found the second builder');
    await rpc('note_add', { text: 'styling is done', to: bLabel }, a.token);
    assert.equal(eng.pasted.length, 1);
    assert.equal(eng.pasted[0]!.pane, '%2');
    assert.match(eng.pasted[0]!.text, /styling is done/);
    await rpc('note_add', { text: 'again 1', to: bLabel }, a.token);
    await rpc('note_add', { text: 'again 2', to: bLabel }, a.token);
    await rpc('note_add', { text: 'again 3', to: bLabel }, a.token);
    assert.equal(eng.pasted.length, 3, 'capped');
    // a note to nobody in particular wakes nobody
    await rpc('note_add', { text: 'fyi' }, a.token);
    assert.equal(eng.pasted.length, 3);
  } finally {
    await d.close();
  }
});

test('a builder that saved "blocked" on another builder is woken when that builder finishes; a similar task is flagged at prompt time; landed unused workspaces are listed and pruned', async () => {
  const { tmp, main } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const eng = new FakeEngine();
  const socket = path.join(tmp, 'w.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => eng, monitorMs: 100_000 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const a = await rpc('register', { agent: 'claude', cwd: main, pane: { socket: 'x', id: '%1' } });
    const b = await rpc('register', { agent: 'claude', cwd: main, pane: { socket: 'x', id: '%2' } });
    const labels = (await rpc('cli_board', { cwd: main })).agents.map((x: any) => x.label) as string[];
    const [la, lb] = labels as [string, string];
    // similar tasks: the second is told, and the board shows it
    await rpc('prompt_context', { prompt: 'redesign the footer with calmer colours' }, a.token);
    const ctx = await rpc('prompt_context', { prompt: 'change the footer layout' }, b.token);
    assert.match(ctx.text, /overlaps with .* on: footer/);
    const board = await rpc('cli_board', { cwd: main });
    assert.ok(board.attention.some((x: any) => /same thing/.test(x.text)), 'the board shows the overlap');
    // a is blocked on b; b finishes its turn: a is woken
    await rpc('turn_end', {}, a.token); // a is idle
    await rpc('state_put', { state: { goal: 'footer', status: 'blocked', plan: [{ step: 'wait', state: 'doing' }], next_action: `wait for ${lb}` } }, a.token);
    const before = eng.pasted.length;
    await rpc('turn_end', {}, b.token);
    assert.equal(eng.pasted.length, before + 1);
    assert.equal(eng.pasted.at(-1)!.pane, '%1');
    assert.match(eng.pasted.at(-1)!.text, new RegExp(`${lb}.*finished`));
    void la;
  } finally {
    await d.close();
  }
  // prune: landed, clean, unused workspaces go; one with work stays
  const { pruneWorkspaces } = await import('../../src/workspace/workspace.js');
  const w1 = createWorkspace(main, 'done');
  const w2 = createWorkspace(main, 'busy');
  fs.writeFileSync(path.join(w2.dir, 'x.js'), 'x\n');
  assert.deepEqual(pruneWorkspaces(main, [], true), ['done']);
  assert.deepEqual(pruneWorkspaces(main, ['done']), []);
  assert.deepEqual(pruneWorkspaces(main), ['done']);
  assert.ok(!fs.existsSync(w1.dir));
  assert.ok(fs.existsSync(w2.dir));
});

test('daemon: a workspace that conflicts with what another landed first is sent back to its builder to resolve, twice at most', async () => {
  const { tmp, main, g } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  fs.writeFileSync(path.join(main, 'shared.js'), 'one\n');
  g(main, 'add', '-A'); g(main, 'commit', '-m', 'shared');
  const w = createWorkspace(main, 'w');
  const socket = path.join(tmp, 'conf.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine(), monitorMs: 100 });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const s = await rpc('register', { agent: 'claude', cwd: w.dir, pane: { socket: 'x', id: '%1' } });
    await rpc('prompt_context', { prompt: 'work' }, s.token);
    // the base moves on the same file after the turn started (another workspace landed first)
    fs.writeFileSync(path.join(main, 'shared.js'), 'base side\n');
    g(main, 'add', '-A'); g(main, 'commit', '-m', 'base change');
    fs.writeFileSync(path.join(w.dir, 'shared.js'), 'workspace side\n');
    await rpc('record_edit', { path: path.join(w.dir, 'shared.js') }, s.token);
    await rpc('turn_end', {}, s.token);
    let notes: any[] = [];
    for (let i = 0; i < 150 && !notes.some((n) => /conflicts with/.test(n.text)); i++) {
      await new Promise((r) => setTimeout(r, 200));
      notes = (await rpc('notes_read', {}, s.token)).notes;
    }
    assert.ok(notes.some((n) => /conflicts with .* shared\.js/.test(n.text) && /git merge/.test(n.text)), JSON.stringify(notes));
    assert.equal(g(main, 'show', 'HEAD:shared.js'), 'base side', 'the base is untouched');
  } finally {
    await d.close();
  }
});

test('announce: naming files another builder (in its own workspace) already announced returns a warning and notes the other builder', async () => {
  const { tmp, main } = repo();
  process.env.ZRUN_HOME = path.join(tmp, 'home');
  const a = createWorkspace(main, 'a');
  const b = createWorkspace(main, 'b');
  const socket = path.join(tmp, 'ann.sock');
  const d = await startDaemon({ socket, store: new MemoryStore(), engineFor: () => new FakeEngine() });
  const rpc = (m: string, p: Record<string, unknown>, token?: string) => call<any>(m, p, { socket, token });
  try {
    const s1 = await rpc('register', { agent: 'claude', cwd: a.dir });
    const s2 = await rpc('register', { agent: 'claude', cwd: b.dir });
    const r1 = await rpc('set_intent', { summary: 'hero', files: ['lib.js'] }, s1.token);
    assert.equal(r1.warning, undefined);
    const r2 = await rpc('set_intent', { summary: 'design', files: ['./lib.js', 'x.js'] }, s2.token);
    assert.match(r2.warning, /also working on lib\.js/);
    const notes = (await rpc('notes_read', {}, s1.token)).notes;
    assert.ok(notes.some((n: any) => /announced work on lib\.js/.test(n.text)));
  } finally {
    await d.close();
  }
});

test('integrate --auto reads symbols: different functions in one file land; the same function, or a changelog, are handled', () => {
  const file = (a: string, b: string) => `function one() {\n  return "${a}";\n}\n\nfunction two() {\n  return "${b}";\n}\n`;
  const { main, g } = repo({ 'f.js': file('a', 'b'), 'CHANGELOG.md': '# log\n- first\n' });
  const auto = { maxFiles: 20, maxLines: 500 };
  // different functions of one file: both sides changed f.js, but nobody changed the same symbol
  const w1 = createWorkspace(main, 'w1');
  fs.writeFileSync(path.join(w1.dir, 'f.js'), file('a2', 'b'));
  g(w1.dir, 'commit', '-qam', 'edit one');
  fs.writeFileSync(path.join(main, 'f.js'), file('a', 'b2'));
  g(main, 'commit', '-qam', 'edit two');
  const r1 = integrate(main, 'w1', { auto: auto });
  assert.equal(r1.ok, true, r1.steps.join('\n'));
  assert.deepEqual(r1.symbolOverlap, []);
  assert.deepEqual(r1.needsHuman, [], 'no human needed');
  assert.match(r1.steps.join('\n'), /different functions/);
  // the same function edited on both sides (clean textual merge) is held
  const w2 = createWorkspace(main, 'w2');
  fs.writeFileSync(path.join(w2.dir, 'f.js'), '// top\n' + file('a2', 'b2').replace('return "a2";', 'return "a3";'));
  g(w2.dir, 'commit', '-qam', 'edit one again');
  fs.writeFileSync(path.join(main, 'f.js'), file('a2', 'b2').replace('function one() {', 'function one() {\n  // note'));
  g(main, 'commit', '-qam', 'edit one on base');
  const r2 = integrate(main, 'w2', { auto: auto });
  assert.ok(r2.symbolOverlap.some((o) => o.file === 'f.js' && o.symbols.includes('one')), JSON.stringify(r2.symbolOverlap));
  assert.match(r2.needsHuman.join(), /f\.js \(one\)/);
  // changelog appended on both sides merges by union
  const w3 = createWorkspace(main, 'w3');
  fs.appendFileSync(path.join(w3.dir, 'CHANGELOG.md'), '- from workspace\n');
  g(w3.dir, 'commit', '-qam', 'log w');
  fs.appendFileSync(path.join(main, 'CHANGELOG.md'), '- from base\n');
  g(main, 'commit', '-qam', 'log b');
  const r3 = integrate(main, 'w3', {});
  assert.equal(r3.ok, true, r3.steps.join('\n'));
  const log = fs.readFileSync(path.join(main, 'CHANGELOG.md'), 'utf8');
  assert.ok(log.includes('from workspace') && log.includes('from base'));
});
