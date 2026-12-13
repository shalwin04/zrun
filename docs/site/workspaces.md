---
title: Workspaces and landing
description: Several builders at once, and how their work lands.
---
# Workspaces and landing

```bash
zrun workspace list | new <name> | path <name> | sync <name> | prune | rm <name>
zrun integrate [workspace] [--commit] [--check] [--auto] [--json]
```

With no argument `integrate` lands every workspace with changes. `--auto` refuses to merge complex changes (more than `workspace.maxFiles` files or `workspace.maxLines` lines, or overlap with the base) and flags them for you instead.

With `workspace.integrate auto` the daemon lands idle builders whose latest turn passed its gates; the board shows a LANDING block (ready, merging, landed, needs-you, blocked). On the board: `l` land, `v` see why it is blocked, `p` prune, `m` open another builder.

Workspaces auto-sync with the base at turn start (`workspace.sync`). Two or more builder workspaces switch review to `gated` (`workspace.gate auto`).

If a workspace conflicts with something another workspace landed first, the base is left untouched and the builder is told to merge the base into its workspace and resolve the conflict, keeping both sides' intent. It then goes through the gates again and lands. After two tries the board asks you (`v` shows the conflict).

When both sides changed the same file, zrun looks at which functions each touched. Different functions merge and the checks on the merged result decide; the same function, or a file type it cannot read, is held for you (the board names the function). Changelogs and `.gitignore` keep both sides' lines. A lockfile conflict is never merged by hand: merge the base into the workspace, then reinstall.
