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

A single-file binary (no Node needed) is attached to each GitHub release for macOS and Linux. Download the archive for your platform, extract `zrun`, put it on your PATH, and run `zrun doctor`. On macOS, a downloaded binary is unsigned and Gatekeeper may block it: run `xattr -d com.apple.quarantine ./zrun` once. tmux and git are still required.

`zrun doctor` checks tmux, agents, permissions and leftovers, and warns when Claude Code is older than 2.1.345 (older versions can drop prompts zrun pastes into a pane). `zrun uninstall` removes zrun's blocks; `--all` also deletes its data.
