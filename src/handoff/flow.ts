import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { otherAgent } from '../core/offers.js';
import { call, ensureDaemon } from '../daemon/client.js';
import { runAgent, type RunResult } from '../agents/run.js';
import { instructionFile, removeBlock, writeBlockFile } from './managed-block.js';

const CONTINUE_PROMPT =
  'Continue the work described in the zrun handoff context. Start by reading it, then carry on from the next action.';

/** Write the handoff context for `target`, run it, then clean up the instruction-file block. */
export async function handoffTo(target: 'claude' | 'codex', cwd: string): Promise<RunResult> {
  await ensureDaemon();
  const h = await call<{ root: string; text: string; from: string | null }>('cli_handoff', { cwd, to: target });
  const file = path.join(h.root, instructionFile(target));
  writeBlockFile(file, h.text);
  process.stderr.write(`zrun: handoff${h.from ? ` from ${h.from}` : ''} to ${target}, context written to ${instructionFile(target)}\n`);
  const res = await runAgent(target, [CONTINUE_PROMPT]);
  try {
    const next = removeBlock(fs.readFileSync(file, 'utf8'));
    if (next === '') fs.rmSync(file);
    else fs.writeFileSync(file, next);
  } catch {
    /* file already gone */
  }
  return res;
}

function ask(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(/^y(es)?$/i.test(a.trim())))));
}

/**
 * After an agent exits with a pending offer, ask once. Yes continues in the other agent
 * (which may itself end with an offer); no dismisses so it is not repeated soon.
 */
export async function followOffer(res: RunResult, cwd: string): Promise<number> {
  let cur = res;
  while (cur.offer && cur.token && process.stdin.isTTY) {
    const to = otherAgent(cur.agent);
    const yes = await ask(`\nzrun: ${cur.offer.message} [y/N] `);
    if (!yes) break;
    cur = await handoffTo(to, cwd);
  }
  return cur.code;
}
