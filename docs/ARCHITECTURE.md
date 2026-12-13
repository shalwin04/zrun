# zrun run: Architecture

A local-first coordination and handoff layer for coding agents. A TypeScript CLI plus background daemon that lets Claude Code and Codex share project state, avoid collisions with each other and with the developer, and hand work over without re-briefing.

Status key: **done** (built and tested), **partial**, **todo**.

## Decisions

| Topic | Decision | Status |
|---|---|---|
| Working state | Written by the agents, from a fixed template, via MCP tool and hooks | partial: template, `update_state`, validation done; stop/session-start prompts todo |
| Switching agents | Manual (`zrun handoff codex`) and offered when blocked, idle or out of quota; never automatic | manual and offered done |
| Storage | Local by default, switchable to hosted ZeroLock gateway | partial: local JSON file store behind a `Store` interface; hosted todo |
| Human edits | Edit in the IDE; file watcher registers saves; humans win | done |
| Enforcement | Advisory MCP tools plus hook blocking of claimed or stale edits | done for Claude Code; Codex MCP only |
| First agents | Claude Code, Codex CLI | partial |
| CLI stack | TypeScript, npm, no runtime dependencies | done |
| Terminal layer | No multiplexer; integrate with herdr when present | done (optional, best-effort) |

Deviation from the original plan: local storage is a JSON file, not SQLite, to avoid native builds. The `Store` interface keeps SQLite open as a drop-in.

## Principles

1. **Local first.** Everything works offline with no account; hosted sync is opt-in.
2. **Humans win.** An agent never overrides a human edit.
3. **Fail open, loudly.** If coordination breaks, the agent keeps working.
4. **Small state, always current.** Updated continuously, not rebuilt at switch time.
5. **Don't wrap the agent.** Launch it unmodified; attach through hooks, MCP and instruction files.

Non-goals: a terminal multiplexer, a git replacement, transcript conversion, a consumer app.

## Code layout

```
src/
  cli.ts              command entry (run, status, claims, release, note, brief, state, daemon, hook, mcp)
  core/               pure logic (offers.ts: stuck/limit/idle detection), no I/O beyond file hashing
    coordinator.ts    sessions, claims, edit decisions, stale reads, human-edit holds
    state.ts          working-state validation and rendering
    types.ts          shared types
    paths.ts          data dir, socket path, project root and id
  storage/store.ts    Store interface; MemoryStore, FileStore (atomic JSON)
  daemon/
    server.ts         Unix-socket JSON-line server, file watcher, request handlers
    client.ts         one-shot RPC client, daemon auto-start
  agents/
    run.ts            `zrun run`: register session, write per-agent config, spawn
    hooks.ts          Claude Code hook handlers (exit 2 blocks)
  handoff/            brief.ts (render context), live.ts (git state), managed-block.ts (CLAUDE.md/AGENTS.md)
  term/               pane.ts (engine interface), tmux.ts, watchers.ts, monitor.ts (activity, limits, badges), session.ts (`zrun term`)
  integrations/herdr.ts  optional herdr pane split/run and notification (HERDR_ENV, HERDR_PANE_ID, HERDR_SOCKET_PATH)
  mcp/server.ts       stdio MCP server exposing the coordination tools
test/                 unit and integration tests (mirrors src/)
docs/                 this file
```

Dependency direction: `cli` and `agents` call `daemon/client`; `daemon/server` uses `core` and `storage`; `core` knows nothing about transport.

## System overview

Agents reach the daemon through hooks and MCP; the developer reaches it through the file watcher; the daemon persists to local storage (hosted gateway later). The daemon is the single authority for who is touching what.

## Launcher

`zrun run <agent>` registers a session, writes per-session config under the data dir (never the repo), then starts the agent with inherited stdio and `ZRUN_TOKEN` in its environment. It does not sit between the user and the agent.

- Claude Code: `--settings` (hooks), `--mcp-config`, `--append-system-prompt`.
- Codex: MCP via `-c mcp_servers.zrun.*`. Hooks and session-start to verify (Phase 0).

## Coordination

- **Presence:** sessions heartbeat every 20s; silent for 90s means gone and claims drop.
- **Claims:** file or directory prefix, owner, intent, lease (5 min agents, 3 min humans). Reads are never blocked. First edit auto-claims.
- **Edit decision (pre-edit hook):** (1) claimed by another owner: block with who and why; (2) file hash changed since this session last read it: block, re-read; (3) otherwise allow and claim.
- **Human edits:** watcher debounces saves (500 ms), ignores agent writes (hash match or 10 s echo window), creates a human hold.
- **Notes:** append-only log agents and humans can post to.
- **Todo:** git interplay (invalidate on commit/branch switch), worktree-aware keys, approvals for risky shell commands.

## Handoff (built)

Four layers: project brief (rare changes), working state (continuous, agent-written), live state (branch, diff summary, last test result; daemon-written), optional transcript.

- Manual: `zrun handoff codex` asks for a final state update, starts the target with brief and state injected, marks the source handed off.
- Offered: daemon detects blocked, long idle with open todos, or a usage-limit message, and asks "Continue in Codex? [y/N]". Dismissible, rate-limited, never automatic.
- Injection: managed block in `CLAUDE.md` / `AGENTS.md`; working state via session-start hook where supported, else first prompt.
- Fallback when state is poor: brief + live state + recent git log.

## Storage

One interface, two implementations, switchable any time.

| | Local (default) | Hosted |
|---|---|---|
| Where | JSON file in user data dir | ZeroLock gateway via `@zlock/sdk-ts` |
| Account | No | Yes |
| Offline | Yes | Local queue, sync on reconnect |
| Cross-machine | No | Yes |
| Studio | No | Yes |

