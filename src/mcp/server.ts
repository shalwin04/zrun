import readline from 'node:readline';
import { call } from '../daemon/client.js';

const STEP = {
  type: 'object',
  properties: { step: { type: 'string' }, state: { type: 'string', enum: ['done', 'doing', 'todo'] } },
  required: ['step', 'state'],
};

/** Each role sees only the tools it can use: every tool description is paid for on every turn. */
const ROLE_TOOLS: Record<string, string[]> = {
  reviewer: ['get_context', 'post_note', 'read_notes', 'submit_review'],
  tester: ['get_context', 'post_note', 'read_notes', 'submit_tests'],
};
const toolsFor = (role: string | undefined) => {
  const only = role ? ROLE_TOOLS[role] : undefined;
  return only ? TOOLS.filter((t) => only.includes(t.name)) : TOOLS.filter((t) => t.name !== 'submit_review' && t.name !== 'submit_tests');
};

const TOOLS = [
  {
    name: 'get_context',
    description:
      'Get the shared project context: the working state left by earlier agents (goal, plan, decisions, failed attempts, next action), recent notes, who else is working, and active file claims. Call this at the start of a task.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_state',
    description:
      'Save the working state so any other agent (or you, later) can continue without re-explaining. Call it after meaningful progress, when blocked, and before finishing. Replaces the previous state.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'One sentence: what we are trying to achieve now' },
        status: { type: 'string', enum: ['in_progress', 'blocked', 'done'] },
        plan: { type: 'array', items: STEP },
        decisions: {
          type: 'array',
          items: { type: 'object', properties: { what: { type: 'string' }, why: { type: 'string' } }, required: ['what', 'why'] },
        },
        failed_attempts: {
          type: 'array',
          items: { type: 'object', properties: { tried: { type: 'string' }, result: { type: 'string' } }, required: ['tried', 'result'] },
        },
        open_questions: { type: 'array', items: { type: 'string' } },
        files_of_interest: { type: 'object', additionalProperties: { type: 'string' } },
        next_action: { type: 'string', description: 'The very next thing to do' },
      },
      required: ['goal', 'status', 'plan', 'next_action'],
    },
  },
  {
    name: 'list_agents',
    description: 'List other agents active in this project and the files they have claimed.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'claim',
    description:
      'Claim a file or directory (path ending in "/") before a larger change so other agents stay off it. Claims expire automatically. Editing a file claims it implicitly.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        intent: { type: 'string' },
        ttl_seconds: { type: 'number' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'release',
    description: 'Release your claim on a path, or all your claims when no pattern is given.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' } } },
  },
  {
    name: 'announce',
    description:
      'Tell the other agents what you are about to work on (and optionally which files you will touch, which claims them). Call before starting and when you switch tasks.',
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
      required: ['summary'],
    },
  },
  {
    name: 'post_note',
    description:
      'Send a short message to other agents and the developer (a plan, finding, warning, question, or a request to release a file). Set "to" to an agent label such as claude#ab12 to address one agent.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, to: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'submit_review',
    description:
      'Reviewer only: report your review of the change you were handed. verdict is "approve" or "changes". List each finding with file, line, severity (blocker, warning or nit) and text. Findings are sent to the builder.',
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['approve', 'changes'] },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string' },
              line: { type: 'number' },
              severity: { type: 'string', enum: ['blocker', 'warning', 'nit'] },
              text: { type: 'string' },
            },
            required: ['text'],
          },
        },
      },
      required: ['verdict'],
    },
  },
  {
    name: 'submit_tests',
    description:
      'Tester only: report the result of the tests you wrote for the change you were handed. verdict is "pass" (everything you wrote passes) "fail" (a test exposed a real defect) or "skip" (the project has no test runner; do not install one). Give a one-line summary, the test files you wrote, and each real failure with the test name and what it shows. Failures are sent to the builder.',
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail', 'skip'] },
        summary: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        failures: {
          type: 'array',
          items: { type: 'object', properties: { test: { type: 'string' }, message: { type: 'string' } }, required: ['test'] },
        },
      },
      required: ['verdict'],
    },
  },
  {
    name: 'read_notes',
    description: 'Read recent notes from other agents and the developer.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
  },
];

function toText(v: unknown): string {
  if (v && typeof v === 'object' && 'text' in (v as any) && typeof (v as any).text === 'string' && (v as any).state) {
    return (v as any).text;
  }
  return JSON.stringify(v, null, 2);
}

