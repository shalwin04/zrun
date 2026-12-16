# Changelog

## 0.1.0-beta.2

- `zrun doctor` warns when Claude Code is older than 2.1.345 (older versions can drop pasted prompts) and shows Codex as available when found.
- The board shows the risk rating (medium, high) on builder rows and in receipts.
- Docs: `npm run docs:sync` checks that the changelog, README, roadmap and docs site agree (maintainers).

## 0.1.0-beta.1

First public beta. Coordination, harness (checks, checkpoints, budgets, risk gating), reviewer and tester agents, git workspaces with automatic landing, cost accounting, handoff, board, and user docs.

Codex builders (per-launch hooks, token usage), reviewer disagreement hold, human-stopped endings, and an experimental reference gateway with daemon sync of notes, brief and state.

Known limits: file claims are not shared between machines; Codex support is newer than Claude Code's; cost is an estimate; zrun is not a sandbox.
