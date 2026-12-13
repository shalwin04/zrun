---
title: How it works
description: The daemon, hooks, MCP tools and the turn loop.
---
# How it works

A per-user daemon listens on an owner-only Unix socket (JSON-line RPC, per-session tokens). Agents are wrapped by `zrun run`, which installs hooks and an MCP server for that session.

Each turn: the prompt hook adds context (brief, notes, overlaps); the agent works and announces edits; at turn end the harness runs checks, takes a checkpoint under `refs/zlock/ckpt/*` and writes a receipt. Then the tester (if on) and reviewer judge the change. The gateway of truth is your repo plus `.zrun/`; nothing leaves your machine.
