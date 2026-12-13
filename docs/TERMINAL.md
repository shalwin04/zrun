# Terminal layer: research, gaps and the plan for our own host

Status: research and design. Nothing here is built except the tmux layer described in ARCHITECTURE.md.
Research date: 8 December 2026. Sources are listed at the end.

## 1. What zrun needs from a terminal layer

zrun coordinates agents through hooks and a daemon; the terminal layer is what lets it see and steer the agents' panes. The needs, in order of how much they matter:

1. **Own the processes.** Start each agent in a pane, kill the whole process tree when the pane closes, and know which ports it opened.
2. **Type into a pane safely.** Deliver a handoff, a review packet or findings into an agent's input box, only when the box is ready, and learn whether it landed.
3. **Read a pane cleanly.** Plain text of the screen and scrollback, without escape codes, for state detection and transcripts, with secrets redacted.
4. **Know when something happened.** Output, idle, bell, exit, prompt-ready and "waiting for approval", pushed as events rather than polled.
5. **Show zrun state.** A status line or sidebar: who holds which files, review verdicts, mode.
6. **Survive.** Detach and reattach, restore layout and resume agents after a restart.
7. **Be easy to install.** One binary, works on macOS and Linux, later Windows.

## 2. The landscape

| | tmux (what we use) | herdr | Zellij | own host (proposed) |
|---|---|---|---|---|
| Language, licence | C, ISC | Rust, Apache-2.0 (official repo `herdrdev/herdr`, v0.9.5) | Rust, MIT (v0.46.1) | Rust, Apache-2.0 |
| Server owns the terminals | yes | yes | yes | yes |
| Agent state | none; zrun polls `capture-pane` every 3 s | blocked, working, done, idle, unknown from process names, screen manifests and per-agent integrations | needs you, working, done, failed; agents report with an OSC escape (OSC 7501) with no setup; bells and prompt markers as fallback | from hooks (truth) with screen state as fallback |
| Programmatic control | CLI, plus control mode (`-C`) with `%output`, notifications, subscriptions and flow control | socket API and CLI: spawn panes, read, send text and keys, wait until another agent is blocked, event subscriptions | CLI, WASM plugins | JSON-lines socket protocol designed for zrun |
| Restore after restart | none built in (external plugins) | layout snapshots plus per-agent resume commands; processes do not survive | session resurrection: layout and commands, rerun on demand | same as herdr, with zrun's own session ids |
| Remote and web | SSH only | saved SSH machines in one window | built-in web client and remote attach; own terminal window with tray icon | later |
| Windows | WSL only | beta | native since 0.44 | later |
| Extensibility | scripts and plugins | plugins and a marketplace | WASM plugins | none planned beyond the protocol |
| Coordinates agents' work (claims, stale reads, review, handoff) | no | no | no | not its job; zrun core does it |

The point of the last row: none of them knows what the agents are doing to the files. They show process status. zrun's value is coordination and review on top of status, so the terminal layer is a means, not the product.

## 3. Gaps

### tmux, for our use
1. **No agent awareness.** We infer state by capturing the screen every 3 seconds. That is slow, costs a process spawn per pane per tick, and breaks when an agent redraws its UI.
2. **Blind input.** `send-keys` and `paste-buffer` give no acknowledgement. We cannot tell whether the agent's input box was ready, whether a paste was swallowed, or whether the developer was typing at the same moment. A paste only arrives bracketed if the program asked for it.
3. **Raw logs.** `pipe-pane` writes raw bytes with escape codes. They need terminal parsing before they are readable or can be redacted, and today they are neither.
4. **We do not use control mode.** tmux already offers `%output` notifications, format subscriptions and flow control (`refresh-client -B`, `-f pause-after`). Polling is our gap, not tmux's, and fixing it is the cheapest improvement available.
5. **No restore.** If the tmux server dies, the layout and the agents are gone. Nothing records the command that resumes each agent.
6. **Status line only.** One formatted string per session; no sidebar, no panels, no per-pane widgets, no click targets.
7. **Process tracking is ours.** tmux knows a pane's process id, not its descendants or ports; we walk `ps` and run `lsof`.
8. **Install and version.** macOS does not ship tmux, we need 3.2 for `-e`, and there is no native Windows.
9. **UX debt for non-tmux users.** Prefix keys, copy mode and a default with the mouse off. The private socket keeps the developer's own tmux separate but not the learning curve.
10. **No access control beyond socket permissions.**

