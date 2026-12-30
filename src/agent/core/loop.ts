import { capOutput } from './caps.js';
import { applyContext, estimateTokens, type ContextPolicy, type ReportedUsage } from './context.js';
import { breakdown, requestHash, type AgentEvent, type EventSink } from './log.js';
import type { Hooks } from './permissions.js';
import type { Grant } from '../sandbox/spec.js';
import { renderPlan, type PlanItem } from './resume.js';
import { NUDGE, RetryWatch, type RetryOptions } from './retries.js';
import { costOf, totalTokens, zeroUsage, type Delta, type Ending, type Price, type Message, type Provider, type Tool, type ToolCall, type Usage } from './types.js';

export interface Budget {
  /** Hard stops. 0 or undefined = no limit on that axis. */
  maxCalls?: number;
  maxTokens?: number;
  maxMs?: number;
  /** Dollar cap; needs `price` on the run. */
  maxCost?: number;
}

/** Sent once, when the model first says it is done: a generic check from the outside before the run ends. */
export const VERIFY_PROMPT = `Before you finish, verify the work from the outside. Re-read the original task and list each explicit requirement. For each one, run a command that checks it the way a user or an automated test would: call the code from a fresh process, with plausible call forms (positional and named arguments), and check the files and outputs the task names. Fix anything that fails. If everything holds, reply with a short summary.`;

export interface RunOptions {
  provider: Provider;
  tools: Tool[];
  system: string;
  task: string;
  root: string;
  allowOutside?: boolean;
  budget?: Budget;
  price?: Price;
  /** Characters kept of each tool output (head and tail). */
  outputCap?: number;
  /** Per-tool timeout. */
  toolTimeoutMs?: number;
  /** The same tool call this many times in a row ends the run as stuck. */
  stuckLimit?: number;
  /** Failing attempts that are similar but not identical, with nothing changed in between: nudge, then stop. false turns it off. */
  similarRetries?: RetryOptions | false;
  /**
   * The contract gate: runs when the model says it is done. Return null if the work satisfies the contract, or text describing what
   * is still wrong (it is sent back as the next message). This is what makes "done" a check instead of a feeling.
   */
  gate?: () => Promise<string | null>;
  gateRetries?: number;
  /** One verification round before the run may end (see VERIFY_PROMPT). Off by default; it costs a few extra calls. */
  verify?: boolean;
  /** Context trimming policy (stub old output, then a deterministic ledger). Off when undefined. */
  context?: ContextPolicy;
  /** Notes the model saved with the note tool; carried through compaction. */
  notes?: string[];
  /** The model's plan (todo tool); carried through compaction like notes. */
  plan?: PlanItem[];
  /** Start from this conversation instead of just the task (resuming a run). */
  initial?: Message[];
  resumedFrom?: string;
  /** New instructions from outside (a wrapper, a person) since the last call: delivered as user messages before the next model call, and they keep a finished run going. */
  inbox?: () => string[];
  /** Permission and observation hooks around every tool call. */
  hooks?: Hooks;
  /** Asks the user about an action the policy wants approved. Without it, such actions are refused (non-interactive runs). */
  ask?: (q: { kind: string; reason: string; summary: string }) => Promise<boolean>;
  log?: EventSink;
  signal?: AbortSignal;
  /** Live progress from a streaming provider (reply text, tool names as they appear). */
  onDelta?: (d: Delta) => void;
}

export interface RunResult {
  ending: Ending;
  reason?: string;
  messages: Message[];
  usage: Usage;
  calls: number;
}

const sig = (c: ToolCall) => `${c.name}:${JSON.stringify(c.args)}`;

export async function runLoop(o: RunOptions): Promise<RunResult> {
  try {
    return await runLoopInner(o);
  } finally {
    for (const t of o.tools) {
      try {
        t.dispose?.();
      } catch {
        // cleanup must never change how the run ended
      }
    }
  }
}

