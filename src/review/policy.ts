import type { ReviewConfig } from '../core/config.js';
import type { TurnDiff } from './snapshot.js';

export type Severity = 'blocker' | 'warning' | 'nit';
export interface Finding {
  file: string;
  line?: number;
  severity: Severity;
  text: string;
}
export interface ReviewRecord {
  id: string;
  at: number;
  builder: string;
  reviewer: string;
  verdict: 'approve' | 'changes';
  round: number;
  findings: Finding[];
  /** Findings sent to the builder (those at or above the strictness threshold). */
  sent: number;
  /** Hash of the reviewed diff; a commit gate passes only for an approved review of the same change. */
  diffHash?: string;
  /** The developer waived review of this change (zrun review skip). */
  waived?: boolean;
}

/** True when a shell command runs `git commit` (including after `&&`, `;` or inside `git -C x commit`). */
export function isGitCommit(command: string): boolean {
  return /(^|[;&|(\s])git(\s+-[-\w=./]+(\s+[^\s-][^\s]*)?)*\s+commit(\s|$)/.test(command);
}

const RANK: Record<Severity, number> = { blocker: 3, warning: 2, nit: 1 };
const MIN_RANK: Record<ReviewConfig['strictness'], number> = { blockers: 3, warnings: 2, all: 1 };

export function passesStrictness(sev: Severity, strictness: ReviewConfig['strictness']): boolean {
  return RANK[sev] >= MIN_RANK[strictness];
}

const DOC_OR_LOCK = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock)$|\.(md|mdx|txt|rst)$/i;

/** Decide whether an automatic review is worth its cost. A manual review ignores size and rate limits. */
export function shouldReview(
  cfg: ReviewConfig,
  diff: TurnDiff,
  recent: number[],
  now = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  const files = diff.files.filter((f) => !DOC_OR_LOCK.test(f));
  if (!files.length) return { ok: false, reason: 'only docs or lockfiles changed' };
  if (diff.changedLines < cfg.minLines) return { ok: false, reason: `only ${diff.changedLines} changed lines (minimum ${cfg.minLines})` };
  const lastHour = recent.filter((t) => now - t < 3_600_000).length;
  if (lastHour >= cfg.maxPerHour) return { ok: false, reason: `hourly review limit reached (${cfg.maxPerHour})` };
  return { ok: true };
}

export function normalizeFindings(raw: unknown): Finding[] {
  if (!Array.isArray(raw)) return [];
  const out: Finding[] = [];
  for (const f of raw.slice(0, 50)) {
    if (!f || typeof f !== 'object') continue;
    const o = f as Record<string, unknown>;
    const text = typeof o.text === 'string' ? o.text.trim() : typeof o.message === 'string' ? o.message.trim() : '';
    if (!text) continue;
    const sev = o.severity === 'blocker' || o.severity === 'warning' || o.severity === 'nit' ? o.severity : 'warning';
    out.push({
      file: typeof o.file === 'string' ? o.file : '',
      line: typeof o.line === 'number' && Number.isFinite(o.line) ? Math.trunc(o.line) : undefined,
      severity: sev,
      text: text.slice(0, 600),
    });
  }
  return out;
}

/** The message the builder receives. */
export function renderFindings(reviewer: string, verdict: 'approve' | 'changes', sent: Finding[], held: number, round: number, maxRounds: number): string {
  if (verdict === 'approve' && !sent.length) return `Review by ${reviewer}: approved.${held ? ` ${held} minor note(s) were held back by the strictness setting.` : ''}`;
  const lines = sent.map((f, i) => `${i + 1}. [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} ${f.text}`);
  const tail =
    round >= maxRounds
      ? `This was review round ${round} of ${maxRounds}. Fix what you agree with and tell the developer about anything you disagree with; no further automatic review will run.`
      : 'Fix what you agree with. If you disagree with a finding, say why in post_note to the developer instead of ignoring it.';
  return `Review by ${reviewer} (round ${round}) found ${sent.length} issue(s):\n${lines.join('\n')}\n${tail}`;
}
