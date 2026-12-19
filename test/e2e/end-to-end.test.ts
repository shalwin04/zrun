import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setConfig } from '../../src/core/config.js';
import { TmuxEngine } from '../../src/term/tmux.js';

const here = path.dirname(fileURLToPath(import.meta.url)); // dist/test/e2e
const cli = path.resolve(here, '../../src/cli.js');
const fakeAgent = path.join(here, 'fake-agent.js');
const engineProbe = new TmuxEngine('/nonexistent');

type Entry = { role: string; ev: string; [k: string]: any };
const readLog = (file: string): Entry[] =>
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];

async function waitFor<T>(what: string, fn: () => T | undefined | false, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

const FEATURE = 'export const f = 1;\nexport const g = 2;\nexport const h = 3;\n';
const FIXED = 'export const f = 1;\nexport const g = 3;\nexport const h = 3;\n';
const STATE = (next: string) => ({ goal: 'add feature', status: 'in_progress', plan: [{ step: 'write feature', state: 'done' }], next_action: next });

const PLAN = {
  builder: {
    rules: [
      { match: 'add feature', runs: [[{ type: 'tool', name: 'announce', args: { summary: 'adding feature.ts' } }, { type: 'edit', file: 'feature.ts', content: FEATURE }]], state: STATE('commit') },
      { match: 'Review by', runs: [[]] },
      { match: 'fix it', runs: [[{ type: 'edit', file: 'feature.ts', content: FIXED }]], state: STATE('commit') },
      { match: 'commit it', runs: [[{ type: 'bash', command: 'git add -A && git commit -qm feat' }]] },
    ],
  },
  reviewer: {
    rules: [
      {
        match: 'Review request',
        runs: [
          [
            { type: 'edit', file: 'feature.ts', content: 'tampered' },
            { type: 'tool', name: 'submit_review', args: { verdict: 'changes', findings: [{ file: 'feature.ts', line: 2, severity: 'blocker', text: 'g must be 3' }, { file: 'feature.ts', severity: 'nit', text: 'add a comment' }] } },
          ],
          [{ type: 'tool', name: 'submit_review', args: { verdict: 'approve' } }],
        ],
      },
    ],
  },
};

test(
  'end to end: real tmux, real daemon and CLI, scripted agents: coordination, review, wake and commit gate',
  { skip: !engineProbe.available().ok && 'tmux 3.2+ not available', timeout: 120_000 },
  async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zle2e-')));
    const home = path.join(tmp, 'home');
    const tmuxSock = path.join(tmp, 't.sock');
    const proj = path.join(tmp, 'proj');
    const bin = path.join(tmp, 'bin');
    const planFile = path.join(tmp, 'plan.json');
    const logFile = path.join(tmp, 'log.jsonl');
    fs.mkdirSync(proj);
    fs.mkdirSync(bin);
    fs.writeFileSync(planFile, JSON.stringify(PLAN));
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });
    const g = (...a: string[]) => execFileSync('git', a, { cwd: proj, stdio: 'ignore' });
    g('init', '-q');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    fs.writeFileSync(path.join(proj, 'README.txt'), 'hello\n');
    g('add', '-A');
    g('commit', '-qm', 'init');

    const env = {
      ...process.env,
      ZRUN_HOME: home,
      ZRUN_TMUX_SOCKET: tmuxSock,
      ZRUN_NO_SETUP: '1',
      FAKE_PLAN: planFile,
      FAKE_LOG: logFile,
      FAKE_IGNORE_DENY: '1',
      PATH: `${bin}:${process.env.PATH}`,
    };
    process.env.ZRUN_HOME = home;
    setConfig('review.mode', 'commit', 'global', proj);
    setConfig('review.commitGate', 'block', 'global', proj);
    setConfig('review.minLines', '0', 'global', proj);

    const engine = new TmuxEngine(tmuxSock);
    const zrun = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { cwd: proj, env, encoding: 'utf8' });
    const envArgs = ['ZRUN_HOME', 'ZRUN_TMUX_SOCKET', 'ZRUN_NO_SETUP', 'FAKE_PLAN', 'FAKE_LOG', 'FAKE_IGNORE_DENY', 'PATH'].map((k) => `${k}='${(env as any)[k]}'`).join(' ');
    const run = (extra: string) => `env ${envArgs} '${process.execPath}' '${cli}' run ${extra}claude`;
    const log = () => readLog(logFile);
    const by = (role: string, ev: string) => log().filter((e) => e.role === role && e.ev === ev);

    try {
      const session = 'e2e';
      const builderPane = engine.spawn({ session, cwd: proj, command: run('') });
      await waitFor('builder ready', () => by('builder', 'ready').length);
      const reviewerPane = engine.spawn({ session, cwd: proj, command: run('--role reviewer '), split: 'down' });
      const ready = await waitFor('reviewer ready', () => by('reviewer', 'ready')[0]);
      assert.deepEqual(by('builder', 'ready')[0]!.deny, [], 'a builder has no denied tools');
      assert.ok((ready.deny as string[]).includes('Edit') && (ready.deny as string[]).includes('Write'), 'the reviewer settings deny the edit tools');

      // both are registered with their roles
      const status = zrun('status');
      assert.match(status.stdout, /claude#/);
      assert.match(status.stdout, /claude-reviewer#/);

      // 1. the builder gets a task typed into its pane: announces, edits (hooks pass), saves state when the Stop hook asks
      engine.paste(builderPane, 'please add feature', true);
      await waitFor('builder turn done', () => by('builder', 'turn-done').length >= 1);
      assert.ok(by('builder', 'edit-ok').some((e) => e.file === 'feature.ts'));
      assert.ok(by('builder', 'stop-asked-for-state').length >= 1, 'the Stop hook asked for working state after a changing turn');
      assert.equal(fs.readFileSync(path.join(proj, 'feature.ts'), 'utf8'), FEATURE);
      const state = zrun('state');
      assert.match(state.stdout, /add feature/);

      // 2. a review is requested: the packet is pasted into the reviewer pane
      const req = zrun('review', 'now');
      assert.equal(req.status, 0, req.stdout + req.stderr);
      await waitFor('reviewer got the packet', () => by('reviewer', 'prompt').some((e) => /Review request/.test(e.text) && /\+export const g = 2/.test(e.text)));
      // the reviewer is read-only: its edit was refused by the hook (exit 2) and nothing changed on disk
      await waitFor('reviewer edit blocked', () => by('reviewer', 'edit-blocked').length);
      assert.match(by('reviewer', 'edit-blocked')[0]!.reason, /read-only/);
      assert.equal(fs.readFileSync(path.join(proj, 'feature.ts'), 'utf8'), FEATURE);
      await waitFor('review submitted', () => by('reviewer', 'tool').some((e) => e.name === 'submit_review' && !e.isError));

      // 3. the builder is woken with the blocker (and not the nit)
      const woken = await waitFor('builder woken with findings', () => by('builder', 'prompt').find((e) => /Review by/.test(e.text)));
      assert.match(woken.text, /g must be 3/);
      assert.doesNotMatch(woken.text, /add a comment/);
      await waitFor('wake turn done', () => by('builder', 'turn-done').length >= 2);

      // 4. the commit gate holds an unfixed change
      engine.paste(builderPane, 'now commit it', true);
      const blocked = await waitFor('commit blocked', () => by('builder', 'bash-blocked')[0]);
      assert.match(blocked.reason, /asked for 1 fix/);
      assert.equal(execFileSync('git', ['log', '--oneline'], { cwd: proj, encoding: 'utf8' }).trim().split('\n').length, 1, 'no commit happened');
      await waitFor('commit turn done', () => by('builder', 'turn-done').length >= 3);

      // 5. the builder fixes it; the fix is reviewed and approved
      engine.paste(builderPane, 'ok fix it', true);
      await waitFor('fix turn done', () => by('builder', 'turn-done').length >= 4);
      assert.equal(fs.readFileSync(path.join(proj, 'feature.ts'), 'utf8'), FIXED);
      const req2 = zrun('review', 'now');
      assert.equal(req2.status, 0, req2.stdout + req2.stderr);
      await waitFor('second review submitted', () => by('reviewer', 'tool').filter((e) => e.name === 'submit_review').length >= 2);
      await waitFor('approval recorded', () => /approve/.test(zrun('review', 'status').stdout));

      // 6. the gate now lets the commit through
      engine.paste(builderPane, 'commit it now', true);
      await waitFor('commit ok', () => by('builder', 'bash-ok').find((e) => /git commit/.test(e.command)));
      const commits = execFileSync('git', ['log', '--oneline'], { cwd: proj, encoding: 'utf8' }).trim();
      assert.match(commits, /feat/);

      // the builder learned about the reviewer from zrun's own prompt-time context
      assert.ok(by('builder', 'prompt-context').some((e) => /claude-reviewer#/.test(e.text)), 'the builder was told a reviewer is active');
      // and the pasted lines reached the agents' real terminals intact
      assert.match(engine.capture(builderPane, 50), /fake builder ready/);
      assert.match(engine.capture(reviewerPane, 50), /fake reviewer ready/);
    } finally {
      zrun('daemon', 'stop');
      engine.killServer();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);
