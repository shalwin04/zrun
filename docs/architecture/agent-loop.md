# The `zrun code` loop

How the built-in coding agent loop is put together. User-facing usage is in [docs/site/code.md](../site/code.md).

## Module map

```
src/agent/
  core/        provider-neutral loop; knows nothing about HTTP or the filesystem layout
    types.ts     Message, ToolCall, Usage, Price, Provider and Tool interfaces
    loop.ts      runLoop: the turn cycle, budgets, gate, stuck detector, verify round
    context.ts   what the model sees each turn: stub old output, textualize old calls, then a deterministic ledger; sized by the provider's reported tokens
    caps.ts      head+tail cap on tool output
    retries.ts   similar-failure detector: nudge, then stop
    (providers/http.ts: retrying POST, abortable backoff, request timeout, SSE reader with idle timeout, stream retry)
    zrun.ts      the only file that touches zrun term (daemon): register, check_edit, record_*, inbox, turn_end, as hooks; chainHooks composes it with the permission policy
    mcp.ts       stdio MCP client, config loading, tool_search/tool_call (definitions never enter the prompt)
    skills.ts    SKILL.md discovery (.zrun/.claude, project then home), prompt list, `skill` tool
    sandbox/     SandboxSpec (versioned JSON contract), seatbelt.ts, bwrap.ts, proxy.ts (host allowlist), index.ts (detect, create)
    permissions.ts  hooks (beforeTool/afterTool), default policy: allow / ask / deny, --allow kinds and hosts
    log.ts       JSONL event log (start, request, response, tool, ...) and request hashes
    resume.ts    plan items; rebuild messages, notes and plan from a log (`--resume`)
    replay.ts    scripted and replay providers (tests and deterministic replays)
  providers/   one file per wire format
    anthropic.ts Messages API with cache marks
    openai.ts    chat completions (also Gemini's OpenAI-compatible endpoint)
    http.ts      POST with retry; a spending-cap 429 is not retried
  tools/       read, write, replace, edit (hash-checked), find, grep, bash, job, note, todo, skill, delegate
  env.ts       environment snapshot sent with the task (tools, versions, project files)
  cli.ts       `zrun code` and `zrun code inspect`: flag parsing, preflight, provider choice
```

The core takes a `Provider` and a list of `Tool`s and returns a `RunResult`. Providers and tools are plugged in from outside, so the loop is tested with scripted providers and no network.

## One run

```mermaid
flowchart TD
  A[task + --check contract] --> P[preflight: run the check once, record the baseline failure]
  P --> R[build request: system prompt, ledger, recent turns]
  R --> M[model call]
  M -->|tool calls| T[run tools: output capped, installs guarded, edits hash-checked]
  T --> S{budget, timeout, stuck?}
  S -->|stop| E[end: budget / stuck / error]
  S -->|continue| R
  M -->|no tool calls| V{--verify set and not yet done?}
  V -->|yes| VP[send outside re-check prompt once] --> R
  V -->|no| G{contract passes? --baseline: no worse than before?}
  G -->|pass| D[end: done]
  G -->|fail, retries left| F[failure output becomes next message] --> R
  G -->|fail, no retries| E
  M -->|provider error| E
```

Every request, response, tool call, context change, verify round, gate result and ending is appended to a JSONL log (`<dataDir>/code-runs/`, or `--log`). `zrun code inspect <log|last>` prints it, and `--tokens` shows where each request's characters went (the request event carries a `chars` breakdown); the replay provider can re-run a log without calling the model.

## Decisions worth knowing

- **The contract decides done.** The model saying it is finished is not enough; the `--check` command must pass (or, with `--baseline`, fail no worse than it did before the run).
- **Budgets are hard stops.** Calls, tokens, minutes and dollars (dollars need a user-supplied `--price`; there is no built-in price table).
- **Edits cannot clobber.** `replace` needs an exact, unique match; `edit` takes line hashes (from `read` with `hashes:true`) and fails if the file changed underneath. Read-only tools (`read`, `find`, `grep`) are flagged `readOnly` and run concurrently; the rest run alone, in order.
- **Context is deterministic.** Old tool output is replaced by stubs, old calls by one-line text (which also drops provider metadata such as thought signatures), then by a ledger built without a model call (it reads textualized lines too), so a replay sees the same requests.
- **Provider extras round-trip.** Opaque per-call data such as Gemini `thought_signature` is kept on `ToolCall.meta` and echoed back.
- **Installs are refused outside a container** unless `--allow-outside`.

## Streaming and cancellation

Providers opt in with `stream: true` (the CLI does unless `--no-stream`). `openai` and `anthropic` read server-sent events and fold them into the same `ProviderResponse` as the non-streaming path, so the loop, the log and replay are unchanged; `onDelta` reports text and tool names for live display. The SSE reader ends a stalled stream after `timeoutMs` without data, and `withStreamRetry` repeats the whole request (not on cancel or a final refusal). One abort signal covers everything: an abort during a request, a retry wait, or a tool ends the run as `aborted`. Commands run in their own process group, so a terminal Ctrl-C never reaches them; `shell.ts` tracks live groups and `killAllChildren()` runs on a second Ctrl-C and at process exit.

## Permissions

Every tool call passes `hooks.beforeTool`. The default policy (`core/permissions.ts`) returns allow, ask (kind, reason, summary) or deny. Asks go to `RunOptions.ask` one at a time before a batch starts; with no asker they become a refusal that tells the model not to retry. Outcomes are logged as `permission` events. The same seam is where file claims (zrun term) and the sandbox will attach.

## Sandbox

`bash` and background jobs spawn through `sandbox.wrap(command, cwd, grant)`, which returns what to run instead of `bash -c`. The input is a `SandboxSpec` (plain, versioned JSON: backend, cwd, writable paths, denied-read paths, network none/proxy/open), so the confining side can later be a separate binary (the planned Rust helper) without the loop changing. macOS: `sandbox-exec` with a generated profile; network is denied except the local allowlist proxy (`HTTP(S)_PROXY` is set for the child). Linux: `bwrap` with a read-only root, writable project and caches, hidden credential paths, and no network namespace sharing unless the call holds a `grant` (the permission layer returns grants for approved installs, publishes and hosts). Known limits: Linux has no per-host filtering yet (all or nothing per call); non-HTTP protocols such as `ssh` do not go through the proxy; Windows has no backend.

## Sub-agents

`delegate` (tools/delegate.ts) runs `runLoop` in-process with read tools only, its own messages and a fixed helper prompt, the same provider, hooks and asker, and the parent's abort signal and deadline. Its usage and call count are returned in `ToolResult.usage/calls`, which the parent loop adds to its budget. Its events are logged as `sub` events tagged with the helper id. It is `readOnly`, so several run concurrently. No nesting: helpers are not given `delegate`.
