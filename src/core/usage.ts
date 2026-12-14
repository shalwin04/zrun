import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.js';

/**
 * Token and cost accounting, read from the agent's own transcript (Claude Code writes one JSON line per message, with the
 * API's `usage`). Nothing is measured by zrun itself: it only reads what the agent already recorded, between two byte offsets.
 * The split follows HarnessTax: the prefix (what the first call of a turn re-sends: system prompt, tool definitions,
 * earlier context) versus what the turn added (later calls' input plus output).
 */
export interface TurnUsage {
  model: string;
  /** Model calls in the turn. */
  calls: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /** Everything the first call of the turn sent (input + cache read + cache write). */
  prefix: number;
  usd: number;
}

export const totalTokens = (u: Pick<TurnUsage, 'input' | 'cacheWrite' | 'cacheRead' | 'output'>) => u.input + u.cacheWrite + u.cacheRead + u.output;

/** USD per million tokens: [input, output]. List-price estimates by model family (Codex models have no default price: add e.g. {"gpt": [in, out]} to prices.json to see a cost; tokens and token budgets work without it); cache reads cost 0.1x input, cache writes 1.25x. Override in <data dir>/prices.json. */
const DEFAULT_PRICES: Record<string, [number, number]> = { opus: [15, 75], sonnet: [3, 15], haiku: [1, 5], fable: [15, 75] };

function prices(): Record<string, [number, number]> {
  try {
    const user = JSON.parse(fs.readFileSync(path.join(dataDir(), 'prices.json'), 'utf8'));
    return { ...DEFAULT_PRICES, ...user };
  } catch {
    return DEFAULT_PRICES;
  }
}

export function priceOf(model: string, u: Pick<TurnUsage, 'input' | 'cacheWrite' | 'cacheRead' | 'output'>): number {
  const p = prices();
  const key = Object.keys(p).find((k) => model.toLowerCase().includes(k));
  if (!key) return 0;
  const [pin, pout] = p[key]!;
  return (u.input * pin + u.cacheWrite * pin * 1.25 + u.cacheRead * pin * 0.1 + u.output * pout) / 1_000_000;
}

/** Size of the transcript now (a turn's usage is what is appended after this). */
export function transcriptSize(file: string): number | undefined {
  try {
    return fs.statSync(file).size;
  } catch {
    return undefined;
  }
}

/** Usage of the assistant messages appended to `file` after byte `from`. A message is counted once even if it is written in several lines. */
export function readUsage(file: string, from: number): TurnUsage | undefined {
  let text: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= from) return undefined;
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const seen = new Map<string, { model: string; input: number; cw: number; cr: number; out: number }>();
  let n = 0;
  // Codex's rollout: a token_count event per model call (input_tokens includes the cached part), and the model named in turn_context
  const codex: { input: number; cr: number; out: number }[] = [];
  let codexModel = '';
  for (const line of text.split('\n')) {
    if (line.includes('"turn_context"') || line.includes('"session_meta"')) {
      try { const d = JSON.parse(line); const m = d?.payload?.model ?? d?.payload?.meta?.model; if (typeof m === 'string' && m) codexModel = m; } catch { /* partial line */ }
      continue;
    }
    if (line.includes('"token_count"')) {
      try {
        const info = JSON.parse(line)?.payload?.info;
        const l = info?.last_token_usage;
        if (l) codex.push({ input: Math.max(0, (l.input_tokens ?? 0) - (l.cached_input_tokens ?? 0)), cr: l.cached_input_tokens ?? 0, out: l.output_tokens ?? 0 });
      } catch { /* partial line */ }
      continue;
    }
    if (!line.includes('"usage"')) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue; // a half-written first line
    }
    const m = d?.message;
    if (d?.type !== 'assistant' || !m?.usage) continue;
    const u = m.usage;
    // streamed messages are logged more than once with growing output: keep the last per message id
    seen.set(String(m.id ?? `n${n++}`), { model: String(m.model ?? d.requestedModel ?? ''), input: u.input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, out: u.output_tokens ?? 0 });
  }
  if (!seen.size && codex.length) {
    const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    for (const x of codex) { sum.input += x.input; sum.cacheRead += x.cr; sum.output += x.out; }
    const first = codex[0]!;
    return { model: codexModel, calls: codex.length, ...sum, prefix: first.input + first.cr, usd: priceOf(codexModel, sum) };
  }
  if (!seen.size) return undefined;
  const all = [...seen.values()];
  const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const x of all) {
    sum.input += x.input;
    sum.cacheWrite += x.cw;
    sum.cacheRead += x.cr;
    sum.output += x.out;
  }
  const first = all[0]!;
  const model = all[all.length - 1]!.model;
  return { model, calls: all.length, ...sum, prefix: first.input + first.cw + first.cr, usd: priceOf(model, sum) };
}

export const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));
export const fmtUsd = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(2)}` : n > 0 ? '<$0.01' : '$0');
