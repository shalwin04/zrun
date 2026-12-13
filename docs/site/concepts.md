---
title: Concepts
description: Sessions, claims, roles, workspaces and landing.
---
# Concepts

**Sessions and daemon.** One daemon per user; each agent is a session with a token.

**Claims.** An agent claims files before editing. Claims conflict only inside the same workspace. `zrun claims`, `zrun release`.

**Turns and checkpoints.** Every finished turn is snapshotted; `zrun rewind <id>` restores.

**Roles.** builder (writes code), reviewer (read-only, `submit_review`), tester (writes tests, `submit_tests`). Helpers have no turns of their own.

**Humans win.** Your edits and notes override agents. Edits made outside an agent are detected, never reverted.

**Workspaces.** A git worktree per builder at `<repo>-workspaces/<name>` on branch `zrun/<name>`. Dependencies (`node_modules`, `.venv`) are symlinked in.

**Landing.** Merge into your branch in a scratch copy, run project checks on the merged result, compare against the base (failures already on base don't block), then fast-forward. It never pushes.
