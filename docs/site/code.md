---
title: zrun code
description: The built-in coding agent loop (early, API key only).
---
# zrun code

`zrun code` is zrun's own coding agent loop. It is early and separate from the pipeline: the pipeline drives Claude Code and Codex with their own logins, while `zrun code` talks to a model API directly with your key.

```
zrun code "fix the failing parser test" --model <model> --check "npm test"
```

## What is different

- **The contract decides when it is done.** With `--check "<command>"`, the run only counts as passed when the command exits 0. If the model says it is finished but the check fails, the failure is sent back and the run continues, up to a limit.
- **Budgets are hard stops.** `--max-calls`, `--max-tokens` and `--max-minutes` end the run with a clear reason instead of burning money.
- **Parallel reads.** When the model asks for several reads, greps or finds in one response they run at the same time (up to four); anything that changes files or runs a command goes one at a time, in order. The prompt tells the model to batch independent lookups.
- **Teams of agents.** With `--zrun`, zrun code joins the project's zrun session like Claude Code or Codex do: it asks the daemon before it edits (a file another agent holds is refused, with the holder named, so the model works on something else), records the files it reads and edits, receives what other agents did or said as a note on its tool results, and releases its claims when the run ends. The turn is recorded with the task (so the board shows what it was asked and a checkpoint is taken), the other agents are told, and checks, tests and review run after the turn as for any builder. A permission question to you shows on the board as "asks: ..." until you answer. `zrun run code "<task>"` does all of this in one step: it creates a workspace (a git worktree of its own, unless workspaces are off), joins the session, and runs the loop in that pane; `zrun spawn` and the board treat it like the other builders. **Scopes.** `--scope src/auth,tests/auth` reserves those paths before the run starts. zrun checks what other agents reserved, what they are editing right now, and what unlanded workspaces have already changed (those would conflict when they land); if anything overlaps, the run does not start and says who is in the way (`--force-scope` starts anyway). Other agents see the scope in their context, and inside the run an edit outside it is refused. The scope is released when the turn ends. A shell command can still write anywhere the sandbox allows, so the scope guards edits made with the file tools, not everything. If zrun cannot be reached, the run stops before starting; if it drops during the run, the agent carries on (coordination never breaks the agent).
- **Workers.** With `--workers` the agent gets a `worker` tool for independent parts of a task. Each call names a task and a scope (the files or folders the worker may change). The worker runs its own conversation in a git worktree of its own, from the last commit, so it does not see your uncommitted changes. Several worker calls in one response run at the same time (up to 3), and scopes that overlap are refused. When a worker finishes, its work is merged into the checkout the agent works in if the contract (`--check`) passes and no file outside its scope changed, by any means, including shell commands. Otherwise nothing is merged, and its branch and folder are kept, with the reason in the result. Its model calls count against the run's budget. zrun never pushes. Early: not yet measured against doing the same work in one agent.
- **Machine mode.** `zrun code --json` writes JSON lines on stdout (text, tool calls, token usage, permission questions, the end) and reads answers and new instructions as JSON lines on stdin, so a GUI, terminal multiplexer, editor or script can drive it. Questions the wrapper cannot answer (stdin closed) count as no. The full schema is in the architecture docs (`code-protocol.md`).
- **MCP tools without the prompt bloat.** Servers listed in `.zrun/mcp.json` or `.mcp.json` (`{"mcpServers": {"name": {"command", "args", "env"}}}`, stdio) are started with the run. Their tools are not put in the prompt: the model has two tools, `tool_search` (find a tool by what it does, returns the schema) and `tool_call` (run it), so fifty tools cost the same as none. Each MCP call asks first (`--allow mcp` approves them for the run). A server that fails to start is reported and skipped. `--no-mcp` turns this off.
- **Skills.** Short guides in `.zrun/skills/<name>/SKILL.md` (also `.claude/skills`, in the project and your home folder) are offered by name and one-line description; the model loads the full instructions with the `skill` tool only when the task matches, and can read files bundled with the skill. `--no-skills` turns this off.
- **Read-only helpers.** The model can hand a question to a helper (`delegate`) that can only read (`find`, `grep`, `read`). The helper runs its own short conversation, so the files it opens never fill the main one: only a short answer comes back. Several helpers can run at once, their model calls count against the same budget, and helpers do not start helpers. `--no-delegate` turns it off.
- **Commands run in a sandbox.** On macOS (Seatbelt) and Linux (bubblewrap) the model's shell commands can write only inside the project, temp folders and package caches, cannot read `~/.ssh`, `~/.aws` and similar credentials, and reach the network only through a local filter that allows package registries (npm, PyPI, crates.io, rubygems) and git hosts (GitHub, GitLab, Bitbucket). `--allow-net host,...` adds hosts. On Linux the commands have no network at all, and a command you approve (an install, a push, a new host) gets it for that call. `--sandbox off|auto|strict` (default `auto`: use it where available and say so; `strict` refuses to run without it). Inside a throwaway container (`--allow-outside`) the container is the sandbox and this is skipped. Windows has no sandbox yet.
- **It asks before it does anything risky.** Installing packages, `sudo`, `git push` and publish commands, contacting hosts that are not package registries or git hosts, reading `.env` or `~/.ssh`, deleting folders other than build output, and touching paths outside the project all stop and ask on the terminal: `[y]es / [a]lways <kind> this run / [n]o`. A "no" goes back to the model as a normal result so it can work another way. Some things are never allowed, whatever you pass (deleting the root or home folder, writing to disk devices, piping a download into a shell). With no terminal (CI, scripts) a question counts as a no unless you approve the kind up front: `--allow install,net,...` (or `all`), and `--allow-net host,...` adds hosts. `--allow-outside`, meant for throwaway containers, skips the questions.
- **Stuck runs end.** The same tool call repeated several times in a row ends the run as stuck. So does a run of similar failing attempts with nothing changed in between (the same command with small variations): the model gets a nudge on the fourth failure, to stop varying and try something different, and the run ends if it reaches eight. Editing a file or running a command that writes one starts a fresh count.
- **Live output and clean stop.** Replies stream as they arrive: the model's text and the name of each tool it calls show on stderr while it works (`--no-stream` waits for whole replies instead). A request that stalls (no data for two minutes) or drops half-way is tried again, and a request with no answer after five minutes is given up on. Ctrl-C once stops cleanly: the request is cancelled, running commands and background jobs are killed, and the receipt prints (exit code 130). Ctrl-C twice quits at once.
- **Edits are checked and cheap.** `write` creates or overwrites a file (no shell heredocs), `replace` swaps exact text for new text and refuses when the old text is missing or matches more than once, and the line-range `edit` applies only if the lines still match the hashes the model read (`read` shows hashes only when asked with `hashes:true`, since they cost tokens). `grep` and `find` take a folder, a glob, a result limit, and context lines, and cut very long lines.
- **Output is capped.** Long tool output keeps its head and tail, and the history is trimmed once it grows past `--context` tokens (default 60000). The size is the provider's own count of the last request when it reports one, so hidden costs such as Gemini thought signatures are included. Trimming goes in steps: old tool output is stubbed, then old tool calls become one plain line each (arguments cut, signatures dropped), then a plain ledger of files read, files edited and commands run replaces the old history.
- **The contract is checked before the run.** If `--check` already fails, you see the failure at once and the model is told, so a contract that cannot pass (for example a missing `npm test` script) is caught in the first call instead of the twentieth.
- **Long commands do not wedge the run.** A shell command is stopped after two minutes by default, together with everything it started, and the model is told how to ask for more (`timeout_seconds`, up to 30 minutes, never past `--max-minutes`). It can also start a command in the background and check on it with the `job` tool instead of polling with `sleep`. Background jobs are stopped when the run ends.
- **The model starts oriented.** Before the first call, zrun gathers an environment snapshot (OS, which tools are installed with their versions, project files, `package.json` scripts, git state) and sends it with the task, so the model does not spend its first calls on `which` and `--version`. `--no-env` turns it off.
- **No unprompted installs.** Package installs and `sudo` are refused unless you pass `--allow-outside`, which is meant for throwaway containers.
- **Plan and resume.** For long tasks the model keeps a plan with the `todo` tool; the plan and its notes survive context trimming. Every run is logged as it goes, so a run that was killed, crashed or hit a budget can be continued with `zrun code --resume <log|last> [new instruction]`: the conversation, notes and plan are rebuilt from the log, and a command that was cut off mid-way is marked as interrupted so the model runs it again if needed. Logs recorded by older versions have no start record and cannot be resumed.
- **Runs can be read back.** `zrun code inspect last` prints one line per model call and tool result. `zrun code inspect --tokens last` prints, for each request, how many characters went to the system prompt, tool definitions, task, replies, call arguments, provider metadata (such as Gemini thought signatures), and tool results, next to the tokens the provider billed.
- **Every run is recorded** as a JSONL event log that can be replayed without calling a model.

