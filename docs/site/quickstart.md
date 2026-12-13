---
title: Quickstart
description: Run your first coordinated agent session in a few minutes.
---
# Quickstart

```bash
cd your-project
zrun          # board + agents in a tmux session (same as `zrun term`)
```

First use asks a few review settings (`zrun setup` reruns it). Then:

```bash
zrun term claude codex     # two agents side by side
zrun spawn reviewer        # a read-only reviewer pane
zrun status                # agents, claims, state, notes
zrun note "use pnpm, not npm"
```

Codex has no hooks, so zrun reads its pane ("esc to interrupt" means busy) and its workspace: a Codex turn starts when it turns busy and ends after a few quiet seconds, and the files it changed in between go through the same tests and review as a Claude turn. It cannot block a Codex edit or run the per-turn checks.

Add a second builder with `zrun spawn builder claude`; it gets its own workspace. Press `l` on the board to land a workspace, or let it land automatically.
