import type { WorkingState } from './types.js';

const MAX_BYTES = 32 * 1024;
const STATUS = ['in_progress', 'blocked', 'done'];
const STEP = ['done', 'doing', 'todo'];

function isStr(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

const STATE_WORDS: Record<string, string> = { completed: 'done', complete: 'done', finished: 'done', pending: 'todo', 'in_progress': 'doing', 'in-progress': 'doing', active: 'doing' };

function stepFromString(raw: string): { step: string; state: string } {
  const state = /^\s*(✅|✔|\[x\])/i.test(raw) ? 'done' : /^\s*(⏳|🔄|\[~\])/.test(raw) ? 'doing' : 'todo';
  return { step: raw.replace(/^\s*(✅|✔️?|⏳|🔄|⬜|☐|\[[ x~]\])\s*/i, '').trim() || raw, state };
}

function asArray(v: unknown): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const j = JSON.parse(v);
      if (Array.isArray(j)) return j;
    } catch {
      /* a plain string */
    }
    return v.trim() ? [v] : [];
  }
  return undefined;
}

/**
 * Agents fill this template from a tool schema and often get the shape slightly wrong
 * (JSON inside a string, a "state" wrapper, plain-string list items). Repair what is unambiguous;
 * anything else still fails validation with a message the agent can act on.
 */
export function coerceState(input: unknown): unknown {
  let v = input;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return input;
    }
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  let o = { ...(v as Record<string, unknown>) };
  if (o.goal === undefined && o.state !== undefined) return coerceState(o.state);
  const status = typeof o.status === 'string' ? o.status.toLowerCase() : o.status;
  if (typeof status === 'string') o.status = STATE_WORDS[status] === 'done' ? 'done' : status === 'pending' ? 'in_progress' : status === 'in-progress' ? 'in_progress' : status;
  const plan = asArray(o.plan);
  if (plan) {
    o.plan = plan.map((item) => {
      if (typeof item === 'string') return stepFromString(item);
      if (item && typeof item === 'object') {
        const it = item as Record<string, unknown>;
        const raw = String(it.state ?? it.status ?? 'todo').toLowerCase();
        return { step: it.step ?? it.title ?? it.task ?? it.name, state: STATE_WORDS[raw] ?? raw };
      }
      return item;
    });
  }
  const decisions = asArray(o.decisions);
  if (decisions) o.decisions = decisions.map((d) => (typeof d === 'string' ? { what: d, why: '' } : d));
  const failed = asArray(o.failed_attempts);
  if (failed) o.failed_attempts = failed.map((f) => (typeof f === 'string' ? { tried: f, result: '' } : f));
  const q = asArray(o.open_questions);
  if (q) o.open_questions = q;
  if (Array.isArray(o.files_of_interest)) {
    o.files_of_interest = Object.fromEntries((o.files_of_interest as unknown[]).map((f) => [String(f), '']));
  }
  return o;
}

/** Validate an agent-supplied working state. Returns the typed state, or a message the agent can act on. */
export function validateState(raw: unknown): { ok: true; state: WorkingState } | { ok: false; error: string } {
  const input = coerceState(raw);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'state must be an object' };
  }
  const s = input as Record<string, unknown>;
  if (!isStr(s.goal)) return { ok: false, error: 'goal is required: one sentence on what we are trying to achieve now' };
  if (!STATUS.includes(s.status as string)) return { ok: false, error: `status must be one of ${STATUS.join(', ')}` };
  if (!Array.isArray(s.plan)) return { ok: false, error: 'plan must be an array of { step, state }' };
  for (const [i, p] of s.plan.entries()) {
    const step = p as Record<string, unknown>;
    if (!isStr(step?.step) || !STEP.includes(step?.state as string)) {
      return { ok: false, error: `plan[${i}] needs a step string and a state of ${STEP.join(', ')}` };
    }
  }
  if (!isStr(s.next_action)) return { ok: false, error: 'next_action is required: the very next thing to do' };
  for (const key of ['decisions', 'failed_attempts'] as const) {
    if (s[key] !== undefined && !Array.isArray(s[key])) return { ok: false, error: `${key} must be an array` };
  }
  if (s.open_questions !== undefined && !Array.isArray(s.open_questions)) {
    return { ok: false, error: 'open_questions must be an array of strings' };
  }
  if (JSON.stringify(s).length > MAX_BYTES) {
    return { ok: false, error: `state is larger than ${MAX_BYTES / 1024} KiB: condense it before saving` };
  }
  return { ok: true, state: s as unknown as WorkingState };
}

/** Render the state as readable text for injecting into a new agent's context. */
export function renderState(state: WorkingState): string {
  const lines: string[] = [`Goal: ${state.goal}`, `Status: ${state.status}`, '', 'Plan:'];
  for (const p of state.plan) lines.push(`- [${p.state}] ${p.step}`);
  if (state.decisions?.length) {
    lines.push('', 'Decisions:');
    for (const d of state.decisions) lines.push(`- ${d.what} (why: ${d.why})`);
  }
  if (state.failed_attempts?.length) {
    lines.push('', 'Failed attempts (do not repeat):');
    for (const f of state.failed_attempts) lines.push(`- ${f.tried}: ${f.result}`);
  }
  if (state.open_questions?.length) {
    lines.push('', 'Open questions:');
    for (const q of state.open_questions) lines.push(`- ${q}`);
  }
  if (state.files_of_interest && Object.keys(state.files_of_interest).length) {
    lines.push('', 'Files of interest:');
    for (const [f, why] of Object.entries(state.files_of_interest)) lines.push(`- ${f}: ${why}`);
  }
  lines.push('', `Next action: ${state.next_action}`);
  return lines.join('\n');
}
