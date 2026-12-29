import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { dataDir, projectRoot } from '../core/paths.js';
import { createWorkspace, listWorkspaces, validName, workspacesDir } from '../workspace/workspace.js';
import { RunManager, isFinal } from './runs.js';
import * as G from './git.js';
import { version } from '../version.js';

export interface UiOptions {
  port?: number;
  /** Where the UI bundle is (index.html and assets). */
  staticDir?: string;
  /** Where the UI keeps its own state (runs, added projects). */
  stateDir?: string;
  token?: string;
  runs?: RunManager;
  /** Projects shown even if never added (the daemon's recent projects). */
  seedProjects?: () => string[];
  /** Test hook: command used for runs. */
  runCommand?: [string, string[]];
}

export interface UiServer {
  url: string;
  token: string;
  port: number;
  runs: RunManager;
  close(): Promise<void>;
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json' };

const read = (req: http.IncomingMessage, max = 1_000_000): Promise<any> =>
  new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
      if (b.length > max) reject(new Error('request too large'));
    });
    req.on('end', () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch {
        reject(new Error('body is not JSON'));
      }
    });
  });

export async function startUiServer(o: UiOptions = {}): Promise<UiServer> {
  const stateDir = o.stateDir ?? path.join(dataDir(), 'ui');
  fs.mkdirSync(stateDir, { recursive: true });
  const token = o.token ?? crypto.randomBytes(16).toString('hex');
  const runs = o.runs ?? new RunManager(path.join(stateDir, 'runs'));
  const projectsFile = path.join(stateDir, 'projects.json');
  const added = (): string[] => {
    try {
      return JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
    } catch {
      return [];
    }
  };
  const projects = (): string[] => [...new Set([...added(), ...(o.seedProjects?.() ?? [])].filter((p) => fs.existsSync(path.join(p, '.git'))))];
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  /** A folder is allowed if it is a known project or one of its workspaces: the UI cannot be used to run git elsewhere. */
  const allowedDir = (dir: unknown): string | undefined => {
    if (typeof dir !== 'string' || !dir) return undefined;
    const d = real(dir);
    for (const p of projects()) {
      const root = real(p);
      if (d === root || d.startsWith(root + path.sep) || d.startsWith(real(workspacesDir(p)) + path.sep)) return d;
    }
    return undefined;
  };
  const isMain = (p: string) => projects().some((x) => real(x) === real(p));

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: http.ServerResponse, code: number, message: string) => json(res, code, { error: message });

  const staticDir = o.staticDir ?? path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'ui') // dist/ui, next to dist/src;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // only talk to the local browser: refuse other Host names (DNS rebinding) and cross-site writes
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== '127.0.0.1' && host !== 'localhost') return fail(res, 403, 'bad host');
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin && new URL(origin).hostname !== host) return fail(res, 403, 'bad origin');
    // first visit carries the token in the URL; after that a cookie does
    const cookie = /(?:^|;\s*)zrun_ui=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    const given = url.searchParams.get('token');
    if (given === token) {
      res.writeHead(302, { 'set-cookie': `zrun_ui=${token}; Path=/; HttpOnly; SameSite=Strict`, location: url.pathname === '/' ? '/' : url.pathname });
      return res.end();
    }
    if (cookie !== token && bearer !== token) return fail(res, 401, 'open the URL printed by `zrun ui` (it carries the access token)');

    try {
      const p = url.pathname;
      const m = req.method ?? 'GET';
      if (p.startsWith('/api/')) return await api(req, res, url, p, m);
      // static files
      let file = path.join(staticDir, p === '/' ? 'index.html' : p);
      if (!file.startsWith(staticDir)) return fail(res, 403, 'no');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(staticDir, 'index.html');
      if (!fs.existsSync(file)) return fail(res, 404, 'the app files are not built (npm run build)');
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      fail(res, 500, e instanceof Error ? e.message : String(e));
    }
  });

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string, m: string): Promise<void> {
    const q = (k: string) => url.searchParams.get(k) ?? '';
    if (p === '/api/state' && m === 'GET') return json(res, 200, { version, projects: projects().map((x) => ({ path: x, name: path.basename(x) })), runs: runs.list(), ghAvailable: G.ghAvailable() });
    if (p === '/api/projects' && m === 'POST') {
      const b = await read(req);
      const root = projectRoot(String(b.path ?? ''));
      if (!fs.existsSync(path.join(root, '.git'))) return fail(res, 400, 'that folder is not inside a git repository');
      fs.writeFileSync(projectsFile, JSON.stringify([...new Set([root, ...added()])]));
      return json(res, 200, { path: root, name: path.basename(root) });
    }
    if (p === '/api/workspaces' && m === 'GET') {
      const main = allowedDir(q('project'));
      if (!main || !isMain(main)) return fail(res, 404, 'unknown project');
      const row = (name: string, dir: string, branch: string) => {
        const s = G.status(dir);
        return { name, dir, branch, status: 'error' in s ? undefined : s, runs: runs.list().filter((r) => real(r.cwd) === real(dir) && !isFinal(r.state)).map((r) => r.id) };
      };
      const base = G.git(main, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
      return json(res, 200, [row('main', main, base), ...listWorkspaces(main).map((w) => row(w.name, w.dir, w.branch))]);
    }
    if (p === '/api/workspaces' && m === 'POST') {
      const b = await read(req);
      const main = allowedDir(b.project);
      if (!main || !isMain(main)) return fail(res, 404, 'unknown project');
      if (!validName(String(b.name ?? ''))) return fail(res, 400, 'workspace names are lowercase letters, digits, "-", "_" or "."');
      try {
        return json(res, 200, createWorkspace(main, b.name));
      } catch (e) {
        return fail(res, 400, e instanceof Error ? e.message : String(e));
      }
    }
    if (p === '/api/changes' && m === 'GET') {
      const d = allowedDir(q('cwd'));
      if (!d) return fail(res, 404, 'unknown folder');
      return json(res, 200, G.status(d));
    }
    if (p === '/api/patch' && m === 'GET') {
      const d = allowedDir(q('cwd'));
      if (!d) return fail(res, 404, 'unknown folder');
      const file = q('file');
      if (!file || path.isAbsolute(file) || file.split('/').includes('..')) return fail(res, 400, 'bad file');
      return json(res, 200, { patch: G.filePatch(d, file, G.mergeBaseOf(d)) });
    }
    if (p === '/api/git/commit' && m === 'POST') {
      const b = await read(req);
      const d = allowedDir(b.cwd);
      if (!d) return fail(res, 404, 'unknown folder');
      return json(res, 200, G.commit(d, String(b.message ?? '')));
    }
    if (p === '/api/git/push' && m === 'POST') {
      const b = await read(req);
      const d = allowedDir(b.cwd);
      if (!d) return fail(res, 404, 'unknown folder');
      return json(res, 200, G.push(d));
    }
    if (p === '/api/git/pr' && m === 'GET') {
      const d = allowedDir(q('cwd'));
      if (!d) return fail(res, 404, 'unknown folder');
      return json(res, 200, G.prForBranch(d) ?? null);
    }
    if (p === '/api/git/pr' && m === 'POST') {
      const b = await read(req);
      const d = allowedDir(b.cwd);
      if (!d) return fail(res, 404, 'unknown folder');
      return json(res, 200, G.createPr(d, { title: String(b.title ?? ''), body: String(b.body ?? ''), draft: b.draft === true, base: G.baseBranch(d) }));
    }
    if (p === '/api/runs' && m === 'GET') return json(res, 200, runs.list());
    if (p === '/api/runs' && m === 'POST') {
      const b = await read(req);
      const project = allowedDir(b.project);
      if (!project || !isMain(project)) return fail(res, 404, 'unknown project');
      const task = String(b.task ?? '').trim();
      if (!task) return fail(res, 400, 'a task is required');
      let cwd = project;
      let workspace: string | undefined;
      if (b.workspace && b.workspace !== 'main') {
        workspace = String(b.workspace);
        try {
          cwd = createWorkspace(project, workspace).dir;
        } catch (e) {
          return fail(res, 400, e instanceof Error ? e.message : String(e));
        }
      }
      const args = Array.isArray(b.args) ? b.args.map(String) : [];
      if (args.some((x: string) => !/^--?[a-z][a-z-]*$|^[^-].*|^-[0-9.]+$/i.test(x))) return fail(res, 400, 'bad arguments');
      return json(res, 200, runs.start({ project, cwd, workspace, task, args, command: o.runCommand }));
    }
    const rm = /^\/api\/runs\/([a-f0-9]+)(?:\/(\w+))?$/.exec(p);
    if (rm) {
      const id = rm[1]!;
      const info = runs.get(id);
      if (!info) return fail(res, 404, 'unknown run');
      const sub = rm[2];
      if (!sub && m === 'GET') return json(res, 200, info);
      if (sub === 'events' && m === 'GET') {
        // server-sent events: everything so far (from ?from=N), then live
        const from = Number(url.searchParams.get('from') ?? req.headers['last-event-id'] ?? 0) || 0;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        let next = from;
        const flush = () => {
          for (const ev of runs.events(id, next)) res.write(`id: ${++next}\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        flush();
        const onEvent = (rid: string) => rid === id && flush();
        runs.on('event', onEvent);
        const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => {
          runs.off('event', onEvent);
          clearInterval(ping);
        });
        return;
      }
      if (m === 'POST') {
        const b = await read(req);
        if (sub === 'answer') return json(res, 200, { ok: runs.answer(id, String(b.id), b.answer === 'always' ? 'always' : b.answer === 'yes' ? 'yes' : 'no') });
        if (sub === 'message') return json(res, 200, { ok: runs.message(id, String(b.text ?? '')) });
        if (sub === 'abort') return json(res, 200, { ok: runs.abort(id) });
      }
    }
    return fail(res, 404, 'not found');
  }

  await new Promise<void>((r) => server.listen(o.port ?? 0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    token,
    port,
    runs,
    close: () =>
      new Promise((r) => {
        runs.closeAll();
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
