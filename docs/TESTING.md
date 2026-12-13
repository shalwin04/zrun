# Testing zlock-run locally

Needs Node 20+ and git. tmux 3.2+ is only needed for `zrun term` (Part 3). Parts 1 and 2 work without it.

## 0. Build

```bash
cd ~/Documents/startup/zlock-run
npm install
npm run build
npm test                # 24 tests; the real-tmux one is skipped if tmux is missing
npm link                # puts `zrun` on your PATH (or use: node dist/src/cli.js)
```

Use a throwaway project so nothing real is touched:

```bash
mkdir -p ~/zrun-sandbox && cd ~/zrun-sandbox && git init && echo "hello" > a.txt && git add . && git commit -m init
```

## 1. Two agents, no tmux (two terminals)

Terminal A: `zrun run claude`
Terminal B: `zrun run codex`

Check:
1. In a third terminal, `zrun status` lists both agents.
2. In A, ask Claude to edit `a.txt`. In B, ask Codex to edit `a.txt` at the same time.
   Expected: Claude's edit goes through and claims the file; Codex's edit is blocked with a message naming the holder. (Blocking is Claude Code only; Codex only gets the MCP tools.)
3. Edit `a.txt` yourself in your editor and save. `zrun claims` shows a hold "the developer (outside edit)", and an agent editing it is told to re-read first.
4. In A, ask Claude to call the zrun `update_state` tool. `zrun state` shows what it saved.

## 2. Handoff

1. In A (Claude), do a little work, then let it finish. A stop hook should ask it to save the working state first.
2. Quit A. Run `zrun handoff codex`. Codex should start already knowing the goal, plan and next action, with no re-briefing.
3. `zrun handoff codex --print` shows exactly what would be sent.
4. Your `AGENTS.md` / `CLAUDE.md` must be unchanged afterwards (the zrun block is removed on exit).

## 3. tmux layer

Install tmux if needed: `brew install tmux`.

1. `zrun term claude codex` opens a tmux session with both agents and attaches. Detach with `Ctrl-b d`, reattach with `zrun term`.
2. The bottom status bar should show a badge like `zrun | claude#ab12 1f | codex#cd34 0f`.
3. From another terminal, in the same project: `zrun handoff codex`. The handoff should appear typed into the running Codex pane.
4. `zrun term stop` closes it.

## What to write down

For each step, note pass/fail and anything surprising. The unverified parts are the most valuable to check:
- Does Claude Code actually stop on a blocked edit (exit code 2) in your version?
- Does Codex pick up the MCP tools via the `-c mcp_servers.zrun...` flags?
- Does a long pasted handoff land cleanly in each agent's input box?
- Does the stop hook prompt appear once and not loop?

## Reset

```bash
zrun daemon stop
rm -rf ~/Library/Application\ Support/zrun     # macOS; Linux: ~/.local/share/zrun
```


## Automated end-to-end test (no model needed)

`npm test` includes `test/e2e/end-to-end.test.ts`. It runs the real CLI and daemon in a real tmux with a scripted stand-in for Claude Code, and walks the whole review loop: two panes, roles, hooks, a review packet pasted into the reviewer, the reviewer refused an edit, findings sent to the builder and the idle builder woken, the commit gate blocking an unfixed change, a fix reviewed and approved, and the commit passing. It needs tmux 3.2+ and skips itself without it.

## Manual real-agent run of the review loop (needs your Claude Code login)

```bash
cd ~/zrun-sandbox            # a throwaway git repo
zrun doctor                  # everything should be ok; codex may warn
zrun config review commit    # or: zrun review auto
zrun config set review.minLines 1
zrun term claude             # builder pane
zrun spawn reviewer          # opens a read-only reviewer pane (run in a second terminal)
```
In the builder pane ask for a small change that has a deliberate flaw (for example "add a function that divides two numbers"). Then:
1. `zrun review` (or let it run automatically in `auto` mode). The reviewer pane should receive a "Review request" with the diff.
2. The reviewer should call `submit_review`. `zrun review status` lists the verdict.
3. If it found blockers, the builder pane should receive the findings without you typing.
4. Ask the builder to commit. In `commit` mode the commit should be held until the change is approved; `zrun review skip` waives it.
Write down: does the reviewer actually call `submit_review` (not just talk)? Does the pasted packet land cleanly in the input box? Does the builder act on the pasted findings? Does Claude Code stop on the blocked commit and not retry in a loop?

## Real Claude Code against a scripted API (no login)

`test/e2e/mock-api.ts` is a stand-in for the Anthropic Messages API. The real `claude` binary runs against it (`ANTHROPIC_BASE_URL`, a fake key, a seeded `~/.claude.json` so first-run dialogs are skipped), so hooks, MCP tools and the TUI all run for real while the "model" follows a script. `real-claude.test.ts` runs headless turns; `real-pipeline.test.ts` runs full multi-agent loops in real tmux panes. Both skip when `claude` or tmux is absent. To try by hand: start the mock, export `ANTHROPIC_BASE_URL`, then `zrun run claude`.

What this cannot tell you: how the real model behaves with zrun's prompts. That needs a real login: run `zrun term claude` in a sandbox repo and walk Part 1 to 3 above.

## User docs alongside code

`docs/site/` holds the user-facing docs (frontmatter + `navigation.json`, ready for the site). Every feature change updates them in the same change, and after each live test the affected page is revised with what we actually saw. `test/docs/docs.test.ts` fails when a CLI command, config key or env var is undocumented.
