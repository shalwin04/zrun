---
title: Install
description: Requirements and installation.
---
# Install

Requirements: Node 20 or newer, git, and tmux 3.2+ for the multiplexer.

```bash
npm install -g @zlock/zrun
zrun doctor
```

`zrun doctor` checks tmux, agents, permissions and leftovers, and warns when Claude Code is older than 2.1.345 (older versions can drop prompts zrun pastes into a pane). `zrun uninstall` removes zrun's blocks; `--all` also deletes its data.
