# aossh Protocol & Remote File Contract

## Zero Remote Installation Guarantee

The remote host only needs:
- OpenSSH server (`sshd`)
- POSIX `/bin/sh`
- Standard Unix utilities (`mkdir`, `cat`, `mv`, `chmod`, `ls`, `wc`, `tail`, `sleep`, `find`)

No remote daemon, database, Python, Node, Bun, `jq`, or listening port is required.

## Directory Layout (`~/.aossh/apps/<app-id>/`)

| Path | Single Writer | Semantics |
| --- | --- | --- |
| `manifest.json` | Presenter (or bridge on create/mode switch) | Atomic write (`tmp` + `mv`). Points to active `revision` (`0` = raw streaming mode). |
| `work/events.jsonl` | Worker (plus system/action/presenter status entries) | Append-only NDJSON stream of reasoning, text, commands, output, `op_call`, `op_fallback`. |
| `work/activity.json` | Worker & Presenter | Atomic write (`tmp` + `mv`). Live busy status, Pi session token/cost telemetry, and sequence counters. |
| `inbox.jsonl` | Bridge (from Worker dock, forms, and inbox actions) | Append-only NDJSON stream consumed ONLY by Worker (triggers mid-turn Pi `steer()` when active). |
| `presenter_inbox.jsonl` | Bridge (from Presenter dock / direct UI chat) | Append-only NDJSON stream consumed ONLY by Presenter (never wakes or interrupts Worker). |
| `presenter_chat.jsonl` | Bridge & Presenter | Append-only User ↔ Presenter direct UI conversation log. |
| `state/<key>.json` | OpDispatcher / GUI actions / Presenter seeding | Atomic write (`tmp` + `mv`). Backs screen data bindings. |
| `revisions/000N/` | Presenter | Immutable once `manifest.json` points to `N`. Contains `screen.json`, `contract.json`, `ops/*.sh`, `actions/*.sh`. |

## Revision 0 (Prompt-First Streaming Fallback)

Every new app starts at `revision: 0`. The client automatically displays the **Raw Stream** view:
- User prompt input immediately available
- Streaming `worker_reasoning` blocks
- Live `command_start` / `command_output` (stdout & stderr) / `command_end` terminal cards
- Streaming `worker_text` replies
- Presenter lifecycle updates

Once the Presenter publishes Revision 1, the UI hot-swaps to the declarative GUI while keeping bottom popovers for both the **Worker Raw Stream** and isolated **Presenter Chat** plus the unified prompt dock available at all times.

## Coordination Modes

### Async Mode (`mode: "async"`)
- Worker and Presenter operate concurrently.
- Presenter watches `work/events.jsonl` for meaningful milestones and publishes immutable revisions atomically.
- `OpDispatcher` guarantees zero staleness:
  1. Reads live `manifest.json` on every `call_ui_op`.
  2. Resolves `aliases` transparently across revisions.
  3. On breaking changes (removed op or incompatible args on a newer revision), logs `op_fallback` to `work/events.jsonl` (zero data loss) and returns the full updated `contract.json` inline.

### Sync Mode (`mode: "sync"`)
- Deterministic barrier coordination.
- Worker streams reasoning and command output live during its turn, then pauses at turn boundaries while Presenter inspects the stream, publishes any updated revision, and returns the guaranteed-fresh `contract.json` before the Worker resumes.
- Trades a small turn-boundary pause for maximum simplicity and zero stale calls.

## Security Boundaries
- Local bridge binds to `127.0.0.1` by default (or strictly the Tailscale IPv4 with `--tailscale`).
- Validates `Origin` header and a cryptographic per-session auth token (query `?token=...` + `HttpOnly; SameSite=Strict` cookie on non-loopback binds) on WebSocket upgrades and API calls.
- Browser can only invoke named actions declared in the active revision's `contract.json`—never arbitrary shell strings.
- Every remote path and argument is validated against strict identifier allowlists and POSIX single-quoted; payload bytes pass over `stdin` only.
- Disconnection disables actions and flags stale data; mutations are never retried automatically.