Hosted mapping (beta limit 50 shards, 100k ops/day): fixed shards per user, keyed by project inside: `zl-claims`, `zl-state`, `zl-presence`, `zl-notes`, `zl-approvals`. Hook checks read a local cache kept fresh by WebSocket invalidation. Never synced: transcripts, file contents, diffs. Repo holds only a committable `.zrun/config.json`.

## Auth

| Identity | Local | Hosted |
|---|---|---|
| User | OS user | Device-code login |
| Device | generated id | registered on first login |
| Session | daemon-minted token | same |
| Agent type | declared by launcher | same |

Local: Unix socket, owner-only (0600), data dir 0700, no TCP port; session tokens passed via environment, rejected if unknown. Hosted (todo): `zrun login`, key in OS keychain, agents never see it; approvals need a separate `approval:resolve` credential agents never hold.

## Security

| Threat | Mitigation |
|---|---|
| Secrets in state or notes | Redact before write (todo) |
| Hosted sync leaks content | Opt-in; structured state only |
| Another local user | Socket and data dir permissions (done) |
| Stolen session token | Short-lived, per session (lifetime cap todo) |
| Agent approves own command | Separate credential (todo) |
| Malicious repo hooks | Hooks live in per-session files outside the repo; `init` shows config before writing |
| Injection via notes | Notes capped at 2000 chars (done); label as data (todo) |

## Failure modes

Daemon down: hooks fail open. Crashed agent: leases expire; `zrun release` frees now. Same-path race: single-threaded daemon decides, loser told who won. Human edits claimed file: hold recorded, agent blocked until re-read. Agent ignores MCP: hook still auto-claims and checks stale reads. Oversize state: 32 KiB cap, must condense.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 0 Spikes | Verify Codex hooks/session-start, Claude exit-2 blocking per version, herdr output formats, tmux pipe-pane/send-keys behaviour | todo |
| 1 Local core | init, run, status, claims, daemon, store, MCP, hooks, watcher | done |
| 2 Handoff | working-state template, stop/session-start hooks, `handoff`, managed blocks | done (Claude Code hooks; Codex via AGENTS.md block and first prompt) |
| 3 Offered handoff + herdr | stuck/limit/idle offers, optional herdr panes, `zrun up` | built; herdr formats and limit detection unverified |
| 4 Terminal layer (tmux) | `Pane` abstraction, `zrun term` on tmux (required for first release), output watchers, claim badges, live handoff into a pane, scrollback transcript | built and tested on real tmux 3.2; real agents not yet tried |
| 4b Roles, spawn and review | session roles, `zrun spawn`, setup and config, per-turn diffs, read-only reviewer, `submit_review`, review modes; same-agent reviewer first, cross-agent after Codex hooks are verified | built and tested with fakes: config and setup; roles and read-only reviewer (pre-edit hook plus Claude `permissions.deny`); `zrun run --role`, `zrun spawn reviewer`; git-tree snapshots and per-turn diffs; `submit_review`, records, strictness filter, builder wake by paste, round cap, size and hourly guards; modes `manual`, `turn` and `commit` (a `git commit` is held until the same diff has an approved or waived review; `commitGate` warn or block; `zrun review skip` waives). Left: `zrun review dismiss`, on-demand reviewer pane, status-bar verdict. Gate limit: it sees only commits run by an agent's shell tool, not the developer's; a git pre-commit hook would cover those. Not yet run with real agents |
| R. Open-source release | license, README and demo, CI, signed npm release, SECURITY.md, telemetry policy, contribution rules (see Distribution below) | started: Apache-2.0 LICENSE and NOTICE, `zrun init` shows what is stored and asks, `zrun doctor`, `zrun uninstall [--project|--all]`; still to do: real-agent run, README, CONTRIBUTING, SECURITY.md, CI, npm name, git history |
| 5 Hosted mode | `zrun login`, keychain, hosted storage adapter, offline queue, `storage use` | todo |
| 6 Studio and teams | Studio views for sessions, claims, handoffs; shared projects | todo |
| 7 Own terminal host | Phases T1 to T3 in docs/TERMINAL.md: control-mode tmux, frozen host protocol, then a headless Rust PTY host with emulator and thin UI behind the same protocol | after the open-source release and real agent runs; tmux stays an adapter |
| 8 Rust migration | strangler port of hooks, host, core, MCP and CLI against a language-neutral conformance suite; single static binary | after release, real-agent verification and a frozen protocol; see docs/TERMINAL.md section 5 |

Order rationale: the terminal layer (4) comes before hosted mode (5) because it fixes the weakest local parts (limit detection, handoff into a live agent) and is what developers will see first.

### Phase 4 build steps

1. `Pane` interface and a fake in-memory implementation for tests.
2. tmux engine: session per project, spawn agent panes, read output with `pipe-pane`, write with `send-keys`, report pane state.
3. `zrun term` command: attach to the project session, replaces `zrun up` as the main entry; herdr path kept as an alternative.
4. Output watchers (usage limit, waiting for input, error loops), feeding the existing offer logic.
5. Claim badges in the tmux status line from the daemon.
6. Live handoff: send the handoff prompt into a running pane; `zrun handoff` prefers this when the target is already open.
7. Scrollback saved per session as the optional transcript layer, with secret redaction.
8. First-release requirement: tmux 3.x installed; `zrun term` checks and prints install help if missing. Without tmux, `zrun run` still works.

Test strategy: unit tests against the fake `Pane`; integration tests against a real tmux in CI (a private tmux server socket per test); manual runs with real agents on each supported version.

## Open questions

Cross-agent review (Codex reviewing Claude and the reverse) waits on Phase 0 verification of Codex hooks and MCP flags; reviewer cost ceiling defaults; Codex hook events for session start/stop; herdr pane-state API; daemon always-on vs on-demand (currently on-demand); repo-level `.zrun/config.json` acceptable?; who tests Phase 2; package name and install path; hosted quota above beta default.

