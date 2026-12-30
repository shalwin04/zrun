---
title: Why zrun
description: How zrun differs from pi, oh-my-pi, workspace managers and the agents' own features, and when not to use it.
---
# Why zrun

zrun is not another pane manager. Its main job is the layer around the agents you already use (Claude Code, Codex): making their work checked, coordinated and safe to land. Since 0.4 it also ships an agent loop of its own, `zrun code`, built on the same ideas. Most tools people compare it with sit in one layer, so the honest answer to "why zrun instead of X" is usually "they do different jobs, and you may want both".

## Three layers

| Layer | What it does | Examples |
|---|---|---|
| Agent loop | Owns the model loop, tools, context and edits | pi, oh-my-pi (omp), Claude Code, Codex CLI |
| Workspace and UI | Runs several agents side by side: worktrees, panes, diffs, PRs | Conductor, Claude Squad, Vibe Kanban, T3 Code, herdr |
| Outer harness | Wraps the agents you already run: gates, coordination, handoff, receipts | zrun |

zrun lives mainly in the third layer. It runs Claude Code or Codex as they are, in the terminal UI you already know, and adds what neither the loop nor the pane manager enforces. `zrun code` is a loop of its own for when you want that discipline built in; it is young, and you do not need it to use the rest.

## What zrun adds

- **A pipeline that blocks.** Checks, then tests, then review, enforced when the agent tries to finish a turn and again at commit, with retries and a receipt per change. Not a suggestion in a prompt.
- **Baseline-aware checks.** Failures that already existed are not blamed on the agent.
- **Coordination between live agents.** Claims, announced intent, overlap warnings, directed notes that wake an idle agent.
- **Landing that is safe by default.** A workspace per builder, `zrun integrate` merges locally with a scratch merge and checks first, auto-landing has a complexity guard, and zrun never pushes.
- **Handoff.** Move a task from Claude to Codex (or back) with its working state.
- **A board.** Everything that needs you has one key.
- **Humans win.** If you edit or stop an agent, zrun yields.

## Versus pi and oh-my-pi

pi is a minimal terminal agent: four tools (read, write, edit, bash), a very short system prompt, extensions in TypeScript, MIT licensed. omp (oh-my-pi) is a fork that goes the other way and builds IDE features into the agent: hash-anchored edits, LSP, a debugger, subagents.

They are agent loops. They decide how a model reads and edits code, and they deliberately leave "is the result good" and "do two agents collide" to you. `zrun code` is also a loop, so here zrun does compete, on a different bet: the loop ends when a check you name passes or a budget stops it, it asks before risky actions, runs commands in a sandbox, keeps to a scope you give it, and can hand parts of a task to sub-agents that work in worktrees of their own and merge back when the check passes. pi and omp are further ahead on lean design, editing ergonomics (omp), language-server support and community. `zrun code` has not been measured against a public benchmark and has seen little live-model use; treat it as early. Wrapping pi or omp under the zrun pipeline is on the [roadmap](/docs/roadmap) once their extension hooks are checked.

Pick pi or omp if your main need is a lean, hackable agent loop. Pick zrun if your main need is that several agents' work is verified and lands cleanly, whichever loop produced it. They are not exclusive.

## Versus Conductor, Claude Squad, Vibe Kanban and similar

These run many agents in parallel, one git worktree each, with a UI to watch and review them. That solves isolation and visibility. Merge decisions, conflict handling and "did anything actually pass" mostly stay with you. zrun uses worktrees too, then adds the enforcement and coordination above, and keeps the terminal and your normal agent UI.

Pick one of those if you want a polished visual workspace for parallel agents (some are Mac-only apps; some are AGPL, which matters for embedding). Pick zrun if you want the gates and the landing flow, and are happy in a terminal.

## Versus the agents' own features

Claude Code has worktrees, subagents and agent teams (experimental). Those are within one vendor's agent, and its documentation tells you to split files between teammates yourself. zrun is neutral across Claude Code and Codex, and its review and test helpers are separate sessions, so the model that wrote the change does not grade itself.

## Where zrun is not the right choice

- You want one agent, one task, no process. A plain agent is lighter.
- You want a graphical workspace more than enforcement.
- You need a sandbox. Worktrees and the command guard are not isolation; see [Sandbox and containers](/docs/sandbox).
- You want a hackable, minimal agent loop or a custom editing tool today. That is pi or omp territory; `zrun code` is not there yet.
- Extra helper sessions cost tokens. On small tasks the pipeline can cost more than it saves; the autonomy levels let you turn it down.

## Where this is going

The aim is a harness you can leave running because it is governed: every run ends against a check you wrote, within a budget and a scope, and several agents share one project without stepping on each other. The agents you already use stay supported; `zrun code` grows beside them. Next are measured results (repeated runs, paired comparisons), a chat mode, more providers and models, and editor support. See the [roadmap](/docs/roadmap).

zrun is pre-1.0. Comparisons here reflect public descriptions of other projects at the time of writing; check their own docs for current details.
