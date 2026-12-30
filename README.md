# zrun

[![npm](https://img.shields.io/npm/v/@zlock/zrun?label=npm)](https://www.npmjs.com/package/@zlock/zrun) [![CI](https://github.com/shalwin04/zrun/actions/workflows/ci.yml/badge.svg)](https://github.com/shalwin04/zrun/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Run several coding agents on one project without them overwriting each other, skipping the checks, or losing context. Local-first: a small daemon on your machine, no account, no cloud.

```bash
npm install -g @zlock/zrun   # exposes `zrun`  (or: brew tap shalwin04/zrun && brew trust shalwin04/zrun && brew install zrun)
cd your-project
zrun                   # board + agents in a tmux session
zrun term claude claude  # two builders, each in its own git workspace
zrun autonomy gated    # reviewer after every turn
zrun report            # what the agents did, and what it cost
```

You keep your normal agent UI and your IDE. zrun wraps Claude Code and Codex (see Status) and adds:

- **Coordination.** Agents announce what they edit; claims, stale-read checks and human-edit holds stop overwrites. You always win over an agent.
- **A harness.** Checks run on every turn and on commit, protected paths, command guard, budgets, per-turn checkpoints you can rewind, a receipt per turn.
- **Review.** A reviewer and a tester run as separate agents on each change; the same failure twice stops the loop and asks you.
- **Workspaces and landing.** One git worktree per builder. Finished work is merged in a scratch copy, checked on the merged result, and fast-forwarded into your branch. It never pushes.
- **Cost.** Tokens and estimated dollars per role from the agents' own transcripts, with the "zrun tax" (helper spend against builder spend).
- **Handoff.** Continue the same work in another agent with the working state intact.

Everything fails open: if the daemon is unreachable, the agent works as normal.

## zrun code: an agent you can leave running

zrun also ships a coding agent of its own, `zrun code`, for when you want that discipline built in rather than wrapped around someone else's agent. It uses your own API key (Anthropic, OpenAI-compatible endpoints, Gemini).

```bash
zrun code "fix the failing parser test" --model <model> --check "npm test"
zrun run code "add rate limiting to the login route" --scope src/auth,tests/auth
```

- **The contract decides when it is done.** With `--check`, a run only counts as passed when your command exits 0; a failed check goes back to the model. Hard budgets for calls, tokens, minutes and cost.
- **It asks before risky actions** (installs, network, deletes, paths outside the project) and runs shell commands in a sandbox on macOS and Linux.
- **It is a teammate, not a loner.** `zrun run code` gives it a git worktree of its own and puts it on the board; `--scope` reserves files before it starts and refuses to overlap with other agents; `--workers` lets it hand independent parts to sub-agents that edit in worktrees of their own and are merged back when the check passes.
- **Every run is a replayable log**; runs resume, stream, and can be driven by other programs (`--json`). After each edit it can run `tsc`, `cargo check` or `go build` and show only the new errors (`--diagnose`).

`zrun ui` opens a first local web app over all of this: projects, workspaces, runs, diffs. It is young.

## Where it is heading

The aim is a harness for coding agents that you can leave running because it is governed: every run ends against a check you wrote, within a budget you set, inside a workspace and a scope it cannot leave, and several of them can work on one project without stepping on each other. zrun keeps wrapping the agents you already use; `zrun code` is the same ideas in an agent that is ours to change. Next are a chat mode, more providers and models, and editor support (see Roadmap). We have not yet measured `zrun code` against public benchmarks, and the parallel-agent claims rest on tests and our own runs, not a published study.

## How it fits together

A background daemon listens on an owner-only Unix socket; each agent session gets a random token via environment. Agents reach it through hooks and a small MCP server. Data lives in the OS data directory (`ZRUN_HOME` to override) and in `.zrun/` in your project. Nothing leaves your machine except the agents' own calls to their model provider.

Design notes: [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md), [docs/architecture/UX.md](docs/architecture/UX.md). User docs: [docs/site/](docs/site/).

## Status

Early release (0.4): pre-1.0, so commands, config keys and file formats may change. Verified on Claude Code with real agents (single and two-builder runs). Codex builders work through hooks and MCP tools (trust the zrun hooks once in Codex's `/hooks`); this path is newer and less tested. `zrun code` is tested with scripted models and the real daemon but has seen little use with live models; its macOS sandbox profile and `zrun ui` are young. `zrun gateway serve` for sharing notes, state and file-claim presence between machines is experimental (claims across machines show and warn, they do not lock). Cost figures are estimates. zrun is not a sandbox (see [docs/site/sandbox.md](docs/site/sandbox.md)).

## Roadmap

Now: measuring `zrun code` and parallel work (repeated runs, paired comparison), a terminal chat mode, then more providers and models, editor support (ACP), and the app. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Requirements

Node 20 or newer, git, and tmux 3.2+ for the multiplexer. Run `zrun doctor` to check.

## Development

From a clone: `npm install && npm run build && npm link`.

```bash
npm install
npm run build
npm test          # build + all tests; real-agent tests skip when claude or tmux is missing
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues as described in [SECURITY.md](SECURITY.md).

## License

Apache-2.0. The ZeroLock name and logo are trademarks of ZeroLock; see [NOTICE](NOTICE).
