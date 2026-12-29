# Roadmap

This is an order of work, not a schedule. Each stage should be useful by itself before the next one starts, and anything marked *unverified* has not yet been tried with real agents. Feedback changes the order: open an issue to argue for something.

## Where zrun is today (0.4)

zrun is a **coordination layer** for the coding agents you already use. Claude Code and Codex keep their own loops, models and UI. zrun adds what they lack when several of them share one repository: claims and stale-read checks, a harness (checks, protected paths, budgets, checkpoints), reviewer and tester agents, a git worktree per builder with automatic landing, cost per role, and handoff between agents. It is local-first and never pushes.

Known limits: Codex support is newer than Claude Code's; claims shared through the reference gateway are presence, not locks, and the gateway is experimental; cost figures are estimates; zrun is not a sandbox.

## Next: 0.2, solid for daily use

- **Claims across machines** *(shipped in 0.2, experimental)*. Claims are leases; the reference gateway shares them as presence (labelled with the machine, with overlap warnings). They do not block, because each machine has its own checkout.
- **Codex hardening.** Verify the hooks, token reading and interrupt handling across Codex versions, and say so in the docs. Add a Codex price entry so cost is not zero.
- **Compatibility checks** *(shipped)*. `zrun doctor` warns on agent versions older than the ones tested (older Claude Code can drop pasted prompts).
- **Usage-limit detection** and a clearer offer to hand off when an agent hits one.
- **Risk shown on the board** *(shipped)* next to each change, so the one needing you stands out.
- **Single-file binary** *(building)*. Self-spawning goes through one helper; release builds for macOS and Linux are attached to GitHub releases by a tag-triggered workflow with npm provenance. A Homebrew tap is next. tmux and git stay external requirements.
- **Cheaper helpers.** The reviewer and tester can use as many tokens as the builders; a fresh session per change and a cheaper model per role are planned.

## Then: `zrun agent`, an optional harness of its own

*Shipped as `zrun code` (0.3, extended in 0.4): a standalone loop over your own API key with contract gating, hard budgets, replayable logs, streaming, resume, permissions, a sandbox, MCP, skills, a read-only helper, and a machine protocol. `--zrun` joins the daemon for claims and notes. Still to come: board rows and workspaces for zrun code runs, a terminal chat mode, writing sub-agents inside claims and worktrees, benchmark numbers.*

Today zrun wraps other agents through hooks and MCP tools. That works, but it means hook processes on every tool call and limited control over cost and edits. The plan is an optional coding agent, **`zrun agent`**, that runs inside the same daemon, board, gates and workspaces. It sits alongside minimal and IDE-style harnesses such as pi and omp, and zrun stays usable over Claude Code and Codex either way.

What an owned loop makes possible:

- **Edits that cannot clobber.** Reads return a version hash; edits take it and fail with the diff if the file changed (another agent, or you in an editor). Claims are enforced before the edit, naming the holder.
- **The gate is the loop.** When the model says done, checks, tests and review run in-process and failures come back as the next message.
- **Cost as a feature.** Per-call accounting by role, hard budgets, an estimate before big tasks, and a small stable prompt prefix that caches well.
- **Per-role model routing.** A stronger builder and cheaper reviewer and tester, from different model families to reduce shared blind spots; provider changes are a config line.
- **One conversation format across providers.** Four protocol adapters (Anthropic Messages, OpenAI-compatible, OpenAI Responses, Google Gemini) with no runtime dependencies. Switching model mid-task goes through the same working-state handoff zrun already uses.
- **Safe by default.** Guarded shell, a per-workspace sandbox, and protected paths.
- **Replayable and measurable.** Every session is an event log; provider responses can be recorded and replayed in tests.

Stages, each with an exit criterion:

| Stage | Scope | Done when |
|---|---|---|
| 0 | Provider interface, loop, read-only tools, event log, replay | the loop passes scripted tasks in CI |
| 1 | Reviewer and tester run on `zrun agent` with a cheaper model | helper cost per change drops and shows in `zrun report` |
| 2 | Builder: hash-checked edits, claim enforcement, shell guard, in-loop gate, budgets | two builders land a task in workspaces with no hook subprocesses |
| 3 | Interactive UI, resume and rewind, routing, MCP client, sandbox | a person can use it daily for real work |
| 4 | `zrun eval`: the same tasks on zrun, other harnesses and Claude Code, repeated runs | published results, with cost |

API keys only at first. Whether a Claude or ChatGPT subscription may be used through a third-party loop depends on each provider's terms, so that path is *unverified* and not promised. Subscription users keep Claude Code or Codex under zrun's outer layer.

## Later

- **Open protocol.** Document the daemon's claim, state, note and gate calls as a spec so other harnesses (pi, omp and others) can plug in as adapters.
- **Other multiplexers.** State reporting for herdr and Zellij, session resume and layout restore.
- **An own terminal host** behind the same pane interface, if tmux limits show up in real use.
- **Teams.** Shared projects and durable approvals on top of the reference gateway.

## Not planned

- Pushing code or opening pull requests on its own. zrun merges locally only; the optional app has push and pull request buttons that act only when you press them.
- A cloud account requirement. Everything keeps working with no network except the agents' own model calls.
- Claiming to be a sandbox. zrun reduces accidents; use a container or VM for isolation.

## How to influence this

Open an issue with the output of `zrun doctor`, or a short description of the workflow that broke. Real failures reorder this list faster than anything else.