async function runLoopInner(o: RunOptions): Promise<RunResult> {
  const messages: Message[] = o.initial?.length ? [...o.initial] : [{ role: 'user', text: o.task }];
  const usage = zeroUsage();
  const specs = o.tools.map(({ name, description, schema }) => ({ name, description, schema }));
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const cap = o.outputCap ?? 8000;
  const started = Date.now();
  const log = o.log ?? (() => {});
  let calls = 0;
  let gateTries = 0;
  let verified = false;
  let lastSig = '';
  let repeats = 0;
  let reported: ReportedUsage | undefined;
  const watch = o.similarRetries === false ? undefined : new RetryWatch(o.similarRetries);

  log({ kind: 'start', task: o.task, resumedFrom: o.resumedFrom });
  const finish = (ending: Ending, reason?: string): RunResult => {
    log({ kind: 'end', ending, usage, calls, reason });
    return { ending, reason, messages, usage, calls };
  };

  for (let n = 1; ; n++) {
    if (o.signal?.aborted) return finish('aborted');
    const b = o.budget;
    if (b?.maxCalls && calls >= b.maxCalls) return finish('budget-out', `${calls} model calls`);
    if (b?.maxTokens && totalTokens(usage) >= b.maxTokens) return finish('budget-out', `${totalTokens(usage)} tokens`);
    if (b?.maxCost && o.price && costOf(usage, o.price) >= b.maxCost) return finish('budget-out', `$${costOf(usage, o.price).toFixed(2)} spent`);
    if (b?.maxMs && Date.now() - started >= b.maxMs) return finish('budget-out', 'time limit');

    for (const t of o.inbox?.() ?? []) messages.push({ role: 'user', text: t });
    let sent = messages;
    if (o.context) {
      const c = applyContext(messages, o.context, [...(o.notes ?? []), ...renderPlan(o.plan ?? [])], reported);
      const stage = c.stage;
      if (stage !== 0) {
        // commit the trim so the next turns extend the same (cache-friendly) prefix
        messages.splice(0, messages.length, ...c.messages);
        reported = undefined; // the old count no longer matches the trimmed history
        log({ kind: 'context', n, stage, messages: messages.length });
      }
      sent = messages;
    }
    const req = { system: o.system, messages: sent, tools: specs };
    log({ kind: 'request', n, hash: requestHash(req), messages: messages.length, est: estimateTokens(sent), chars: breakdown(req) });
    let res;
    try {
      res = await o.provider.complete(req, o.signal, o.onDelta);
    } catch (e) {
      if (o.signal?.aborted) return finish('aborted');
      return finish('error', e instanceof Error ? e.message : String(e));
    }
    calls++;
    reported = { tokens: res.usage.input + res.usage.cacheRead + res.usage.cacheWrite, at: sent.length };
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    usage.cacheRead += res.usage.cacheRead;
    usage.cacheWrite += res.usage.cacheWrite;
    log({ kind: 'response', n, response: res });
    messages.push({ role: 'assistant', text: res.text, calls: res.calls.length ? res.calls : undefined });

    if (res.calls.length === 0) {
      const extra = o.inbox?.() ?? [];
      if (extra.length) {
        for (const t of extra) messages.push({ role: 'user', text: t });
        continue;
      }
      if (o.verify && !verified) {
        verified = true;
        log({ kind: 'verify', n });
        messages.push({ role: 'user', text: VERIFY_PROMPT });
        continue;
      }
      // the model considers itself done: the contract decides
      if (!o.gate) return finish('done');
      const failure = await o.gate();
      log({ kind: 'gate', n, ok: failure === null, text: failure ?? undefined });
      if (failure === null) return finish('passed');
      if (++gateTries > (o.gateRetries ?? 2)) return finish('gated-out', failure.slice(0, 200));
      messages.push({ role: 'user', text: `The contract is not satisfied yet:\n${capOutput(failure, cap)}` });
      continue;
    }

    // stuck: the identical call again and again is not converging
    for (const c of res.calls) {
      repeats = sig(c) === lastSig ? repeats + 1 : 1;
      lastSig = sig(c);
    }
    if (repeats >= (o.stuckLimit ?? 4)) return finish('stuck', `${res.calls[res.calls.length - 1]?.name} repeated ${repeats} times`);

    // runs of read-only calls (read, grep, find) go at the same time; anything that changes state runs alone, in the order given
    const results = await runCalls(res.calls, byName, o, cap, started, n, log);
    let similarStuck = '';
    results.forEach((r, i) => {
      if (r.usage) {
        usage.input += r.usage.input;
        usage.output += r.usage.output;
        usage.cacheRead += r.usage.cacheRead;
        usage.cacheWrite += r.usage.cacheWrite;
      }
      calls += r.calls ?? 0;
      const c = res.calls[i]!;
      const w = watch?.observe(c, r.isError);
      if (w?.verdict === 'nudge') r.text += NUDGE(w.count);
      if (w?.verdict === 'stuck') similarStuck = `${c.name}: ${w.count} similar failed attempts with no change in between`;
      log({ kind: 'tool', n, call: c, text: r.text, isError: r.isError, ms: r.ms });
      messages.push({ role: 'tool', callId: c.id, name: c.name, text: r.text, isError: r.isError });
    });
    if (similarStuck) return finish('stuck', similarStuck);
  }
}

