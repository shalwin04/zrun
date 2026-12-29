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

## How it fits together

A background daemon listens on an owner-only Unix socket; each agent session gets a random token via environment. Agents reach it through hooks and a small MCP server. Data lives in the OS data directory (`ZRUN_HOME` to override) and in `.zrun/` in your project. Nothing leaves your machine except the agents' own calls to their model provider.

Design notes: [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md), [docs/architecture/UX.md](docs/architecture/UX.md). User docs: [docs/site/](docs/site/).

## Status

Early release (0.4): pre-1.0, so commands, config keys and file formats may change. Verified on Claude Code with real agents (single and two-builder runs). Codex builders work through hooks and MCP tools (trust the zrun hooks once in Codex's `/hooks`); this path is newer and less tested. `zrun gateway serve` for sharing notes, state and file-claim presence between machines is experimental (claims across machines show and warn, they do not lock). Cost figures are estimates. zrun is not a sandbox (see [docs/site/sandbox.md](docs/site/sandbox.md)).

## Roadmap

Next: `zrun code` as a first-class teammate (own workspace, board rows, safe parallel work and a merge queue, measured results), then a terminal chat mode, more providers and editor support. See [docs/ROADMAP.md](docs/ROADMAP.md).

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
