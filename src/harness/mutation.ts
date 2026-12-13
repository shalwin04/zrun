import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkDependencies } from '../workspace/workspace.js';

export interface BeforeCheck {
  /** False when the check could not run (no tree, no test command, extraction failed): it says nothing. */
  ran: boolean;
  /** True when the tester's tests fail on the code as it was before the builder's change: they exercise it. */
  failedBefore: boolean;
  note?: string;
}

/**
 * Do the tester's new tests actually depend on the builder's change? Check out the tree from before the change, copy the tester's
 * test files onto it and run the test command there. If everything still passes, the tests prove nothing about this change.
 */
export function testsFailBefore(opts: { root: string; main: string; tree: string; testFiles: string[]; command: string; timeoutMs?: number }): Promise<BeforeCheck> {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrun-before-'));
    const done = (r: BeforeCheck) => { fs.rmSync(dir, { recursive: true, force: true }); resolve(r); };
    try {
      const ar = spawnSync('git', ['archive', opts.tree], { cwd: opts.root, maxBuffer: 200_000_000 });
      if (ar.status !== 0) return done({ ran: false, failedBefore: false, note: 'could not export the tree from before the change' });
      const tar = spawnSync('tar', ['-x', '-C', dir], { input: ar.stdout });
      if (tar.status !== 0) return done({ ran: false, failedBefore: false, note: 'could not unpack the tree from before the change' });
      let copied = 0;
      for (const f of opts.testFiles) {
        const src = path.resolve(opts.root, f);
        if (!src.startsWith(path.resolve(opts.root) + path.sep) || !fs.existsSync(src)) continue;
        const dst = path.join(dir, path.relative(opts.root, src));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        copied++;
      }
      if (!copied) return done({ ran: false, failedBefore: false, note: 'no test files to try' });
      linkDependencies(opts.main, dir);
      execFile('sh', ['-c', opts.command], { cwd: dir, timeout: opts.timeoutMs ?? 300_000, maxBuffer: 20_000_000 }, (err) => done({ ran: true, failedBefore: !!err }));
    } catch (e) {
      done({ ran: false, failedBefore: false, note: e instanceof Error ? e.message : String(e) });
    }
  });
}
