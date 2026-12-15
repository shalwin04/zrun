---
title: Reference gateway
description: Share notes, the working state and the project brief between machines with a small HTTP server (experimental).
---
# Reference gateway

This is experimental in the 0.1 beta.

By default zrun is local: one daemon, files on your machine. `zrun gateway serve` runs a small server that holds the three things agents coordinate through, so several daemons (a team, several machines) can share them:

- an append-only **log** of notes
- a **versioned value** (the working state), written with an optimistic check: a write that names a version someone else already replaced is refused with `409`
- **leases**: a key (a file, a workspace) is held by one owner until it expires, and the owner renews it while it works

```bash
zrun gateway serve                # 127.0.0.1:8787, prints a token once
zrun gateway serve --port 9000 --token "$ZRUN_GATEWAY_TOKEN"
```

Every request needs `Authorization: Bearer <token>`. The server refuses to listen on anything but loopback unless a token is set, and it is plain HTTP: put it behind TLS (a reverse proxy, a tunnel) before exposing it. State is kept in the zrun data directory; leases are in memory and simply expire if it restarts.

## Routes

| Route | Purpose |
| --- | --- |
| `POST /v1/projects/:id/notes`, `GET .../notes?limit=` | append and read notes |
| `PUT /v1/projects/:id/state`, `GET .../state`, `GET .../state/history` | versioned working state (`expectedVersion` for the check) |
| `GET/PUT /v1/projects/:id/brief` | the project brief |
| `POST /v1/leases/acquire`, `/renew`, `/release`, `GET /v1/leases/get`, `GET /v1/leases?prefix=` | leases |

The TypeScript client (`GatewayClient` in the package) implements the same store contract the local daemon uses, as promises, and passes the same conformance tests.

## Pointing a daemon at it

```bash
export ZRUN_GATEWAY_URL=http://team-host:8787
export ZRUN_GATEWAY_TOKEN=...
export ZRUN_GATEWAY_PROJECT=team-app     # the same name on every machine
zrun daemon stop; zrun term claude codex
```

The daemon keeps its local store as the one it reads and writes, so nothing slows down and it works with the gateway down (it says so once and retries). Writes are replayed to the gateway in order; every few seconds the daemon pulls what others wrote. Notes are merged (never added twice). The working state is last-writer-wins: if someone else wrote first, the daemon takes their version and writes its own on top, so both stay in the history. Claims (which agent holds which file) are not shared yet: each machine still sees only its own agents' claims, so agree on who edits what with notes. Moving claims onto gateway leases is the next step.