## Offered handoff (built)

The daemon evaluates each session: usage-limit reported by the Stop hook (pattern match on the agent's last message), state saved as `blocked` by that session, or idle 10+ minutes with unfinished plan steps. While the agent runs, zrun only sets the terminal title, rings the bell and sends a herdr notification; it never prints into the agent's screen. When the agent exits with an offer pending, zrun asks "Continue in <other>? [y/N]". Yes runs the handoff; no ends it. Dismissal suppresses repeats for 30 minutes. `zrun handoff <agent> --pane` opens the target in a new herdr pane.

Caveats: the usage-limit signal depends on what the Stop hook receives and may miss real limits; herdr's pane-split output format and notification params were read from its docs but not tested against a running herdr.

## herdr companion: `zrun up` (built)

`zrun up [claude] [codex]` creates a herdr workspace for the project, runs `zrun run <agent>` in one pane per agent, and a live `zrun status --watch` pane below. It requires herdr already installed; zrun prints the install commands and does not download anything itself. Tested against a fake herdr only: the real `workspace create` and `pane split` output formats (pane id shape `w1:p2`) come from herdr's docs and need checking against a live herdr.

Later: push zrun's accurate agent state to herdr (`pane.report_agent`, `pane.report_metadata`), a herdr plugin for handoff actions, then our own multiplexer once the whole system is tested.

## Own terminal layer: `zrun term` (Phase 4 on tmux; own host is Phase 7)

Goal: replace the herdr dependency with a terminal host that knows about agents, so claims, handoff and agent state are native instead of bolted on. herdr stays supported as an alternative until ours is better.

### Why build it

Owning the pseudo-terminal (PTY) fixes the two weakest parts of the current design:
- **Usage-limit detection** today relies on what the Stop hook happens to receive. A PTY host reads the agent's actual output, so limit and "waiting for input" detection no longer depends on hooks.
- **Handoff into a live pane** today means starting a fresh process. A PTY host can type the handoff prompt into an already-running agent, and keep scrollback as the optional transcript layer.

Other gains: accurate working/blocked/idle from zrun's own signals (claims, state, hooks) instead of heuristics; claims shown on each pane; one-key handoff; one install with no companion; Windows support.

### Engine options

| Option | Idea | Pros | Cons |
|---|---|---|---|
| T. tmux-backed | tmux is the PTY and session engine; zrun is the brain and status UI | Days of work, rock solid, detach/attach free | No Windows; tmux is the UX ceiling |
| N. Node host | `node-pty` for PTYs, `xterm-headless` for screen state | Same language as the rest; one codebase | Native dependency breaks the zero-dependency rule; we write the TUI |
| R. Rust host | Own PTY server and TUI (what herdr is) | Fast, single binary, best long-term | New language; heaviest effort |
| W. Web host | Local server with `node-pty`; the browser renders panes with xterm.js | No terminal rendering work; friendly to non-developers | Not terminal-native; dropped for devs, kept for a later consumer app |

### Decision: first user is a developer in a terminal

Web host (W) is dropped from the first release: developers expect a terminal-native tool. It stays a later option for the consumer app. Node host (N) is dropped too: it adds a native dependency and means writing a terminal UI in a language with weak tooling for it.

Chosen path: **tmux first, Rust host later, behind one abstraction.**

1. **`Pane` abstraction (engine independent):** spawn, write input, read output, resize, close, and report state. All zrun logic (claims, handoff, offers, watchers) talks to this interface only.
2. **Engine 1, tmux:** `zrun term` creates a tmux session per project, one pane per agent, with the status view in a pane. Output is read with `tmux pipe-pane`, and input is written with `tmux send-keys`. Ships fast, gives detach and reattach for free, and is enough to prove the agent-aware features. macOS and Linux only.
3. **Agent-aware features on tmux:** output watchers for usage limits and "waiting for input"; claim badges in the status line; one-key handoff that types the handoff prompt into a live pane; scrollback saved as the optional transcript layer.
4. **Engine 2, Rust host (once the features are proven):** a single binary with its own PTY server and TUI, the same `Pane` contract, and Windows support. Built only if tmux limits real users; the tmux engine remains as the fallback.

Why this order: tmux lets us test the part that is actually new (agent-awareness) without writing a terminal. The Rust host is then a pure engine swap, not a redesign.

### Design constraints

- Same principles as the rest: local first, fail open, never wrap the agent's behaviour (it still runs unmodified in a real PTY).
- The daemon stays the single authority; the terminal layer is a client of it.
- Agent output is untrusted data: watchers only match patterns and never execute or forward text as instructions.

### Open questions

(Resolved: tmux is required for `zrun term` in the first release.) The point at which the Rust host is justified; whether to ship a herdr-compatible socket API so herdr plugins keep working; Windows priority.

## Terminal layer on tmux (built)

- **Private tmux server** on `tmux.sock` in the data dir; the developer's own tmux is never touched. tmux 3.2+ required for `zrun term`; `zrun run` works without it.
- **`zrun term [claude] [codex]`:** one tmux session per project (`zrun-<name>-<id>`), one pane per agent running `zrun run`, then attach. `zrun term stop` closes it.
- **Registration:** `zrun run` reads `TMUX`/`TMUX_PANE` and registers its pane with the daemon, which starts logging the pane to `transcripts/<session>.log` (mode 0600).
- **Monitor (daemon, every 3s):** screen changes count as activity, which sharpens idle detection; the last lines are scanned for usage limits (sets `limitHit`, which raises the offer) and for yes/no or Enter prompts; a badge such as `zrun | claude#1923 2f | codex#42a8 0f waiting | you 1f` is written to the session status bar.
- **Live handoff:** `zrun handoff codex` pastes the handoff (bracketed paste, then Enter) into a running Codex pane. If the project has a tmux session but no Codex pane, it opens one there. Otherwise it falls back to starting Codex in the current terminal. `--no-live` skips both.
- **Not yet done:** transcript redaction and a command to use the transcript in a handoff (the log is written but unused); badge only shows on the first agent's session target; real Claude Code/Codex behaviour with pasted text is untested (a long paste into an agent's TUI may need tuning).

