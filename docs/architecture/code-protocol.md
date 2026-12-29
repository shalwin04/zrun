# zrun code machine protocol (v1)

`zrun code --json "<task>" ...` runs the agent loop with no human output. Events go to **stdout**, one JSON object per line. Answers and new instructions come in on **stdin**, also one JSON object per line. Nothing else is written to stdout. Exit code: 0 passed or done, 130 aborted, 1 other endings, 2 usage error.

The protocol version is in the `hello` event. Fields may be added within a version; a breaking change raises the number.

## Events out

| type | fields | meaning |
|---|---|---|
| `hello` | `protocol:"zrun-code"`, `v`, `provider`, `cwd` | first line |
| `note` | `text` | a human-readable notice (sandbox status, MCP servers, failures to start, a dropped connection) |
| `text` | `text` | a piece of the model's reply, as it streams (absent with `--no-stream`) |
| `tool_start` | `name` | the model started a tool call (streaming only) |
| `tool` | `id`, `name`, `args`, `text`, `isError`, `ms` | a tool call finished (`text` is capped output) |
| `usage` | `n`, `input`, `output`, `cacheRead`, `cacheWrite`, `calls` | one model call: its tokens (`calls` = tool calls it asked for) |
| `context` | `n`, `stage` | history was trimmed (1 stub output, 2 old calls to text, 3 ledger) |
| `permission_request` | `id`, `kind`, `reason`, `summary` | the run is waiting for an answer (see below) |
| `permission_result` | `n`, `tool`, `summary`, `outcome`, `reason` | how a permission question or refusal ended: `denied`, `asked-yes`, `asked-no`, `ask-unavailable` |
| `helper` | `agent`, `ending`, `calls` | a read-only helper (delegate) finished |
| `end` | `ending`, `reason`, `calls`, `usage`, `seconds`, `cost?`, `log` | last line. `ending`: passed, done, budget-out, stuck, gated-out, aborted, error. `cost` needs `--price` |

## Lines in

```json
{"type":"permission","id":"p1","answer":"yes"}      // yes | always | no
{"type":"message","text":"also add a test"}          // a new instruction
{"type":"abort"}                                     // stop cleanly (same as one Ctrl-C)
```

- `permission_request.kind` is one of install, sudo, net, publish, delete, secrets, outside, mcp. `always` approves that kind for the rest of the run.
- `message` text is delivered as a user message before the next model call. If the model has just said it is finished, it keeps going to handle the message.
- When stdin closes, every open and later question counts as `no` (the model is told the user declined).
- Lines on stdin that are not JSON are ignored, with a `note`.
- Approve up front instead with `--allow install,net,...` (see the main docs); those never produce a request.

## Example

```
$ echo '{"type":"permission","id":"p1","answer":"yes"}' | zrun code --json "update the readme" --model gemini-3.5-flash
{"type":"hello","protocol":"zrun-code","v":1,"provider":"openai:gemini-3.5-flash","cwd":"/work/app"}
{"type":"note","text":"sandbox: bubblewrap; ..."}
{"type":"text","text":"I'll look at the readme."}
{"type":"tool_start","name":"read"}
{"type":"tool","id":"c1","name":"read","args":{"path":"README.md"},"text":"1|# App\n...","isError":false,"ms":2}
{"type":"usage","n":1,"input":812,"output":40,"cacheRead":0,"cacheWrite":0,"calls":1}
...
{"type":"end","ending":"done","calls":3,"usage":{...},"seconds":9,"log":"/home/u/.zrun/code-runs/2026-12-28T10-00-00-000Z.jsonl"}
```

The same run is also written to the JSONL log (`log`), which is the full record (requests, responses, `sub` events from helpers). `zrun code --resume <log>` continues from it.

## Embedding

The loop, tools, hooks and permission policy are exported from `@zlock/zrun` for use as a library. The protocol is for driving the CLI from another process (a GUI, a multiplexer, an editor, CI, zrun term).