async function runTool(name: string, args: Record<string, unknown>, token: string): Promise<unknown> {
  switch (name) {
    case 'get_context': {
      const c = await call<any>('context', {}, { token });
      const parts: string[] = [];
      if (c.brief) parts.push(`Project brief:\n${c.brief}`);
      parts.push(c.working_state ? `Working state (v${c.working_state.version}, by ${c.working_state.by}):\n${c.working_state.text}` : 'No working state saved yet. Create one with update_state once you have a plan.');
      if (c.notes.length) parts.push('Recent notes:\n' + c.notes.map((n: any) => `- ${n.author}: ${n.text}`).join('\n'));
      const others = c.agents.filter((a: any) => a.label !== c.you);
      parts.push(others.length ? 'Other agents here:\n' + others.map((a: any) => `- ${a.label} (${a.phase}): ${a.intent || a.task || 'no task known yet'}${a.touched?.length ? ` [changed: ${a.touched.slice(-6).join(', ')}]` : ''}`).join('\n') : 'No other agents are active.');
      if (c.claims.length) parts.push('Active claims:\n' + c.claims.map((k: any) => `- ${k.pattern} by ${k.owner}${k.intent ? ` (${k.intent})` : ''}`).join('\n'));
      return parts.join('\n\n');
    }
    case 'update_state': {
      const r = await call<{ version: number }>('state_put', { state: args }, { token });
      return `Working state saved (version ${r.version}).`;
    }
    case 'announce': {
      const summary = [args.summary, args.text, args.message].find((v) => typeof v === 'string' && v.trim());
      if (!summary) throw new Error('announce needs a "summary" string');
      const r = await call<{ warning?: string }>('set_intent', { summary, files: args.files }, { token });
      return r.warning ? `Announced to the other agents.\n${r.warning}` : 'Announced to the other agents.';
    }
    case 'list_agents':
      return toText(await call('list_agents', {}, { token }));
    case 'claim': {
      const r = await call<any>('claim', args, { token });
      return r.ok
        ? `Claimed ${r.claim.pattern}.`
        : `Already claimed by ${r.heldBy.label}${r.heldBy.intent ? ` (${r.heldBy.intent})` : ''}. Work on something else or post a note.`;
    }
    case 'release': {
      const r = await call<{ released: number }>('release', args, { token });
      return `Released ${r.released} claim(s).`;
    }
    case 'post_note': {
      const text = [args.text, args.message, args.note, args.content].find((v) => typeof v === 'string' && v.trim());
      if (!text) throw new Error('post_note needs a "text" string');
      await call('note_add', { text, to: args.to }, { token });
      return 'Note posted.';
    }
    case 'submit_review': {
      const r = await call<{ verdict: string; sent: number; held: number }>('review_submit', args, { token });
      return r.verdict === 'approve' ? 'Review recorded: approved.' : `Review recorded. ${r.sent} finding(s) sent to the builder${r.held ? `, ${r.held} held back by the strictness setting` : ''}.`;
    }
    case 'submit_tests': {
      const r = await call<{ verdict: string }>('tests_submit', args, { token });
      return r.verdict === 'pass' ? 'Test result recorded: passed. The change goes on to review.' : 'Test result recorded: failing tests were sent to the builder.';
    }
    case 'read_notes': {
      const r = await call<{ notes: any[] }>('notes_read', args, { token });
      return r.notes.length ? r.notes.map((n) => `- ${n.author}: ${n.text}`).join('\n') : 'No notes yet.';
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

/** Minimal stdio MCP server (newline-delimited JSON-RPC). The session token comes from ZRUN_TOKEN. */
export function runMcp(): Promise<void> {
  const token = process.env.ZRUN_TOKEN ?? '';
  const rl = readline.createInterface({ input: process.stdin });
  const send = (msg: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...(msg as object) }) + '\n');

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req: any;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (id === undefined) return; // notification
    try {
      if (method === 'initialize') {
        send({
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'zrun', version: '0.1.0' },
          },
        });
      } else if (method === 'tools/list') {
        send({ id, result: { tools: toolsFor(process.env.ZRUN_ROLE) } });
      } else if (method === 'tools/call') {
        try {
          const out = await runTool(params.name, params.arguments ?? {}, token);
          send({ id, result: { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] } });
        } catch (e) {
          send({ id, result: { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] } });
        }
      } else if (method === 'ping') {
        send({ id, result: {} });
      } else {
        send({ id, error: { code: -32601, message: `method not found: ${method}` } });
      }
    } catch (e) {
      send({ id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
    }
  });

  return new Promise((resolve) => rl.on('close', () => setTimeout(resolve, 500)));
}