## First live run: findings and fixes

Two real Claude Code agents ran under `zrun term` on "create a portfolio site". What worked: both registered, claims blocked each side's write to the same file with a clear reason, both used `get_context` and `update_state`, the stop hook made them save state, the second agent noticed the first had scaffolded the project and built components instead.

What did not, and what changed:
- **False "developer edit" holds.** Files written by `npx create-next-app` and the dev server were treated as the developer's edits, blocking agents for ~1 minute. Now: file changes while an agent's Bash command runs (plus a 4s grace) are attributed to the agent, and generated directories (`.next`, `dist`, `build`, ...) are ignored. Needs `pre-bash`/`post-bash` hooks, added.
- **MCP calls rejected for wrong shapes.** Agents sent `message` instead of `text` for notes, JSON inside strings, emoji plan items and string decisions. `post_note` now accepts aliases and `update_state` repairs unambiguous shapes; anything else still fails with a specific message.
- **Permission prompts on every zrun tool call.** The per-session Claude settings now allow `mcp__zrun`. Codex approval for MCP tools is not yet handled.
- **No real-time communication.** Agents only learned about each other at `get_context`, on a block, or if they chose to read notes. Now a PostToolUse hook (Read, Edit/Write, Bash) pushes new notes and working-state changes from other agents into the agent's context (`additionalContext`) after its next tool call. This is near-real-time, not push: an agent that is thinking or idle sees it on its next tool use.
- **Not fixed:** shell commands that write the same files in two agents at once still collide (the check only covers edit tools); agents do not negotiate beyond notes and claims.

## Team protocol (second live run)

Two agents with conflicting instructions (light minimal vs dark tech-forward) held files for minutes after finishing, and only discovered each other through blocks. Changes:
- **Claims are released when work ends.** Implicit edit claims are marked `auto`, last 2 minutes (renewed by each edit), and are released on the Stop hook (agent idle), when state is saved as `done`, and when the session ends. Explicit `claim` calls (5 minutes) stay until released or expired.
- **Check for others before starting.** A `UserPromptSubmit` hook injects, on every developer prompt, who else is active, what each announced, which files are held, and recent activity, with an instruction to agree on the split (or ask the developer when tasks conflict) before editing.
- **Announce and communicate.** New `announce` tool (summary and files, files are claimed); `post_note` accepts `to` for a single addressee; the system prompt spells out the protocol (get_context, tell others the plan, announce, act on updates, ask the holder to release instead of retrying, mark done).
- **Live updates.** A `PostToolUse` hook on every tool pushes unseen notes, working-state changes and activity (joined, left, finished and released) into the agent's context. Delivery uses sequence numbers, not timestamps.
- **Limit:** updates arrive at an agent's next tool call or prompt, not while it is mid-thought; it is near-real-time, not a live channel.

### Both directions and finishing (third pass)

- **The developer's prompt is the task.** The prompt hook now sends the prompt text to the daemon, so every agent's task is known automatically, whether or not it calls `announce`. A new prompt starts a fresh turn (task set, intent and touched files reset).
- **Late joiner sees the working agent:** its prompt-time context lists each other agent as `working` or `idle` with what it was asked, what it plans (if announced), the files it changed this turn, and held files.
- **The working agent hears about the newcomer:** joining and the newcomer's task are activity events pushed into the working agent's context after its next tool call (and at its next prompt).
- **Finishing is announced:** on the Stop hook the daemon emits "<agent> finished "<task>". Changed: files. Status and Next from its saved state. Released: files." to the others. A turn that changed files must save working state first (with a hint to say what is left for the others); chat-only turns need nothing.

### Processes an agent leaves running

Agents start dev servers and watchers with background shell commands (for example `npm run dev &`), and those can outlive the agent and its tmux pane. `zrun run` now records every process below the agent while it runs (`ps` tree, ports via `lsof`). When the agent exits:
- If the terminal or pane was closed (SIGHUP/SIGTERM, including `zrun term stop`), the leftovers are stopped, since nobody can see them.
- Otherwise zrun lists them with their ports and asks "Stop them? [y/N]". With no TTY, or on "no", they are kept and recorded; `zrun ps` shows them and `zrun kill <pid>|--all` stops them.
Only processes that were descendants of the agent are ever touched. A server started outside an agent session, or before this change, is not tracked.

## Roles, spawning and review (Phase 4b, designed)

### Roles
Every session has a role: `builder` (default), `reviewer`, later `tester` and `planner`. `zrun spawn <role> [agent]` splits a pane in the project's tmux session, starts the agent with a role prompt and registers it with that role. The reviewer is read-only: the pre-edit hook denies Edit/Write for a reviewer session, and the system prompt says so. Agents spawning agents is out of scope until there are approvals and a concurrency cap.

### Reviewer choice (decision)
Version one: the reviewer is a fresh session of the **same agent** as the builder (Claude reviews Claude), with a read-only role and a clean context so it does not inherit the builder's assumptions. Cross-agent review (`reviewer: "other"`) is added once Phase 0 verifies Codex hooks, MCP flags and approvals. Setup and config accept `"same"` now and reserve `"other"`, so no migration is needed later. When only one agent is installed, "other" will fall back to "same" with a notice.

