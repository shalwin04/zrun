import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { bwrapPlan, seatbeltProfile, startProxy, detectBackend, createSandbox, makeShellTools, defaultPolicy, type SandboxSpec } from '../../src/agent/index.js';

const spec = (o: Partial<SandboxSpec> = {}): SandboxSpec => ({ v: 1, backend: 'seatbelt', cwd: '/work/proj', writable: ['/tmp'], denyRead: ['/home/u/.ssh'], network: 'proxy', proxyPort: 4321, command: 'true', ...o });

test('seatbelt profile: writes limited, credentials denied, network only to the local proxy', () => {
  const p = seatbeltProfile(spec());
  assert.match(p, /\(deny file-write\*\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/work\/proj"\) \(subpath "\/tmp"\)/);
  assert.match(p, /\(deny file-read\* \(subpath "\/home\/u\/\.ssh"\)\)/);
  assert.match(p, /\(deny network\*\)/);
  assert.match(p, /remote ip "localhost:4321"/);
  assert.doesNotMatch(seatbeltProfile(spec({ network: 'open' })), /deny network/);
  assert.match(seatbeltProfile(spec({ network: 'none' })), /\(deny network\*\)/);
  assert.doesNotMatch(seatbeltProfile(spec({ network: 'none' })), /remote ip/);
  assert.match(seatbeltProfile(spec({ cwd: '/a"b' })), /\/a\\"b/); // quoting
});

test('bwrap plan: read-only root, writable project, no network unless open', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zbw-'));
  try {
    const none = bwrapPlan(spec({ backend: 'bwrap', cwd: d, writable: [], denyRead: [], network: 'none', command: 'echo hi' }), {});
    assert.equal(none.file, 'bwrap');
    assert.ok(none.args.includes('--unshare-net') && none.args.includes('--die-with-parent'));
    assert.deepEqual(none.args.slice(none.args.indexOf('--ro-bind'), none.args.indexOf('--ro-bind') + 3), ['--ro-bind', '/', '/']);
    assert.deepEqual(none.args.slice(-3), ['bash', '-c', 'echo hi']);
    assert.ok(!bwrapPlan(spec({ backend: 'bwrap', cwd: d, writable: [], denyRead: [], network: 'open' }), {}).args.includes('--unshare-net'));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('proxy lets listed hosts through and refuses the rest (plain and CONNECT)', async () => {
  const target = http.createServer((_q, r) => r.end('target-ok'));
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', () => r()));
  const tport = (target.address() as AddressInfo).port;
  const proxy = await startProxy(['127.0.0.1']);
  const get = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: proxy.port, path: url, headers: { host: new URL(url).host } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      }).on('error', reject);
    });
  try {
    assert.deepEqual(await get(`http://127.0.0.1:${tport}/`), { status: 200, body: 'target-ok' });
    const blocked = await get(`http://localhost:${tport}/`);
    assert.equal(blocked.status, 403);
    assert.match(blocked.body, /not on the allowed host list/);
    assert.ok(proxy.denied.includes('localhost'));
    proxy.allow('localhost');
    assert.equal((await get(`http://localhost:${tport}/`)).status, 200);
    // CONNECT to an unlisted host is refused
    const status = await new Promise<string>((resolve) => {
      const s = net.connect(proxy.port, '127.0.0.1', () => s.write('CONNECT evil.example.org:443 HTTP/1.1\r\nHost: evil.example.org:443\r\n\r\n'));
      s.once('data', (d) => {
        resolve(String(d).split('\r\n')[0]!);
        s.destroy();
      });
    });
    assert.match(status, /403/);
  } finally {
    proxy.close();
    target.close();
  }
});

test('createSandbox: off, strict without a backend, auto without a backend', async () => {
  assert.equal((await createSandbox({ mode: 'off' })).sandbox, undefined);
  const strict = await createSandbox({ mode: 'strict', platform: 'win32' });
  assert.match(strict.error ?? '', /strict/);
  const auto = await createSandbox({ mode: 'auto', platform: 'win32' });
  assert.equal(auto.sandbox, undefined);
  assert.match(auto.note, /unconfined/);
});

test('grants from the policy: installs and approved hosts widen the sandbox for that call only', () => {
  const p = defaultPolicy({ root: '/proj', allow: ['install'] });
  const d = p.beforeTool!({ id: '1', name: 'bash', args: { command: 'npm install x' } }, undefined) as { action: string; grant?: { open?: boolean } };
  assert.equal(d.action, 'allow');
  assert.equal(d.grant?.open, true);
  const n = defaultPolicy({ root: '/proj' }).beforeTool!({ id: '2', name: 'bash', args: { command: 'curl https://data.example.com/x' } }, undefined) as { action: string; grant?: { hosts?: string[] } };
  assert.equal(n.action, 'ask');
  assert.deepEqual(n.grant?.hosts, ['data.example.com']);
  const plain = defaultPolicy({ root: '/proj' }).beforeTool!({ id: '3', name: 'bash', args: { command: 'npm test' } }, undefined) as { grant?: unknown };
  assert.equal(plain.grant, undefined);
});

// Real confinement, only where bubblewrap works (Linux with user namespaces).
const real = detectBackend().backend === 'bwrap';

test('bwrap really confines: write outside the project fails, project write works, network is cut unless granted', { skip: !real }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zbw2-'));
  const { sandbox } = await createSandbox({ mode: 'strict' });
  assert.ok(sandbox);
  const bash = makeShellTools(false, sandbox).find((t) => t.name === 'bash')!;
  const outside = path.join(os.homedir(), `.zrun-sandbox-probe-${process.pid}`);
  const srv = http.createServer((_q, r) => r.end('x'));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as AddressInfo).port;
  try {
    const inside = await bash.run({ command: 'echo hi > inside.txt && cat inside.txt' }, { root: d });
    assert.match(inside.text, /hi/);
    assert.equal(fs.readFileSync(path.join(d, 'inside.txt'), 'utf8').trim(), 'hi');
    const out = await bash.run({ command: `echo no > ${outside}; echo status:$?` }, { root: d });
    assert.doesNotMatch(out.text, /status:0/);
    assert.ok(!fs.existsSync(outside));
    const probe = `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port} && echo connected' 2>&1; echo done`;
    const cut = await bash.run({ command: probe }, { root: d });
    assert.doesNotMatch(cut.text, /connected/);
    const open = await bash.run({ command: probe }, { root: d, grant: { open: true } });
    assert.match(open.text, /connected/);
  } finally {
    srv.close();
    sandbox.close();
    fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test('bwrap hides denied paths', { skip: !real }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zbw3-'));
  try {
    const secret = path.join(d, 'secret.txt');
    fs.writeFileSync(secret, 'TOP-SECRET');
    const plan = bwrapPlan(spec({ backend: 'bwrap', cwd: d, writable: [], denyRead: [secret], network: 'none', command: `cat ${secret}` }), {});
    const r = spawnSync(plan.file, plan.args, { encoding: 'utf8' });
    assert.doesNotMatch(r.stdout, /TOP-SECRET/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
