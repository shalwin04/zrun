#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { describe, readLeftovers, stopProcs } from './agents/children.js';
import { call, daemonAlive, ensureDaemon } from './daemon/client.js';
import { defaultEngine, startTerm, stopTerm, termSessionName, agentCommand, codeCommand } from './term/session.js';
import { followOffer, handoffTo } from './handoff/flow.js';
import { INSTALL_HINT, herdrInstalled, openPane, shellQuote, up } from './integrations/herdr.js';
import { startDaemon } from './daemon/server.js';
import { runHook } from './agents/hooks.js';
import { runMcp } from './mcp/server.js';
import { cliEntry, isBinary, selfCommand, dataDir, mainRepoOf, projectRoot, socketPath, worktreeRoot } from './core/paths.js';
import { runAgent } from './agents/run.js';
import { configKeys, getConfigValue, globalConfigPath, loadConfig, projectConfigPath, setConfig } from './core/config.js';
import { firstRunSetup, installedAgents, runSetup } from './setup.js';
import readline from 'node:readline';
import { doctor, renderChecks } from './doctor.js';
import { footprint, uninstall } from './uninstall.js';
import { fmtTokens } from './core/usage.js';
import { createWorkspace, currentBranch, integrate, listWorkspaces, pruneWorkspaces, removeWorkspace, syncWorkspace } from './workspace/workspace.js';
import { runHarnessCommand } from './harness/cli.js';
import { runBoard } from './board/tui.js';
import { runCode } from './agent/cli.js';
import { version } from './version.js';
import { applyAutonomy, autonomyFor, nearestAutonomy, AUTONOMY_LEVELS, type Autonomy } from './core/autonomy.js';
import type { Receipt } from './board/types.js';
import { readEvents } from './runlog/log.js';
import { parseSince, renderReport, summarize } from './runlog/report.js';
import { projectIdFor } from './core/paths.js';

const REVIEW_MODES = ['off', 'manual', 'turn', 'commit'];

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length]![b.length]!;
}

const HELP = `zrun: coordinate coding agents on one project

  zrun run <claude|codex> [agent args]   start an agent under coordination
  zrun handoff <claude|codex> [--print|--pane]  continue the current work in another agent
  zrun term [claude] [codex]             tmux session with agents side by side (needs tmux 3.2+)
  zrun term stop                         close this project's tmux session
  zrun spawn <builder|reviewer|tester> [claude]  add a builder (own workspace), a reviewer (read-only) or a tester (writes tests) pane
  zrun test                              send the latest change to the tester now
  zrun up [claude] [codex]               open agents side by side in a herdr workspace
  zrun ps / kill <pid>|--all             processes an agent left running
  zrun status                          agents, claims, state and notes for this project
  zrun claims                            list active claims
  zrun release [path]                    free claims (all, or one path)
  zrun note <text>                       leave a note for the agents
  zrun brief <text|@file>                set the project brief shown to every agent
  zrun state                             show the saved working state
  zrun code "<task>" --model <m> [--check "<cmd>"]  built-in coding agent loop (API key)
  zrun setup [--yes]                     choose review settings (also runs on first use)
  zrun config [show|get|set|review|tester|notify]  view or change settings (--project for this project only)
  zrun tester <off|auto>                 tester agent: off, or write and run tests before every review
  zrun review <off|on|auto|commit>       switch review mode now
  zrun workspace [list|new|path|sync|prune|rm] <name>  a git worktree of its own for one builder (alias: ws)
  zrun integrate [workspace] [--commit] [--check]  merge a workspace (none given: all that have changes) into the current branch, checks on the result first; never pushes
  zrun autonomy [supervised|gated|autonomous]  one dial for review, tester and commit gating
  zrun receipts                          what each finished turn passed (checks, tests, review)
  zrun                                   open the multiplexer: board + agents in a new tab (same as zrun term)
  zrun ui [--port N] [--no-open]         the app: projects, workspaces, threads, diffs and PRs in your browser
  zrun board [--files]                   live board: what needs you, agents, files held, working folders
  zrun report [7d|24h] [--json]          what the agents did: turns, first-pass rate, retries, blocks, review
  zrun harness [init|check|show]         project policy: checks, protected paths, limits (.zrun/harness.json)
  zrun task "goal" [--allow g] [--done t] [--max-turns n]   scope and budget for the current task
  zrun checkpoints / rewind <id> [--apply]   per-turn snapshots and restore
  zrun init                              show what zrun stores, then create .zrun/ (asks first)
  zrun gateway serve [--port N] [--host H] [--token T]  experimental reference gateway: shared notes, brief and state over HTTP
  zrun doctor                            check tmux, agents, permissions and leftovers
  zrun uninstall [--project|--all]       remove zrun's blocks; --all also deletes its data
  zrun daemon <start|stop|status|run>    manage the background daemon
`;

