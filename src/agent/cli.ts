import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dataDir } from '../core/paths.js';
import { anthropicProvider } from './providers/anthropic.js';
import { openaiProvider } from './providers/openai.js';
import { jsonlSink, readEvents, type AgentEvent, type Breakdown } from './core/log.js';
import { runLoop, VERIFY_PROMPT, type RunResult } from './core/loop.js';
import { discoverSkills, skillRoots, skillsPrompt, skillTool } from './skills.js';
import { loadMcpConfig, mcpPrompt, mcpTools, startMcp } from './mcp.js';
import { delegateTool } from './tools/delegate.js';
import { workerTool } from './tools/worker.js';
import { hubAsker, lineHub, CHAT_HELP, steerLines, type LineHub } from './chat.js';
import { detectDiagnose, diagnoseHooks } from './diagnose.js';
import { chainHooks } from './core/permissions.js';
import { createJsonIo, PROTOCOL_VERSION, type JsonIo } from './jsonio.js';
import { createSandbox, type SandboxMode } from './sandbox/index.js';
import { defaultPolicy, parseAllow } from './core/permissions.js';
import readline from 'node:readline';
import { stateFromLog, type PlanItem, type ResumeState } from './core/resume.js';
import { defaultTools } from './tools/index.js';
import { envBlock, snapshotEnv } from './env.js';
import { costOf, parsePrice, totalTokens, type Delta, type Message, type Price, type Provider } from './core/types.js';
import { killAllChildren } from './tools/shell.js';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export const CODE_HELP = `zrun code: a coding agent loop (API key; no subscription login)

  zrun code "<task>" [options]
  zrun code inspect <log>       show what a run did, call by call (newest log: zrun code inspect last)

  --provider anthropic|openai|gemini|openrouter|ollama   default: anthropic if ANTHROPIC_API_KEY is set, else gemini if GEMINI_API_KEY is set, else openrouter if only OPENROUTER_API_KEY is set, else openai
  --model <name>                model id (required unless ZRUN_CODE_MODEL is set)
  --base-url <url>              OpenAI-compatible endpoint (OpenRouter, Ollama, vLLM, Gemini compat...)
  --check "<command>"           the contract: the run only counts as passed when this exits 0
  --chat                        keep going after the first answer: type the next message at the prompt, add messages while it works, answer permission questions inline (no task needed)
  --diagnose <cmd|auto|off>     after each file change run a fast check (type check or compile) and show new problems at once (default auto: tsc, cargo check or go build when present)
  --verify                      before finishing, make the model re-check the task from the outside (one extra round)
  --resume <log|last>           continue a run from its log (add words after it to give the model a new instruction)
  --allow <kinds>               approve kinds of action up front instead of being asked: install, sudo, net, publish, delete, secrets, outside, or all
  --sandbox <off|auto|strict>   confine commands: writes only in the project, credentials hidden, network only to registries and git hosts (default auto: use it where available)
  --allow-net <hosts>           hosts reachable without asking, besides package registries and git hosts (comma list, or all)
  --workers                     let the agent hand independent parts to workers: each edits in a git worktree of its own, inside a scope, and is merged back when the check passes (needs a git repository)
  --scope <paths>               reserve files or folders (comma separated) before starting; refuses if others hold or have changed them, and edits outside them are refused (implies --zrun)
  --force-scope                 start even if the scope overlaps other work
  --zrun                        join the zrun project session: file claims with other agents, their notes in tool results, run recorded on the board
  --json                        machine mode: events as JSON lines on stdout, answers and new instructions as JSON lines on stdin (see docs)
  --no-mcp                      do not start MCP servers from .zrun/mcp.json or .mcp.json
  --no-delegate                 do not offer the read-only helper (delegate tool)
  --no-skills                   do not offer skills from .zrun/skills, .claude/skills (project and home)
  --no-stream                   wait for whole replies instead of streaming them (no live output)
  --no-env                      do not send the environment snapshot (installed tools, project files) with the task
  --baseline                    if --check already fails before the run, it passes when it fails no worse (same failures, nothing new)
  --max-calls <n>               model call budget (default 60)
  --max-tokens <n>              total token budget (default 2000000)
  --max-minutes <n>             wall-clock budget (default 30)
  --price <in,out[,cacheRead[,cacheWrite]]>  dollars per million tokens; shows the cost and enables --max-cost
  --max-cost <dollars>          stop when the spend reaches this (needs --price)
  --context <tokens>            trim history above this estimate (default 60000, 0 = never)
  --allow-outside               file tools may touch any path (only inside a throwaway container, e.g. a benchmark)
  --cwd <dir>                   workspace (default: current directory)
  --log <file>                  event log (JSONL, replayable); default under zrun's data directory
  --system <text|@file>         extra instructions appended to the system prompt

Keys come from the environment: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY or GOOGLE_API_KEY (or ZRUN_API_KEY for any endpoint).
Exit code: 0 passed or done, 1 failed (budget, stuck, gate), 2 usage error.
`;