### Review flow
1. A trigger fires (see modes). The daemon builds a review packet: the builder's task, saved working state, and the diff for this turn.
2. The packet is pasted into the reviewer pane (spawned on demand, or kept open, per config).
3. The reviewer calls `submit_review`: verdict (`approve` or `changes`) and findings (file, line, severity `blocker|warning|nit`, text).
4. Findings above the strictness threshold go to the builder as a directed note. If the builder is idle and `wake` is `paste`, they are pasted into its pane; otherwise they arrive with its next tool call or prompt through the inbox.
5. After `maxRounds` (default 2) the loop stops and the developer decides. `zrun review dismiss <id>` records a rejected finding so it is not raised again.

The diff comes from a per-turn snapshot (tree hash at turn start versus now) limited to the builder's `touched` files; hunks touched by more than one agent are marked shared.

### Modes and setup
`zrun setup` runs on first `zrun run` or `zrun term` when no config exists (`--yes` takes defaults). Four questions: review mode, who reviews (same agent now), strictness, review pane behaviour. Default mode is **manual**, because automatic review spends money in the background; the wizard shows the automatic option with a cost note.

| Mode | Behaviour |
|---|---|
| `off` | no reviews |
| `manual` | `zrun review` reviews the working diff on demand |
| `turn` | Stop hook triggers a review when a builder turn ends |
| `commit` | pre-bash hook intercepts `git commit`; no passing review for the staged diff means warn or block per `commitGate` |

Change later with `zrun config review <mode>` (persistent), or `zrun review on|off|auto|manual` (live session, read by the daemon on each trigger). Precedence: flag, env, project `.zrun/config.json`, global config, default. The status bar shows the mode and the last verdict.

```json
{ "review": { "mode": "manual", "reviewer": "same", "strictness": "blockers",
  "minLines": 10, "maxRounds": 2, "maxPerHour": 6, "commitGate": "warn",
  "wake": "paste", "pane": "on-demand" } }
```

### Cost and noise guards
Skip trivial turns (under `minLines`, docs-only, lockfiles, generated dirs); `maxPerHour` cap with a counter in status; round cap; a review in flight is re-aimed at the latest diff instead of queueing another. Findings below the strictness threshold are stored but not sent to the builder.

### Build order
1. Config module and `zrun setup` / `zrun config`.
2. Role on sessions, read-only enforcement, `zrun spawn`.
3. Per-turn snapshot and diff.
4. `submit_review` tool, review records, directed delivery and wake.
5. Modes: manual, then turn, then commit gate.
6. Status bar mode and verdict.
Tests live in `test/` as before: config precedence, read-only denial, snapshot diff scoping, round cap, dismissal, rate cap.

### Later
Cross-agent reviewer; tester role that runs tests after a turn; planner that splits a task across builders in separate git worktrees; review records as a Studio view in hosted mode.

## Distribution: open source, hosted, Studio and teams (planning)

### Product tiers
| Tier | What it is | Who pays |
|---|---|---|
| Local (open source) | `zrun` CLI, daemon, hooks, MCP server, tmux layer, handoff, review; file storage on the developer's machine | free |
| Hosted | the same CLI storing state in ZeroLock cloud: sync across machines, durable handoff, cross-machine claims, audit log | per developer |
| Studio | web app over hosted data: live board, timelines, reviews, approvals, audit | per seat |
| Teams | shared projects across developers, roles, org policies, SSO, retention | per seat, plus enterprise |

The line: everything one developer needs on one machine stays free and open. Anything that needs a server, other people, or retained history is paid.

### Open source decisions (decided)
- **License: Apache-2.0**, in `LICENSE` with a `NOTICE` file. It covers `zrun run` only: the CLI, daemon, hooks, MCP server, tmux layer, handoff, review, and the storage adapter interface. Apache-2.0 gives an explicit patent grant and is acceptable to companies. The ZeroLock name and logo are not licensed (NOTICE says so).
- **Closed for now:** the ZeroLock gateway, the hosted control plane and Studio stay closed source. The open CLI talks to the gateway only through the storage adapter interface and the public wire protocol, so the open code never contains gateway logic. Revisit opening the gateway later if self-hosting demand or trust requires it.
- **Contributions:** DCO sign-off (no CLA), CONTRIBUTING.md, issue templates, a public roadmap taken from this document. Because contributions are under Apache-2.0 with no CLA, relicensing later needs contributors' agreement; this is accepted.
- **Boundary rule:** nothing in this repository may import closed code. The hosted adapter is written against the wire protocol only and can live in this repo as a thin client.
- **Trust and safety, because hooks run commands on developers' machines:** `zrun init` shows exactly what it will add to agent settings and asks first; SECURITY.md with a disclosure address; npm releases with provenance and signed tags; no telemetry by default (anonymous opt-in usage counts only); transcripts and diffs never leave the machine in local mode.
- **Naming:** `zrun` on npm, the ZeroLock brand and trademarks need checking before launch; `package.json` stays `"private": true` until the release phase so nothing is published by accident.
- **Launch material:** a 60-second recording of two agents colliding without zrun and cooperating with it, a quickstart that works in 3 commands, and an honest compatibility table (Claude Code supported, Codex partial, others later).

### Hosted mode
- The daemon stays local, because hooks must answer in milliseconds. In hosted mode it syncs with the ZeroLock gateway: claims and presence become shared state so two machines see the same claims; working state, notes, review records and approvals are stored durably.
- Mapping: a fixed set of shards per user and project (`zl-claims`, `zl-state`, `zl-presence`, `zl-notes`, `zl-approvals`), because of the beta shard quota.
- Offline: the daemon queues writes and works from its local copy; on reconnect, decision-shard conflicts are resolved by the gateway and the local copy is corrected.
- Authority: inside one machine the local daemon decides immediately; across machines the gateway decides, and the loser is told who holds the claim.
- Data boundary: claims, labels, paths, working state, review findings (file, line, text) and verdicts may sync. Diffs, code, transcripts and prompts do not leave the machine unless a team turns that on.
- `zrun login` (browser sign-in, token in the OS keychain), `zrun storage use local|hosted`, and a one-time import of local state.

