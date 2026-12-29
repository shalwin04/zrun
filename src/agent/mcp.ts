import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Tool } from './core/types.js';

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpToolInfo {
  server: string;
  name: string;
  description: string;
  schema: unknown;
}

/** `.zrun/mcp.json` and `.mcp.json` in the project, then `~/.zrun/mcp.json`: `{ "mcpServers": { "<name>": { "command", "args", "env" } } }`. Nearer files win by server name. */
export function loadMcpConfig(root: string, home = os.homedir()): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const f of [path.join(root, '.zrun', 'mcp.json'), path.join(root, '.mcp.json'), path.join(home, '.zrun', 'mcp.json')]) {
    let j: { mcpServers?: Record<string, McpServerConfig> };
    try {
      j = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      continue;
    }
    for (const [name, c] of Object.entries(j.mcpServers ?? {})) if (!out[name] && c && typeof c.command === 'string') out[name] = c;
  }
  return out;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** A stdio MCP client: newline-delimited JSON-RPC. Only what an agent needs: initialize, tools/list, tools/call. */
export class McpClient {
  private proc?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = '';
  stderr = '';
  tools: McpToolInfo[] = [];

  constructor(readonly name: string, private cfg: McpServerConfig, private root: string) {}

  async start(timeoutMs = 20_000): Promise<void> {
    this.proc = spawn(this.cfg.command, this.cfg.args ?? [], { cwd: this.cfg.cwd ?? this.root, env: { ...process.env, ...this.cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout!.on('data', (d) => this.onData(String(d)));
    this.proc.stderr!.on('data', (d) => (this.stderr = (this.stderr + String(d)).slice(-2000)));
    this.proc.on('exit', () => this.failAll(new Error(`MCP server "${this.name}" exited${this.stderr ? `: ${this.stderr.trim().split('\n').pop()}` : ''}`)));
    this.proc.on('error', (e) => this.failAll(e));
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'zrun', version: '0' } }, timeoutMs);
    this.notify('notifications/initialized', {});
    let cursor: string | undefined;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, timeoutMs);
      for (const t of r.tools ?? []) this.tools.push({ server: this.name, name: String(t.name), description: String(t.description ?? ''), schema: t.inputSchema ?? {} });
      cursor = r.nextCursor;
    } while (cursor);
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs = 120_000, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const r = await this.request('tools/call', { name: tool, arguments: args }, timeoutMs, signal);
    const parts = (r.content ?? []) as Array<{ type: string; text?: string }>;
    const text = parts.map((p) => (p.type === 'text' ? p.text ?? '' : `[${p.type} content not shown]`)).join('\n') || (r.structuredContent ? JSON.stringify(r.structuredContent) : '(no output)');
    return { text, isError: r.isError === true };
  }

  close(): void {
    this.failAll(new Error('closed'));
    try {
      this.proc?.kill('SIGTERM');
    } catch {
      // gone already
    }
  }

  private notify(method: string, params: unknown): void {
    this.proc?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.name}" ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener('abort', () => {
        const p = this.pending.get(id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(id);
          p.reject(new Error('aborted'));
        }
      }, { once: true });
      this.proc?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (e) => e && reject(e));
    });
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        m = JSON.parse(line);
      } catch {
        continue; // servers sometimes print logs on stdout; ignore what is not JSON
      }
      if (typeof m.id !== 'number') continue; // notifications and server requests are not needed here
      const p = this.pending.get(m.id);
      if (!p) continue;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`MCP "${this.name}": ${m.error.message ?? 'error'}`));
      else p.resolve(m.result);
    }
  }

  private failAll(e: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
      this.pending.delete(id);
    }
  }
}

export interface McpSet {
  clients: McpClient[];
  tools: McpToolInfo[];
  /** Servers that failed to start, with the reason. */
  failed: string[];
}

export async function startMcp(config: Record<string, McpServerConfig>, root: string): Promise<McpSet> {
  const clients: McpClient[] = [];
  const failed: string[] = [];
  await Promise.all(
    Object.entries(config).map(async ([name, cfg]) => {
      const c = new McpClient(name, cfg, root);
      try {
        await c.start();
        clients.push(c);
      } catch (e) {
        c.close();
        failed.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  return { clients, tools: clients.flatMap((c) => c.tools), failed };
}

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

/** Rank tools for a query: name hits count more than description hits. */
export function searchTools(tools: McpToolInfo[], query: string, limit = 6): McpToolInfo[] {
  const q = words(query);
  if (!q.length) return tools.slice(0, limit);
  const scored = tools.map((t) => {
    const n = words(`${t.server} ${t.name}`);
    const d = words(t.description);
    let score = 0;
    for (const w of q) {
      if (n.some((x) => x === w)) score += 4;
      else if (n.some((x) => x.includes(w))) score += 2;
      if (d.includes(w)) score += 1;
    }
    return { t, score };
  });
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.t);
}

/** Two tools stand in for any number of MCP tools, so their definitions never fill the prompt. */
export function mcpTools(set: McpSet): Tool[] {
  const byClient = new Map(set.clients.map((c) => [c.name, c]));
  const full = (t: McpToolInfo) => `${t.server}__${t.name}`;
  const byFull = new Map(set.tools.map((t) => [full(t), t]));
  return [
    {
      name: 'tool_search',
      readOnly: true,
      description: 'Find tools from connected MCP servers by what you want to do. Returns the best matches with their input schemas. Then run one with tool_call.',
      schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
      async run(a) {
        const hits = searchTools(set.tools, String(a.query ?? ''), Math.min(10, Math.max(1, Number(a.limit ?? 6))));
        if (!hits.length) return { text: `no tools match "${String(a.query)}". Servers: ${set.clients.map((c) => `${c.name} (${c.tools.length})`).join(', ')}` };
        return { text: hits.map((t) => `${full(t)}: ${t.description.replace(/\s+/g, ' ').slice(0, 300)}\n  input: ${JSON.stringify(t.schema)}`).join('\n') };
      },
    },
    {
      name: 'tool_call',
      selfTimed: true,
      description: 'Run an MCP tool found with tool_search. tool is the full name (server__tool); arguments follows that tool\'s input schema.',
      schema: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool'] },
      async run(a, ctx) {
        const t = byFull.get(String(a.tool ?? ''));
        if (!t) return { text: `no MCP tool "${String(a.tool)}". Use tool_search to find the name.`, isError: true };
        try {
          const r = await byClient.get(t.server)!.call(t.name, (a.arguments ?? {}) as Record<string, unknown>, 120_000, ctx.signal);
          return { text: r.text, isError: r.isError };
        } catch (e) {
          return { text: e instanceof Error ? e.message : String(e), isError: true };
        }
      },
      dispose() {
        for (const c of set.clients) c.close();
      },
    },
  ];
}

export function mcpPrompt(set: McpSet): string {
  if (!set.clients.length) return '';
  return `MCP servers are connected (${set.clients.map((c) => `${c.name}: ${c.tools.length} tools`).join(', ')}). Their tools are not listed here. To use one, find it with tool_search, then run it with tool_call.`;
}