export const SYSTEM_PROMPT = `You are a coding agent working in a project directory. Make the requested change with the smallest correct edit.
Work like this: look before you edit (find, grep, read), change files with replace (exact old text to new text), or write for a new file, then run the project's tests or checks with bash. If a check fails, read the failure and fix the cause; do not weaken or delete tests to make them pass.
Do not create files with shell heredocs: use write. Prefer testing code that already exists; add new source code only if the task needs it, and do not edit package.json, lockfiles or config to make a check pass.
Keep tool output small: narrow greps, pipe long command output through head or tail. Read a whole file in one call when it is under about 300 lines instead of many small ranges. When you need several independent reads, greps or finds, issue them together in one response instead of one at a time. For a task with several steps keep a short plan with the todo tool and update it as you go. When you need to understand how something works across many files, use the delegate tool to have a read-only helper investigate and report, instead of reading everything yourself. Save decisions you will need later with the note tool.
Commands stop after two minutes by default. For installs, builds or long test runs pass timeout_seconds, or start them with background:true and check on them with the job tool; do not poll with sleep loops.
When the work is done, stop calling tools and say what you changed in one or two sentences.`;

export interface CodeArgs {
  task: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  check?: string;
  maxCalls: number;
  maxTokens: number;
  maxMinutes: number;
  context: number;
  price?: Price;
  maxCost: number;
  allowOutside: boolean;
  allow: string[];
  sandbox: SandboxMode;
  noSkills: boolean;
  noDelegate: boolean;
  workers: boolean;
  noMcp: boolean;
  json: boolean;
  zrun: boolean;
  scope: string[];
  forceScope: boolean;
  allowNet: string[];
  baseline: boolean;
  verify: boolean;
  diagnose?: string;
  chat: boolean;
  noEnv: boolean;
  noStream: boolean;
  resume?: string;
  cwd: string;
  log?: string;
  system?: string;
}

export function parseCodeArgs(argv: string[]): CodeArgs | string {
  const a: CodeArgs = { task: '', maxCalls: 60, maxTokens: 2_000_000, maxMinutes: 30, context: 60_000, maxCost: 0, allowOutside: false, allow: [], sandbox: 'auto', noSkills: false, noDelegate: false, workers: false, noMcp: false, json: false, zrun: false, scope: [], forceScope: false, allowNet: [], baseline: false, verify: false, chat: false, noEnv: false, noStream: false, cwd: process.cwd() };
  const num = (v: string | undefined, name: string): number | string => {
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) && n >= 0 ? n : `${name} needs a non-negative number`;
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (!k.startsWith('--')) {
      rest.push(k);
      continue;
    }
    if (k === '--allow-outside') {
      a.allowOutside = true;
      continue;
    }
    if (k === '--zrun') {
      a.zrun = true;
      continue;
    }
    if (k === '--workers') {
      a.workers = true;
      continue;
    }
    if (k === '--scope') {
      const v = argv[++i];
      if (!v) return '--scope needs a path or folder (comma separated for several)';
      a.scope.push(...v.split(',').map((x) => x.trim()).filter(Boolean));
      a.zrun = true; // a reservation lives in the daemon
      continue;
    }
    if (k === '--force-scope') {
      a.forceScope = true;
      continue;
    }
    if (k === '--json') {
      a.json = true;
      continue;
    }
    if (k === '--no-mcp') {
      a.noMcp = true;
      continue;
    }
    if (k === '--no-delegate') {
      a.noDelegate = true;
      continue;
    }
    if (k === '--no-skills') {
      a.noSkills = true;
      continue;
    }
    if (k === '--no-stream') {
      a.noStream = true;
      continue;
    }
    if (k === '--no-env') {
      a.noEnv = true;
      continue;
    }
    if (k === '--chat') {
      a.chat = true;
      continue;
    }
    if (k === '--verify') {
      a.verify = true;
      continue;
    }
    if (k === '--baseline') {
      a.baseline = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) return `${k} needs a value`;
    switch (k) {
      case '--provider': a.provider = v; break;
      case '--model': a.model = v; break;
      case '--base-url': a.baseUrl = v; break;
      case '--check': a.check = v; break;
      case '--diagnose': a.diagnose = v; break;
      case '--cwd': a.cwd = path.resolve(v); break;
      case '--log': a.log = path.resolve(v); break;
      case '--allow': {
        const p = parseAllow(v);
        if (typeof p === 'string') return p;
        a.allow.push(...p.kinds);
        break;
      }
      case '--sandbox': if (v !== 'off' && v !== 'auto' && v !== 'strict') return '--sandbox must be off, auto or strict'; a.sandbox = v; break;
      case '--allow-net': a.allowNet.push(...v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)); break;
      case '--resume': a.resume = v; break;
      case '--system': a.system = v.startsWith('@') ? fs.readFileSync(v.slice(1), 'utf8') : v; break;
      case '--price': { const p = parsePrice(v); if (typeof p === 'string') return p; a.price = p; break; }
      case '--max-cost': case '--max-calls': case '--max-tokens': case '--max-minutes': case '--context': {
        const n = num(v, k);
        if (typeof n === 'string') return n;
        if (k === '--max-calls') a.maxCalls = n;
        else if (k === '--max-tokens') a.maxTokens = n;
        else if (k === '--max-minutes') a.maxMinutes = n;
        else if (k === '--max-cost') a.maxCost = n;
        else a.context = n;
        break;
      }
      default: return `unknown option ${k}`;
    }
  }
  a.task = rest.join(' ').trim();
  if (!a.task && !a.resume && !a.chat) return 'a task is required (or --chat)';
  if (a.chat && a.json) return '--chat is for people; use --json to drive zrun code from a program';
  if (a.maxCost && !a.price) return '--max-cost needs --price';
  if (a.baseline && !a.check) return '--baseline needs --check';
  return a;
}

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1';