### Studio
- **Live board:** sessions, roles, current tasks, claims and who holds what, across every machine in a project.
- **Timeline:** the lane view over `trace_events` (already designed in zlock-studio).
- **Reviews:** verdicts and findings per change, rounds, dismissals, and which findings the builder fixed.
- **Approvals:** a queue for irreversible actions; the approver role can approve from the web or phone.
- **Handoffs:** when and why work moved between agents or people.
- **Policies:** set review mode, commit gate and protected paths for a whole organisation; the local daemon fetches and enforces them.
- **Metrics that justify the price:** collisions prevented, duplicate work avoided, review findings accepted, handoffs completed, idle time at usage limits.

### Teams
- Shared projects: one developer's agent sees that another developer's agent holds `auth/`, including across machines.
- Roles reuse Studio's existing set (owner, admin, developer, approver, viewer) mapped to capabilities.
- A human can be the reviewer: findings entered in Studio arrive in the builder's inbox the same way agent findings do.
- Org policies override local config where the org says so (for example, commit gate required on `main`).
- Enterprise: SSO, audit export, data residency, and a self-hosted gateway cell using the Docker setup already in zlock-studio.

### Sequence
1. Phase R: ship the open-source local product, collect usage and bug reports from developers.
2. Phase 5 hosted beta for individuals: sync across two machines, using the existing waitlist.
3. Phase 6a: Studio read-only views (board, timeline, reviews) on hosted data.
4. Phase 6b: teams, shared projects, roles, policies, approvals.
5. Enterprise: SSO, self-hosting, retention.
Each step is gated on real use of the one before it.

### Open questions
Free limits for hosted (projects, retention); whether review diffs may ever be stored hosted; anonymous telemetry yes or no; what vendors (Anthropic, OpenAI) might ship natively and how zrun stays useful across agents (cross-agent coordination and handoff are the durable value).

## End-to-end test and what it found (December 2026)
`test/e2e/end-to-end.test.ts` runs the real CLI and daemon under real tmux with a scripted stand-in for Claude Code (`test/e2e/fake-agent.ts`). The stand-in does what Claude Code does with the flags zrun passes: runs the hooks from `--settings` with the same JSON on stdin and honours exit code 2, honours `permissions.deny`, starts the MCP server from `--mcp-config` and calls tools, and takes prompts pasted into its terminal. It covers: both panes registering with their roles, announce and edit hooks, the Stop hook asking for working state, a review packet pasted into the reviewer pane, the reviewer's edit refused (by the hook, and by settings), `submit_review` findings (blocker sent, nit held), the idle builder woken by paste, the commit gate blocking an unfixed change, a fix being reviewed and approved, and the commit then passing.
It found one real bug: after the Stop hook asked for state, the second Stop call returned early and never ended the turn, so claims were not released, the builder stayed "working" and no change was recorded for review. Fixed, covered by the test. It also showed the commit gate re-sending an already-reviewed diff; it now tells the builder to fix the findings instead.
Hooks now start through a lightweight entry (`src/cli.ts` loads only the hook code; everything else is in `src/main.ts`): 23 ms instead of 60 ms per hook call.
Verified without a model: Claude Code 2.1.335 accepts `--settings`, `--mcp-config`, `--append-system-prompt`, `--allowedTools` and `--disallowedTools`. Not verified: how the real model behaves with the stop-hook text, reviewer prompt and pasted packets; that needs the manual real-agent run in docs/TESTING.md.

## Reviewer auto-spawn and stale-daemon detection

- `ping` returns `{pid, build, sessions}`; `build` is the mtime of the daemon's `server.js`. `ensureDaemon` compares it with the CLI's own build: with no agents attached the old daemon is replaced; otherwise the developer is warned once to run `zrun daemon stop` after closing agents.
- When a review is due and no reviewer session exists, the daemon opens a detached reviewer pane (`split-window -d`, below the builder, so focus never moves), records a pending review, and sends the change when the reviewer's SessionStart arrives (after `reviewerBootMs`, default 2.5 s). One pending spawn per project (60 s window). The commit gate reports "a reviewer is starting" instead of asking the human to open one.
- Limits: builder must run in a zrun tmux pane, agent `claude`, `review.reviewer: same`. Otherwise the old message ("run zrun spawn reviewer") applies.

## Harness (Phase H)

zrun is the enforcement layer around coding agents, not only a coordinator. Research basis: Anthropic's long-running-agent harness work (progress file + git history as the handoff, one feature at a time, no "done" without verification), OpenAI's harness engineering (invariants enforced by custom linters whose error messages carry the remedy), and the agent-harness surveys (verification, permission gates, rollback and budgets belong outside the model). zrun enforces these through hooks, not prompts.

