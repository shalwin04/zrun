---
title: The zrun app
description: A local app for projects, workspaces, agent threads, diffs and pull requests.
---
# The zrun app

`zrun ui` starts a local app in your browser. It is a control room for coding agents: every project, every workspace (a git worktree on its own branch), every thread (one agent run), with the diff, commit, push and pull request flow beside it.

```
zrun ui            # prints an address with an access token and opens it
zrun ui --port 4747 --no-open
```

The app runs on your machine only (127.0.0.1). The address carries a one-time token that is turned into a cookie; other sites and other host names are refused. Nothing is sent anywhere, and zrun never pushes unless you press the button.

## What you can do
- **Start a thread.** Describe the task, pick a workspace (the main checkout, an existing workspace, or a new one) and optional `zrun code` flags (model, budgets, `--allow`). The run is `zrun code` joined to your zrun session, so file claims and notes from other agents apply.
- **Follow it live.** Text, tool calls (one line each, open on click, open by default when they fail), token and cost totals. Questions the agent needs answered (installs, pushes, unlisted hosts, secrets) appear in the thread with Allow once, Always this run and Decline.
- **Talk to it.** Send an instruction while it works, or stop it. Runs keep going if you close the tab; if the app itself is stopped, unfinished runs are marked lost and can be resumed with `zrun code --resume`.
- **Review the change.** Changed files with additions and deletions against the base branch, a diff per file, uncommitted work, commits ahead.
- **Commit, push, open a pull request.** Each is an explicit button. Pull requests use the GitHub CLI (`gh`), which must be installed and signed in.

## Status
Early. It shows zrun code runs (full detail) and your git workspaces. Claude Code and Codex sessions, a review queue with checks evidence, and a desktop app are planned.
