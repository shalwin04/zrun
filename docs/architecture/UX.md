# zrun UX: managing many agents from one place

Status: step 1 of the build order is built (board, attention list, files tab, multiplexer layout). The rest is design.

## 1. What herdr does (from its docs, v0.9.5)

- **Model.** Workspace (one per repo/task) > tab (a layout, e.g. agents / logs / review) > pane (a real terminal). Sidebar state of a workspace rolls up from the agents inside it, so you see which project needs you without opening it.
- **Agent states.** blocked (needs input/approval), working, done (finished, not yet looked at), idle (seen), unknown. "Done" is tracked per client: looking at a completion in one client does not clear it in another. This "unseen" notion is the best idea in the product.
- **Navigation.** Mouse-native (click, drag borders, right-click menus) with tmux-style prefix keys as an optional layer. `prefix+g` Goto picker: every agent on its own row grouped by workspace, `/` search (name, agent kind, tab, workspace, branch, path), `b/w/i/d` filter blocked/working/idle/done, location and path of the selection shown below.
- **Persistence.** Client/server split: detach with `prefix+q`, the server keeps panes running. After a restart it restores layout and runs each agent's *resume command*. Named sessions for fully separate namespaces; several machines in one window.
- **Agents drive it.** CLI + socket API (spawn panes, send input, `agent wait` until another agent is genuinely blocked).
- **Integration protocol.** Inside a pane, `HERDR_ENV/PANE_ID/BIN_PATH/SOCKET_PATH` are set. An agent reports `working|idle|blocked` (+message), its resume command, and releases on exit, with a monotonically increasing `--seq` so stale reports cannot overwrite newer state. Reports are fire-and-forget so they never slow the agent.
- **Extensibility.** Plugins + marketplace. One Rust binary, no Electron. License: Apache-2.0 per its README (an earlier search result said AGPL; the README is the primary source).

## 2. What herdr cannot show, and we can

herdr knows *state*. It does not know what the agent changed, whether it is correct, whether it is allowed to, or what it cost. zrun has all of that: claims, per-turn diffs, gate results, review verdicts, budgets, checkpoints, a run log. The UI should be built around **"what needs a human decision"**, not "what is running".

## 3. Principles

1. Attention first. The default view answers: who needs me, and for what, in one glance.
2. The terminal stays the agent's. We never reimplement the agent UI; panes are real terminals (tmux today).
3. Every decision is one key: approve, send back, rewind, widen scope, hand off.
4. Quiet by default. Notify on transitions that need a human (blocked, gate gave up, review blocker, budget hit, usage limit), never on routine progress.
5. Mouse and keyboard both work; keyboard is never required to see state.
6. Works inside herdr/Zellij too: report our state to them rather than compete for the screen.

## 4. The board (core idea)

