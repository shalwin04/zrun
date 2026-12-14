import { fmtTokens, fmtUsd } from '../core/usage.js';
import type { RunEvent } from './log.js';

export interface AgentStats {
  label: string;
  turns: number;
  avgTurnSec: number;
  filesChanged: number;
  linesChanged: number;
  gateRuns: number;
  /** Turns whose first verification passed (no retry needed). */
  gateFirstPass: number;
  gateRetries: number;
  gateGaveUp: number;
  blocks: number;
  limits: number;
}

export interface Report {
  from: number;
  to: number;
  agents: AgentStats[];
  review: { rounds: number; approved: number; changes: number; blockers: number; warnings: number; nits: number; sent: number; reviewedBuilders: Record<string, number> };
  blocks: Record<string, number>;
  /** Most common block reasons, so a noisy rule stands out. */
  topBlocks: { reason: string; n: number }[];
  checkpoints: number;
  sessions: number;
  /** Tokens and estimated cost by role. "tax" = what reviewer and tester cost relative to the builders. */
  usage: { role: string; turns: number; calls: number; tokens: number; prefix: number; output: number; usd: number }[];
  /** Average seconds per stage (build = builder turns). */
  stages: { stage: string; n: number; avgSec: number }[];
  /** How changes ended: passed, gated-out (checks kept failing), budget-out, stuck. Human-stopped: the developer interrupted, or the agent was closed mid-turn. */
  endings: { passed: number; gatedOut: number; budgetOut: number; stuck: number; humanStopped: number };
  /** Reviews that approved while another signal disagreed. */
  disagreements: number;
  tax?: { ratio: number; usd: number; builderUsd: number; tokenRatio: number };
}

const short = (s: string) => s.replace(/\s+/g, ' ').slice(0, 90);

export function summarize(events: RunEvent[]): Report {
  const by = new Map<string, AgentStats & { ms: number }>();
  const agent = (label: string) => {
    let a = by.get(label);
    if (!a) by.set(label, (a = { label, turns: 0, avgTurnSec: 0, filesChanged: 0, linesChanged: 0, gateRuns: 0, gateFirstPass: 0, gateRetries: 0, gateGaveUp: 0, blocks: 0, limits: 0, ms: 0 }));
    return a;
  };
  const review: Report['review'] = { rounds: 0, approved: 0, changes: 0, blockers: 0, warnings: 0, nits: 0, sent: 0, reviewedBuilders: {} };
  const blocks: Record<string, number> = {};
  const reasons = new Map<string, number>();
  let checkpoints = 0;
  let sessions = 0;
  const use = new Map<string, { role: string; turns: number; calls: number; tokens: number; prefix: number; output: number; usd: number }>();
  // a turn's first gate attempt decides "first pass"; later attempts are retries
  const attemptSeen = new Set<string>();
  const stageMs = new Map<string, { n: number; ms: number }>();
  const addStage = (k: string, ms: number) => { const x = stageMs.get(k) ?? { n: 0, ms: 0 }; x.n++; x.ms += ms; stageMs.set(k, x); };
  let gatedOut = 0, budgetOut = 0, stuck = 0, turnsTotal = 0, humanStopped = 0, disagreements = 0;

  for (const e of events) {
    if (e.kind === 'session') sessions++;
    else if (e.kind === 'turn_end') {
      const a = agent(e.label);
      a.turns++;
      turnsTotal++;
      addStage('build', e.ms);
      a.ms += e.ms;
      a.filesChanged += e.files;
      a.linesChanged += e.lines;
    } else if (e.kind === 'gate') {
      const a = agent(e.label);
      if (e.attempt === 1) {
        a.gateRuns++;
        if (!e.failed.length) a.gateFirstPass++;
      } else a.gateRetries++;
      if (e.giveUp) { a.gateGaveUp++; gatedOut++; }
      attemptSeen.add(e.label);
    } else if (e.kind === 'review') {
      review.rounds++;
      if (e.verdict === 'approve') review.approved++;
      else review.changes++;
      review.blockers += e.blockers;
      review.warnings += e.warnings;
      review.nits += e.nits;
      review.sent += e.sent;
      review.reviewedBuilders[e.builder] = (review.reviewedBuilders[e.builder] ?? 0) + 1;
    } else if (e.kind === 'block') {
      agent(e.label).blocks++;
      blocks[e.what] = (blocks[e.what] ?? 0) + 1;
      if (e.what === 'budget') budgetOut++;
      const r = short(e.reason);
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    } else if (e.kind === 'stage') addStage(e.stage, e.ms);
    else if (e.kind === 'stuck') stuck++;
    else if (e.kind === 'interrupted') humanStopped++;
    else if (e.kind === 'disagree') disagreements++;
    else if (e.kind === 'checkpoint') checkpoints++;
    else if (e.kind === 'limit') agent(e.label).limits++;
    else if (e.kind === 'usage') {
      const u = use.get(e.role) ?? { role: e.role, turns: 0, calls: 0, tokens: 0, prefix: 0, output: 0, usd: 0 };
      u.turns++;
      u.calls += e.calls;
      u.tokens += e.input + e.cacheWrite + e.cacheRead + e.output;
      u.prefix += e.prefix;
      u.output += e.output;
      u.usd += e.usd;
      use.set(e.role, u);
    }
  }
  const agents = [...by.values()]
    .map(({ ms, ...a }) => ({ ...a, avgTurnSec: a.turns ? Math.round(ms / a.turns / 1000) : 0 }))
    .sort((x, y) => y.turns - x.turns);
  return {
    from: events[0]?.t ?? 0,
    to: events[events.length - 1]?.t ?? 0,
    agents,
    review,
    blocks,
    topBlocks: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, n]) => ({ reason, n })),
    checkpoints,
    sessions,
    stages: [...stageMs.entries()].map(([stage, x]) => ({ stage, n: x.n, avgSec: Math.round(x.ms / x.n / 1000) })),
    endings: { passed: Math.max(0, turnsTotal - gatedOut - budgetOut - stuck), gatedOut, budgetOut, stuck, humanStopped },
    disagreements,
    usage: [...use.values()].sort((a, b) => b.tokens - a.tokens),
    tax: (() => {
      const b = use.get('builder');
      const helpers = [...use.values()].filter((x) => x.role !== 'builder');
      if (!b || !helpers.length) return undefined;
      const hu = helpers.reduce((n, x) => n + x.usd, 0);
      const ht = helpers.reduce((n, x) => n + x.tokens, 0);
      return { ratio: b.usd ? hu / b.usd : 0, usd: hu, builderUsd: b.usd, tokenRatio: b.tokens ? ht / b.tokens : 0 };
    })(),
  };
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '-');

