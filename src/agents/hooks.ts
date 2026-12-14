import { execFileSync } from 'node:child_process';
import { looksLikeLimit } from '../core/offers.js';
import { preexistingFailures } from '../workspace/workspace.js';
import { call } from '../daemon/client.js';
import { renderFailures, runChecks } from '../harness/checks.js';
import type { CheckSpec } from '../harness/policy.js';

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

/** Files named in an apply_patch (Codex) body: "*** Add File: x", "*** Update File: x", "*** Delete File: x", "*** Move to: y". */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)) if (m[1]) out.push(m[1]);
  return [...new Set(out)];
}

/** The files a tool call touches: Claude's file_path, or the paths inside a Codex apply_patch. */
export function targetPaths(input: any): string[] {
  const ti = input?.tool_input ?? {};
  if (input?.tool_name === 'apply_patch' && typeof ti.command === 'string') return patchPaths(ti.command);
  const p = ti.file_path ?? ti.notebook_path ?? ti.path;
  return typeof p === 'string' && p ? [p] : [];
}

/** Push anything new from other agents into this agent's context (PostToolUse additionalContext). */
async function emitInbox(token: string): Promise<number> {
  try {
    const r = await call<{ text: string }>('inbox', {}, { token });
    if (r.text) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `zrun: ${r.text}` } }) + '\n');
    }
  } catch {
    /* never break the agent */
  }
  return 0;
}

/**
 * Claude Code hook entry. Exit code 2 blocks the tool call and feeds stderr back to the agent.
 * Every failure path fails open: coordination must never break the agent.
 */
export async function runHook(kind: string): Promise<number> {
  const token = process.env.ZRUN_TOKEN;
  if (!token) return 0;
  let input: unknown;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return 0;
  }
  if (process.env.ZRUN_HOOK_DUMP) {
    try {
      (await import('node:fs')).appendFileSync(process.env.ZRUN_HOOK_DUMP, `${kind} ${JSON.stringify(input)}\n`);
    } catch {
      /* debug only */
    }
  }
  if (kind === 'perm-allow') {
    // Codex asks before each MCP call; zrun's own coordination tools never need the developer's approval
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }) + '\n');
    return 0;
  }
  if (kind === 'interrupt') {
    try { await call('interrupted', {}, { token }); } catch { /* never break the agent */ }
    return 0;
  }
  try {
    if (kind === 'session-start') {
      const r = await call<{ text: string }>('handoff_text', {}, { token });
      process.stdout.write(r.text + '\n'); // Claude Code adds SessionStart stdout to the agent's context
      return 0;
    }
    if (kind === 'prompt') {
      const r = await call<{ text: string }>('prompt_context', { prompt: String((input as any)?.prompt ?? ''), transcript: (input as any)?.transcript_path }, { token });
      process.stdout.write(r.text + '\n'); // UserPromptSubmit stdout is added to the agent's context
      return 0;
    }
    if (kind === 'any-post') return await emitInbox(token);
    if (kind === 'stop') {
      const said = String((input as any)?.last_assistant_message ?? (input as any)?.reason ?? '');
      if (said && looksLikeLimit(said)) {
        await call('signal', { kind: 'limit', text: said }, { token });
        await call('turn_end', { transcript: (input as any)?.transcript_path }, { token });
        return 0; // out of quota: do not ask the agent to do more work
      }
      // verification gate: the project's checks must pass before the agent may finish. A failure sends it back
      // (exit 2) up to gateRetries times; the daemon enforces the cap, so this cannot loop.
      const plan = await call<{ checks: CheckSpec[]; cwd?: string; main?: string; attempt?: number; max?: number }>('gate_plan', {}, { token });
      if (plan.checks.length) {
        const raw = runChecks(plan.checks, plan.cwd ?? process.cwd());
        // a check that already failed before this change (same output on the committed state) is not the agent's to fix
        let results = raw;
        const bad = raw.filter((x) => !x.ok);
        if (bad.length && plan.main) {
          try {
            const cwd = plan.cwd ?? process.cwd();
            const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
            const pre = preexistingFailures(plan.main, sha, plan.checks, bad, [cwd]);
            if (pre.length) results = raw.map((x) => (pre.includes(x.name) ? { ...x, ok: true } : x));
          } catch {
            /* no baseline: every failure counts */
          }
        }
        const failed = results.filter((x) => !x.ok).map((x) => x.name);
        const rep = await call<{ pass: boolean; giveUp: boolean }>('gate_report', { failed }, { token });
        if (!rep.pass && !rep.giveUp) {
          return blockStop(renderFailures(results, plan.attempt ?? 1, plan.max ?? 0, 'turn'));
        }
        if (!rep.pass) process.stderr.write(`zrun: ${failed.join(', ')} still failing; stopping here and telling the developer.\n`);
      }
      if ((input as any)?.stop_hook_active) {
        // already asked once; never loop. The turn is over either way: release claims, record the change, tell the others.
        await call('turn_end', { transcript: (input as any)?.transcript_path }, { token });
        return 0;
      }
      const r = await call<{ needsUpdate: boolean; others: boolean }>('stop_check', {}, { token });
      if (r.needsUpdate) {
        return blockStop(`zrun: before finishing, call the zrun update_state tool with the goal, plan, decisions, failed attempts and next action so another agent can continue.${r.others ? ' Other agents are active: they are told when you finish, so make next_action say what is left for them.' : ''}`);
      }
      await call('turn_end', { transcript: (input as any)?.transcript_path }, { token }); // idle now: release the files it was editing
      return 0;
    }
  } catch {
    return 0;
  }
  try {
    if (kind === 'pre-bash') {
      const command = String((input as any)?.tool_input?.command ?? '');
      const r = await call<{ allow?: boolean; reason?: string; checks?: CheckSpec[]; cwd?: string }>('shell_start', { command }, { token });
      if (r.allow === false) {
        process.stderr.write(`zrun: ${r.reason ?? 'command not allowed right now'}\n`);
        return 2;
      }
      if (r.checks?.length) {
        const results = runChecks(r.checks, r.cwd ?? process.cwd());
        if (results.some((x) => !x.ok)) {
          process.stderr.write(renderFailures(results, 1, 0, 'commit') + '\n');
          return 2;
        }
      }
      return 0;
    }
    if (kind === 'post-bash') {
      await call('shell_end', {}, { token });
      return await emitInbox(token);
    }
  } catch {
    return 0;
  }
  const paths = targetPaths(input);
  if (!paths.length) return 0;
  try {
    if (kind === 'pre-edit') {
      for (const p of paths) {
        const r = await call<{ allow: boolean; reason?: string }>('check_edit', { path: p }, { token });
        if (!r.allow) {
          process.stderr.write(`zrun: ${r.reason ?? 'edit not allowed right now'}\n`);
          return 2;
        }
      }
    } else if (kind === 'post-read') {
      await call('record_read', { path: paths[0]! }, { token });
      return await emitInbox(token);
    } else if (kind === 'post-edit') {
      for (const p of paths) await call('record_edit', { path: p }, { token });
      return await emitInbox(token);
    }
  } catch {
    return 0;
  }
  return 0;
}

/** Keep the agent working: Claude Code's documented JSON form for Stop hooks. It is shown as an instruction, not as a hook failure. */
function blockStop(reason: string): number {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
  return 0;
}