## Providers and keys

Keys come from the environment only: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), `OPENROUTER_API_KEY`, or `ZRUN_API_KEY` for any endpoint. `--provider gemini` uses Google's OpenAI-compatible endpoint. `--provider openrouter` and `--provider ollama` use those services' OpenAI-compatible endpoints; `--provider openai` with `--base-url` works with other compatible servers such as vLLM. The default is anthropic if its key is set, else gemini if its key is set, else openrouter if only its key is set, else openai. There is no subscription login in `zrun code`.

## Options

| Option | Meaning |
| --- | --- |
| `--model` | model id (or set `ZRUN_CODE_MODEL`) |
| `--base-url` | OpenAI-compatible endpoint |
| `--check` | contract command, exit 0 = passed |
| `--provider` | `anthropic`, `openai`, `gemini`, `openrouter` (key in `OPENROUTER_API_KEY`; models are named like `anthropic/claude-sonnet-4`) or `ollama` (local, no key); `--base-url` points the OpenAI-compatible ones elsewhere. In chat, `/model` and `/provider` switch mid-conversation |
| `--chat` | keep going after the first answer: a `>` prompt for the next message, no task needed. Lines typed while the agent works are added at its next step; `/stop` or Ctrl-C stops the turn (Ctrl-C at the prompt exits); permission questions are answered at the prompt; `/new`, `/cost`, `/log`, `/help`, `/exit`. With `--resume` the old conversation is the start. Not with `--json` |
| `--diagnose <cmd\|auto\|off>` | after each file change, run a fast check and show the model only the problems that are new since the run started. `auto` (the default) picks `tsc --noEmit` (needs a local `node_modules/.bin/tsc`), `cargo check` or `go build ./...`. A check slower than 30 s switches itself off for the run |
| `--verify` | before finishing, the model re-checks the task from the outside (one extra round of calls) |
| `--baseline` | if `--check` already fails before the run, pass when it fails no worse (same failures, nothing new) |
| `--max-calls`, `--max-tokens`, `--max-minutes` | budgets (60, 2000000, 30) |
| `--price` | dollars per million tokens, `in,out[,cacheRead[,cacheWrite]]`; shows the run's cost |
| `--max-cost` | stop when the spend reaches this many dollars (needs `--price`) |
| `--allow-outside` | file tools may touch any path; only for throwaway containers such as benchmark sandboxes |
| `--zrun` | join the zrun project session: file claims, notes from other agents |
| `--workers` | let the agent hand independent parts to workers (see below); needs a git repository |
| `--scope <paths>` | reserve files or folders (comma separated) before starting; implies `--zrun` |
| `--force-scope` | start even if the scope overlaps other work |
| `--json` | machine mode: JSON lines out on stdout, answers in on stdin |
| `--no-mcp` | do not start MCP servers |
| `--no-skills` | do not offer skills |
| `--no-delegate` | do not offer the read-only helper |
| `--sandbox` | `off`, `auto` (default) or `strict`: confine commands to the project, hide credentials, filter the network |
| `--allow` | approve kinds of action up front: install, sudo, net, publish, delete, secrets, outside, mcp, all |
| `--allow-net` | hosts reachable without asking (comma list or all) |
| `--resume` | continue from a log (`last` = most recent); words after it become a new instruction |
| `--context` | trim history above this many estimated tokens (0 = never) |
| `--cwd` | workspace directory |
| `--log` | event log file |
| `--system` | extra instructions, text or `@file` |

Exit code 0 means passed or done; 1 means the run ended on a budget, a stuck loop, a failing check or an error; 2 is a usage error.