export function makeProvider(a: CodeArgs, env: NodeJS.ProcessEnv = process.env): Provider | string {
  const model = a.model ?? env.ZRUN_CODE_MODEL;
  if (!model) return 'a model is required (--model or ZRUN_CODE_MODEL)';
  const geminiKey = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;
  const which = a.provider ?? (env.ANTHROPIC_API_KEY ? 'anthropic' : geminiKey ? 'gemini' : env.OPENROUTER_API_KEY && !env.OPENAI_API_KEY && !env.ZRUN_API_KEY ? 'openrouter' : 'openai');
  if (which === 'anthropic') {
    const apiKey = env.ZRUN_API_KEY ?? env.ANTHROPIC_API_KEY;
    return apiKey ? anthropicProvider({ apiKey, model, baseUrl: a.baseUrl, stream: !a.noStream }) : 'set ANTHROPIC_API_KEY (or ZRUN_API_KEY)';
  }
  if (which === 'openai') {
    const apiKey = env.ZRUN_API_KEY ?? env.OPENAI_API_KEY;
    if (!apiKey && !a.baseUrl) return 'set OPENAI_API_KEY (or ZRUN_API_KEY), or pass --base-url for a local endpoint';
    return openaiProvider({ apiKey, model, baseUrl: a.baseUrl, stream: !a.noStream });
  }
  if (which === 'gemini') {
    // Google's OpenAI-compatible endpoint; the same adapter, a different base URL and key.
    const apiKey = env.ZRUN_API_KEY ?? geminiKey;
    return apiKey ? openaiProvider({ apiKey, model, baseUrl: a.baseUrl ?? GEMINI_BASE_URL, stream: !a.noStream }) : 'set GEMINI_API_KEY (or GOOGLE_API_KEY, or ZRUN_API_KEY)';
  }
  if (which === 'openrouter') {
    // one key, many models (model ids look like anthropic/claude-sonnet-4 or openai/gpt-4o); an OpenAI-compatible endpoint
    const apiKey = env.ZRUN_API_KEY ?? env.OPENROUTER_API_KEY;
    return apiKey ? { ...openaiProvider({ apiKey, model, baseUrl: a.baseUrl ?? OPENROUTER_BASE_URL, stream: !a.noStream }), name: `openrouter:${model}` } : 'set OPENROUTER_API_KEY (or ZRUN_API_KEY)';
  }
  if (which === 'ollama') {
    // a local model server: no key
    return { ...openaiProvider({ apiKey: env.ZRUN_API_KEY, model, baseUrl: a.baseUrl ?? OLLAMA_BASE_URL, stream: !a.noStream }), name: `ollama:${model}` };
  }
  return `unknown provider "${which}" (anthropic, openai, gemini, openrouter or ollama)`;
}

export interface ContractRun {
  code: number | null;
  out: string;
}

export function runContract(cmd: string, cwd: string): Promise<ContractRun> {
  return new Promise((resolve) => {
    const p = spawn('bash', ['-c', cmd], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ code: 1, out: String(e) }));
    p.on('close', (code) => resolve({ code, out }));
  });
}

