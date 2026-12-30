# Changelog

## Unreleased

- **Providers and model switching.** `--provider openrouter` (one `OPENROUTER_API_KEY`, many models) and `--provider ollama` (a local server, no key); with only an OpenRouter key set, it is chosen by default. In `--chat`, `/model <name>` and `/provider <name> [model]` switch between messages and keep the conversation (provider-specific data such as Gemini thought signatures is dropped from the history when you switch), and `/price in,out` changes the price used for cost. Not covered: subscription logins (Claude and ChatGPT plans in third-party tools depend on each provider's terms and are unverified), per-role models, fallbacks.
- **`zrun code --chat`.** A chat mode: no task needed, a `>` prompt, and the conversation carries from message to message. Type while the agent works to add a message it reads at its next step, `/stop` (or Ctrl-C) to stop the turn, answer permission questions at the same prompt; `/new`, `/cost`, `/log`, `/help`, `/exit`. Works with `--resume`, `--zrun` (each message is one turn on the board) and `--check` (the check runs after every turn). Line-based for now: no cursor editing or history.
- **`--diagnose`.** After each successful write, replace or edit, `zrun code` runs a fast project check (`tsc --noEmit`, `cargo check` or `go build`, picked automatically when installed; or your own command) and appends the problems that are new since the run started to the tool result, so type and compile errors are fixed in the next step rather than found by the test run. Problems that already existed are not shown; a check slower than 30 s turns itself off. Workers do not use it yet.
- **`--workers`.** A `worker` tool: independent parts of a task run as sub-agents that edit in a git worktree of their own, inside a scope, up to 3 at once. A worker's work is merged into the parent's tree when the contract passes and it changed nothing outside its scope (shell commands included); otherwise its branch is kept and the reason is reported. Early and unmeasured.
- **`zrun spawn code "<task>"`.** Opens `zrun code` as a builder in its own workspace in a new pane.
- **`zrun run code "<task>"`.** Starts `zrun code` as a builder in a workspace of its own and joins the session. The daemon records the task as the turn, takes the checkpoint, tells the other agents, and runs checks, tests and review after the turn; a permission question shows on the board ("asks: ...") while you decide.

- **`--scope <paths>`.** Reserve files or folders before a `zrun code --zrun` run starts. zrun refuses to start when another agent reserved or is editing them, or when an unlanded workspace has already changed them, and holds the run to its scope (edits outside are refused). `--force-scope` overrides.

## 0.4.0

`zrun code` grows from a loop into a governed agent: it streams, resumes, asks before risky actions, runs inside a sandbox, can be driven by other programs, and joins a zrun session so it shares claims with other agents. A first version of a local app, `zrun ui`, is included. Still 0.x: commands, config keys and file formats can change. Much of this has been tested with scripted providers and the real zrun daemon, but not yet widely with live models (see Known limits).

- **Streaming and cancel.** Replies stream for OpenAI-compatible endpoints (including Gemini) and Anthropic; `--no-stream` turns it off. Request timeouts, abortable retry backoff, one Ctrl-C stops cleanly, a second quits at once, and child processes are killed.
- **Long runs.** Context is sized from the provider's reported prompt tokens; old tool output is stubbed, then old calls become one text line, then a ledger keeps the facts. `zrun code inspect --tokens` shows where tokens went.
- **Faster, steadier tool use.** Independent read-only calls run in parallel (up to 4); `write` and `replace` tools; richer `grep` and `find`; optional read hashes; an environment snapshot on the first message; nudges and a stop for repeated similar failures.
- **Resume.** `--resume <log|last> [instruction]` rebuilds a run from its log; a `todo` tool keeps a plan that survives compaction.
- **Permissions.** Installs, `sudo`, network, publishing, deletes, secrets, paths outside the project and MCP calls are allow, ask or deny. `--allow` and `--allow-net` widen it. With nobody to ask, the answer is no.
- **Sandbox.** `--sandbox off|auto|strict` runs shell commands in a Seatbelt (macOS) or bubblewrap (Linux) sandbox with a registry and git-host allowlist. The bubblewrap path is verified on Linux; the macOS profile has not yet been tried on a Mac. There is no Windows sandbox and no per-host filtering on Linux yet.
- **Skills, helpers and MCP.** Skills from `.zrun/skills` and `.claude/skills`; a read-only `delegate` sub-agent that shares the run's budget; MCP servers over stdio, reached through `tool_search` and `tool_call` so their definitions do not fill the prompt.
- **Machine protocol.** `--json` streams events and accepts permission answers and messages on stdin (protocol v1, documented in `docs/architecture/code-protocol.md`).
- **Joins zrun.** `--zrun` registers the run with the zrun daemon: edits are checked against claims (the holder is named when refused), reads and edits are recorded, notes arrive between tool calls, and the turn ends cleanly. The board rows and workspace launch for zrun code are not built yet.
- **`zrun ui` (first cut).** A local web app on 127.0.0.1 with projects, workspaces and run threads, permission questions, per-file diffs, and commit, push and pull request buttons. It never pushes unless you press the button. The single-file binary does not include the app yet.
- Docs: new `zrun code` and app pages; protocol and loop architecture notes.
- Fix: the environment snapshot works on macOS (it used GNU `timeout`).

Known limits: not yet measured against a benchmark; live-model coverage is thin; the macOS sandbox profile and the web UI are unproven on real machines; the app shows `zrun code` runs only.

## 0.3.0

Adds `zrun code`, an early built-in coding agent loop, and cheaper reviewer and tester sessions. Still 0.x: commands, config keys and file formats can change.

- **`zrun code`.** A coding agent loop that talks to a model API directly with your key (Anthropic, OpenAI-compatible endpoints, and Gemini). The contract (`--check`) decides when it is done, budgets (calls, tokens, minutes, dollars) are hard stops, edits are hash-checked, tool output is capped, and every run is a replayable JSONL log (`zrun code inspect last`). `--baseline` passes a run whose check already failed when it fails no worse. `--verify` adds one outside re-check of the task before the run finishes. Installs and `sudo` are refused outside a container. A spending-cap or billing error from the provider stops the run at once instead of retrying. Early and experimental: API keys only, no subscription login.
- **Cheaper helpers.** `review.model` and `tester.model` choose a cheaper model for the reviewer and tester, `helpers.lean` keeps your other MCP servers out of helper sessions, and `helpers.tools` can restrict their tool set.
- Docs: `zrun code` page; Homebrew install instructions.
- Internal: Harbor adapter for Terminal-Bench in `eval/harbor/` (not part of the npm package). The release workflow publishes to npm independently of the binary builds.

## 0.2.0

First release published as stable (the `latest` tag). Still 0.x: the CLI, config keys and `.zrun/` file formats can change between minor versions, Codex support is newer than Claude Code's, and the gateway is experimental.

- **Claims across machines.** File claims are now leases. With the reference gateway configured (`ZRUN_GATEWAY_URL`, `ZRUN_GATEWAY_PROJECT`), other machines' claims show on the board labelled with the machine (`ZRUN_SITE`, default `user@hostname`) and announcing intent on an overlapping file warns. Cross-machine claims are presence, not locks: each machine has its own checkout, and conflicts are resolved at landing.
- **Single-file binary.** `npm run build:binary` builds a self-contained executable (Node single-executable application); a tag-triggered release workflow builds binaries for macOS and Linux with npm provenance. Every place zrun starts itself goes through one helper, so it works as a script or as a binary.
- Internal: no top-level await in the launcher; version embedded at build time.

## 0.1.0-beta.2

- `zrun doctor` warns when Claude Code is older than 2.1.345 (older versions can drop pasted prompts) and shows Codex as available when found.
- The board shows the risk rating (medium, high) on builder rows and in receipts.
- Docs: `npm run docs:sync` checks that the changelog, README, roadmap and docs site agree (maintainers).

## 0.1.0-beta.1

First public beta. Coordination, harness (checks, checkpoints, budgets, risk gating), reviewer and tester agents, git workspaces with automatic landing, cost accounting, handoff, board, and user docs.

Codex builders (per-launch hooks, token usage), reviewer disagreement hold, human-stopped endings, and an experimental reference gateway with daemon sync of notes, brief and state.

Known limits: file claims are not shared between machines; Codex support is newer than Claude Code's; cost is an estimate; zrun is not a sandbox.
