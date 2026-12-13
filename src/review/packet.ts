import type { TurnDiff } from './snapshot.js';

import crypto from 'node:crypto';
import { renderFlags, rewardHackFlags } from './flags.js';

/** Identity of a change: the same diff text means the same change, so a review of it still counts. */
export function turnHash(t: TurnRecord): string {
  return crypto.createHash('sha1').update(t.diff.text).digest('hex').slice(0, 12);
}

export interface TurnRecord {
  at: number;
  builder: string;
  task: string;
  diff: TurnDiff;
  statusLine?: string;
}

/** The text pasted into the reviewer's pane: what was asked, what the builder says, and the diff to check. */
/** Helpers read the files themselves; a long diff in the prompt only costs tokens on every turn. */
export const PACKET_DIFF_BYTES = 12_000;
export function capDiff(text: string, workdir?: string): string {
  const t = text.trimEnd();
  return t.length <= PACKET_DIFF_BYTES ? t : `${t.slice(0, PACKET_DIFF_BYTES)}\n[diff cut: ${t.length - PACKET_DIFF_BYTES} more characters. Read the changed files${workdir ? ` in ${workdir}` : ''} for the rest.]`;
}

export function renderPacket(t: TurnRecord, round = 1, testFiles: string[] = [], context = '', workdir?: string): string {
  const parts = [
    `Review request (round ${round}) for the work of ${t.builder}.`,
    `Task given to the builder: ${t.task || '(not recorded)'}`,
  ];
  if (t.statusLine) parts.push(`Builder's saved state: ${t.statusLine}`);
  parts.push(`Files changed this turn: ${t.diff.files.join(', ') || '(none)'} (${t.diff.changedLines} changed lines).`);
  if (context) parts.push(context);
  const flags = renderFlags(rewardHackFlags(t.diff.text));
  if (flags) parts.push(flags);
  if (workdir) parts.push(`The changed files are in the builder's own workspace: ${workdir}. Read them there, not in other checkouts.`);
  parts.push('Diff:', '```diff', capDiff(t.diff.text, workdir), '```');
  if (testFiles.length) parts.push(`A tester also wrote and ran new tests for this change (they passed): ${testFiles.join(', ')}. Read them too; they are in the working tree.`);
  parts.push(
    `Review this change. When done, call submit_review once: verdict "approve" or "changes", and each finding with file, line, severity (blocker, warning or nit) and the fix. The findings go to ${t.builder}. Do not edit files.`,
  );
  return parts.join('\n');
}
