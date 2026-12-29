import path from 'node:path';
import os from 'node:os';
import type { Tool, ToolCall } from './types.js';
import type { Grant } from '../sandbox/spec.js';

/** What to do with a tool call before it runs. */
export type Decision = { action: 'allow'; grant?: Grant } | { action: 'ask'; kind: string; reason: string; summary: string; grant?: Grant } | { action: 'deny'; reason: string };

export interface Hooks {
  /** Called before every tool call. Returning nothing means allow. */
  beforeTool?(call: ToolCall, tool: Tool | undefined): Decision | void | Promise<Decision | void>;
  /** Called after a tool call has run. */
  /** Called after a tool call has run. May return text to append to the result (for example updates from other agents). */
  afterTool?(call: ToolCall, result: { text: string; isError?: boolean }): void | { append?: string } | Promise<void | { append?: string }>;
}

/** The kinds of action that ask the user. `--allow <kind>` approves a kind for the whole run. */
export const KINDS = ['install', 'sudo', 'net', 'publish', 'delete', 'secrets', 'outside', 'mcp'] as const;
export type Kind = (typeof KINDS)[number];

/** Package registries and git hosts: reachable without asking. */
export const DEFAULT_HOSTS = [
  'registry.npmjs.org', 'npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'index.crates.io', 'rubygems.org',
  'github.com', 'gitlab.com', 'bitbucket.org', 'raw.githubusercontent.com', 'codeload.github.com', 'objects.githubusercontent.com',
];

export interface PolicyOptions {
  root: string;
  /** Kinds approved up front (from --allow). 'all' approves every kind except hard denials. */
  allow?: Iterable<string>;
  /** Extra hosts that do not need asking (from --allow-net). */
  hosts?: string[];
  /** Files may be changed outside the project root (throwaway containers). */
  allowOutside?: boolean;
}

