import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startMockApi, toolResults, userTexts, type Step } from './mock-api.js';

/**
 * Phase A, as far as it can go without a login: the REAL `claude` binary runs real turns (tools, hooks,
 * MCP) against a scripted API, wrapped by `zrun run`. Skipped when claude is not installed.
 */
const here = path.dirname(fileURLToPath(import.meta.url)); // dist/test/e2e
const cli = path.resolve(here, '../../src/cli.js');
const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;

interface Rig {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  log: () => any[];
  stop: () => void;
}

function rig(setup?: (root: string) => void): Rig {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zlreal-')));
  const root = path.join(tmp, 'proj');
  fs.mkdirSync(root);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  setup?.(root);
  const home = path.join(tmp, 'zhome');
  const env = { ...process.env, HOME: path.join(tmp, 'h'), ZRUN_HOME: home, ANTHROPIC_API_KEY: 'sk-ant-fake', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  fs.mkdirSync(env.HOME!, { recursive: true });
  const log = () => {
    const files: string[] = [];
    const walk = (d: string) => fs.existsSync(d) && fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name === 'runlog.jsonl' && files.push(path.join(d, e.name))));
    walk(home);
    return files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  };
  const stop = () => {
    spawnSync(process.execPath, [cli, 'daemon', 'stop'], { env, stdio: 'ignore' });
  };
  return { root, home, env, log, stop };
}

