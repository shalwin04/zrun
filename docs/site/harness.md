---
title: Harness policy
description: Checks, protected paths and limits in .zrun/harness.json.
---
# Harness policy

`zrun harness init` writes `.zrun/harness.json`.

| Field | Meaning |
| --- | --- |
| checks | commands to run, on `turn`, `commit` or `both` |
| gateRetries | how many times a failing gate sends the agent back |
| protectedPaths | files agents may not change |
| testPaths | where tests live |
| guardDestructive, blockedCommands | refuse dangerous shell commands |
| maxTurns, maxMinutes | task budget |
| testCommand | the command that runs the tests; used to check that the tester's new tests fail without the change (default: the check named like "test") |
| maxUsd, maxTokens | spend cap per builder, helpers' work on its changes included; past it edits are refused and the developer decides (estimates from transcripts) |

`zrun task "goal" --allow <glob> --done <test> --max-turns n` scopes one task. `zrun harness check` runs the policy now.

## Risk

Each change is rated low, medium or high. Low (a small docs or styling edit) needs checks only. High (touches package files, config, auth or secrets, deletes files, is large, or trips a reward-hack flag) never lands by itself: the board asks you. Everything else gets the tester and reviewer as configured. Turn it off with `review.risk off`.

When the reviewer approves but something else disagrees (the new tests also pass without the change, or the diff skips, deletes or mutes tests), the change is held for you instead of landing, and `zrun report` counts it. When the builder and reviewer are different models (a Codex change reviewed by Claude), the receipt says so. If you interrupt an agent or close its pane mid-turn, `zrun report` counts the change as stopped by you; the half-done work is not sent to the tester or reviewer.

## Weak tests

When the tester's new tests also pass on the code from before the change, they do not exercise it. zrun says so on the board and tells the reviewer.
