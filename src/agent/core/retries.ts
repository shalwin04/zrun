import type { ToolCall } from './types.js';

/**
 * Catches a model that keeps trying small variations of the same failing call. The exact-repeat detector in the loop misses this:
 * each attempt differs by a character or two, so it looks like progress. What gives it away is that the attempts are similar, all fail,
 * and nothing in the project changed in between.
 *
 * First a nudge (appended to the failing result, so it costs no extra call), then, if the model keeps going, the run ends as stuck.
 */

export type Verdict = 'ok' | 'nudge' | 'stuck';

export interface RetryOptions {
  /** Jaccard similarity of the call's words at or above which two calls count as the same attempt. */
  threshold?: number;
  /** Similar failures (including the current one) at which the model is nudged. */
  nudgeAt?: number;
  /** Similar failures at which the run ends. */
  stopAt?: number;
}

/** A successful command that writes to the project: after one of these, a failing retry is a new situation, not the same attempt. */
const MUTATING = /(^|[^0-9&>])>{1,2}\s*(?!&)[^\s&]|\btee\b|\bsed\s+(-[a-zA-Z]*i|--in-place)|\b(mv|cp|rm|patch|touch|mkdir)\b|\bgit\s+(checkout|apply|stash|restore)\b/;

const words = (s: string): Set<string> => new Set((s.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []).slice(0, 400));

export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** The part of a call that says what it is trying to do. */
function textOf(c: ToolCall): string {
  const a = c.args;
  if (c.name === 'bash') return String(a['command'] ?? '');
  return `${c.name} ${JSON.stringify(a)}`;
}

export const NUDGE = (n: number): string =>
  `\n\n[zrun: this is the ${n}th similar attempt that has failed, with no change to the project in between. Stop varying the same command. Read the error above, say in a sentence what you now believe is wrong, and try something different: look at the actual input or file, test a smaller piece on its own, or check an assumption you have not verified.]`;

interface Failure {
  name: string;
  text: string;
}

export class RetryWatch {
  private failures: Failure[] = [];
  private readonly threshold: number;
  private readonly nudgeAt: number;
  private readonly stopAt: number;

  constructor(o: RetryOptions = {}) {
    this.threshold = o.threshold ?? 0.6;
    this.nudgeAt = o.nudgeAt ?? 4;
    this.stopAt = o.stopAt ?? 8;
  }

  /** Feed each finished call in order. Returns what the loop should do about it. */
  observe(c: ToolCall, isError: boolean | undefined): { verdict: Verdict; count: number } {
    const text = textOf(c);
    if (!isError) {
      if (c.name === 'edit' || (c.name === 'bash' && MUTATING.test(text))) this.failures = [];
      return { verdict: 'ok', count: 0 };
    }
    // another tool's failures never count toward this one's; read-only lookups that fail (a file that is not there) are the model orienting, not retrying
    const count = 1 + this.failures.filter((f) => f.name === c.name && similarity(f.text, text) >= this.threshold).length;
    this.failures.push({ name: c.name, text });
    if (this.failures.length > 40) this.failures.shift();
    if (count >= this.stopAt) return { verdict: 'stuck', count };
    if (count === this.nudgeAt || count === this.nudgeAt + 2) return { verdict: 'nudge', count };
    return { verdict: 'ok', count };
  }
}
