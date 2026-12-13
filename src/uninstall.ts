import fs from 'node:fs';
import path from 'node:path';
import { call, daemonAlive } from './daemon/client.js';
import { dataDir, projectRoot, tmuxSocket } from './core/paths.js';
import { removeStaleBlocks } from './doctor.js';
import { TmuxEngine } from './term/tmux.js';

export interface Footprint {
  /** Where zrun keeps things, and why. Shown by "zrun init" before anything is created. */
  items: { where: string; what: string }[];
}

export function footprint(cwd: string): Footprint {
  const root = projectRoot(cwd);
  return {
    items: [
      { where: path.join(root, '.zrun/'), what: 'optional project settings (config.json). Created by "zrun init"; nothing else is stored in the project.' },
      { where: path.join(root, 'CLAUDE.md / AGENTS.md'), what: 'a marked block added while an agent runs after a handoff, and removed when it exits. Text outside the markers is never touched.' },
      { where: dataDir(), what: 'your zrun settings, the working state, notes and review records, temporary per-session files, and the private tmux socket. Owner-only permissions.' },
      { where: 'agent command lines', what: 'zrun passes per-session settings and an MCP server to the agent with command-line flags. It does not edit your global Claude Code or Codex settings.' },
    ],
  };
}

export interface UninstallResult {
  daemonStopped: boolean;
  blocksRemoved: string[];
  projectDirRemoved: boolean;
  dataRemoved: boolean;
}

/** Remove what zrun added. `blocks` is always done; project and data removal are opt-in. */
export async function uninstall(cwd: string, opts: { project?: boolean; all?: boolean }): Promise<UninstallResult> {
  const root = projectRoot(cwd);
  const res: UninstallResult = { daemonStopped: false, blocksRemoved: [], projectDirRemoved: false, dataRemoved: false };
  res.blocksRemoved = removeStaleBlocks(root);

  if (opts.project || opts.all) {
    const d = path.join(root, '.zrun');
    if (fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
      res.projectDirRemoved = true;
    }
  }
  if (opts.all) {
    if (await daemonAlive()) {
      try {
        const r = await call<{ pid: number }>('ping');
        process.kill(r.pid, 'SIGTERM');
        res.daemonStopped = true;
        await new Promise((r2) => setTimeout(r2, 300));
      } catch {
        /* already gone */
      }
    }
    new TmuxEngine(tmuxSocket()).killServer();
    fs.rmSync(dataDir(), { recursive: true, force: true });
    res.dataRemoved = true;
  }
  return res;
}
