import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/** User-level data directory (outside any repo), created with owner-only permissions. */
export function dataDir(): string {
  const base =
    process.env.ZRUN_HOME ??
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'zrun')
      : path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'zrun'));
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(base, 0o700);
  } catch {
    /* best effort (e.g. Windows) */
  }
  return base;
}

/** Unix domain socket (named pipe on Windows) the daemon listens on. */
export function socketPath(): string {
  if (process.env.ZRUN_SOCKET) return process.env.ZRUN_SOCKET;
  const dir = dataDir();
  if (process.platform === 'win32') {
    const h = crypto.createHash('sha1').update(dir).digest('hex').slice(0, 10);
    return `\\\\.\\pipe\\zrun-${h}`;
  }
  const p = path.join(dir, 'zrund.sock');
  if (p.length < 100) return p;
  // Unix socket paths are length-limited; fall back to a short per-dir path in tmp.
  const h = crypto.createHash('sha1').update(dir).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `zrun-${h}.sock`);
}

export function sessionDir(sessionId: string): string {
  const d = path.join(dataDir(), 'sessions', sessionId);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

/**
 * The project a directory belongs to. A git worktree (a zrun workspace) belongs to the project of the
 * repository it was made from, so agents in different workspaces share one board, one policy and one run log.
 */
export function projectRoot(cwd: string): string {
  return mainRepoOf(worktreeRoot(cwd));
}

/** If `root` is a linked git worktree, the main checkout it hangs off; otherwise `root`. */
export function mainRepoOf(root: string): string {
  try {
    const dotgit = path.join(root, '.git');
    if (!fs.statSync(dotgit).isFile()) return root;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
    if (!m) return root;
    const gitdir = path.resolve(root, m[1]!.trim());
    const idx = gitdir.split(path.sep).lastIndexOf('worktrees');
    if (idx < 1) return root; // a submodule or something else: not a linked worktree
    const common = gitdir.split(path.sep).slice(0, idx).join(path.sep) || path.sep;
    return path.basename(common) === '.git' ? path.dirname(common) : root;
  } catch {
    return root;
  }
}

/** The directory an agent actually works in: nearest ancestor containing .git (or .zrun), else the directory itself. */
export function worktreeRoot(cwd: string): string {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.zrun'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd);
    dir = parent;
  }
}

export function projectIdFor(root: string): string {
  return crypto.createHash('sha1').update(fs.realpathSync(root)).digest('hex').slice(0, 12);
}

export function hashFile(p: string): string | null {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return null;
  }
}

/** True when running as a single-file executable (Node SEA) rather than `node dist/src/cli.js`. */
export function isBinary(): boolean {
  if (process.env.ZRUN_FORCE_BINARY === '1') return true; // tests
  try {
    return (createRequire(import.meta.url)('node:sea') as { isSea(): boolean }).isSea();
  } catch {
    return false;
  }
}

/** Absolute path to this CLI's entry point, used when generating hook and MCP commands. Not meaningful in a binary (see selfParts). */
export function cliEntry(): string {
  return fileURLToPath(new URL('../cli.js', import.meta.url));
}

/**
 * How to run zrun again: `node` plus the script, or in a single-file binary just the executable (`cli` is then empty).
 * Every place that spawns zrun, writes a hook command or an MCP server entry goes through this.
 */
export function selfParts(): { node: string; cli: string } {
  return isBinary() ? { node: process.execPath, cli: '' } : { node: process.execPath, cli: cliEntry() };
}

/** argv for spawn/execFile: the executable and any leading script argument. */
export function selfArgv(): [string, string[]] {
  const { node, cli } = selfParts();
  return [node, cli ? [cli] : []];
}

/** Shell-quoted command prefix that runs zrun, for pane commands and generated hooks. */
export function selfCommand(quote: (s: string) => string = (s) => JSON.stringify(s)): string {
  const { node, cli } = selfParts();
  return cli ? `${quote(node)} ${quote(cli)}` : quote(node);
}

/** Identifies the code a daemon runs, so a newer CLI can tell its daemon is stale: mtime of the daemon module, or of the binary. */
export function buildStamp(): number {
  try {
    const f = isBinary() ? process.execPath : fileURLToPath(new URL('../daemon/server.js', import.meta.url));
    return Math.floor(fs.statSync(f).mtimeMs);
  } catch {
    return 0;
  }
}

/** Unix socket of zrun's private tmux server (separate from the developer's own tmux). */
export function tmuxSocket(): string {
  if (process.env.ZRUN_TMUX_SOCKET) return process.env.ZRUN_TMUX_SOCKET;
  const p = path.join(dataDir(), 'tmux.sock');
  return p.length < 100 ? p : path.join(os.tmpdir(), `zrun-tmux-${process.getuid?.() ?? 0}.sock`);
}
