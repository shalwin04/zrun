---
title: Introduction
description: What zrun is and the problem it solves.
---
# Introduction

`zrun` coordinates coding agents (Claude Code, Codex) working on one project. It is local-first: a small daemon on your machine, no account, no cloud.

It gives you four things:

- **Coordination**: agents announce what they edit; claims stop two agents overwriting each other.
- **Handoff**: continue the same work in another agent with the context intact.
- **Harness**: checks, protected paths and limits run on every turn, with a checkpoint to rewind to.
- **Review**: a reviewer (and optionally a tester) agent checks each change before you do. Humans always win.

With two or more builders, each gets its own git workspace and finished work lands on your branch automatically, after checks on the merged result.
