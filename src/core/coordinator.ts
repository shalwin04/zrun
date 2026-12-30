import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashFile } from './paths.js';
import { MemoryLeaseStore, type LeaseStore } from '../storage/lease.js';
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

export function overlaps(a: string, b: string): boolean {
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
  private seen = new Map<string, Map<string, string>>();
  private writers = new Map<string, { label: string; at: number; hash: string | null }>();
  private agentEdits = new Map<string, number>();

  constructor(
    readonly store: Store,
    private now: () => number = () => Date.now(),
    private opts: Options = DEFAULTS,
    /** Where claims live. Local by default; a shared lease store makes them visible to other machines. */
    readonly leases: LeaseStore = new MemoryLeaseStore(),
    /** `site` names this machine; `project` is the name machines agree on (claims are shared under it). */
    private ns: { project?: string; site: string } = { site: 'local' },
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
    this.dropWhere((c) => c.owner === id);
  }

  /** Drop dead sessions and expired claims. Returns ids of sessions removed. */
  sweep(): string[] {
    const t = this.now();
    const dead = [...this.sessions.values()].filter((s) => t - s.lastBeat > this.opts.sessionTimeoutMs);
    for (const s of dead) this.end(s.id);
    return dead.map((s) => s.id);
  }

  // ---- claims -------------------------------------------------------------

  /**
   * Claims are leases. Agent claims share one key per (project, workspace, pattern), so two machines taking the same file are
   * decided by the lease store; a developer's IDE hold has its own key so it can sit beside an agent's claim. Everything else a
   * claim carries (label, intent, auto) rides in the lease's data.
   */
  private claimKey(c: Pick<Claim, 'projectId' | 'workspace' | 'pattern'>, human = false): string {
    const project = human ? c.projectId : (this.ns.project ?? c.projectId);
    return `${human ? 'hold' : 'claim'}/${encodeURIComponent(project)}/${human ? '' : encodeURIComponent(this.ns.site) + '/'}${encodeURIComponent(c.workspace ?? '')}/${c.pattern}`;
  }

  private toClaim(l: { owner: string; expiresAt: number; data?: string }, projectId?: string): Claim | null {
    try {
      const d = JSON.parse(l.data ?? '') as Omit<Claim, 'owner' | 'expiresAt'>;
      const site = d.site ?? this.ns.site;
      if (site === this.ns.site) return { ...d, site, owner: l.owner, expiresAt: l.expiresAt };
      // another machine's claim: its own workspace names mean nothing here, so it can never block an edit; it is shown and warned about
      return { ...d, site, owner: l.owner, expiresAt: l.expiresAt, projectId: projectId ?? d.projectId, workspace: `${site}:${d.workspace ?? ''}`, ownerLabel: `${d.ownerLabel} on ${site}` };
    } catch {
      return null;
    }
  }

  private payload(c: Claim): string {
    const { owner: _o, expiresAt: _e, ...rest } = c;
    return JSON.stringify({ ...rest, site: this.ns.site });
  }

  private isRemote(c: Claim): boolean {
    return (c.site ?? this.ns.site) !== this.ns.site;
  }

  private entries(projectId?: string): { key: string; claim: Claim }[] {
    const t = this.now();
    const enc = (x: string) => encodeURIComponent(x);
    const prefixes = [projectId ? `hold/${enc(projectId)}/` : 'hold/'];
    prefixes.push(this.ns.project ? `claim/${enc(this.ns.project)}/` : projectId ? `claim/${enc(projectId)}/` : 'claim/');
    const out: { key: string; claim: Claim }[] = [];
    for (const pre of prefixes) {
      for (const l of this.leases.list(pre, t)) {
        const claim = this.toClaim(l, projectId);
        if (!claim) continue;
        if (projectId && !this.isRemote(claim) && claim.projectId !== projectId) continue; // shared prefix, another local project
        out.push({ key: l.key, claim });
      }
    }
    return out;
  }

  private dropWhere(pred: (c: Claim) => boolean, projectId?: string): number {
    let n = 0;
    for (const e of this.entries(projectId)) if (!this.isRemote(e.claim) && pred(e.claim) && this.leases.release(e.key, e.claim.owner)) n++;
    return n;
  }

  activeClaims(projectId?: string): Claim[] {
    return this.entries(projectId).map((e) => e.claim);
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
    const key = this.claimKey({ projectId: session.projectId, workspace: session.workspace, pattern: p });
    const cur = this.leases.get(key, t);
    const mine = cur && cur.owner === session.id ? this.toClaim(cur) : null;
    const claim: Claim = mine
      ? { ...mine, expiresAt: t + ttlMs, intent: intent || mine.intent, auto: auto ? mine.auto : false } // an explicit claim on a file already auto-claimed becomes sticky
      : {
          projectId: session.projectId,
          pattern: p,
          owner: session.id,
          ownerLabel: sessionLabel(session),
          intent,
          expiresAt: t + ttlMs,
          auto,
          workspace: session.workspace,
        };
    const res = this.leases.acquire(key, session.id, ttlMs, t, this.payload(claim));
    if (!res.ok) {
      // lost the race for this exact key to another owner (only possible when the lease store is shared)
      const h = this.toClaim(res.lease);
      return { ok: false, heldBy: { label: h?.ownerLabel ?? res.lease.owner, intent: h?.intent ?? '', expiresAt: res.lease.expiresAt } };
    }
    return { ok: true, claim: { ...claim, expiresAt: res.lease.expiresAt } };
  }

  release(session: Session, pattern?: string): number {
    const p = pattern ? normalizePattern(pattern) : undefined;
    return this.dropWhere((c) => c.owner === session.id && (!p || c.pattern === p), session.projectId);
  }

  /** The agent finished its turn: free the claims it took implicitly. Explicit claims stay until released or expired. */
  releaseAuto(session: Session): string[] {
    const mine = this.activeClaims(session.projectId).filter((c) => c.owner === session.id && c.auto);
    this.dropWhere((c) => c.owner === session.id && !!c.auto, session.projectId);
    return mine.map((c) => c.pattern);
  }

  /** Free claims regardless of owner (CLI escape hatch). */
  forceRelease(projectId: string, pattern?: string): number {
    const p = pattern ? normalizePattern(pattern) : undefined;
    return this.dropWhere((c) => !p || c.pattern === p, projectId);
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
    const claim: Claim = { projectId, pattern: rel, owner: HUMAN, ownerLabel: HUMAN_LABEL, intent: 'edited in IDE', expiresAt: t + this.opts.humanLeaseMs };
    this.leases.acquire(this.claimKey(claim, true), HUMAN, this.opts.humanLeaseMs, t, this.payload(claim));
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
