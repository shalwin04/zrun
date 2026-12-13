import type { Session, StateVersion } from './types.js';

export const OFFER_DEFAULTS = {
  /** No observable activity for this long, with unfinished plan steps, counts as stuck. */
  idleMs: 10 * 60_000,
  /** After a dismissal, do not offer again for this long. */
  cooldownMs: 30 * 60_000,
};

export type OfferReason = 'limit' | 'blocked' | 'idle';

export interface Offer {
  reason: OfferReason;
  message: string;
}

const LIMIT_PATTERNS = [
  /usage limit/i,
  /rate limit/i,
  /limit (reached|exceeded)/i,
  /out of (usage|credits|quota)/i,
  /quota (exceeded|exhausted)/i,
  /too many requests/i,
  /resets? (at|in) \d/i,
];

/** Best-effort match for "the agent cannot continue because of a quota". Errs toward false. */
export function looksLikeLimit(text: string): boolean {
  return LIMIT_PATTERNS.some((p) => p.test(text.slice(0, 2000)));
}

export function otherAgent(agent: string): 'claude' | 'codex' {
  return agent.startsWith('codex') ? 'claude' : 'codex';
}

function openSteps(sv: StateVersion): boolean {
  return sv.state.plan.some((p) => p.state !== 'done');
}

/**
 * Decide whether to offer a handoff for this session. Pure: the caller supplies time and state.
 * Only ever suggests; nothing here switches agents.
 */
export function evaluateOffer(
  s: Session,
  label: string,
  state: StateVersion | null,
  now: number,
  opts = OFFER_DEFAULTS,
): Offer | null {
  if (s.offerDismissedAt !== undefined && now - s.offerDismissedAt < opts.cooldownMs) return null;
  const to = otherAgent(s.agent);
  const mine = state && state.by === label ? state : null;
  if (s.limitHit) return { reason: 'limit', message: `${s.agent} hit a usage limit. Continue in ${to}?` };
  if (mine && mine.state.status === 'blocked') return { reason: 'blocked', message: `${s.agent} reports it is blocked. Continue in ${to}?` };
  const last = s.lastActivity ?? s.startedAt;
  if (mine && openSteps(mine) && mine.state.status !== 'done' && now - last > opts.idleMs) {
    return { reason: 'idle', message: `${s.agent} has been idle with work left. Continue in ${to}?` };
  }
  return null;
}
