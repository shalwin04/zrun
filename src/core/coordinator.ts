import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashFile } from './paths.js';
import type { Store } from '../storage/store.js';
import type { CheckResult, Claim, ClaimResult, Role, Session } from './types.js';

export const DEFAULTS = {
  /** Implicit edit claims: short, renewed by every edit, and released when the agent's turn ends. */
  agentLeaseMs: 2 * 60_000,
  /** Explicit claims made with the claim tool. */
  explicitLeaseMs: 5 * 60_000,
  humanLeaseMs: 3 * 60_000,
  sessionTimeoutMs: 90_000,
  /** A change this soon after an agent's own edit is treated as the agent's write, not the human's. */
  agentEchoMs: 10_000,
};

export type Options = typeof DEFAULTS;

const IGNORED_PREFIXES = ['.git/', 'node_modules/', '.zrun/'];
/** Generated output: never coordinated, never mistaken for a developer edit. */
const GENERATED_DIRS = new Set(['.next', 'dist', 'build', 'out', '.turbo', '.cache', 'coverage', 'target', '__pycache__', '.venv', 'venv', '.parcel-cache', '.svelte-kit', '.nuxt']);

function isGenerated(rel: string): boolean {
  return rel.split('/').slice(0, -1).some((seg) => GENERATED_DIRS.has(seg) || seg === 'node_modules');
}

/** Shell commands (npx create-*, formatters, builds) change files without any edit hook; this window attributes them to the agent. */
const SHELL_GRACE_MS = 4000;
const SHELL_MAX_MS = 5 * 60_000;

export function normalizePattern(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/^\.\//, '');
  s = s.replace(/\/\*\*?$/, '/');
  return s;
}

export function patternMatches(pattern: string, rel: string): boolean {
  const p = normalizePattern(pattern);
  return p.endsWith('/') ? rel.startsWith(p) : rel === p;
}

function overlaps(a: string, b: string): boolean {
  return patternMatches(a, b) || patternMatches(b, a);
}

export function sessionLabel(s: Pick<Session, 'agent' | 'id' | 'role'>): string {
  return `${s.agent}${s.role === 'reviewer' ? '-reviewer' : s.role === 'tester' ? '-tester' : ''}#${s.id.slice(-4)}`;
}

const HUMAN = 'human';
const HUMAN_LABEL = 'the developer (outside edit)';