const INSTALL = /(^|[;&|\s])(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|upgrade|link)\b|\b(pip3?|pipx|uv\s+pip)\s+install\b|\bgem\s+install\b|\bbrew\s+(install|uninstall|upgrade)\b|\b(apt|apt-get|dnf|yum|apk)\s+(install|remove|upgrade)\b|\bcargo\s+install\b|\bgo\s+install\b/;
const SUDO = /(^|[;&|\s])sudo\b|\bsu\s+-?\w*\s*(-c|$)/;
const PUBLISH = /\bgit\s+push\b|\bnpm\s+publish\b|\bpnpm\s+publish\b|\byarn\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bdocker\s+push\b|\bgh\s+(pr|release|issue|repo)\s+(create|delete|merge|close)\b|\bgit\s+tag\s+-[a-z]*\s|\bgh\s+release\b/;
const DELETE = /\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b|\bfind\b.*\s-delete\b|\bgit\s+clean\s+-[a-z]*f|\bgit\s+reset\s+--hard\b|\bgit\s+checkout\s+--\s+\./;
const SECRETS = /(^|[\s/"'=])(\.env(\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json)(\s|$|[/"':])|\bprintenv\b|(^|[;&|\s])env(\s*$|\s*[|;&>])/;
const DENY = [
  [/\brm\s+(-[a-zA-Z]*\s+)*(\/|~|\$HOME|\/\*|~\/\*)(\s|$)/, 'deletes the root or home folder'],
  [/\bmkfs(\.\w+)?\b|\bdd\b[^|;]*\bof=\/dev\//, 'writes to a disk device'],
  [/:\(\)\s*\{.*\};\s*:/, 'a fork bomb'],
  [/\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'pipes a download into a shell'],
  [/>\s*\/dev\/(sd|nvme|disk)/, 'writes to a disk device'],
] as Array<[RegExp, string]>;

const URL_HOST = /\b(?:https?|ftp|ssh|git):\/\/(?:[^@/\s]+@)?([a-z0-9.-]+)|\bgit@([a-z0-9.-]+):|\b(?:curl|wget|ssh|scp|rsync|nc|ncat|telnet)\b[^|;&]*?\s(?:[\w.-]+@)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/gi;

/** Hosts a command talks to (best effort: URLs, git@host:, and the argument of curl/ssh/scp). */
export function hostsIn(command: string): string[] {
  const out = new Set<string>();
  for (const m of command.matchAll(URL_HOST)) {
    const h = (m[1] ?? m[2] ?? m[3] ?? '').toLowerCase();
    if (h && !/^\d+(\.\d+){3}$/.test(h) && h !== 'localhost') out.add(h);
  }
  return [...out];
}

const hostOk = (h: string, hosts: string[]) => hosts.some((a) => h === a || h.endsWith(`.${a}`));
const short = (s: string, n = 100) => s.replace(/\s+/g, ' ').slice(0, n);

/** The default permission policy for `zrun code`: deny the catastrophic, ask for what leaves the project or changes the machine, allow the rest. */
export function defaultPolicy(o: PolicyOptions): Hooks {
  const allowed = new Set([...(o.allow ?? [])].map(String));
  const all = allowed.has('all');
  const hosts = [...DEFAULT_HOSTS, ...(o.hosts ?? [])];
  const netAll = allowed.has('net') || o.hosts?.includes('all');
  const need = (kind: Kind, reason: string, summary: string, grant?: Grant): Decision => (all || allowed.has(kind) ? { action: 'allow', grant } : { action: 'ask', kind, reason, summary, grant });
  const home = os.homedir();

  return {
    beforeTool(call) {
      const a = call.args;
      if (call.name === 'tool_call') return need('mcp', 'runs a tool on an MCP server, which can do anything that server allows', `MCP: ${String(a.tool ?? '?')} ${short(JSON.stringify(a.arguments ?? {}), 80)}`);
      if (call.name === 'bash') {
        const cmd = typeof a.command === 'string' ? a.command : '';
        for (const [re, why] of DENY) if (re.test(cmd)) return { action: 'deny', reason: `"${short(cmd, 60)}" ${why}; this is never allowed` };
        // inside a throwaway container (--allow-outside) installs and the network are the point; the hard denials above still apply
        if (o.allowOutside) return { action: 'allow' };
        const sum = `bash: ${short(cmd)}`;
        if (SUDO.test(cmd)) return need('sudo', 'runs with elevated rights', sum, { open: true });
        if (INSTALL.test(cmd)) return need('install', 'changes installed packages (project or machine)', sum, { open: true });
        if (PUBLISH.test(cmd)) return need('publish', 'publishes or pushes to a remote', sum, { open: true });
        const bad = hostsIn(cmd).filter((h) => !hostOk(h, hosts));
        if (bad.length && !netAll) return need('net', `contacts ${bad.join(', ')}, which is not a package registry or git host`, sum, { hosts: bad });
        if (SECRETS.test(cmd)) return need('secrets', 'touches credentials or environment secrets', sum);
        if (DELETE.test(cmd) && !/\brm\s+-[a-zA-Z]*\s+(\.\/)?(node_modules|dist|build|out|coverage|\.next|__pycache__|\.cache|tmp|\/tmp\/[\w./-]+)\/?(\s|$)/.test(cmd)) return need('delete', 'deletes many files or discards work', sum);
        return { action: 'allow' };
      }
      const p = typeof a.path === 'string' ? a.path : '';
      if (p && ['read', 'write', 'replace', 'edit', 'grep', 'find'].includes(call.name)) {
        const abs = path.resolve(o.root, p);
        const outside = abs !== o.root && !abs.startsWith(o.root + path.sep);
        if (outside && !o.allowOutside) return need('outside', 'is outside the project', `${call.name}: ${p}`);
        if (/(^|\/)(\.env(\.[\w.-]+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json)$/.test(abs) || abs.startsWith(path.join(home, '.ssh')) || abs.startsWith(path.join(home, '.aws')))
          return need('secrets', 'is a credentials file', `${call.name}: ${p}`);
      }
      return { action: 'allow' };
    },
  };
}

/** Rules a user can pre-approve with --allow, validated. */
export function parseAllow(v: string): { kinds: string[]; hosts: string[] } | string {
  const kinds: string[] = [];
  for (const k of v.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (k !== 'all' && !(KINDS as readonly string[]).includes(k)) return `--allow: unknown kind "${k}" (${[...KINDS, 'all'].join(', ')})`;
    kinds.push(k);
  }
  return { kinds, hosts: [] };
}

/** Run several hook sets in order: the first one that does not allow decides; grants from allowing sets are merged; afterTool texts are joined. */
export function chainHooks(...sets: Array<Hooks | undefined>): Hooks {
  const list = sets.filter((x): x is Hooks => !!x);
  return {
    async beforeTool(call, tool) {
      let grant: Grant | undefined;
      for (const h of list) {
        const d = (await h.beforeTool?.(call, tool)) ?? { action: 'allow' as const };
        if (d.action !== 'allow') return d;
        if (d.grant) grant = { open: grant?.open || d.grant.open, hosts: [...(grant?.hosts ?? []), ...(d.grant.hosts ?? [])] };
      }
      return { action: 'allow', grant };
    },
    async afterTool(call, result) {
      const parts: string[] = [];
      for (const h of list) {
        const r = await h.afterTool?.(call, result);
        if (r && r.append) parts.push(r.append);
      }
      return parts.length ? { append: parts.join('\n') } : undefined;
    },
  };
}
