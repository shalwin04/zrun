import { sessionLabel } from '../core/coordinator.js';
import type { Claim, Session } from '../core/types.js';
import type { PaneEngine } from './pane.js';
import { analyzeOutput, fingerprint } from './watchers.js';

/** One-line summary for the tmux status bar: who is here, how many files each holds, who is waiting. */
export function renderBadge(sessions: Session[], claims: Claim[]): string {
  if (!sessions.length) return 'zrun: no agents';
  const parts = sessions.map((s) => {
    const label = sessionLabel(s);
    const n = claims.filter((c) => c.owner === s.id).length;
    const flags = `${s.limitHit ? ' LIMIT' : ''}${s.waiting ? ' waiting' : ''}`;
    return `${label} ${n}f${flags}`;
  });
  const human = claims.filter((c) => c.owner === 'human').length;
  if (human) parts.push(`you ${human}f`);
  return `zrun | ${parts.join(' | ')}`;
}

/**
 * Watches the panes of registered sessions. Output changes count as activity (better idle detection
 * than hooks alone), and the last lines are scanned for usage limits and prompts waiting for input.
 */
export class TermMonitor {
  private last = new Map<string, string>();

  constructor(
    private engineFor: (socket: string) => PaneEngine,
    private now: () => number = () => Date.now(),
  ) {}

  tick(sessions: Session[], claimsFor: (projectId: string) => Claim[]): void {
    const byProject = new Map<string, Session[]>();
    for (const s of sessions) {
      if (!s.pane) continue;
      const engine = this.engineFor(s.pane.socket);
      let text: string;
      try {
        text = engine.capture(s.pane.id, 60);
      } catch {
        continue; // pane closed or tmux gone: nothing to read
      }
      const fp = fingerprint(text);
      if (this.last.get(s.id) !== fp) {
        this.last.set(s.id, fp);
        s.lastActivity = this.now();
      }
      const reading = analyzeOutput(text);
      if (reading.limit) s.limitHit = true;
      s.waiting = !!s.asking || reading.waiting;
      (byProject.get(s.projectId) ?? byProject.set(s.projectId, []).get(s.projectId)!).push(s);
    }
    for (const [projectId, group] of byProject) {
      const badge = renderBadge(group, claimsFor(projectId));
      const first = group[0]!;
      try {
        this.engineFor(first.pane!.socket).setStatus(first.pane!.id, badge);
      } catch {
        /* status bar is cosmetic */
      }
    }
  }

  forget(sessionId: string): void {
    this.last.delete(sessionId);
  }
}
