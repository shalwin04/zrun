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
| ZRUN_GATEWAY_TOKEN | bearer token for `zrun gateway serve` (otherwise one is generated and shown once), and the token a daemon uses to reach it |
| ZRUN_GATEWAY_URL | point this machine's daemon at a gateway to share notes, working state and the brief |
| ZRUN_GATEWAY_PROJECT | the shared project name (the same on every machine; local project ids differ by path) |
| ZRUN_WORKSPACE | set inside a workspace agent |
| ZRUN_WORKSPACE_INDEX | workspace number; `PORT` defaults to 3000+10*index |
| ZRUN_SITE | this machine's name in shared claims (default `user@hostname`); other machines label your claims with this name |
| ZRUN_API_KEY | API key for `zrun code` with any provider or endpoint (overrides `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`) |
| ZRUN_CODE_MODEL | default model for `zrun code` when `--model` is not given |
| OPENROUTER_API_KEY | API key for `zrun code --provider openrouter` |
| GEMINI_API_KEY | API key for `zrun code --provider gemini` (`GOOGLE_API_KEY` also works) |