function ago(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

function inFuture(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)}m`;
}

export class Coordinator {
  readonly sessions = new Map<string, Session>();
  private byToken = new Map<string, string>();
  private claims: Claim[] = [];
  private seen = new Map<string, Map<string, string>>();
  private writers = new Map<string, { label: string; at: number; hash: string | null }>();
  private agentEdits = new Map<string, number>();

  constructor(
    readonly store: Store,
    private now: () => number = () => Date.now(),
    private opts: Options = DEFAULTS,
  ) {}

  // ---- sessions -----------------------------------------------------------

  register(input: { agent: string; cwd: string; root: string; projectId: string; role?: Role; mainRoot?: string; workspace?: string }): Session {
    const id = `s_${crypto.randomBytes(3).toString('hex')}`;
    const token = crypto.randomBytes(24).toString('base64url');
    const t = this.now();
    const session: Session = { id, token, startedAt: t, lastBeat: t, ...input, mainRoot: input.mainRoot ?? input.root };
    this.sessions.set(id, session);
    this.byToken.set(token, id);
    return session;
  }

  authenticate(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const id = this.byToken.get(token);
    return id ? this.sessions.get(id) : undefined;
  }

  heartbeat(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.lastBeat = this.now();
    return true;
  }

  /** Called just before a session is dropped (exit or timeout). */
  onEnd?: (s: Session) => void;

  end(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    try { this.onEnd?.(s); } catch { /* never block cleanup */ }
    this.byToken.delete(s.token);
    this.sessions.delete(id);
    this.seen.delete(id);
    this.claims = this.claims.filter((c) => c.owner !== id);
  }

  /** Drop dead sessions and expired claims. Returns ids of sessions removed. */
  sweep(): string[] {
    const t = this.now();
    const dead = [...this.sessions.values()].filter((s) => t - s.lastBeat > this.opts.sessionTimeoutMs);
    for (const s of dead) this.end(s.id);
    this.claims = this.claims.filter((c) => c.expiresAt > t);
    return dead.map((s) => s.id);
  }

  // ---- claims -------------------------------------------------------------

  activeClaims(projectId?: string): Claim[] {
    const t = this.now();
    return this.claims.filter((c) => c.expiresAt > t && (!projectId || c.projectId === projectId));
  }

  claim(session: Session, pattern: string, intent = '', ttlMs = this.opts.explicitLeaseMs, auto = false): ClaimResult {
    let p = normalizePattern(pattern);
    try {
      if (!p.endsWith('/') && fs.statSync(path.join(session.root, p)).isDirectory()) p += '/';
    } catch {
      /* not an existing path: treat as a file */
    }
    const t = this.now();
    const clash = this.activeClaims(session.projectId).find((c) => c.owner !== session.id && c.workspace === session.workspace && overlaps(c.pattern, p));
    if (clash) {
      return { ok: false, heldBy: { label: clash.ownerLabel, intent: clash.intent, expiresAt: clash.expiresAt } };
    }
    const mine = this.claims.find((c) => c.owner === session.id && c.projectId === session.projectId && c.pattern === p);
    if (mine) {
      mine.expiresAt = t + ttlMs;
      if (intent) mine.intent = intent;
      if (!auto) mine.auto = false; // an explicit claim on a file already auto-claimed becomes sticky
      return { ok: true, claim: mine };
    }
    const claim: Claim = {
      projectId: session.projectId,
      pattern: p,
      owner: session.id,
      ownerLabel: sessionLabel(session),
      intent,
      expiresAt: t + ttlMs,
      auto,
      workspace: session.workspace,
    };
    this.claims.push(claim);
    return { ok: true, claim };
  }

  release(session: Session, pattern?: string): number {
    const p = pattern ? normalizePattern(pattern) : undefined;
    const before = this.claims.length;
    this.claims = this.claims.filter(
      (c) => !(c.owner === session.id && c.projectId === session.projectId && (!p || c.pattern === p)),
    );
    return before - this.claims.length;
  }

  /** The agent finished its turn: free the claims it took implicitly. Explicit claims stay until released or expired. */
  releaseAuto(session: Session): string[] {
    const mine = this.claims.filter((c) => c.owner === session.id && c.projectId === session.projectId && c.auto);
    this.claims = this.claims.filter((c) => !mine.includes(c));
    return mine.map((c) => c.pattern);
  }

  /** Free claims regardless of owner (CLI escape hatch). */
  forceRelease(projectId: string, pattern?: string): number {
    const p = pattern ? normalizePattern(pattern) : undefined;
    const before = this.claims.length;
    this.claims = this.claims.filter((c) => !(c.projectId === projectId && (!p || c.pattern === p)));
    return before - this.claims.length;
  }

  // ---- edit decisions -----------------------------------------------------

  private rel(session: Pick<Session, 'root'>, abs: string): string | null {
    const r = path.relative(session.root, abs).split(path.sep).join('/');
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
    return r;
  }

  checkEdit(session: Session, abs: string): CheckResult {
    if (session.role === 'reviewer') {
      return { allow: false, reason: 'you are the reviewer: review is read-only. Report problems with submit_review or post_note; the builder makes the changes.' };
    }
    const rel = this.rel(session, abs);
    if (rel === null) return { allow: true, note: 'outside project, not coordinated' };
    if (IGNORED_PREFIXES.some((p) => rel.startsWith(p)) || isGenerated(rel)) return { allow: true };
    const t = this.now();

    const held = this.activeClaims(session.projectId).find((c) => c.owner !== session.id && c.workspace === session.workspace && patternMatches(c.pattern, rel));
    if (held) {
      if (held.owner === HUMAN) {
        return {
          allow: false,
          reason: `${rel} was just edited by the developer in their IDE. Do not overwrite it. Re-read the file, and ask the user how to proceed if it overlaps your task. The hold ends in ${inFuture(held.expiresAt - t)}.`,
        };
      }
      return {
        allow: false,
        reason: `${rel} is claimed by ${held.ownerLabel}${held.intent ? ` (${held.intent})` : ''} for another ${inFuture(held.expiresAt - t)}. Do not edit it now. Work on something else, or use post_note (to: the holder) to ask them to release it.`,
      };
    }

    const seenHash = this.seen.get(session.id)?.get(abs);
    const current = hashFile(abs);
    if (seenHash !== undefined && current !== null && current !== seenHash) {
      const w = this.writers.get(abs);
      return {
        allow: false,
        reason: `${rel} changed on disk since you last read it${w ? ` (last changed by ${w.label}, ${ago(t - w.at)})` : ''}. Read it again before editing.`,
      };
    }

    const res = this.claim(session, rel, 'editing', this.opts.agentLeaseMs, true);
    if (!res.ok) {
      return { allow: false, reason: `${rel} was claimed by ${res.heldBy.label} a moment ago. Work on something else.` };
    }
    this.agentEdits.set(abs, t);
    return { allow: true };
  }

  /** A claim from an announcement: short-lived and released when the turn ends, like an edit claim, so a long list of "files I might touch" does not lock the project. */
  softClaim(session: Session, pattern: string, intent = ''): ClaimResult {
    return this.claim(session, pattern, intent, this.opts.agentLeaseMs, true);
  }

  recordRead(session: Session, abs: string): void {
    const h = hashFile(abs);
    if (h === null) return;
    let m = this.seen.get(session.id);
    if (!m) this.seen.set(session.id, (m = new Map()));
    m.set(abs, h);
  }

  recordEdit(session: Session, abs: string): void {
    const h = hashFile(abs);
    const t = this.now();
    let m = this.seen.get(session.id);
    if (!m) this.seen.set(session.id, (m = new Map()));
    if (h !== null) m.set(abs, h);
    this.writers.set(abs, { label: sessionLabel(session), at: t, hash: h });
    this.agentEdits.set(abs, t);
    const rel = this.rel(session, abs);
    if (rel) this.claim(session, rel, 'editing', this.opts.agentLeaseMs, true);
  }

  /** The file watcher saw a change. Returns true when it was attributed to the human. */
  humanSave(projectId: string, root: string, abs: string): boolean {
    const rel = this.rel({ root }, abs);
    if (rel === null || IGNORED_PREFIXES.some((p) => rel.startsWith(p))) return false;
    if (isGenerated(rel)) return false;
    const t = this.now();
    if (this.sessionsFor(projectId).some((x) => (x.shellUntil ?? 0) > t)) return false; // an agent's shell command is running
    const h = hashFile(abs);
    const w = this.writers.get(abs);
    if (w && w.hash === h) return false; // an agent wrote exactly this content
    const echo = this.agentEdits.get(abs);
    if (echo !== undefined && t - echo < this.opts.agentEchoMs) return false;
    this.writers.set(abs, { label: HUMAN_LABEL, at: t, hash: h });
    const mine = this.claims.find((c) => c.owner === HUMAN && c.projectId === projectId && c.pattern === rel);
    if (mine) mine.expiresAt = t + this.opts.humanLeaseMs;
    else
      this.claims.push({
        projectId,
        pattern: rel,
        owner: HUMAN,
        ownerLabel: HUMAN_LABEL,
        intent: 'edited in IDE',
        expiresAt: t + this.opts.humanLeaseMs,
      });
    return true;
  }

  shellStart(session: Session): void {
    session.shellUntil = this.now() + SHELL_MAX_MS;
  }

  shellEnd(session: Session): void {
    session.shellUntil = this.now() + SHELL_GRACE_MS;
  }

  sessionsFor(projectId: string): Session[] {
    return [...this.sessions.values()].filter((s) => s.projectId === projectId);
  }
}