export function renderReport(r: Report, label = 'all time'): string {
  if (!r.sessions && !r.agents.length) return `no runs recorded (${label}). Start an agent with "zrun run claude" and this fills in.`;
  const L: string[] = [`zrun report (${label})`, ''];
  L.push('agent                turns  avg   files  lines  1st-pass  retries  gave-up  blocked');
  for (const a of r.agents) {
    L.push(
      `${a.label.padEnd(20)} ${String(a.turns).padStart(5)} ${(a.avgTurnSec + 's').padStart(5)} ${String(a.filesChanged).padStart(6)} ${String(a.linesChanged).padStart(6)} ${pct(a.gateFirstPass, a.gateRuns).padStart(9)} ${String(a.gateRetries).padStart(8)} ${String(a.gateGaveUp).padStart(8)} ${String(a.blocks).padStart(8)}`,
    );
  }
  L.push('');
  if (r.review.rounds) {
    L.push(`review: ${r.review.rounds} round(s), ${r.review.approved} approved, ${r.review.changes} sent back. Findings: ${r.review.blockers} blocker, ${r.review.warnings} warning, ${r.review.nits} nit (${r.review.sent} reached the builder).`);
  } else L.push('review: none recorded');
  const bs = Object.entries(r.blocks);
  L.push(bs.length ? `blocked by the harness: ${bs.map(([k, v]) => `${v} ${k}`).join(', ')}` : 'blocked by the harness: nothing');
  for (const t of r.topBlocks) L.push(`  ${String(t.n).padStart(3)}x ${t.reason}`);
  L.push(`checkpoints taken: ${r.checkpoints}`);
  if (r.stages.length) L.push(`time per stage (average): ${r.stages.map((x) => `${x.stage} ${x.avgSec}s (${x.n})`).join(', ')}`);
  const en = r.endings;
  if (en.passed || en.gatedOut || en.budgetOut || en.stuck || en.humanStopped) L.push(`how changes ended: ${en.passed} passed, ${en.gatedOut} gated out (checks kept failing), ${en.budgetOut} budget-out, ${en.stuck} stuck, ${en.humanStopped} stopped by you`);
  if (r.disagreements) L.push(`reviews that approved while the tests or the diff disagreed: ${r.disagreements} (held for you)`);
  if (r.usage.length) {
    L.push('', 'tokens and estimated cost (from the agents\' own transcripts; prices are list-price estimates, edit prices.json)');
    L.push('role        turns  calls   tokens  prefix/turn   output   est. cost');
    for (const u of r.usage) L.push(`${u.role.padEnd(11)} ${String(u.turns).padStart(5)} ${String(u.calls).padStart(6)} ${fmtTokens(u.tokens).padStart(8)} ${fmtTokens(u.turns ? Math.round(u.prefix / u.turns) : 0).padStart(12)} ${fmtTokens(u.output).padStart(8)} ${fmtUsd(u.usd).padStart(11)}`);
    if (r.tax) L.push(`zrun tax: reviewer and tester use ${Math.round(r.tax.tokenRatio * 100)}% of the builders' tokens (${fmtUsd(r.tax.usd)} against ${fmtUsd(r.tax.builderUsd)}).`);
  } else L.push('', 'tokens: none recorded yet (needs the agent transcript path from its hooks)');
  return L.join('\n');
}

/** "7d", "24h", "90m" to milliseconds. */
export function parseSince(v: string): number | null {
  const m = v.match(/^(\d+)\s*(d|h|m)$/);
  if (!m) return null;
  return Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as 'd' | 'h' | 'm'];
}