### herdr
1. **Observer, not coordinator.** It reports process status. It has no concept of claims, stale reads, edit blocking, review or handoff content.
2. **State from heuristics unless an integration exists.** Screen manifests can misclassify; `unknown` is a real state. Accuracy depends on per-agent integrations.
3. **Pre-1.0.** Versions 0.9.x, a documented protocol-stability section and hundreds of open issues: expect API churn if we depend on it.
4. **Processes do not survive a restart.** Restore re-runs resume commands for supported agents; arbitrary work is lost, as with tmux.
5. **Another environment to adopt.** It replaces the developer's tmux workflow rather than fitting into it.
6. **Cannot enforce.** It cannot block an edit or a commit; only hooks can.
7. **Windows is beta.**

### Zellij
1. **Strongest on agent attention** (inbox, desktop notifications, web client). Competing on "which agent needs me" is a losing position.
2. **Same blind spot as herdr:** status, not coordination. It cannot gate edits or commits.
3. **Reporting protocol is theirs.** OSC 7501 is specific to Zellij; supporting it costs us a small emitter and is worth doing for interoperability.
4. **Plugin runtime is WASM:** powerful, but a second ecosystem to learn and to depend on.

### What this means
- Do not compete with Zellij or herdr on the multiplexer experience. Compete on coordination, review and handoff, and **interoperate**: emit zrun state to herdr (`pane report-agent`) and Zellij (OSC 7501) so developers who prefer those keep them.
- Fix our own use of tmux first (control mode, restore, redaction). Most of the pain in section 3 is ours, not tmux's.
- Build our own host only for what none of them offers: input with acknowledgement, clean redacted text, process ownership, and events designed around hooks. That is a headless host with a thin UI, not a new multiplexer.

## 4. The plan

### T1. Use tmux properly (TypeScript, now)
- Replace the 3-second `capture-pane` poll with a control-mode client (`tmux -C attach`) per project: `%output` for activity, `refresh-client -B` subscriptions for pane title, dead panes and cursor, `%pause` flow control.
- Per-pane agent record: session id, cwd and resume command (`claude --resume <id>`, `codex resume <id>`) saved to disk, plus a layout snapshot, so `zrun term` rebuilds after a crash.
- Clean transcripts: strip escape sequences and redact secrets before anything is written; transcripts off unless enabled.
- Emit zrun state to herdr and Zellij when they are the host.
- `zrun doctor`: tmux version, agent versions, hooks installed, socket permissions.

### T2. Freeze the host protocol (TypeScript and a written spec)
`PaneEngine` becomes a versioned JSON-lines protocol that any host speaks, so tmux, herdr and our own host are interchangeable adapters:
- `spawn {cwd, command, env, size, role}` and `kill {pane, tree}`
- `list`, `get`, `resize`
- `input {pane, text, mode: typed|paste, when: ready|now}` returning `{delivered, reason}`; `ready` waits until the program has enabled bracketed paste and its output has been quiet for a moment
- `read {pane, lines, clean}` returning plain text; `screen {pane}` returning the visible grid
- `subscribe {events}` pushing `output`, `idle`, `bell`, `exit`, `prompt-ready`, `waiting`, `title`
- `children {pane}` with ports; `snapshot` and `restore`
- `status {pane|session, segments}` for the status line
A conformance suite of protocol scripts runs against every adapter; tmux is the first.

