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

Codex gets the same hooks as Claude (prompt, edits through `apply_patch`, shell, stop), passed on each launch so nothing is written to your config. Codex asks you to trust hook definitions once: when it prints a warning about hooks needing review, open `/hooks` and trust the zrun ones (they never change between launches). Until they are trusted, zrun falls back to reading the Codex pane ("esc to interrupt" means busy) and its workspace to find where a turn starts and ends, but it cannot block an edit or run the per-turn checks. zrun's own MCP tools are approved for you, so Codex stops asking about each call.

Add a second builder with `zrun spawn builder claude`; it gets its own workspace. Press `l` on the board to land a workspace, or let it land automatically.