One control surface, `zrun board`, running in its own tmux window (the agents' windows stay untouched). A thin client over the daemon; zero dependencies (ANSI).

```
 zrun  my-app                                  3 agents · 1 needs you
 ───────────────────────────────────────────────────────────────────────
 NEEDS YOU
  ! claude#d2ec   gate failed 3x: test             [enter] open  [r] rewind
  ? codex#91ab    waiting: "Allow npm install?"    [enter] open
 AGENTS
  claude#d2ec  working 4m  turn 3/8  src/auth/**   ✓types ✗test  review r1
  codex#91ab   blocked     turn 1/8  src/ui/**     ✓types ✓test
  reviewer#e2c1 reviewing claude#d2ec (round 1)
 FILES                   held by
  src/auth/login.ts      claude#d2ec
  src/ui/Nav.tsx         codex#91ab
  README.md              you (editing)
 ───────────────────────────────────────────────────────────────────────
 j/k move · enter jump to pane · h handoff · r review now · w rewind · / search · ? help
```

Rows come straight from state we already keep: `Session` (phase, waiting, limitHit, turnCount, gateTries), claims, reviews, harness policy, run log.

## 5. Ideas, ranked by value for effort

| # | Idea | Why | Needs |
|---|---|---|---|
| 1 | **Attention inbox** at the top of the board; `zrun next` jumps to the top item | Replaces hunting through panes. Sources: blocked prompt, gate gave up, review blocker, budget/limit hit, claim conflict | existing state + a small "attention" list in the daemon |
| 2 | **Agent card**: task, phase, age, files held, gate pills (✓types ✗test), review round, turn budget, checkpoint count | Shows the harness working; nothing like it in herdr | existing state |
| 3 | **Turn receipt**: when a turn ends, one block: diff stat, checks, review verdict, `[rewind]` | Review the *outcome*, not the transcript | lastTurn + gate + review |
| 4 | **Unseen-done badge** (herdr's idea) with per-client seen state | Cheap and genuinely good | seen timestamps per client |
| 5 | **Command palette** (`ctrl+k`/`:`) with verbs: handoff codex, review now, rewind, set budget, task | One discoverable entry for every CLI command | board input loop |
| 6 | **File ownership map** (file x agent) with the human shown as "you" | Makes claims visible; unique to us | claims |
| 7 | **Autonomy dial** per project: supervised / gated / autonomous | One setting that maps to policy presets (review manual/turn, gate on, budgets) instead of five | harness + review config |
| 8 | **Task board**: create a task (goal, scope, budget), launch an agent into it, see done criteria tick | Turns the task contract into the unit of work | task.json per task |
| 9 | **Timeline / lanes** from the run log | Replay what happened; also the seed of Studio's lane view | runlog |
| 10 | **OS notifications** only on attention transitions, with a digest option | Walk away safely | attention list |
| 11 | **Report to herdr/Zellij** with their protocol (state, resume command, release) | Lets people keep their multiplexer | herdr `report-agent`, Zellij pipe |
| 12 | **Resume on restart**: record each agent's resume command and layout; `zrun term` restores | Closes herdr's biggest convenience gap | tmux layout save |

## 6. Terminal decisions

- Keep tmux (private socket) as the engine for now; the board is an ordinary pane, so no terminal emulation work is needed for the first release.
- `zrun term` already opens the agents in a new iTerm2 tab / Terminal window; the board becomes window 0 of that tmux session, agents in window 1+, the developer's own shell untouched.
- Keys: board uses single keys (no prefix) because it owns its pane; tmux prefix stays the user's. Mouse: click a row to jump, click an action to run it.
- Later (docs/architecture/TERMINAL.md T1-T3): own host and Rust. The board protocol is just daemon RPCs, so it survives that move.

## 7. zrun as a multiplexer (decided)

`zrun` on its own now opens a multiplexer on its private tmux server, in a new terminal tab/window (the developer's own terminal stays theirs):

| tmux window (tab) | Contains |
|---|---|
| `board` | the control surface (`zrun board`): Board tab and Files tab, switched with `1`, `2` or Tab |
| `agents` | agents side by side; a reviewer splits below its builder; handoff targets split right (detached, so focus never moves) |

- Tab bar on top (tmux status), mouse on (click a tab, drag borders, scroll). `prefix b` = board, `prefix a` = agents, set on zrun's own server so the developer's tmux is untouched.
- Landing: on `agents` when agents were started, otherwise `board`.
- `zrun board` / `zrun files` can also run standalone in any terminal.
- tmux stays the engine until the own-host phase (docs/architecture/TERMINAL.md); the board is plain daemon RPC (`cli_board` returns JSON), so a native host can reuse it.

### Board tab
Attention list (what needs a human, most urgent first), agents (state, turn/budget, gate, review round, files held), files held. Keys: `j/k` move, `enter` jump to that agent's pane (tmux `select-window`+`select-pane`), `h` hand off to the other agent, `r` review now, `w` rewind, `x` release claims, `:` command palette, `tab` Files, `q` quit.

Command palette (`:` or ctrl+k): type to filter, enter to run. Commands run the same `zrun` CLI the developer would type and show its output in an overlay: handoff to codex/claude, review now / waive / status / mode (turn, commit, manual, off), rewind, checkpoints, release claims, run project checks, report, status, doctor. Rewind: pick a checkpoint, preview the files that would be restored or deleted, `y` applies (a safety checkpoint is taken first, so it can be undone).

Input handling: a fast chunk of keys (typing or paste) is split into single keys and handled in order.

Attention rules (src/board/attention.ts): agent waiting for an answer; verification gate gave up (names the failing checks); review round limit reached with findings open; usage limit hit; turn/time budget used up. A working agent never appears.

### Files tab ("all working folders and files")
Working folders = every project that has had an agent (persisted in `recent-projects.json`) plus the current one; `[` and `]` switch. The tree shows tracked and untracked files (git ls-files, ignore rules applied; plain walk outside git), a status letter per file (M, A, ?, D), changed-file count per folder, and who holds each file or folder (`← claude#d2ec`). `enter`/space opens a folder.

## 8. Pipeline, tester and layout (built)

### The flow of a change
Every builder's change moves through **build > checks > tests > review > done**. The board draws it at the top, one block per change in progress:

```
 FLOW  claude#d2ec  add login with rate limiting                       ↺ round 2
       ✓ build ─▶ ✓ checks ─▶ ● tests ─▶ ○ review ─▶ ○ done
       tests: claude-tester#7a1f
```

Symbols: ✓ passed, ● running, ✗ failed or sent back, ○ waiting, – off. `↺ round n` shows how many times it has been sent back (tests or review). A stage that is off (no checks configured, tester off, review off) is skipped and does not block done. Pure logic in `src/board/pipeline.ts`; the daemon feeds it session facts in `cli_board`.

### Order of the gates
1. **Checks.** The project's turn checks run when the agent tries to finish (the verification gate). Failing checks go back to the builder. If the gate gives up, the change is **not** sent to the tester or the reviewer, and the review cannot be started by hand either: "the project checks are failing; fix them first".
2. **Tester** (`tester.mode auto`). A third role. A tester pane opens on the left of the builder and gets the task, the builder's state and the diff. It writes new test cases under the test paths only (`testPaths` in `.zrun/harness.json`; defaults cover test/, tests/, __tests__/, *.test.*, *.spec.*, test_*.py, *_test.go), runs them, and calls `submit_tests`. Anything else it tries to edit is refused ("you are the tester: you may only write test files"). Tests live in the repo as uncommitted files, so the reviewer sees them and the developer keeps or deletes them.
   - **fail:** the failures are typed into the builder's pane (and left as a note). The builder fixes the code and finishes again: checks, then tests round 2. After `tester.maxRounds` the developer decides.
   - **pass:** the change goes on to review; the review packet lists the tests the tester wrote.
3. **Review** (`review.mode turn`). As before, with the round cap and strictness filter. A manual review (`r`) is the developer's call and skips the test gate, but never skips failing checks.

`zrun test` (or the palette) sends the latest change to the tester by hand. `zrun spawn tester` opens a tester pane. Settings: `zrun config set tester.mode auto|off`, `tester.maxRounds 1-5` (default off, because it costs agent time).

### Layout
- Wide screens (>= 110 columns): two columns, NEEDS YOU and AGENTS on the left, FILES HELD and ACTIVITY on the right. Narrow: stacked. Section rules with counts, selection marker `›`.
- **New panes open on the left** (reviewer, tester, handoff target, second agent). tmux `split-window -b`; the tester goes under the reviewer when one exists. Layout presets (main-left, tiled, focus) are an idea, not built.
- **Open files:** in the Files tab, `enter` (or `e`) on a file opens it in `$VISUAL`/`$EDITOR` in its own tmux window named after the file (it closes when the editor exits, returning to the board); outside zrun's tmux the terminal is handed to the editor and back. `enter` on a folder still folds it.

## 9. More ideas (not built)

- **Spec-first mode:** before building, a planner turns the task into a contract (allowed paths, done criteria, test cases) the tester starts from, so tests are written against intent, not against the builder's code.
- **Mutation check:** the tester deliberately breaks the code under test; tests that still pass are weak and are sent back.
- **Second opinion on disagreement:** when the tester says pass and the reviewer says changes (or the reverse), the board flags the conflict to the developer instead of looping.
- **Parallel lanes:** several builders, each with its own flow strip, plus a merge lane that runs the full checks on the combined tree.
- **Flow templates:** `.zrun/flow.json` to choose stages and order per project (e.g. security reviewer for auth paths, doc checker for public API changes).
- **Cost and time per stage** in the flow strip and in `zrun report` (which stage fails most, which loops longest).
- **Layout presets and saved layouts**, restored after a restart.
- **Cross-agent roles:** tester on Codex, reviewer on Claude, once Codex hooks are verified.

## 10. Build order (updated)

1. DONE: attention list, board (Board and Files tabs), multiplexer layout.
2. DONE: board actions and command palette.
3. DONE: pipeline flow strip, checks-before-review gating, tester role, responsive layout, open files, panes on the left.
4. NEXT: turn receipts, unseen-done badge, OS notifications on attention transitions, autonomy dial.
5. herdr/Zellij state reporting, resume commands and layout restore.
6. Task board and timeline (Studio overlap).
7. Own terminal host / Rust (docs/architecture/TERMINAL.md).

Known limits: the tester and reviewer run on Claude only; the flow strip shows the latest change per builder, not history; mouse works for tmux tabs only; the tester has not run against a real agent yet.

## 11. Receipts, unseen badge, notifications, autonomy

Tab `3 Receipts` lists finished turns, newest first: time, builder, task, files, lines and three pills (checks, tests, review). A dot marks receipts you have not looked at; moving onto one marks it seen (`d` one, `D` all) and the tab title carries the unseen count. `w` rewinds to just before the selected turn (same preview and confirm as the rewind picker). The header shows the autonomy level (`zrun autonomy`, or the palette). OS notifications fire when something needs you; set `notify.mode` to `all` to also hear about changes that passed everything. CLI: `zrun receipts`.

## 12. Workspaces

`zrun term claude codex` gives each builder its own workspace by default (one git worktree each, branch `zrun/<agent>`), so they cannot overwrite each other. The agent line shows `ws claude`. `zrun workspace list` shows each workspace, whether it is dirty and how many commits the base lacks. `zrun integrate claude` merges it into your current branch after the checks pass on the merged result, and never pushes; `--check` tries it without moving anything. If two builders share one tree the board says so under "needs you (soon)".

## 13. Deciding from the board
Select an item under NEEDS YOU (j/k); the keys for it appear under it. Round limit reached: `s` waive the review, `c` one more round. A workspace that needs you: `l` land it now, `v` see why (re-checks the merge). Blocked: `v`. `enter` opens the pane of the agent involved. The same commands are in the `:` palette.
