---
title: Environment variables
description: Variables zrun reads and sets.
---
# Environment variables

| Variable | Purpose |
| --- | --- |
| ZRUN_HOME | data directory |
| ZRUN_SOCKET | daemon socket path |
| ZRUN_TMUX_SOCKET | tmux socket to use |
| ZRUN_TOKEN | session token (set for agents) |
| ZRUN_NO_SETUP | skip first-run setup |
| ZRUN_REVIEW | override review mode |
| ZRUN_AGENT_ARGS | extra flags for every agent launch |
| ZRUN_HOOK_DUMP | debug: append hook payloads to a file |
| ZRUN_GATEWAY_TOKEN | bearer token for `zrun gateway serve` (otherwise one is generated and shown once) |
| ZRUN_WORKSPACE | set inside a workspace agent |
| ZRUN_WORKSPACE_INDEX | workspace number; `PORT` defaults to 3000+10*index |
