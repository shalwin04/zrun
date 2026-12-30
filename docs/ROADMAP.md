# Roadmap

This is an order of work, not a schedule. Each stage should be useful by itself before the next one starts, and anything marked *unverified* has not yet been tried with real agents or models. Feedback changes the order: open an issue to argue for something.

## Where zrun is today (0.4)

zrun does two jobs.

**It coordinates the coding agents you already use.** Claude Code and Codex keep their own loops, models and UI. zrun adds what they lack when several of them share one repository: claims and stale-read checks, a harness (checks, protected paths, budgets, checkpoints), reviewer and tester agents, a git worktree per builder with automatic landing, cost per role, and handoff between agents. It is local-first and never pushes.

**It ships an agent loop of its own, `zrun code`.** Your own API key, no subscription login. A run ends when a check you name passes or a budget stops it, edits are hash-checked, and every run is a replayable log. It streams, resumes, asks before risky actions (installs, network, deletes, paths outside the project), runs shell commands in a sandbox, speaks MCP and skills, has a read-only helper, and can be driven by other programs over a JSON protocol. With `--zrun` it joins the same session as Claude Code and Codex, so its edits respect claims. `zrun ui` is a first local web app on top of it.

Known limits: Codex support is newer than Claude Code's; claims shared through the reference gateway are presence, not locks, and the gateway is experimental; cost figures are estimates; zrun guards against accidents but is not a security boundary for untrusted code (the `zrun code` sandbox helps, and run untrusted work in a container or VM). `zrun code` has not been measured against a public benchmark, has seen little live-model use, and its macOS sandbox profile and web app are young.

## Next: zrun code as a first-class teammate

Goal: running several agents, zrun code among them, should be something you can leave alone.

- **`zrun run code`** *(shipped on the main line after 0.4)*. Starts `zrun code` in a workspace of its own as a builder: it records the task as the turn, shows on the board, permission questions show there too, and checks, tests and review run after it like any other builder. `zrun spawn code "<task>"` opens one in a new pane. Still to come: a board key to open one.
- **Safe parallel work.** Reserving paths before a run starts (`--scope`, shipped on the main line after 0.4) refuses overlaps with other agents and unlanded workspaces. Landing already runs through one lane per project (checks on a scratch copy first, conflicts sent back to the builder); next is predicting conflicts between pending workspaces and helping the planner split work by area.
- **Writing sub-agents** *(first version shipped, behind `--workers`)*. A `worker` tool: each worker edits in a git worktree of its own, inside a scope you or the agent give it, and its work is merged into the parent's tree when the contract passes and nothing outside the scope changed. Otherwise its branch is kept for you. zrun still never pushes. Still to come: measuring whether it beats one agent, and showing workers on the board.
- **Numbers.** Repeated runs of the same tasks (five trials, paired comparison, versions and budgets recorded) so claims about `zrun code` rest on measurements, plus a benchmark for parallel agents: conflicts, merge failures, tokens and time to green, with and without claims.
- **A control API.** `zrun ctl` to list, start, message, wait for and stop runs from scripts and other agents, and a terminal thread view of one run.

## Then: a daily-use agent

- **Chat mode** *(first version shipped on the main line after 0.4, `zrun code --chat`)*: a prompt that keeps the conversation, steering while it works, permissions answered inline. Still to come: line editing and history. Switching model mid-chat works (`/model`, `/provider`).
- **Models and providers.** OpenRouter and Ollama beside direct API keys and switching model mid-chat are in (`--provider`, `/model`); still to come are per-role models, fallbacks, aliases and a capability probe per model. Whether a Claude or ChatGPT subscription may be used through a third-party tool depends on each provider's terms, so that path is *unverified* and not promised.
- **Editors.** The Agent Client Protocol (ACP) so zrun code runs inside Zed and JetBrains IDEs.
- **Tools.** MCP over HTTP with OAuth and an MCP server mode, hooks you configure per project, language-server diagnostics fed back after edits (a project check such as `tsc --noEmit` already runs after each edit with `--diagnose`), a stronger edit tool if the measurements say so.
- **The app.** The web app grows toward projects, workspaces, threads, diffs, checks and pull requests in one place; a desktop shell later.

## Later

- **Open protocol.** Document the daemon's claim, state, note and gate calls and the `zrun code` event protocol as specs so other harnesses can plug in as adapters.
- **Hardening and Rust.** Freeze the log, claim, config, sandbox and protocol formats, then move the sandbox helper, terminal host and agent loop to Rust one piece at a time. TypeScript stays the product until each piece proves itself.
- **Other multiplexers.** State reporting for herdr and Zellij, session resume and layout restore.
- **Teams.** Shared projects and durable approvals on top of the reference gateway.

## Not planned

- Pushing code or opening pull requests on its own. zrun merges locally only; the optional app has push and pull request buttons that act only when you press them.
- A cloud account requirement. Everything keeps working with no network except the agents' own model calls.
- Claiming to be a complete sandbox. zrun reduces accidents; use a container or VM for isolation.

## How to influence this

Open an issue with the output of `zrun doctor`, or a short description of the workflow that broke. Real failures reorder this list faster than anything else.
