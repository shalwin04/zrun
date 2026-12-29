import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startUiServer } from '../../src/ui/server.js';
import { RunManager } from '../../src/ui/runs.js';

// commits made by the server need an identity; a CI box may have none
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

/** A stand-in for `zrun code --json`: says hello, asks a question, waits for the answer, then ends. Also obeys message and abort. */
const FAKE = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'hello', protocol: 'zrun-code', v: 1 });
out({ type: 'usage', n: 1, input: 100, output: 10, cacheRead: 5, cacheWrite: 0, calls: 1 });
out({ type: 'permission_request', id: 'p1', kind: 'install', reason: 'changes packages', summary: 'bash: npm install x' });
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'permission') { out({ type: 'permission_result', outcome: m.answer === 'no' ? 'asked-no' : 'asked-yes' }); out({ type: 'tool', id: 'c', name: 'bash', args: {}, text: 'ok', isError: false, ms: 1 }); out({ type: 'end', ending: 'done', calls: 1, usage: {}, cost: 0.12, log: '/tmp/x.jsonl' }); process.exit(0); }
  if (m.type === 'message') out({ type: 'text', text: 'got: ' + m.text });
  if (m.type === 'abort') { out({ type: 'end', ending: 'aborted', calls: 1, usage: {} }); process.exit(130); }
});
`;

async function setup() {
  const home = tmp('zui-state-');
  const repo = tmp('zui-repo-');
  sh(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const script = path.join(home, 'fake.js');
  fs.writeFileSync(script, FAKE);
  const ui = await startUiServer({ stateDir: home, staticDir: home, seedProjects: () => [repo], runCommand: [process.execPath, [script]] });
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${ui.port}${p}`, { method, headers: { authorization: `Bearer ${ui.token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  const cleanup = async () => {
    await ui.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(`${repo}-workspaces`, { recursive: true, force: true });
  };
  return { ui, repo, home, call, cleanup };
}

const until = async (f: () => boolean, ms = 4000) => {
  for (let i = 0; i < ms / 25 && !f(); i++) await new Promise((r) => setTimeout(r, 25));
};

test('access: token required, other hosts refused, cookie after the first visit', async () => {
  const s = await setup();
  try {
    const noAuth = await fetch(`http://127.0.0.1:${s.ui.port}/api/state`);
    assert.equal(noAuth.status, 401);
    const first = await fetch(`http://127.0.0.1:${s.ui.port}/?token=${s.ui.token}`, { redirect: 'manual' });
    assert.equal(first.status, 302);
    assert.match(first.headers.get('set-cookie') ?? '', /zrun_ui=.*HttpOnly.*SameSite=Strict/);
    const bad = await new Promise<number>((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: s.ui.port, path: '/api/state', headers: { host: 'evil.example.com', authorization: `Bearer ${s.ui.token}` } }, (res) => resolve(res.statusCode ?? 0));
      r.end();
    });
    assert.equal(bad, 403);
    const cross = await s.call('POST', '/api/projects', { path: s.repo }, { origin: 'http://evil.example.com' });
    assert.equal(cross.status, 403);
    assert.equal((await s.call('GET', '/api/state')).status, 200);
  } finally {
    await s.cleanup();
  }
});

test('projects, workspaces, changes, patches', async () => {
  const s = await setup();
  try {
    const st = await s.call('GET', '/api/state');
    assert.equal(st.json.projects.length, 1);
    assert.equal((await s.call('GET', `/api/workspaces?project=${encodeURIComponent('/etc')}`)).status, 404);
    const ws = await s.call('POST', '/api/workspaces', { project: s.repo, name: 'feature-x' });
    assert.equal(ws.status, 200);
    assert.ok(fs.existsSync(ws.json.dir));
    assert.equal((await s.call('POST', '/api/workspaces', { project: s.repo, name: 'Bad Name' })).status, 400);
    const list = await s.call('GET', `/api/workspaces?project=${encodeURIComponent(s.repo)}`);
    assert.deepEqual(list.json.map((w: any) => w.name), ['main', 'feature-x']);
    // change a file and add one in the workspace
    fs.writeFileSync(path.join(ws.json.dir, 'a.txt'), 'one\nTWO\nthree\n');
    fs.writeFileSync(path.join(ws.json.dir, 'new.txt'), 'x\ny\n');
    const ch = await s.call('GET', `/api/changes?cwd=${encodeURIComponent(ws.json.dir)}`);
    assert.equal(ch.json.branch, 'zrun/feature-x');
    assert.equal(ch.json.base, 'main');
    const by = Object.fromEntries(ch.json.files.map((f: any) => [f.path, f]));
    assert.deepEqual([by['a.txt'].status, by['a.txt'].additions, by['a.txt'].deletions], ['M', 2, 1]);
    assert.deepEqual([by['new.txt'].status, by['new.txt'].additions], ['?', 2]);
    const patch = await s.call('GET', `/api/patch?cwd=${encodeURIComponent(ws.json.dir)}&file=a.txt`);
    assert.match(patch.json.patch, /-two\n\+TWO/);
    const newPatch = await s.call('GET', `/api/patch?cwd=${encodeURIComponent(ws.json.dir)}&file=new.txt`);
    assert.match(newPatch.json.patch, /\+x/);
    assert.equal((await s.call('GET', `/api/patch?cwd=${encodeURIComponent(ws.json.dir)}&file=../../etc/passwd`)).status, 400);
    assert.equal((await s.call('GET', `/api/changes?cwd=${encodeURIComponent('/tmp')}`)).status, 404);
    // commit from the UI
    const c = await s.call('POST', '/api/git/commit', { cwd: ws.json.dir, message: 'change things' });
    assert.equal(c.json.ok, true);
    const after = await s.call('GET', `/api/changes?cwd=${encodeURIComponent(ws.json.dir)}`);
    assert.equal(after.json.commitsAhead, 1);
    assert.equal(after.json.dirty, 0);
    assert.equal(after.json.files.length, 2); // still different from the base
    assert.equal((await s.call('POST', '/api/git/commit', { cwd: ws.json.dir, message: ' ' })).json.ok, false);
  } finally {
    await s.cleanup();
  }
});

