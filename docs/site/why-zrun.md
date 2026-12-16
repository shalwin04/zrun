---
title: Why zrun
description: How zrun differs from pi, oh-my-pi, workspace managers and the agents' own features, and when not to use it.
---
# Why zrun

zrun is not another coding agent and not another pane manager. It is the layer around the agents you already use (Claude Code, Codex) that makes their work checked, coordinated and safe to land. Most tools people compare it with sit in a different layer, so the honest answer to "why zrun instead of X" is usually "they do different jobs, and you may want both".

## Three layers

| Layer | What it does | Examples |
|---|---|---|
| Agent loop | Owns the model loop, tools, context and edits | pi, oh-my-pi (omp), Claude Code, Codex CLI |
| Workspace and UI | Runs several agents side by side: worktrees, panes, diffs, PRs | Conductor, Claude Squad, Vibe Kanban, T3 Code, herdr |
| Outer harness | Wraps the agents you already run: gates, coordination, handoff, receipts | zrun |

zrun lives in the third layer. It does not replace the first two. It runs Claude Code or Codex as they are, in the terminal UI you already know, and adds what neither the loop nor the pane manager enforces.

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

They are agent loops. They decide how a model reads and edits code. They deliberately leave "is the result good" and "do two agents collide" to you. zrun answers those, and it does not care which loop produced the change. Today zrun wraps Claude Code and Codex; wrapping pi or omp is on the [roadmap](/docs/roadmap) once their extension hooks are checked.

Pick pi or omp if your main need is a lean, hackable agent loop or a model-agnostic terminal agent. Pick zrun if your main need is that several agents' work is verified and lands cleanly. They are not exclusive.

## Versus Conductor, Claude Squad, Vibe Kanban and similar

These run many agents in parallel, one git worktree each, with a UI to watch and review them. That solves isolation and visibility. Merge decisions, conflict handling and "did anything actually pass" mostly stay with you. zrun uses worktrees too, then adds the enforcement and coordination above, and keeps the terminal and your normal agent UI.

Pick one of those if you want a polished visual workspace for parallel agents (some are Mac-only apps; some are AGPL, which matters for embedding). Pick zrun if you want the gates and the landing flow, and are happy in a terminal.

## Versus the agents' own features

Claude Code has worktrees, subagents and agent teams. Those are within one vendor's agent. zrun is neutral across Claude Code and Codex, and its review and test helpers are separate sessions, so the model that wrote the change does not grade itself.

## Where zrun is not the right choice

- You want one agent, one task, no process. A plain agent is lighter.
- You want a graphical workspace more than enforcement.
- You need a sandbox. Worktrees and the command guard are not isolation; see [Sandbox and containers](/docs/sandbox).
- You want a new agent loop or a custom editing tool. That is pi or omp territory.
- Extra helper sessions cost tokens. On small tasks the pipeline can cost more than it saves; the autonomy levels let you turn it down.

## Where this is going

The agent loop stays yours to choose. We plan to make it cheaper to run helpers (headless reviewers and testers), to talk to agents over their own protocols rather than only terminal hooks, and later to offer an optional zrun-owned loop for cheap helper models. See the [roadmap](/docs/roadmap).

zrun is in beta. Comparisons here reflect public descriptions of other projects at the time of writing; check their own docs for current details.
