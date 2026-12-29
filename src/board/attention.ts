import type { AttentionItem, BoardAgent } from './types.js';

export interface AttentionContext {
  /** Review rounds allowed before the developer decides. */
  maxRounds: number;
  /** workspace.mode: when not 'never', builders sharing one tree are pointed at workspaces. */
  workspaceMode?: 'auto' | 'always' | 'never';
  /** Latest review verdict per builder label ('changes' means findings were sent). */
  lastVerdict: (label: string) => 'approve' | 'changes' | undefined;
  /** Turn or time budget used up for this agent. */
  budgetOver: (a: BoardAgent) => boolean;
}

/**
 * What needs a human right now, most urgent first. A running agent that is doing its job never appears here:
 * the list is only for decisions and blockages.
 */
export function computeAttention(agents: BoardAgent[], ctx: AttentionContext): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const a of agents) {
    const base = { who: a.label, sessionId: a.id, pane: a.pane };
    if (a.role !== 'builder') {
      if (a.limit) out.push({ ...base, level: 'soon', text: 'hit its usage limit', hint: `the ${a.role} is out of quota; that step pauses until it resets` });
      continue;
    }
    if (a.waiting) out.push({ ...base, level: 'now', text: a.asking ? `asks: ${a.asking}` : 'is waiting for your answer', hint: 'enter to open its pane' });
    if (a.gate.gaveUp) {
      out.push({ ...base, level: 'now', text: `could not get ${a.gate.failed.join(', ') || 'the checks'} passing after ${a.gate.tries} tries`, hint: 'open it, or rewind with "zrun checkpoints"' });
    }
    if (ctx.lastVerdict(a.label) === 'changes' && a.reviewRound >= ctx.maxRounds && a.phase === 'idle') {
      out.push({ ...base, level: 'now', text: `review round limit reached (${ctx.maxRounds}); findings are still open`, hint: 'you decide', actions: [{ key: 's', label: 'waive the review (commits pass)', args: ['review', 'skip'] }, { key: 'c', label: 'one more review round', args: ['review', 'now'] }] });
    }
    if (a.limit) out.push({ ...base, level: 'now', text: 'hit its usage limit', hint: 'hand off with "zrun handoff codex"' });
    if (ctx.budgetOver(a)) out.push({ ...base, level: 'soon', text: 'used up its turn or time budget; edits are refused', hint: 'widen it with "zrun task" or end the task' });
  }
  const shared = agents.filter((a) => a.role === 'builder' && !a.workspace);
  if (ctx.workspaceMode && ctx.workspaceMode !== 'never' && shared.length >= 2) {
    const [first, second] = shared as [BoardAgent, BoardAgent];
    out.push({ who: second.label, sessionId: second.id, pane: second.pane, level: 'soon', text: `shares the working tree with ${first.label}`, hint: 'one workspace each avoids collisions', actions: [{ key: 'm', label: `open another ${second.agent} in its own workspace`, args: ['spawn', 'builder', second.agent] }] });
  }
  const rank = { now: 0, soon: 1 } as const;
  return out.sort((x, y) => rank[x.level] - rank[y.level]);
}
