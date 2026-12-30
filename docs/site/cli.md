---
title: CLI reference
description: Every zrun command.
---
# CLI reference

```
zrun run <claude|codex> [agent args]
zrun run code [--workspace[=name]] "<task>" [zrun code options]
zrun handoff <claude|codex> [--print|--pane]
zrun term [claude] [codex] | zrun term stop
zrun spawn <builder|reviewer|tester> [claude]
zrun spawn code "<task>" [zrun code options]
zrun test
zrun up [claude] [codex]
zrun ps / zrun kill <pid>|--all
zrun status
zrun claims
zrun release [path]
zrun note <text>
zrun brief <text|@file>
zrun state
zrun code "<task>" --model <m> [--check "<cmd>"] [--provider anthropic|openai|gemini|openrouter|ollama] [--base-url U]
zrun setup [--yes]
zrun config [show|get|set|review|tester|notify]  (--project for this project only)
zrun tester <off|auto>
zrun review <off|on|auto|commit>
zrun workspace [list|new|path|sync|prune|rm] <name>   (alias: ws)
zrun integrate [workspace] [--commit] [--check] [--auto] [--json]
zrun autonomy [supervised|gated|autonomous]
zrun receipts
zrun ui [--port N] [--no-open]
zrun board [--files]
zrun report [7d|24h] [--json]
zrun harness [init|check|show]
zrun task "goal" [--allow g] [--done t] [--max-turns n]
zrun checkpoints / zrun rewind <id> [--apply]
zrun init
zrun gateway serve [--port N] [--host H] [--token T]
zrun doctor
zrun uninstall [--project|--all]
zrun daemon <start|stop|status|run>
```

Run `zrun` with no arguments for the multiplexer. `zrun spawn claude` is shorthand for a builder.