/** Run the contract command; exit 0 = satisfied. Returns null on success, else the tail of the output. */
export function contractGate(cmd: string, cwd: string, baseline?: ContractRun): () => Promise<string | null> {
  return async () => {
    const r = await runContract(cmd, cwd);
    if (r.code === 0) return null;
    if (baseline && baseline.code !== 0 && noNewFailures(baseline.out, r.out)) return null;
    return `\`${cmd}\` exited ${r.code}\n${r.out.slice(-3000)}`;
  };
}

const ANSI = /\u001b\[[0-9;]*m/g;
const normalize = (out: string): Set<string> =>
  new Set(
    out
      .replace(ANSI, '')
      .split('\n')
      .map((l) => l.replace(/\d+(\.\d+)?(ms|s|m)?/g, '#').replace(/\s+/g, ' ').trim())
      .filter(Boolean),
  );

/** Lines that look like a failure report (a passing test line is not one, so adding a passing test never counts as a regression). */
const FAILURE_LINE = /fail|error|✗|×|✕|❯|assert|expected|exception|panic|traceback|not ok/i;

/**
 * True when every failure-looking line of the current output also appeared in the baseline's (numbers and timings ignored):
 * the failures are the ones that were already there, nothing new. A heuristic, which is why --baseline is opt-in.
 */
export function noNewFailures(baseline: string, current: string): boolean {
  const b = normalize(baseline);
  for (const l of normalize(current)) if (FAILURE_LINE.test(l) && !b.has(l)) return false;
  return true;
}

/** One line per model call and tool call, so a run that went wrong can be read at a glance. */
/** Per request: the characters in each part of the prompt, our estimate, and what the provider billed. Shows where tokens go. */
export function inspectTokens(events: AgentEvent[]): string {
  const rows: string[] = ['req  msgs   est  billed  | system tools  task  asst  args  sigs  results follow  (thousands of chars)'];
  const k = (n: number) => (n / 1000).toFixed(1).padStart(5);
  let pending: { n: number; messages: number; est?: number; chars?: Breakdown } | undefined;
  const tot = { billed: 0, sigs: 0, args: 0, results: 0, chars: 0 };
  for (const e of events) {
    if (e.kind === 'request') pending = e;
    else if (e.kind === 'response' && pending) {
      const u = e.response.usage;
      const billed = u.input + u.cacheRead + u.cacheWrite;
      const c = pending.chars;
      if (c) {
        rows.push(`${String(pending.n).padStart(3)} ${String(pending.messages).padStart(5)} ${String(pending.est ?? 0).padStart(6)} ${String(billed).padStart(7)}  | ${k(c.system)} ${k(c.tools)} ${k(c.task)} ${k(c.assistant)} ${k(c.callArgs)} ${k(c.signatures)} ${k(c.results)} ${k(c.followUps)}`);
        tot.sigs += c.signatures;
        tot.args += c.callArgs;
        tot.results += c.results;
        tot.chars += c.system + c.tools + c.task + c.assistant + c.callArgs + c.signatures + c.results + c.followUps;
      }
      tot.billed += billed;
      pending = undefined;
    }
  }
  if (tot.chars) rows.push('', `billed prompt tokens over the run: ${tot.billed}`, `share of prompt characters (summed over requests): signatures ${Math.round((tot.sigs / tot.chars) * 100)}%, call arguments ${Math.round((tot.args / tot.chars) * 100)}%, tool results ${Math.round((tot.results / tot.chars) * 100)}%`);
  else rows.push('(this log has no per-request breakdown: it was recorded by an older version)');
  return rows.join('\n') + '\n';
}

export function inspectLog(events: AgentEvent[]): string {
  const out: string[] = [];
  const short = (x: string, n: number) => x.replace(/\s+/g, ' ').slice(0, n);
  for (const e of events) {
    if (e.kind === 'response') {
      const u = e.response.usage;
      out.push(`#${e.n} model: ${e.response.calls.length ? e.response.calls.map((c) => `${c.name}(${short(JSON.stringify(c.args), 70)})`).join(', ') : `text: ${short(e.response.text ?? '', 100)}`}  [in ${u.input} out ${u.output} cached ${u.cacheRead}]`);
    } else if (e.kind === 'tool') out.push(`   -> ${e.isError ? 'ERROR ' : ''}${short(e.text, 110)} (${e.ms}ms)`);
    else if (e.kind === 'sub') {
      if (e.event.kind === 'end') out.push(`   [helper ${e.agent}: ${e.event.ending}, ${e.event.calls} calls]`);
    } else if (e.kind === 'context') out.push(`   context trimmed (stage ${e.stage})`);
    else if (e.kind === 'gate') out.push(`   contract ${e.ok ? 'passed' : 'FAILED: ' + short(e.text ?? '', 140)}`);
    else if (e.kind === 'end') out.push(`END ${e.ending}${e.reason ? ` (${e.reason})` : ''}`);
  }
  return out.join('\n') + '\n';
}

type Asker = (q: { kind: string; reason: string; summary: string }) => Promise<boolean>;

/** Ask on the terminal. "a" approves that kind of action for the rest of the run. */
export function ttyAsker(err: (s: string) => void): Asker {
  const always = new Set<string>();
  return (q) =>
    new Promise((resolve) => {
      if (always.has(q.kind)) return resolve(true);
      err(`\n? ${q.summary}\n  ${q.reason}\n  [y]es / [a]lways ${q.kind} this run / [n]o: `);
      const rl = readline.createInterface({ input: process.stdin, terminal: false });
      let done = false;
      const end = (ans: boolean) => {
        if (done) return;
        done = true;
        rl.close();
        resolve(ans);
      };
      rl.once('line', (l) => {
        const t = l.trim().toLowerCase();
        if (t === 'a' || t === 'always') always.add(q.kind);
        end(t === 'y' || t === 'yes' || t === 'a' || t === 'always');
      });
      rl.once('close', () => end(false));
    });
}

export async function runCode(argv: string[], io0: { out: (s: string) => void; err: (s: string) => void; ask?: Asker; input?: import('node:stream').Readable } = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let io = io0;
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    io.out(CODE_HELP);
    return argv.length === 0 ? 2 : 0;
  }
  if (argv[0] === 'inspect') {
    let f = argv[1] === '--tokens' ? argv[2] : argv[1];
    const dir = path.join(dataDir(), 'code-runs');
    if (f === 'last' || !f) f = fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort().map((x) => path.join(dir, x)).pop() : undefined;
    if (!f || !fs.existsSync(f)) {
      io.err('zrun code inspect: no log found\n');
      return 2;
    }
    io.out(argv.includes('--tokens') ? inspectTokens(readEvents(f)) : inspectLog(readEvents(f)));
    return 0;
  }
  const a = parseCodeArgs(argv);
  if (typeof a === 'string') {
    io.err(`zrun code: ${a}\n`);
    return 2;
  }
  const first = makeProvider(a, env);
  if (typeof first === 'string') {
    io.err(`zrun code: ${first}\n`);
    return 2;
  }
  let provider: Provider = first;
  if (!fs.existsSync(a.cwd)) {
    io.err(`zrun code: ${a.cwd} does not exist\n`);
    return 2;
  }
  let ctl = new AbortController();
  let jio: JsonIo | undefined;
  if (a.json) {
    // machine mode: nothing for people on stdout/stderr; every note becomes an event
    jio = createJsonIo(io0.out, io0.input ?? process.stdin, () => ctl.abort());
    const j = jio;
    io = { out: () => {}, err: (s) => s.trim() && j.emit({ type: 'note', text: s.trim() }), ask: j.ask };
    j.emit({ type: 'hello', protocol: 'zrun-code', v: PROTOCOL_VERSION, provider: provider.name, cwd: a.cwd });
  }
  const logFile = a.log ?? path.join(dataDir(), 'code-runs', `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  let resumed: ResumeState | undefined;
  if (a.resume) {
    const dir = path.join(dataDir(), 'code-runs');
    const f = a.resume === 'last' ? (fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort().map((x) => path.join(dir, x)).pop() : undefined) : path.resolve(a.resume);
    if (!f || !fs.existsSync(f)) {
      io.err(`zrun code: no log to resume (${a.resume})\n`);
      return 2;
    }
    const st = stateFromLog(readEvents(f), VERIFY_PROMPT);
    if (typeof st === 'string') {
      io.err(`zrun code: ${st}\n`);
      return 2;
    }
    const lastMsg = st.messages[st.messages.length - 1]!;
    if (a.task) st.messages.push({ role: 'user', text: a.task });
    else if (lastMsg.role === 'assistant') st.messages.push({ role: 'user', text: 'Continue with the task from where you stopped. If it is already complete, say so.' });
    resumed = st;
    io.err(`resuming ${path.basename(f)}: ${st.messages.length} messages, ${st.notes.length} notes, ${st.plan.length} plan items\n`);
  }
  let task = a.task;
  let baselineRun: ContractRun | undefined;
  if (a.check && !resumed && !a.chat) {
    // run the contract once before any work: a contract that cannot pass is worth knowing about before 20 model calls are spent
    baselineRun = await runContract(a.check, a.cwd);
    if (baselineRun.code === 0) io.err(`note: \`${a.check}\` already passes before any change; the task may need a failing check first\n`);
    else {
      const tail = `exited ${baselineRun.code}\n${baselineRun.out.slice(-1500)}`;
      io.err(`contract fails before any change:\n${tail.split('\n').slice(0, 7).join('\n')}\n${a.baseline ? '(--baseline: it will pass if it fails no worse than this)\n' : ''}`);
      task = `${a.task}\n\nThe contract command is \`${a.check}\`. Before you started it failed with:\n${tail}\nIf that failure is about the command itself (for example a missing script), say so and propose the right command. If it is a failure unrelated to your task, do not try to fix it: make your change, check it with a narrower command, and finish.${a.baseline ? ' The run counts as passed if the contract fails no worse than it did before.' : ''}`;
    }
  }
  if (resumed) task = resumed.task;
  let chatEnv = '';
  if (!resumed && !a.noEnv) {
    const eb = envBlock(await snapshotEnv(a.cwd));
    if (a.chat && !a.task) chatEnv = eb;
    else task = `${task}\n\n${eb}`;
  }
  // inside a throwaway container (--allow-outside) the container is the sandbox
  const sb = await createSandbox({ mode: a.allowOutside ? 'off' : a.sandbox, hosts: a.allowNet });
  if (sb.error) {
    io.err(`zrun code: ${sb.error}\n`);
    return 2;
  }
  if (!a.allowOutside) io.err(`${sb.note}\n`);
  const skills = a.noSkills ? [] : discoverSkills(skillRoots(a.cwd));
  const notes: string[] = resumed ? [...resumed.notes] : [];
  const plan: PlanItem[] = resumed ? [...resumed.plan] : [];
  const t0 = Date.now();
  // first Ctrl-C stops cleanly (running commands are killed, the receipt prints); a second one quits at once
  let presses = 0;
  let running = false;
  let hub: LineHub | undefined;
  const onSigint = () => {
    if (hub && !running) {
      hub.close(); // at the chat prompt: leave
      return;
    }
    if (++presses === 1) {
      io.err('\nstopping... (press Ctrl-C again to quit immediately)\n');
      ctl.abort();
    } else {
      killAllChildren();
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);
  let midLine = false;
  const onDelta = jio
    ? (d: Delta) => (d.kind === 'text' ? jio!.emit({ type: 'text', text: d.text }) : d.kind === 'call' ? jio!.emit({ type: 'tool_start', name: d.name }) : jio!.emit({ type: 'note', text: `connection dropped: ${d.reason}; trying again` }))
    : a.noStream
    ? undefined
    : (d: Delta) => {
        if (d.kind === 'text') {
          io.err(d.text);
          midLine = !d.text.endsWith('\n');
        } else if (d.kind === 'call') {
          io.err(`${midLine ? '\n' : ''}  > ${d.name}\n`);
          midLine = false;
        } else io.err(`\n[connection dropped: ${d.reason}; trying again]\n`);
      };
  const mcp = a.noMcp ? { clients: [], tools: [], failed: [] } : await startMcp(loadMcpConfig(a.cwd), a.cwd);
  for (const f of mcp.failed) io.err(`MCP server failed to start: ${f}\n`);
  if (mcp.clients.length) io.err(`MCP: ${mcp.clients.map((c) => `${c.name} (${c.tools.length} tools)`).join(', ')}\n`);
  let zs: Awaited<ReturnType<typeof import('./zrun.js').joinZrun>> | undefined;
  if (a.zrun) {
    zs = await (await import('./zrun.js')).joinZrun(a.cwd);
    if ('error' in zs) {
      io.err(`zrun code: ${zs.error}\n`);
      return 2;
    }
    io.err(`joined zrun as ${zs.label}\n`);
    if (a.scope.length) {
      const r = await zs.reserve(a.scope, a.forceScope);
      if (!r.ok) {
        io.err(`zrun code: not starting; the scope overlaps with other work:\n${r.text.split('\n').map((l) => `  ${l}`).join('\n')}\nPick other paths, wait for them to land, or run again with --force-scope.\n`);
        await zs.end();
        return 3;
      }
      io.err(`scope: ${a.scope.join(', ')}${r.conflicts.length ? ' (overlaps ignored: --force-scope)' : ''}\n`);
    }
  }
  const diagCmd = a.diagnose === 'off' ? undefined : a.diagnose && a.diagnose !== 'auto' ? a.diagnose : detectDiagnose(a.cwd);
  const diag = diagCmd ? diagnoseHooks({ cmd: diagCmd, cwd: a.cwd, note: (m) => io.err(m) }) : undefined;
  if (diag) await diag.prime();
  const hooks = chainHooks(zs && !('error' in zs) ? zs.hooks : undefined, diag, defaultPolicy({ root: a.cwd, allow: a.allow, hosts: a.allowNet, allowOutside: a.allowOutside }));
  if (a.chat) hub = lineHub(io0.input ?? process.stdin);
  const baseAsk = io.ask ?? (hub ? hubAsker(hub, io.err) : process.stdin.isTTY ? ttyAsker(io.err) : undefined);
  // under zrun the board shows the question while it waits
  const ask: typeof baseAsk = baseAsk && zs && !('error' in zs)
    ? async (q) => {
        await zs.asking(`${q.kind}: ${q.summary}`.slice(0, 200));
        try {
          return await baseAsk(q);
        } finally {
          await zs.answered();
        }
      }
    : baseAsk;
  // the daemon records the task as this turn's prompt (checkpoint, board row, others are told) and says what the other agents are doing
  const teamContext = zs && !('error' in zs) && !a.chat ? await zs.start(a.task) : '';
  if (teamContext) task = `${task}\n\n${teamContext}`;
  const fileSink = jsonlSink(logFile);
  const sink = jio ? (e: AgentEvent) => { fileSink(e); jio!.fromLog(e); } : fileSink;
  // chat: one runLoop per message, the conversation carried from turn to turn; lines typed while it works are read by the loop at its next step
  const chatLoop = async (h: LineHub): Promise<number> => {
    let history: Message[] | undefined = resumed?.messages;
    const lastMsg = history?.[history.length - 1];
    if (history && !a.task && lastMsg?.role === 'user' && /^Continue with the task from where you stopped/.test(lastMsg.text)) history = history.slice(0, -1);
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let calls = 0;
    let envPending = chatEnv;
    const turn = async (text: string, resumedHistory?: Message[], label = text) => {
      let t = text;
      if (envPending) {
        t = `${t}\n\n${envPending}`;
        envPending = '';
      }
      if (zs && !('error' in zs)) {
        const tc = await zs.start(label);
        if (tc) t = `${t}\n\n${tc}`;
      }
      const initial = resumedHistory ?? (history ? [...history, { role: 'user' as const, text: t }] : undefined);
      ctl = new AbortController();
      presses = 0;
      running = true;
      midLine = false;
      const t1 = Date.now();
      let res: RunResult;
      try {
        res = await runTurn(t, initial);
      } finally {
        running = false;
      }
      if (midLine) io.err('\n');
      history = res.messages;
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) total[k] += res.usage[k];
      calls += res.calls;
      if (zs && !('error' in zs)) await zs.end();
      if (a.noStream) {
        const last = [...res.messages].reverse().find((m) => m.role === 'assistant' && m.text);
        if (last && last.role === 'assistant' && last.text) io.out(`${last.text}\n`);
      }
      const u = res.usage;
      io.err(`\n${res.ending}${res.reason ? ` (${res.reason})` : ''} · ${res.calls} calls · ${Math.round((Date.now() - t1) / 1000)}s · tokens in ${u.input} out ${u.output}${a.price ? ` · $${costOf(u, a.price).toFixed(4)}` : ''}\n`);
    };
    io.err('chat: type a message; /help lists the commands\n');
    if (a.task && !history) await turn(task, undefined, a.task);
    else if (a.task && history) await turn(a.task, history);
    for (;;) {
      io.err('\n> ');
      const l = await h.next();
      if (l === null) break;
      const t = l.trim();
      if (!t) continue;
      if (t === '/exit' || t === '/quit') break;
      if (t === '/help') io.err(CHAT_HELP);
      else if (t === '/new') {
        history = undefined;
        notes.length = 0;
        plan.length = 0;
        envPending = chatEnv;
        io.err('conversation cleared\n');
      } else if (t === '/cost') io.err(`tokens in ${total.input} out ${total.output} cache-read ${total.cacheRead} · ${calls} calls${a.price ? ` · $${costOf(total, a.price).toFixed(4)}` : ''}\n`);
      else if (t === '/log') io.err(`${logFile}\n`);
      else if (t === '/model' || t.startsWith('/model ') || t === '/provider' || t.startsWith('/provider ') || t.startsWith('/price ')) {
        const [cmd, ...words] = t.split(/\s+/);
        if (cmd === '/price') {
          const p = parsePrice(words[0] ?? '');
          if (typeof p === 'string') io.err(`${p}\n`);
          else {
            a.price = p;
            io.err(`price set: ${words[0]} (per million tokens: input,output)\n`);
          }
        } else if (!words.length) io.err(`${provider.name}\n`);
        else {
          const next: CodeArgs = cmd === '/provider' ? { ...a, provider: words[0], model: words[1] ?? a.model, baseUrl: undefined } : { ...a, model: words.join(' ') };
          const np = makeProvider(next, env);
          if (typeof np === 'string') io.err(`not switched: ${np}\n`);
          else {
            const changed = np.name !== provider.name;
            Object.assign(a, { provider: next.provider, model: next.model, baseUrl: next.baseUrl });
            provider = np;
            if (history && changed) history = history.map((m) => (m.role === 'assistant' && m.calls ? { ...m, calls: m.calls.map(({ meta: _meta, ...c }) => c) } : m));
            io.err(`now using ${provider.name}${changed && history?.length ? ' (the conversation carries over; provider-specific data was dropped from it)' : ''}${a.price ? '; the price is still the one set before, change it with /price in,out' : ''}\n`);
          }
        }
      }
      else await turn(t);
    }
    return 0;
  };
  const runTurn = (task: string, initial: Message[] | undefined, from?: string): Promise<RunResult> => runLoop({
    provider,
    tools: [
      ...defaultTools(notes, { plan, sandbox: sb.sandbox }),
      ...(skills.length ? [skillTool(skills)] : []),
      ...(mcp.clients.length ? mcpTools(mcp) : []),
      ...(a.workers ? [workerTool({ provider, root: a.cwd, sandbox: sb.sandbox, hooks, ask, signal: ctl.signal, log: sink, allowOutside: a.allowOutside, gate: a.check ? (dir) => contractGate(a.check!, dir) : undefined, extraTools: skills.length ? [skillTool(skills)] : [] })] : []),
      ...(a.noDelegate ? [] : [delegateTool({ provider, root: a.cwd, hooks, ask, signal: ctl.signal, log: sink, allowOutside: a.allowOutside, extraTools: skills.length ? [skillTool(skills)] : [] })]),
    ],
    hooks,
    ask,
    notes,
    plan,
    initial,
    resumedFrom: from,
    system: [SYSTEM_PROMPT, skillsPrompt(skills), mcpPrompt(mcp), a.system].filter(Boolean).join('\n\n'),
    task,
    root: a.cwd,
    allowOutside: a.allowOutside,
    verify: a.verify,
    budget: { maxCalls: a.maxCalls || undefined, maxTokens: a.maxTokens || undefined, maxMs: a.maxMinutes ? a.maxMinutes * 60_000 : undefined, maxCost: a.maxCost || undefined },
    price: a.price,
    context: a.context ? { softTokens: a.context, keepRecent: 12 } : undefined,
    gate: a.check ? contractGate(a.check, a.cwd, a.baseline ? baselineRun : undefined) : undefined,
    log: sink,
    inbox: jio?.inbox ?? (hub ? () => steerLines(hub!.drain(), () => ctl.abort()) : undefined),
    signal: ctl.signal,
    onDelta,
  });
  if (hub) {
    const h = hub;
    const code = await chatLoop(h);
    h.close();
    process.off('SIGINT', onSigint);
    sb.sandbox?.close();
    io.err(`\nbye · log: ${logFile}\n`);
    return code;
  }
  const r = await runTurn(task, resumed?.messages, a.resume);
  process.off('SIGINT', onSigint);
  sb.sandbox?.close();
  if (zs && !('error' in zs)) await zs.end();
  if (jio) {
    jio.emit({ type: 'end', ending: r.ending, reason: r.reason, calls: r.calls, usage: r.usage, seconds: Math.round((Date.now() - t0) / 1000), ...(a.price ? { cost: costOf(r.usage, a.price) } : {}), log: logFile });
    jio.close();
    return r.ending === 'passed' || r.ending === 'done' ? 0 : r.ending === 'aborted' ? 130 : 1;
  }
  if (midLine) io.err('\n');
  const last = [...r.messages].reverse().find((m) => m.role === 'assistant' && m.text);
  if (last && last.role === 'assistant' && last.text) io.out(`${last.text}\n`);
  const u = r.usage;
  io.err(
    `\n${r.ending}${r.reason ? ` (${r.reason})` : ''} · ${r.calls} calls · ${Math.round((Date.now() - t0) / 1000)}s · tokens in ${u.input} out ${u.output} cache-read ${u.cacheRead} cache-write ${u.cacheWrite} (total ${totalTokens(u)})${a.price ? ` · $${costOf(u, a.price).toFixed(4)}` : ''}\nlog: ${logFile}\n`,
  );
  return r.ending === 'passed' || r.ending === 'done' ? 0 : r.ending === 'aborted' ? 130 : 1;
}
