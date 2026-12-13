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

Add a second builder with `zrun spawn builder claude`; it gets its own workspace. Press `l` on the board to land a workspace, or let it land automatically.