| Capability | Mechanism | Where |
|---|---|---|
| Verification gate | Stop hook asks the daemon (`gate_plan`), runs the project's checks itself, reports (`gate_report`). A failure exits 2 with the output tail, so the agent must fix and finish again. Daemon caps retries (`gateRetries`, default 2) so it cannot loop; at the cap the developer is told. Chat-only turns are not gated. | `src/harness/checks.ts`, `hooks.ts`, `server.ts` |
| Commit checks | `shell_start` for `git commit` returns the `commit` checks; the pre-bash hook runs them and blocks the commit on failure. Runs beside the review commit gate. | `server.ts`, `hooks.ts` |
| Command guard | Force push, `reset --hard`, `git clean -f`, `checkout .`, `rm -rf` of broad paths, `branch -D` refused for builders; extra `blockedCommands` regexes. | `policy.ts` |
| Protected paths and task scope | `check_edit` consults `.zrun/harness.json` `protectedPaths` and the task's `allowedPaths` before claims. | `policy.ts`, `server.ts` |
| Task contract and budgets | `zrun task "goal" --allow ... --done ... --max-turns n`. Written to `.zrun/task.json` (local). Injected into the agent's context each prompt. Past `maxTurns` or `maxMinutes`, edits are refused and the agent is told to summarise. The task can only narrow the policy's limits. | `src/harness/cli.ts`, `policy.ts` |
| Checkpoints and rewind | A parentless commit under `refs/zrun/ckpt/*` pins the tree each turn starts from (never garbage-collected, developer's branches/index untouched). `zrun checkpoints`, `zrun rewind <id>` (dry run), `--apply` restores and deletes files; a pre-rewind checkpoint makes a rewind undoable. | `checkpoint.ts` |

Policy file: `.zrun/harness.json` is checked in (checks, gateRetries, protectedPaths, guardDestructive, blockedCommands, maxTurns, maxMinutes). `zrun harness init` proposes checks from package.json / pyproject / Cargo / go.mod. Checks run in the hook process, so a slow test run never blocks the daemon; the hook timeout is 900 s.

Not yet built: run log and `zrun report` (traces of turns, gate results, retries, review rounds), per-check `paths` filters (skip a check when unrelated files changed), checks for Codex (needs Codex hook verification), policy inheritance from a hosted gateway.

## Run log and report

Every decision the harness makes is appended to `<dataDir>/projects/<id>/runlog.jsonl` (rolled over at 5 MB, owner-only, never in the repo): session, turn_start/turn_end (duration, files, lines), gate (attempt, failed checks, gave up), review (verdict, round, findings by severity, how many reached the builder), block (edit/command/budget/claim/commit with reason), checkpoint, limit. `zrun report [7d|24h] [--json]` aggregates per agent: turns, average turn time, files and lines changed, verification first-pass rate, retries, give-ups, blocks, plus review totals and the most frequent block reasons (a noisy rule shows up at the top). Pure aggregation in `src/runlog/report.ts`, covered by tests. UI design for managing agents: docs/UX.md.

## Board and multiplexer (Phase U)

`zrun` (no arguments, in a terminal) starts the project's tmux session with two windows, `board` and `agents`, opens it in a new iTerm2 tab / Terminal window, and configures the session (mouse, tab bar, `prefix b` / `prefix a`). New engine surface: `SpawnOptions.newWindow` / `.window`, `PaneEngine.focus`, `selectWindow`, `configureSession`.

The board is a client of one daemon RPC, `cli_board`, which returns `BoardState` (agents with phase, waiting, limit, turn/budget, gate state, review round, files, held count; claims; attention items; working folders; review mode). Attention is computed in the daemon (`src/board/attention.ts`) so every client agrees. Drawing is pure (`src/board/render.ts`), key handling is a pure reducer (`src/board/view.ts`), files come from `src/board/files.ts` (git, local to the client). Details, rules and the build order: docs/UX.md.

## Tester and pipeline (Phase P)

New role `tester` (sessions have `role: builder | reviewer | tester`; helpers have no turns of their own). Daemon: `spawnHelper(role)` opens a reviewer or tester pane on the left of its builder and runs the waiting work when that helper's SessionStart arrives (`pendingHelper`); `startTest` sends the packet (`src/tester/packet.ts`); `tests_submit` records the verdict and either types the failures into the builder's pane or starts review; `afterTurn` decides the next stage (checks > tester > review). Gating state on the builder session: `checksState` (set by `gate_plan`/`gate_report`), `testState`, `testRound`, `testFiles`. `startReview` refuses while `checksState` is fail (even manual) and, unless forced, while the tester's last result is fail. `check_edit` restricts a tester to `testPaths`. The run log gains a `tests` event. `cli_board` adds `pipelines` (from `computePipeline`) and `activity`. MCP tool `submit_tests`. Config: `tester.mode`, `tester.maxRounds`. Design and ideas: docs/UX.md sections 8-9.

## Receipts, notifications and the autonomy dial

- **Turn receipt.** When a builder turn ends with file changes the daemon records a `Receipt` (files, lines, checks, tests, review, pre-turn checkpoint id, `seen`). Tester and reviewer verdicts and `review skip` patch it and mark it unseen again. Kept in memory (last 30 per project); the board gets the newest 12 plus an `unseen` count. RPCs: `cli_receipts`, `cli_receipt_seen {id|all}`.
- **OS notifications.** The monitor tick computes attention per project and notifies (`osascript` on macOS, `notify-send` on Linux) for each new "needs you" item, once, until it clears. `notify.mode`: `off` | `attention` (default) | `all` (also when a change passes every gate). The first tick only primes, so a restart does not replay old items. Injectable via the `notify` daemon option for tests.
- **Autonomy dial** (`zrun autonomy`): `supervised` (review manual, commits warn, tester off), `gated` (review every turn, commits block), `autonomous` (tester auto, then review, commits block). It writes the existing settings; anything else shows as `custom`. Policy checks and the command guard apply at every level.

## Workspaces and integrate (Phase B)

A workspace is a git worktree for one builder: `<repo>-workspaces/<name>` on branch `zrun/<name>`, created by `zrun workspace new <name>`, `zrun run --workspace[=name] claude`, or `zrun term --workspaces`. In `workspace.mode auto` (default) `zrun term` with two or more agents gives each its own; `always` and `never` force it either way.

- **Identity.** `projectRoot(cwd)` resolves a linked worktree to the main checkout, so every workspace shares one project id: one board, one policy (`.zrun/harness.json`), one run log, one config. `worktreeRoot(cwd)` is where the agent works. Sessions carry `root` (worktree), `mainRoot` and `workspace`.
- **Claims.** A claim only conflicts inside the same `workspace`; the same relative file in two workspaces is two different files. Human (IDE) holds on the main checkout do not block workspace agents.
- **Helpers.** Tester and reviewer panes open in the builder's worktree and read that workspace only. A frozen snapshot for them is still open.
- **Board.** Agent lines show `ws <name>`; two builders sharing one tree raise a "soon" attention item pointing at workspaces.
- **`zrun integrate <name> [--commit] [--check]`** (`src/workspace/workspace.ts`). Refuses if the workspace has uncommitted changes (`--commit` commits them as `zrun: <name>`) or the main checkout has tracked changes. Merges the workspace branch into a scratch worktree of the current branch (`--no-ff`); a textual conflict is reported with the file list and aborted. Runs every project check on the merged result. Only if all pass does the base branch fast-forward to the merge commit. Files both sides changed are listed as a semantic-conflict hint. `--check` stops before moving the base. It never pushes.
- Not yet in integrate: tester and review on the merged result (checks only).

### Dependencies in workspaces
A worktree is a fresh checkout, so `node_modules`, `.venv` and `venv` are missing and project checks (and agents) fail with "command not found". `linkDependencies` symlinks them from the main checkout into every workspace and into the scratch merge used by `integrate`. The names are first added to `<git-common-dir>/info/exclude`, because a `.gitignore` rule written as `node_modules/` does not match a symlink; without that, a link could be committed. If the exclude entry cannot be written, nothing is linked.

### integrate: baseline, and landing everything
Checks that fail on the merged result are re-run on a second scratch copy of the base branch. A failure with the same output (directories aside) is *pre-existing*: reported, not blocking. A check that fails differently, or only after the merge, blocks. `zrun integrate` with no name lands every workspace that has changes, one after the other (each merge builds on the previous one), committing uncommitted work as `zrun: <name>`.

### Adding agents to a running session
`zrun term claude` while the project's session is running adds a builder (own workspace) to it instead of ignoring the request. If a terminal is already attached, no second tab is opened (a second attach shows the same panes, which looked like a duplicate session).

### Landing workspaces automatically
`workspace.integrate` = `auto` (default) | `suggest` | `manual`. The daemon checks every ~5 s: a workspace whose builder is idle, whose latest receipt passed its gates (checks not failed, tests not failing/pending, review approved/waived/off; with review `manual` a pending review does not hold it), and which has changes, is merged by a child `zrun integrate <ws> --commit --auto --json`. That runs the scratch merge + baseline-aware checks. **Complex changes are verified but not merged** and surface as a "needs you" item: more than `workspace.maxFiles` files (12), more than `workspace.maxLines` changed lines (400), or files the base also changed. A blocked merge (new check failure, conflict) is also an attention item; the base branch is never touched. States (`ready`, `merging`, `landed`, `needs-you`, `blocked`) are drawn in a LANDING block on the board; `suggest` only shows `ready`.
`workspace.gate` = `auto`: with 2+ builder workspaces running, `review.mode manual` is raised to `turn` and `commitGate` to `block` (autonomy "gated"). Stronger explicit settings are kept; `workspace.gate off` disables it.

### One reviewer, several builders
Reviews and tests are per builder turn. A reviewer or tester handles one change at a time; further changes wait in a per-project queue and are sent when it submits. `ZRUN_AGENT_ARGS` adds flags to every agent launch.

### Keeping a workspace current
`workspace.sync` = `auto`: when a builder starts a turn in a clean workspace, the base branch's newer commits are merged in first (`syncWorkspace`; a conflict is aborted and reported) and the agent is told what changed. With uncommitted work it is only warned. `zrun workspace sync <name>` does it by hand. The review packet says when the base has commits the workspace lacks, so the reviewer judges only the diff and does not flag other builders' landed work.

### Per-workspace environment
Agents started in a workspace get `ZRUN_WORKSPACE` (name), `ZRUN_WORKSPACE_INDEX` (1, 2, ...) and, when `PORT` is not already set, `PORT=3000+10*index`, so dev servers in two workspaces do not fight over a port. Databases or caches should key off `ZRUN_WORKSPACE`.

### Token and cost accounting
Claude Code passes `transcript_path` (verified on the real binary) in every hook payload. The prompt hook records where the turn starts in that file; at turn end zrun reads the assistant messages appended since (each message once; streamed duplicates collapse by message id) and logs a `usage` run-log event: model, calls, input, cache write, cache read, output, **prefix** (what the first call sent: system prompt, tool definitions, earlier context) and an estimated USD. Reviewer and tester turns are attributed to the builder they worked on. Receipts carry the builder's tokens and the helpers' tokens; `zrun report` shows tokens by role and the "zrun tax" (reviewer + tester tokens and dollars relative to the builders'). Prices are list-price estimates by model family; override or add models in `<data dir>/prices.json` (`{"model-substring": [inputPerMTok, outputPerMTok]}`). Codex later, from its rollout files. Debug: `ZRUN_HOOK_DUMP=<file>` appends every hook payload.


## Store contract

Durable coordination data is three primitives behind small interfaces: an append-only log (notes), a versioned value with an optimistic check (working state; `putState` takes an expected version and throws `StaleStateError`), and leases (`src/storage/lease.ts`). `test/helpers/store-conformance.ts` is the conformance suite every implementation must pass. The local file store is the default; a remote store would be another implementation of the same contract.