### T3. Rust host `zrun-host` (headless first)
- **Process model:** one server per user owns PTYs (`portable-pty`), each pane in its own process group; closing a pane kills the group and reports leftover ports.
- **Terminal model:** an embedded emulator per pane (`alacritty_terminal`, Apache-2.0; or `libghostty-vt` or `wezterm-term` after a bake-off on how Claude Code's and Codex's full-screen UIs render). It gives the clean screen grid, scrollback, whether bracketed paste is on (so input can wait until it is safe), cursor state, and OSC handling (title, 133 prompt marks, 7501, 52 clipboard).
- **Events:** output quiescence, bell, exit and prompt-ready are computed in the host and pushed; no polling anywhere.
- **Redaction:** the log sink strips escapes and redacts secrets before writing.
- **Persistence:** layout and per-agent resume commands snapshotted continuously; restore on start.
- **Security:** Unix socket mode 0600, per-client tokens, no network listener.
- **UI:** a small client over the same protocol (`ratatui` and `crossterm`): tiles, tabs, status line with zrun segments, mouse, scrollback and copy. A web client can follow, because the protocol already carries screen state.
- **Not in scope:** a GPU terminal, image protocols, a plugin runtime.

The hard part is terminal emulation correctness: wide characters, resize reflow, mouse and keyboard protocols, alternate screen behaviour of the agents' own UIs, IME. Reusing a proven emulator crate removes most of that risk; the plan is to test the candidates against recorded sessions of real agents before choosing.

### Gates
- T1 is done when `zrun term` survives a killed tmux server and activity detection is event-driven.
- T2 is done when the conformance suite passes on tmux and on a fake host.
- T3 starts only after the open-source release (Phase R) and real agent runs, and is judged by the same suite plus recorded-session rendering tests. tmux stays supported as an adapter after T3 ships.

## 5. Migration of zrun to Rust

Goal: one static binary with no Node requirement, faster hooks, one language for the host and the core. Started only after the TypeScript version is public, tested with real agents, and its wire protocol is frozen.

**Why it is worth doing.** Hooks run on every tool call. Measured on 8 December 2026: a hook through the full CLI took 60 ms; after splitting a lightweight entry it takes 23 ms, against 11 ms for an empty Node process. A native hook binary starts in a few milliseconds, which matters when an agent makes hundreds of calls. A single binary also removes "install Node 20" from the quickstart and fits Homebrew and `curl | sh` installs.

**Method (strangler, one module at a time, protocol never changes):**
1. **Conformance suite first.** Re-express the 54 TypeScript tests as language-neutral scripts: JSON-line RPC calls with expected results, plus the hook and MCP transcripts the end-to-end test records. The TypeScript implementation is the reference; every Rust piece must pass the same scripts.
2. **`zrun-hook` (Rust binary).** Smallest piece, biggest user-visible gain. The daemon stays TypeScript.
3. **`zrun-host` (Rust).** T3 above, behind the frozen host protocol.
4. **`zrun-core` (Rust).** Coordinator, claims, state validation, review policy, snapshots; the daemon moves in and the TypeScript daemon is retired once the conformance suite and the end-to-end test pass against it.
5. **MCP server and CLI** last.
6. **Packaging.** Prebuilt binaries per platform; the npm package becomes a thin installer that fetches the right binary.

**Preconditions:** release phase done; Phase 0 verification of real agents done; protocol documented and versioned; conformance suite green on the TypeScript reference; at least one release of user feedback.

**Risks:** the rewrite stalls feature work (mitigation: no new features during steps 2 to 4 except bug fixes); behavioural drift (mitigation: the conformance suite and the real-tmux end-to-end test run against both); Windows differences in PTYs, sockets and paths (mitigation: Unix first, Windows as its own gate).

## Sources
- herdr: [README](https://raw.githubusercontent.com/ogulcancelik/herdr/master/README.md), [concepts](https://herdr.dev/docs/concepts), [socket API](https://herdr.dev/docs/socket-api/), [LICENSE (Apache-2.0)](https://github.com/herdrdev/herdr/blob/master/LICENSE). A crates.io mirror of an old release lists a different licence; the official repository's LICENSE and README say Apache-2.0.
- Zellij: [FAQ](https://zellij.dev/faq/), [coding agents](https://zellij.dev/agents/).
- tmux: [control mode](https://github.com/tmux/tmux/wiki/Control-Mode).
- Rust terminal crates: [libghostty-vt](https://docs.rs/libghostty-vt), discussion of [custom terminal emulators in Rust](https://users.rust-lang.org/t/recommendations-and-tips-for-a-custom-terminal-emulator/136549). `alacritty_terminal`, `wezterm-term` and `portable-pty` are named from general knowledge and need a licence and maturity check before adoption.
