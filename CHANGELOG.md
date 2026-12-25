# Changelog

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