function ago(ms: number): string {
  const s = Math.round((ms - Date.now()) / 1000);
  return s >= 90 ? `${Math.round(s / 60)}m` : `${Math.max(s, 0)}s`;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const cwd = process.cwd();

  // bare "zrun" in a terminal opens the multiplexer: board + the agents you have installed (Claude first)
  if (!cmd && process.stdout.isTTY && process.stdin.isTTY) {
    const have = installedAgents();
    await firstRunSetup(cwd);
    return startTerm(cwd, have.includes('claude') ? ['claude'] : have);
  }

  switch (cmd) {
    case 'run': {
      // optional leading "--role reviewer"
      let args = rest;
      let role: 'builder' | 'reviewer' | 'tester' = 'builder';
      if (args[0] === '--role') {
        if (args[1] !== 'builder' && args[1] !== 'reviewer' && args[1] !== 'tester') {
          process.stderr.write('usage: zrun run [--role builder|reviewer|tester] <claude|codex> [args]\n');
          return 1;
        }
        role = args[1];
        args = args.slice(2);
      }
      // optional "--workspace" or "--workspace=<name>": work in a git worktree of its own
      let workspace: string | undefined;
      if (args[0] === '--workspace' || args[0]?.startsWith('--workspace=')) {
        workspace = args[0].split('=')[1] || '';
        args = args.slice(1);
      }
      if (!args[0]) {
        process.stderr.write('usage: zrun run [--role builder|reviewer|tester] [--workspace[=name]] <claude|codex|code> [args]\n');
        return 1;
      }
      // zrun code gets a workspace of its own unless workspaces are off or the caller chose one
      if (args[0] === 'code' && role === 'builder' && workspace === undefined && loadConfig(cwd).workspace.mode !== 'never') workspace = '';
      if (workspace !== undefined && role === 'builder') {
        const main = projectRoot(cwd);
        if (mainRepoOf(worktreeRoot(cwd)) === worktreeRoot(cwd)) {
          try {
            const ws = createWorkspace(main, workspace || `${args[0]}-${Math.random().toString(16).slice(2, 6)}`);
            process.stderr.write(`zrun: ${ws.created ? 'created' : 'using'} workspace ${path.basename(ws.dir)} on branch ${ws.branch}\n`);
            process.chdir(ws.dir);
            // two dev servers or databases must not collide: hint the agent (and anything it starts) which slot is its own
            const idx = Math.max(0, listWorkspaces(main).findIndex((w) => w.dir === ws.dir)) + 1;
            process.env.ZRUN_WORKSPACE = path.basename(ws.dir);
            process.env.ZRUN_WORKSPACE_INDEX = String(idx);
            if (!process.env.PORT) process.env.PORT = String(3000 + idx * 10); // the main checkout keeps the usual 3000
          } catch (e) {
            // never let a pane die silently: say why, and carry on in the shared tree
            process.stderr.write(`zrun: no workspace, working in the shared tree: ${e instanceof Error ? e.message : String(e)}\n`);
          }
        }
      }
      if (args[0] === 'code') {
        // our own loop, in this pane: it joins the daemon like any agent (claims, notes, board row, checks and review after the turn)
        if (role !== 'builder') {
          process.stderr.write('zrun: zrun code runs as a builder only\n');
          return 1;
        }
        const rest = args.slice(1);
        return runCode(rest.includes('--zrun') ? rest : ['--zrun', ...rest]);
      }
      await firstRunSetup(process.cwd());
      return followOffer(await runAgent(args[0], args.slice(1), { role }), process.cwd());
    }
    case 'spawn': {
      if (rest[0] === 'code') {
        // zrun spawn code "<task>" [zrun code options]: another builder, this time our own loop, in a workspace of its own
        const codeArgs = rest.slice(1);
        if (!codeArgs.some((x) => !x.startsWith('-')) && !codeArgs.includes('--resume')) {
          process.stderr.write('usage: zrun spawn code "<task>" [--scope paths] [--check "<command>"] [more zrun code options]\n');
          return 1;
        }
        const engine = defaultEngine();
        const session = termSessionName(cwd);
        if (!engine.available().ok || !engine.hasSession(session)) {
          process.stderr.write('zrun: no zrun tmux session for this project. Start one with "zrun term" first.\n');
          return 1;
        }
        await ensureDaemon();
        let flag = 'run ';
        if (loadConfig(cwd).workspace.mode !== 'never') {
          const taken = new Set(listWorkspaces(projectRoot(cwd)).map((w) => w.name));
          let name = 'code';
          for (let n = 2; taken.has(name); n++) name = `code-${n}`;
          flag = `run --workspace=${name} `;
        }
        engine.spawn({ session, cwd, window: 'agents', command: codeCommand(/--workspace=(\S+)/.exec(flag)?.[1], codeArgs), split: 'left', detached: true });
        console.log(`opened zrun code${flag.includes('--workspace') ? ` in workspace ${/--workspace=(\S+)/.exec(flag)![1]}` : ''}. Open the session with "zrun term".`);
        return 0;
      }
      // "zrun spawn claude" means a builder running claude
      const short = rest[0] === 'claude' || rest[0] === 'codex';
      const role = short ? 'builder' : rest[0];
      const agent = short ? rest[0]! : (rest[1] ?? (installedAgents()[0] ?? 'claude'));
      const known = ['builder', 'reviewer', 'tester'];
      if (role && !known.includes(role)) {
        const near = known.find((k) => editDistance(role, k) <= 2);
        if (near) {
          process.stderr.write(`zrun: unknown role "${role}". Did you mean "${near}"?\nusage: zrun spawn <builder|reviewer|tester> [claude|codex]\n`);
          return 1;
        }
      }
      if (!role || !known.includes(role) || (agent !== 'claude' && agent !== 'codex')) {
        process.stderr.write('usage: zrun spawn <builder|reviewer|tester> [claude|codex]\n');
        return 1;
      }
      if (role === 'builder') {
        // one more builder beside the others. With workspaces on, it gets its own worktree so it cannot collide with them.
        const engine = defaultEngine();
        const session = termSessionName(cwd);
        if (!engine.available().ok || !engine.hasSession(session)) {
          process.stderr.write('zrun: no zrun tmux session for this project. Start one with "zrun term" first.\n');
          return 1;
        }
        await ensureDaemon();
        const mode = loadConfig(cwd).workspace.mode;
        let flag = 'run ';
        if (mode !== 'never') {
          const taken = new Set(listWorkspaces(projectRoot(cwd)).map((w) => w.name));
          let name = agent;
          for (let n = 2; taken.has(name); n++) name = `${agent}-${n}`;
          flag = `run --workspace=${name} `;
        }
        engine.spawn({ session, cwd, window: 'agents', command: agentCommand(agent, flag), split: 'left', detached: true });
        console.log(`opened another ${agent} builder${flag.includes('--workspace') ? ` in workspace ${/--workspace=(\S+)/.exec(flag)![1]}` : ''}. Open the session with "zrun term".`);
        return 0;
      }
      if (agent !== 'claude') {
        process.stderr.write(`zrun: the ${role} always runs on claude (a Codex builder still gets one)\n`);
        return 1;
      }
      const engine = defaultEngine();
      const session = termSessionName(cwd);
      if (!engine.available().ok || !engine.hasSession(session)) {
        process.stderr.write('zrun: no zrun tmux session for this project. Start one with "zrun term" first.\n');
        return 1;
      }
      await ensureDaemon();
      // with a finished change on record, let the daemon open the pane and hand it the work once it is up
      const sent = await call<{ started?: boolean; spawning?: boolean; reason?: string }>(role === 'tester' ? 'cli_test' : 'cli_review', { cwd }).catch(() => ({}) as { started?: boolean; spawning?: boolean; reason?: string });
      if (sent.started || sent.spawning) {
        console.log(`opened a ${role} pane; it gets the latest change as soon as it is up. Open the session with "zrun term".`);
        return 0;
      }
      engine.spawn({ session, cwd, window: 'agents', command: agentCommand(agent, `run --role ${role} `), split: 'left', detached: true });
      console.log(`opened a ${role} (${agent}) pane. It stays idle until there is a finished change (${sent.reason ?? 'none yet'}); then it is sent work, or run "zrun ${role === 'tester' ? 'test' : 'review now'}".`);
      return 0;
    }
    case 'handoff': {
      const target = rest[0];
      if (target !== 'claude' && target !== 'codex') {
        process.stderr.write('usage: zrun handoff <claude|codex> [--print] [--pane]\n');
        return 1;
      }
      if (rest.includes('--print')) {
        await ensureDaemon();
        const h = await call<{ text: string }>('cli_handoff', { cwd, to: target });
        console.log(h.text);
        return 0;
      }
      if (!rest.includes('--no-live')) {
        // 1. the target agent is already running in a pane: type the handoff into it
        await ensureDaemon();
        const live = await call<{ delivered: boolean; label?: string }>('cli_handoff_live', { cwd, to: target });
        if (live.delivered) {
          console.log(`handoff delivered to ${live.label} (already running)`);
          return 0;
        }
        // 2. a zrun tmux session exists for this project: open the target in a new pane there
        const engine = defaultEngine();
        const session = termSessionName(cwd);
        if (engine.available().ok && engine.hasSession(session)) {
          engine.spawn({ session, cwd, window: 'agents', command: agentCommand(target, 'handoff '), split: 'left', detached: true });
          console.log(`opened ${target} in the zrun tmux session; run "zrun term" to open it`);
          return 0;
        }
      }
      if (rest.includes('--pane')) {
        const cmd = `cd ${shellQuote(cwd)} && ${selfCommand(shellQuote)} handoff ${target}`;
        if (openPane(cmd)) return 0;
        process.stderr.write('zrun: not inside herdr (or herdr refused); running here instead\n');
      }
      return followOffer(await handoffTo(target, cwd), cwd);
    }
    case 'term': {
      if (rest[0] === 'stop') {
        stopTerm(cwd);
        console.log('closed the zrun tmux session for this project');
        return 0;
      }
      const here = rest.includes('--here');
      const workspaces = rest.includes('--workspaces') ? true : rest.includes('--no-workspaces') ? false : undefined;
      const names = rest.filter((a) => !a.startsWith('--'));
      const agents = names.length ? names : ['claude', 'codex'];
      if (agents.some((a) => a !== 'claude' && a !== 'codex')) {
        process.stderr.write('usage: zrun term [claude] [codex] [--here] | zrun term stop\n');
        return 1;
      }
      await firstRunSetup(cwd);
      return startTerm(cwd, agents, undefined, { here, workspaces });
    }
    case 'up': {
      const agents = rest.length ? rest : ['claude', 'codex'];
      if (agents.some((a) => a !== 'claude' && a !== 'codex')) {
        process.stderr.write('usage: zrun up [claude] [codex]\n');
        return 1;
      }
      if (!herdrInstalled()) {
        process.stderr.write(INSTALL_HINT + '\n');
        return 1;
      }
      await ensureDaemon();
      const zrun = selfCommand(shellQuote);
      try {
        const panes = up({ cwd, label: `zrun:${path.basename(cwd)}`, agents, zrun });
        console.log(`started ${panes.length} panes in a herdr workspace. Run "herdr" to attach if it is not open.`);
        return 0;
      } catch (e) {
        process.stderr.write(`zrun: herdr setup failed: ${e instanceof Error ? e.message : String(e)}\n`);
        return 1;
      }
    }
    case 'ps': {
      const left = readLeftovers();
      console.log(left.length ? left.map(describe).join('\n') : 'no leftover processes from agents');
      return 0;
    }
    case 'kill': {
      const left = readLeftovers();
      const target = rest[0] === '--all' ? left : left.filter((l) => String(l.pid) === rest[0]);
      if (!target.length) {
        if (rest[0] === '--all') {
          console.log('no leftover processes to stop');
          return 0;
        }
        console.log(rest[0] ? 'nothing matching that pid (see "zrun ps")' : 'usage: zrun kill <pid>|--all');
        return rest[0] ? 1 : 0;
      }
      const stopped = await stopProcs(target.map((l) => l.pid));
      console.log(`stopped ${stopped.length} process(es)`);
      return 0;
    }
    case 'hook':
      return runHook(rest[0] ?? '');
    case 'test': {
      // manual: send the latest finished builder turn to the tester (opens one if needed)
      await ensureDaemon();
      const r = await call<{ started: boolean; spawning?: boolean; reason?: string; tester?: string }>('cli_test', { cwd });
      console.log(r.started ? `sent to ${r.tester}` : (r.reason ?? 'not started'));
      return r.started || r.spawning ? 0 : 1;
    }
    case 'ui': {
      const { startUiServer } = await import('./ui/server.js');
      const pi = rest.indexOf('--port');
      const port = pi >= 0 ? Number(rest[pi + 1]) : 0;
      let seeds: string[] = [];
      try {
        seeds = JSON.parse(fs.readFileSync(path.join(dataDir(), 'recent-projects.json'), 'utf8'));
      } catch {
        /* none yet */
      }
      seeds = [...new Set([projectRoot(cwd), ...seeds])];
      const ui = await startUiServer({ port: Number.isFinite(port) ? port : 0, seedProjects: () => seeds });
      process.stdout.write(`zrun app: ${ui.url}\nOpen that address in your browser (it carries the access token). Ctrl-C stops the app and its runs.\n`);
      if (!rest.includes('--no-open')) {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
        try {
          const { spawn: sp } = await import('node:child_process');
          sp(opener, process.platform === 'win32' ? ['/c', 'start', '', ui.url] : [ui.url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        } catch {
          /* the URL is printed */
        }
      }
      await new Promise<void>((resolve) => {
        const stop = () => {
          void ui.close().then(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }
    case 'board':
      return runBoard(cwd, { view: rest.includes('--files') ? 'files' : 'board' });
    case 'files':
      return runBoard(cwd, { view: 'files' });
    case 'report': {
      const sinceArg = rest.find((a) => /^\d+[dhm]$/.test(a)) ?? (rest.includes('--since') ? rest[rest.indexOf('--since') + 1] : undefined);
      const span = sinceArg ? parseSince(sinceArg) : null;
      if (sinceArg && !span) {
        process.stderr.write('usage: zrun report [7d|24h|90m] [--json]\n');
        return 1;
      }
      const events = readEvents(projectIdFor(projectRoot(cwd)), span ? Date.now() - span : 0);
      const rep = summarize(events);
      console.log(rest.includes('--json') ? JSON.stringify(rep, null, 2) : renderReport(rep, sinceArg ? `last ${sinceArg}` : 'all time'));
      return 0;
    }
    case 'code':
      return runCode(rest);
    case 'harness':
    case 'task':
    case 'checkpoints':
    case 'rewind':
      return runHarnessCommand(cmd, rest, cwd);
    case 'mcp':
      await runMcp();
      return 0;
    case 'daemon': {
      const sub = rest[0] ?? 'status';
      if (sub === 'run') {
        const d = await startDaemon();
        const stop = () => void d.close().then(() => process.exit(0));
        process.on('SIGTERM', stop);
        process.on('SIGINT', stop);
        await new Promise(() => {});
      }
      if (sub === 'start') {
        const { ensureDaemon } = await import('./daemon/client.js');
        await ensureDaemon();
        console.log('daemon running');
        return 0;
      }
      if (sub === 'stop') {
        try {
          const r = await call<{ pid: number }>('ping');
          process.kill(r.pid, 'SIGTERM');
          console.log('daemon stopped');
        } catch {
          console.log('daemon not running');
        }
        return 0;
      }
      console.log((await daemonAlive()) ? `daemon running (${socketPath()})` : 'daemon not running');
      return 0;
    }
    case 'setup':
      await runSetup(cwd, { yes: rest.includes('--yes') });
      return 0;
    case 'config': {
      const project = rest.includes('--project');
      const args = rest.filter((a) => a !== '--project');
      try {
        if (!args.length || args[0] === 'show') {
          const c = loadConfig(cwd);
          console.log(JSON.stringify(c, null, 2));
          console.log(`\nglobal: ${globalConfigPath()}\nproject: ${projectConfigPath(cwd)}`);
          return 0;
        }
        if (args[0] === 'get' && args[1]) {
          console.log(String(getConfigValue(loadConfig(cwd), args[1])));
          return 0;
        }
        // "config review <mode>" and "config tester <mode>" are shorthand for "config set <section>.mode <mode>"
        const [key, value] = args[0] === 'review' ? ['review.mode', args[1]] : args[0] === 'tester' ? ['tester.mode', args[1]] : args[0] === 'notify' ? ['notify.mode', args[1]] : args[0] === 'set' ? [args[1], args[2]] : [undefined, undefined];
        if (!key || value === undefined) {
          process.stderr.write(`usage: zrun config [show] | get <key> | set <key> <value> | review <${REVIEW_MODES.join('|')}> | tester <off|auto> | notify <off|attention|all> [--project]\nkeys: ${configKeys().join(', ')}\n`);
          return 1;
        }
        setConfig(key, value, project ? 'project' : 'global', cwd);
        console.log(`${key} = ${value} (${project ? 'this project' : 'all projects'})`);
        return 0;
      } catch (e) {
        process.stderr.write(`zrun: ${e instanceof Error ? e.message : String(e)}\n`);
        return 1;
      }
    }
    case 'version':
    case '--version':
    case '-v': {
      const exe = isBinary() ? process.execPath : cliEntry();
      console.log(`zrun ${version()}\nbuilt ${new Date(fs.statSync(exe).mtimeMs).toISOString()}\nrunning from ${exe}${isBinary() ? ' (single-file binary)' : ''}`);
      return 0;
    }
    case 'tester': {
      const mode = rest.find((a) => !a.startsWith('--'));
      if (!mode) {
        console.log(`tester: ${loadConfig(cwd).tester.mode} (rounds: ${loadConfig(cwd).tester.maxRounds})\nzrun tester auto   write and run new tests before every review\nzrun tester off    only when you run "zrun test"`);
        return 0;
      }
      if (mode !== 'off' && mode !== 'auto') {
        process.stderr.write('usage: zrun tester [off|auto] [--project]\n');
        return 2;
      }
      setConfig('tester.mode', mode, rest.includes('--project') ? 'project' : 'global', cwd);
      console.log(`tester = ${mode}`);
      return 0;
    }
    case 'workspace':
    case 'ws': {
      const main = projectRoot(cwd);
      const sub = rest[0] ?? 'list';
      const name = rest[1];
      try {
        if (sub === 'new' && name) {
          const w = createWorkspace(main, name);
          console.log(`${w.created ? 'created' : 'exists'}: ${w.dir} (branch ${w.branch})\nstart an agent in it: zrun run --workspace=${name} claude`);
          return 0;
        }
        if (sub === 'path' && name) {
          const w = listWorkspaces(main).find((x) => x.name === name);
          if (!w) return (process.stderr.write(`no workspace called "${name}"\n`), 1);
          console.log(w.dir);
          return 0;
        }
        if (sub === 'prune') {
          const live = await call<{ agents?: { workspace?: string }[] }>('cli_board', { cwd }).then((b) => (b.agents ?? []).map((a) => a.workspace ?? '')).catch(() => [] as string[]);
          const gone = pruneWorkspaces(main, live, rest.includes('--dry'));
          console.log(gone.length ? `${rest.includes('--dry') ? 'would remove' : 'removed'}: ${gone.join(', ')}` : 'nothing to remove: every workspace has work in it or an agent running');
          return 0;
        }
        if (sub === 'sync' && name) {
          const r = syncWorkspace(main, name);
          console.log(r.synced ? `synced: ${r.behind} commit(s) from ${currentBranch(main)} merged into ${name} (${r.files.slice(0, 10).join(', ')})` : `not synced: ${r.reason}`);
          return r.synced || r.reason === 'already up to date' ? 0 : 1;
        }
        if (sub === 'rm' && name) {
          const r = removeWorkspace(main, name, rest.includes('--force'));
          console.log(r.removed ? `removed workspace ${name}` : `not removed: ${r.reason}`);
          return r.removed ? 0 : 1;
        }
        if (sub === 'list') {
          const all = listWorkspaces(main);
          if (!all.length) console.log('no workspaces. Create one with: zrun workspace new <name>');
          for (const w of all) console.log(`${w.name.padEnd(18)} ${w.branch.padEnd(24)} ${w.dirty ? 'uncommitted' : 'clean'} · ${w.ahead} commit(s) not in ${currentBranch(main) ?? 'base'}  ${w.dir}`);
          return 0;
        }
      } catch (e) {
        process.stderr.write(`zrun: ${e instanceof Error ? e.message : String(e)}\n`);
        return 1;
      }
      process.stderr.write('usage: zrun workspace [list] | new <name> | path <name> | sync <name> | prune [--dry] | rm <name> [--force]\n');
      return 1;
    }
    case 'integrate': {
      const main = projectRoot(cwd);
      const given = rest.find((a) => !a.startsWith('--'));
      // no name: every workspace that has something to land, one after the other (each merge builds on the previous one)
      const names = given ? [given] : listWorkspaces(main).filter((w) => w.ahead > 0 || w.dirty).map((w) => w.name);
      if (!names.length) {
        console.log('nothing to integrate: no workspace has changes that the current branch lacks');
        return 0;
      }
      let code = 0;
      const wcfg = loadConfig(cwd).workspace;
      const all: unknown[] = [];
      for (const n of names) {
        if (names.length > 1 && !rest.includes('--json')) console.log(`\n== ${n} ==`);
        const r = integrate(main, n, { commit: rest.includes('--commit') || !given, dryRun: rest.includes('--check'), auto: rest.includes('--auto') ? { maxFiles: wcfg.maxFiles, maxLines: wcfg.maxLines } : undefined });
        if (rest.includes('--json')) { all.push({ name: n, ...r }); if (!r.ok) code = 1; continue; }
        for (const l of r.steps) console.log(l);
        if (r.symbolOverlap.length) console.log(`both sides changed the same code: ${r.symbolOverlap.map((o) => `${o.file} (${o.symbols.join(', ')})`).join('; ')}`);
        else if (r.overlap.length) console.log(`both sides changed: ${r.overlap.join(', ')} (different parts; the checks on the merged result decide)`);
        if (!r.ok) code = 1;
      }
      if (rest.includes('--json')) console.log(JSON.stringify(all.length === 1 ? all[0] : all));
      return code;
    }
    case 'autonomy': {
      const project = rest.includes('--project');
      const level = rest.find((a) => !a.startsWith('--'));
      if (!level) {
        const cur = autonomyFor(cwd);
        console.log(`autonomy: ${cur}`);
        if (cur === 'custom') {
          const n = nearestAutonomy(loadConfig(cwd));
          console.log(`closest: ${n.level}; differences:\n${n.differs.map((d) => `  - ${d}`).join('\n')}`);
        }
        console.log(`levels: supervised (you ask for review) · gated (review every turn, commits wait) · autonomous (tests, then review, commits wait)`);
        return 0;
      }
      if (!(AUTONOMY_LEVELS as readonly string[]).includes(level)) {
        process.stderr.write('usage: zrun autonomy [supervised|gated|autonomous] [--project]\n');
        return 2;
      }
      applyAutonomy(level as Autonomy, project ? 'project' : 'global', cwd);
      console.log(`autonomy: ${level} (${project ? 'this project' : 'all projects'})`);
      return 0;
    }
    case 'receipts': {
      const r = await call<{ receipts: Receipt[] }>('cli_receipts', { cwd });
      if (!r.receipts.length) console.log('no finished turns yet');
      for (const x of r.receipts) console.log(`${x.seen ? ' ' : '*'} ${new Date(x.at).toTimeString().slice(0, 5)} ${x.builder} ${x.files.length} files +${x.lines} checks:${x.checks} tests:${x.tests} review:${x.review}${x.tokens ? ` ${fmtTokens(x.tokens)} tok${x.helperTokens ? ` +${fmtTokens(x.helperTokens)} helpers` : ''}` : ''}  ${x.task.slice(0, 50)}`);
      return 0;
    }
    case 'review': {
      // live switch: the daemon reads the config at each trigger, so this takes effect now
      const alias: Record<string, string> = { on: 'manual', auto: 'turn', manual: 'manual', off: 'off', turn: 'turn', commit: 'commit' };
      const mode = alias[rest[0] ?? ''];
      if (mode) {
        setConfig('review.mode', mode, rest.includes('--project') ? 'project' : 'global', cwd);
        console.log(`review mode: ${mode}`);
        return 0;
      }
      if (rest[0] === 'status') {
        await ensureDaemon();
        const { reviews } = await call<{ reviews: any[] }>('cli_reviews', { cwd });
        console.log(`review mode: ${loadConfig(cwd).review.mode}`);
        for (const r of reviews) console.log(`  round ${r.round} ${r.reviewer} -> ${r.builder}: ${r.verdict} (${r.sent} sent, ${r.findings.length - r.sent} held)`);
        if (!reviews.length) console.log('  no reviews yet');
        return 0;
      }
      if (rest[0] === 'skip') {
        await ensureDaemon();
        const r = await call<{ waived: number }>('cli_review_skip', { cwd });
        console.log(r.waived ? `review waived for ${r.waived} change(s); commits will pass the gate` : 'nothing to waive: no builder has uncommitted changes recorded');
        return 0;
      }
      if (!rest.length || rest[0] === 'now') {
        await ensureDaemon();
        const r = await call<{ started: boolean; reason?: string; builder?: string; reviewer?: string }>('cli_review', { cwd });
        console.log(r.started ? `sent ${r.builder}'s last change to ${r.reviewer}` : `no review started: ${r.reason}`);
        return r.started ? 0 : 1;
      }
      process.stderr.write('usage: zrun review [now|status|skip|off|on|auto|commit]\n');
      return 1;
    }
    case 'init': {
      console.log('zrun stores and changes the following:');
      for (const i of footprint(cwd).items) console.log(`  ${i.where}\n      ${i.what}`);
      if (!rest.includes('--yes') && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const yes = await new Promise<boolean>((r) => rl.question('\nCreate .zrun/ in this project? [Y/n] ', (a) => (rl.close(), r(!/^n/i.test(a.trim())))));
        if (!yes) return (console.log('nothing created'), 0);
      }
      fs.mkdirSync(path.join(projectRoot(cwd), '.zrun'), { recursive: true });
      console.log('\ncreated .zrun/. Undo everything with "zrun uninstall --all".');
      return 0;
    }
    case 'gateway': {
      if (rest[0] !== 'serve') { process.stderr.write('usage: zrun gateway serve [--port N] [--host H] [--token T]\n'); return 1; }
      const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
      const host = flag('--host') ?? '127.0.0.1';
      const supplied = flag('--token') ?? process.env.ZRUN_GATEWAY_TOKEN;
      const token = supplied ?? (await import('node:crypto')).randomBytes(24).toString('base64url');
      const { startGateway } = await import('./gateway/server.js');
      const { FileStore } = await import('./storage/store.js');
      const { MemoryLeaseStore } = await import('./storage/lease.js');
      const store = new FileStore(path.join(dataDir(), 'gateway.json'));
      let g;
      try { g = await startGateway({ store, leases: new MemoryLeaseStore(), token, host, port: Number(flag('--port') ?? 8787) }); }
      catch (e) { process.stderr.write(`zrun: ${e instanceof Error ? e.message : String(e)}\n`); return 1; }
      console.log(`zrun gateway listening on ${g.url}${supplied ? '' : `\ntoken (shown once): ${token}`}\nclients send "Authorization: Bearer <token>". Ctrl-C to stop.`);
      await new Promise<void>((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
      store.flush();
      await g.close();
      return 0;
    }
    case 'doctor': {
      const checks = await doctor(cwd);
      console.log('zrun doctor\n' + renderChecks(checks));
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    }
    case 'uninstall': {
      const all = rest.includes('--all');
      const project = rest.includes('--project');
      if (all && !rest.includes('--yes') && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const yes = await new Promise<boolean>((r) => rl.question('Delete zrun settings, working state, notes, review records and transcripts for ALL projects, and stop the daemon? [y/N] ', (a) => (rl.close(), r(/^y/i.test(a.trim())))));
        if (!yes) return (console.log('nothing removed'), 0);
      } else if (all && !rest.includes('--yes')) {
        process.stderr.write('zrun: --all deletes data for every project; add --yes to confirm\n');
        return 1;
      }
      const r = await uninstall(cwd, { project, all });
      console.log(r.blocksRemoved.length ? `removed zrun blocks from: ${r.blocksRemoved.join(', ')}` : 'no zrun blocks left in CLAUDE.md or AGENTS.md');
      if (r.projectDirRemoved) console.log('removed .zrun/ from this project');
      if (r.dataRemoved) console.log('removed zrun data and stopped the daemon' + (r.daemonStopped ? '' : ' (it was not running)'));
      if (!project && !all) console.log('to also remove project settings: zrun uninstall --project; everything: zrun uninstall --all');
      return 0;
    }
    case 'status':
    case 'claims': {
      if (rest.includes('--watch')) {
        for (;;) {
          process.stdout.write('\x1b[2J\x1b[H');
          await main([cmd]);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      if (!(await daemonAlive())) {
        console.log('daemon not running (no active sessions)');
        return 0;
      }
      const s = await call<any>('cli_status', { cwd });
      console.log(`project: ${s.root}`);
      console.log(`agents: ${s.agents.length ? s.agents.map((a: any) => a.label).join(', ') : 'none'}`);
      console.log('claims:');
      if (!s.claims.length) console.log('  none');
      for (const c of s.claims) console.log(`  ${c.pattern}  ${c.owner}${c.intent ? ` (${c.intent})` : ''}  ${ago(c.expiresAt)} left`);
      if (cmd === 'status') {
        console.log(s.working_state ? `state: v${s.working_state.version} by ${s.working_state.by}\n${s.working_state.text}` : 'state: none');
        if (s.notes.length) {
          console.log('notes:');
          for (const n of s.notes) console.log(`  ${n.author}: ${n.text}`);
        }
      }
      return 0;
    }
    case 'release': {
      await ensureDaemon();
      const r = await call<{ released: number }>('cli_release', { cwd, pattern: rest[0] });
      console.log(`released ${r.released} claim(s)`);
      return 0;
    }
    case 'note': {
      await ensureDaemon();
      if (!rest.length) return (process.stderr.write('usage: zrun note <text>\n'), 1);
      await call('cli_note', { cwd, text: rest.join(' ') });
      console.log('note posted');
      return 0;
    }
    case 'brief': {
      await ensureDaemon();
      const v = rest.join(' ');
      if (!v) return (process.stderr.write('usage: zrun brief <text|@file>\n'), 1);
      await call('cli_brief_set', { cwd, brief: v.startsWith('@') ? fs.readFileSync(v.slice(1), 'utf8') : v });
      console.log('brief saved');
      return 0;
    }
    case 'state': {
      await ensureDaemon();
      const r = await call<any>('cli_state', { cwd });
      console.log(r.current ? JSON.stringify(r.current, null, 2) : 'no working state yet');
      return 0;
    }
    case '--version':
    case '-v':
    case 'version': {
      console.log(version());
      return 0;
    }
    default: {
      if (cmd && cmd !== 'help' && cmd !== '--help') {
        // a typo gets a pointer, not the whole help text
        const names = [...HELP.matchAll(/^ {2}zrun (\S+)/gm)].map((m) => m[1]!).filter((n) => /^[a-z-]+$/.test(n));
        const near = names.filter((n) => editDistance(cmd, n) <= 2).sort((a, b) => editDistance(cmd, a) - editDistance(cmd, b))[0];
        process.stderr.write(`zrun: unknown command "${cmd}".${near ? ` Did you mean "${near}"?` : ''} Run "zrun help" for the list.\n`);
        return 1;
      }
      process.stdout.write(HELP);
      return 0;
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`zrun: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
