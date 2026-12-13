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

`zrun doctor` checks tmux, agents, permissions and leftovers. `zrun uninstall` removes zrun's blocks; `--all` also deletes its data.