async function runClaude(r: Rig, steps: Step[], prompt: string, role?: string, pre: string[] = []) {
  const api = await startMockApi(steps);
  const args = [cli, 'run', ...(role ? ['--role', role] : []), ...pre, 'claude', '-p', prompt, '--dangerously-skip-permissions'];
  const child = spawn(process.execPath, args, { cwd: r.root, env: { ...r.env, ANTHROPIC_BASE_URL: api.url }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const code = await new Promise<number | null>((res) => {
    const t = setTimeout(() => (child.kill('SIGKILL'), res(null)), 100_000);
    child.on('close', (c) => (clearTimeout(t), res(c)));
  });
  await api.close();
  return { code, out, api };
}

const opts = { skip: !hasClaude && 'claude is not installed', timeout: 150_000 };

test('real claude: an edit goes through the hooks, the turn is recorded with a checkpoint', opts, async () => {
  const r = rig();
  try {
    const file = path.join(r.root, 'b.ts');
    const { out, api } = await runClaude(r, [[{ type: 'tool_use', name: 'Write', input: { file_path: file, content: 'export const b = 2;\n' } }], [{ type: 'text', text: 'done' }]], 'add b.ts');
    assert.equal(fs.readFileSync(file, 'utf8'), 'export const b = 2;\n', out);
    const ev = r.log();
    assert.ok(ev.some((e) => e.kind === 'turn_start'), 'turn_start recorded by the prompt hook');
    assert.ok(ev.some((e) => e.kind === 'turn_end' && e.files === 1), 'turn_end with one file recorded by the stop/post hooks');
    assert.ok(ev.some((e) => e.kind === 'checkpoint'), 'a checkpoint was taken');
    assert.ok(api.requests.length >= 2);
    // the harness context reached the model through the prompt hook
    assert.ok(userTexts(api.requests).join('\n').includes('zrun'), 'zrun context was injected');
  } finally {
    r.stop();
  }
});

test('real claude: a failing check blocks the stop, the agent fixes it, the gate then passes', opts, async () => {
  const r = rig((root) => {
    fs.mkdirSync(path.join(root, '.zrun'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zrun', 'harness.json'), JSON.stringify({ checks: [{ name: 'flag', run: 'test -f ok.flag', on: 'turn' }], gateRetries: 3 }));
  });
  try {
    const { out, api } = await runClaude(
      r,
      [
        [{ type: 'tool_use', name: 'Write', input: { file_path: path.join(r.root, 'c.ts'), content: 'export const c = 3;\n' } }],
        [{ type: 'text', text: 'done' }], // stop is refused: check "flag" fails
        [{ type: 'tool_use', name: 'Write', input: { file_path: path.join(r.root, 'ok.flag'), content: 'ok\n' } }],
        [{ type: 'text', text: 'fixed' }],
      ],
      'add c.ts',
    );
    assert.ok(fs.existsSync(path.join(r.root, 'ok.flag')), out);
    assert.match(userTexts(api.requests).join('\n') + toolResults(api.requests).join('\n'), /flag/, 'the failing check was shown to the agent');
    const gates = r.log().filter((e) => e.kind === 'gate');
    assert.ok(gates.some((e) => e.failed.includes('flag')), 'a failed gate is logged');
    assert.ok(gates.some((e) => e.failed.length === 0), 'a passing gate is logged');
  } finally {
    r.stop();
  }
});

test('real claude: protected paths and destructive commands are refused with the reason', opts, async () => {
  const r = rig((root) => {
    fs.mkdirSync(path.join(root, '.zrun'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zrun', 'harness.json'), JSON.stringify({ protectedPaths: ['secret.txt'] }));
  });
  try {
    const secret = path.join(r.root, 'secret.txt');
    const { api } = await runClaude(
      r,
      [
        [{ type: 'tool_use', name: 'Write', input: { file_path: secret, content: 'x' } }],
        [{ type: 'tool_use', name: 'Bash', input: { command: 'git push --force origin main', description: 'push' } }],
        [{ type: 'text', text: 'done' }],
      ],
      'touch secret',
    );
    assert.equal(fs.existsSync(secret), false, 'the protected file was not written');
    const results = toolResults(api.requests).join('\n');
    assert.match(results, /secret\.txt/);
    assert.match(results, /force|destructive|blocked/i);
    const blocks = r.log().filter((e) => e.kind === 'block').map((e) => e.what);
    assert.ok(blocks.includes('edit') && blocks.includes('command'), `blocks logged: ${blocks}`);
  } finally {
    r.stop();
  }
});

test('real claude: zrun MCP tools work from inside a real session', opts, async () => {
  const r = rig();
  try {
    const { api } = await runClaude(
      r,
      [
        [{ type: 'tool_use', name: 'mcp__zrun__get_context', input: {} }],
        [{ type: 'tool_use', name: 'mcp__zrun__announce', input: { summary: 'looking around' } }],
        [{ type: 'text', text: 'done' }],
      ],
      'look around',
    );
    const results = toolResults(api.requests).join('\n');
    assert.ok(!/No such tool|not available|Error:/i.test(results), results);
    assert.ok(results.length > 0);
    if (process.env.ZRUN_DEBUG_TEST) console.log(results);
  } finally {
    r.stop();
  }
});

test('real claude: "zrun run --workspace=w1" works in its own worktree and the main checkout is untouched', opts, async () => {
  const r = rig();
  try {
    const { out, api } = await runClaude(r, [[{ type: 'tool_use', name: 'Write', input: { file_path: path.join(path.dirname(r.root), 'proj-workspaces', 'w1', 'w.ts'), content: 'export const w = 1;\n' } }], [{ type: 'text', text: 'done' }]], 'add w.ts', undefined, ['--workspace=w1']);
    const wsDir = path.join(path.dirname(r.root), 'proj-workspaces', 'w1');
    assert.ok(fs.existsSync(path.join(wsDir, 'w.ts')), out);
    assert.equal(fs.existsSync(path.join(r.root, 'w.ts')), false, 'the main checkout did not get the file');
    assert.match(execFileSync('git', ['branch', '--list', 'zrun/w1'], { cwd: r.root, encoding: 'utf8' }), /zrun\/w1/);
    assert.ok(r.log().some((e) => e.kind === 'turn_end' && e.files === 1), 'the turn was recorded against the shared project');
    assert.ok(api.requests.length >= 2);
  } finally {
    r.stop();
  }
});