const MAX_PARALLEL = 4;
type Res = { text: string; isError?: boolean; ms: number; usage?: Usage; calls?: number };

/** The permission step: null = go ahead, otherwise the result to give the model instead of running the tool. */
async function permit(c: ToolCall, tool: Tool | undefined, o: RunOptions, n: number, log: (e: AgentEvent) => void): Promise<{ block?: Res; grant?: Grant }> {
  if (!o.hooks?.beforeTool) return {};
  const d = (await o.hooks.beforeTool(c, tool)) ?? { action: 'allow' as const };
  if (d.action === 'allow') return { grant: d.grant };
  if (d.action === 'deny') {
    log({ kind: 'permission', n, tool: c.name, summary: c.name, outcome: 'denied', reason: d.reason });
    return { block: { text: `refused: ${d.reason}.`, isError: true, ms: 0 } };
  }
  if (!o.ask) {
    log({ kind: 'permission', n, tool: c.name, summary: d.summary, outcome: 'ask-unavailable', reason: d.reason });
    return { block: { text: `needs the user's approval (${d.reason}), but nobody can be asked in this run: ${d.summary}. Do not retry it. Do the work another way, or say in your final answer that the user needs to run it (or re-run with --allow ${d.kind}).`, isError: true, ms: 0 } };
  }
  const yes = await o.ask({ kind: d.kind, reason: d.reason, summary: d.summary });
  log({ kind: 'permission', n, tool: c.name, summary: d.summary, outcome: yes ? 'asked-yes' : 'asked-no', reason: d.reason });
  return yes ? { grant: d.grant } : { block: { text: `the user declined: ${d.summary}. Do not try it again; work another way or explain what is needed.`, isError: true, ms: 0 } };
}

async function runCalls(calls: ToolCall[], byName: Map<string, Tool>, o: RunOptions, cap: number, started: number, n: number, log: (e: AgentEvent) => void): Promise<Res[]> {
  const out: Res[] = [];
  let i = 0;
  while (i < calls.length) {
    let j = i;
    while (j < calls.length && j - i < MAX_PARALLEL && (byName.get(calls[j]!.name)?.readOnly || byName.get(calls[j]!.name)?.parallel)) j++;
    if (j === i) j = i + 1; // not read-only (or unknown): alone
    const group = calls.slice(i, j);
    // questions to the user are asked one at a time, before anything in the group starts
    const gate: Array<{ block?: Res; grant?: Grant }> = [];
    for (const c of group) gate.push(await permit(c, byName.get(c.name), o, n, log));
    const res = await Promise.all(group.map((c, k) => gate[k]!.block ?? runTool(c, byName.get(c.name), o, cap, started, gate[k]!.grant)));
    for (const [k, c] of group.entries()) {
      if (gate[k]!.block) continue;
      const extra = await o.hooks?.afterTool?.(c, res[k]!);
      if (extra && extra.append) res[k]!.text += `\n${extra.append}`;
    }
    out.push(...res);
    i = j;
  }
  return out;
}

async function runTool(c: ToolCall, tool: Tool | undefined, o: RunOptions, cap: number, started: number, grant?: Grant): Promise<Res> {
  const t0 = Date.now();
  if (!tool) return { text: `unknown tool "${c.name}"`, isError: true, ms: 0 };
  const limit = o.toolTimeoutMs ?? 120_000;
  try {
    const ctx = { root: o.root, allowOutside: o.allowOutside, signal: o.signal, deadline: o.budget?.maxMs ? started + o.budget.maxMs : undefined, grant };
    const r = tool.selfTimed
      ? await tool.run(c.args, ctx)
      : await Promise.race([
          tool.run(c.args, ctx),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`tool timed out after ${limit} ms`)), limit).unref()),
        ]);
    return { text: capOutput(r.text, cap), isError: r.isError, ms: Date.now() - t0, usage: r.usage, calls: r.calls };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true, ms: Date.now() - t0 };
  }
}
