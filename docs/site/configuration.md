---
title: Configuration
description: Every setting, how to change it, and precedence.
---
# Configuration

`zrun config show`, `zrun config get <key>`, `zrun config set <key> <value> [--project]`. Precedence: environment, project (`.zrun/`), global, defaults.

| Key | Meaning |
| --- | --- |
| review.mode | off, manual, turn, commit, auto |
| review.reviewer | which agent reviews |
| review.strictness | how picky the reviewer is |
| review.commitGate | block commits until approved |
| review.wake | wake an idle builder with findings |
| review.pane | show the reviewer in a pane |
| review.minLines | skip review under this size |
| review.maxRounds | rounds before escalating to you |
| review.maxPerHour | review rate cap |
| review.risk | auto: skip tester and review for small docs or styling changes; high-risk changes always wait for you. off: treat every change alike |
| tester.mode | off or auto |
| tester.maxRounds | tester rounds before escalating |
| review.model | model for the reviewer session (a Claude model alias such as sonnet or haiku, or a full name); empty = Claude Code's default |
| tester.model | model for the tester session, as review.model |
| helpers.tools | default: reviewer and tester get Claude Code's full built-in tool set. lean: a small set (reviewer: Read, Grep, Glob, Bash; tester also Edit, Write), which shortens the prompt each call re-sends |
| helpers.lean | on (default): reviewer and tester load only zrun's own MCP server, which shrinks the prompt each call re-sends. off: they load all your MCP servers |
| notify.mode | how you are told things need you |
| workspace.mode | when builders get workspaces |
| workspace.integrate | auto, suggest or manual landing |
| workspace.gate | auto-gate with 2+ workspaces |
| workspace.sync | sync workspace with base at turn start |
| workspace.maxFiles | auto-landing file limit (12) |
| workspace.maxLines | auto-landing line limit (400) |