test('runs: start, live events over SSE, answer a question, finish; message and abort; state survives a restart as lost', async () => {
  const s = await setup();
  try {
    const run = await s.call('POST', '/api/runs', { project: s.repo, workspace: 'job-1', task: 'do it' });
    assert.equal(run.status, 200);
    assert.equal(run.json.workspace, 'job-1');
    assert.ok(run.json.cwd.endsWith('job-1'));
    const id = run.json.id;
    await until(() => s.ui.runs.get(id)?.state === 'waiting');
    const waiting = (await s.call('GET', `/api/runs/${id}`)).json;
    assert.equal(waiting.state, 'waiting');
    assert.equal(waiting.waitingFor.kind, 'install');
    assert.equal(waiting.calls, 1);
    // SSE replays what happened, then streams
    const got: string[] = [];
    const ctl = new AbortController();
    const sse = fetch(`http://127.0.0.1:${s.ui.port}/api/runs/${id}/events`, { headers: { authorization: `Bearer ${s.ui.token}` }, signal: ctl.signal }).then(async (r) => {
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const l of dec.decode(value).split('\n')) if (l.startsWith('data: ')) got.push(JSON.parse(l.slice(6)).type);
      }
    }).catch(() => {});
    await until(() => got.includes('permission_request'));
    assert.deepEqual(got.slice(0, 3), ['hello', 'usage', 'permission_request']);
    assert.equal((await s.call('POST', `/api/runs/${id}/answer`, { id: 'wrong', answer: 'yes' })).json.ok, false);
    assert.equal((await s.call('POST', `/api/runs/${id}/answer`, { id: 'p1', answer: 'yes' })).json.ok, true);
    await until(() => s.ui.runs.get(id)?.state === 'done');
    const done = s.ui.runs.get(id)!;
    assert.equal(done.state, 'done');
    assert.equal(done.cost, 0.12);
    await until(() => got.includes('end'));
    ctl.abort();
    await sse;
    // a second run: message then abort
    const r2 = (await s.call('POST', '/api/runs', { project: s.repo, task: 'again' })).json;
    await until(() => s.ui.runs.get(r2.id)?.state === 'waiting');
    assert.equal((await s.call('POST', `/api/runs/${r2.id}/message`, { text: 'hello there' })).json.ok, true);
    await until(() => s.ui.runs.events(r2.id).some((e) => e.type === 'text'));
    assert.equal(s.ui.runs.events(r2.id).find((e) => e.type === 'text')!.text, 'got: hello there');
    await s.call('POST', `/api/runs/${r2.id}/abort`, {});
    await until(() => s.ui.runs.get(r2.id)?.state === 'aborted');
    assert.equal(s.ui.runs.get(r2.id)!.state, 'aborted');
    // a restarted server sees finished runs as they were and unfinished ones as lost
    const r3 = (await s.call('POST', '/api/runs', { project: s.repo, task: 'third' })).json;
    await until(() => s.ui.runs.get(r3.id)?.state === 'waiting');
    const reopened = new RunManager(path.join(s.home, 'runs'));
    assert.equal(reopened.get(id)!.state, 'done');
    assert.equal(reopened.get(r3.id)!.state, 'lost');
    assert.ok(reopened.events(id).length >= 5);
    assert.equal((await s.call('POST', '/api/runs', { project: '/etc', task: 'x' })).status, 404);
    assert.equal((await s.call('POST', '/api/runs', { project: s.repo, task: '  ' })).status, 400);
  } finally {
    await s.cleanup();
  }
});

test('serves the built app: index at /, bundle and styles, no path escape', async () => {
  const home = tmp('zui-static-');
  const ui = await startUiServer({ stateDir: home });
  const get = (p: string) => fetch(`http://127.0.0.1:${ui.port}${p}`, { headers: { authorization: `Bearer ${ui.token}` } });
  try {
    const index = await get('/');
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<div id="root">/);
    const js = await get('/app.js');
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.ok((await js.text()).length > 5000);
    assert.match((await get('/app.css')).headers.get('content-type') ?? '', /css/);
    const esc = await get('/..%2f..%2fpackage.json');
    assert.doesNotMatch(await esc.text(), /@zlock\/zrun/); // never the repo's package.json: the index page or an error
  } finally {
    await ui.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
