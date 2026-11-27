# aossh — Open-Ended Agent GUI over SSH

**Every AI task gets its own live, adaptive GUI over plain SSH — with zero server-side installation.**

`aossh` is a **progressive, asymmetric-attention dual-agent cockpit** built on the [Pi coding agent SDK](https://github.com/badlogic/pi-mono) (`@mariozechner/pi-coding-agent`).

Rather than forcing a pre-designed dashboard on turn 1 or making a busy human wade through 10 pages of prose buried under 30 pages of tool output, every thread starts as a **clean, turn-grouped Pi chat** (with collapsed work traces) and **progressively earns targeted attention surfaces one piece at a time** — only when real complexity warrants them:

1. **Progressive Discovery (Earn Every Pixel):** Simple prompts stay in pure chat (`Rev 0`). When multi-step work uncovers real risks, open tradeoffs, or cross-cutting edits, the **Presenter** adds only the specific earned lenses (`triage_list` for security/critical risks & spec/bug deltas, `decision_list` for 1-click choices with recommendations, `blast_radius` for downstream impact, `brief` for 5-second TL;DRs) beside your live chat — never hiding your conversation.
2. **Multi-Aspect Staged Responses:** React to 5 different aspects in 5 different ways (click a security fix, pick an option on Decision A, challenge Blast Radius row #3 with a 6-word note) and dispatch them together in one crisp structured turn.
3. **Workspace-Shared Attention Profile:** Learned user psychology (`userSignals`, `dismissedPatterns`, `earnedLenses`) persists in `profile.json` and carries across new threads in the same workspace.
4. **Zero-Install Hardened SSH Transport:** Single multiplexed OpenSSH `ControlMaster`, single-writer atomic POSIX files under `~/.aossh/apps/<app-id>/`, and staleness-proof `OpDispatcher`.

> **Server prerequisites:** `sshd`, POSIX `/bin/sh`, and standard Unix utilities (`mkdir`, `cat`, `mv`, `chmod`, `ls`, `wc`, `tail`, `cksum`, `sleep`).
> **No remote daemon. No Python/Node/Bun/`jq` on the server. No open remote ports or port forwarding.**

---

## Architecture Overview

### 1. Zero-Server-Install Transport & Dual-Agent Topology

```mermaid
flowchart LR
    subgraph Local["Client Machine (Localhost or Tailscale)"]
        Browser["Browser UI (React)<br/>BIOS Wrapper + Minimalist Canvas"]
        Bridge["Local Bun Bridge (aossh)<br/>Token + Origin Auth · Zod Validation"]
        Worker["Pi Worker Session<br/>SSH-Backed Coding Tools · Mid-Turn Steer"]
        Presenter["Pi Presenter Session<br/>Read-Only SSH Tools · UI Publishing · Direct Chat"]
        OpDisp["OpDispatcher<br/>Late-Bound · Staleness-Proof"]
    end

    subgraph SSH["Single Multiplexed OpenSSH ControlMaster"]
        Mux["Bounded Exec Channels +<br/>1 Inline POSIX sh Watcher"]
    end

    subgraph Remote["Remote Host (SSH + POSIX sh ONLY)"]
        Manifest["manifest.json<br/>(atomic tmp+mv)"]
        Revs["revisions/000N/<br/>screen.json · contract.json<br/>ops/*.sh · actions/*.sh"]
        State["state/*.json<br/>(atomic tmp+mv)"]
        Events["work/events.jsonl<br/>work/activity.json"]
        WInbox["inbox.jsonl<br/>(User -> Worker)"]
        PInbox["presenter_inbox.jsonl<br/>presenter_chat.jsonl<br/>(User <-> Presenter)"]
    end

    Browser <-->|"Loopback / Tailscale WS"| Bridge
    Bridge <--> Mux
    Worker -->|"run_command / files"| Mux
    Worker -->|"call_ui_op"| OpDisp
    OpDisp <--> Mux
    Presenter <--> Mux

    Mux <--> Manifest
    Mux <--> Revs
    Mux <--> State
    Mux <--> Events
    Mux <--> WInbox
    Mux <--> PInbox
```

**Where do the LLMs run?** Anywhere you prefer:
- **Client-side (default, zero server install):** Worker and Presenter run next to the Bun bridge on your laptop/workstation; every remote command, file edit, and state swap flows over SSH. API keys never leave your client.
- **Server-side (always-on):** Run `aossh run --local` (or connect an existing remote agent like Claude Code / Codex / OpenCode via `aossh mcp`) directly on the server, and attach from your laptop with `aossh serve --host <box> --no-agents`.
- **Hybrid:** Run the Worker on the server and the Presenter on your client (or vice versa) — the only coupling between them is `~/.aossh/apps/<app-id>/`.

---

### 2. Double-Agent Coordination: Parallel `async` vs Barrier `sync`

`aossh` supports **both** coordination modes over the exact same remote file protocol, switchable live in the BIOS header:

```mermaid
sequenceDiagram
    autonumber
    participant U as User (Browser)
    participant W as Worker Agent
    participant D as OpDispatcher
    participant F as Remote ~/.aossh (SSH)
    participant P as Presenter Agent

    U->>F: Prompt -> inbox.jsonl (App starts at Rev 0)
    W->>F: Stream reasoning, cmds, stdout/stderr -> work/events.jsonl
    F-->>U: Live Raw Stream (Rev 0) + WORKER: BUSY telemetry

    par Async Mode (Parallel)
        W->>F: Continue work & call UI ops via OpDispatcher
        P->>F: Watch work/events.jsonl -> publish immutable revisions/0001/
        P->>F: Atomically mv manifest.json (revision: 0 -> 1)
        F-->>U: Hot-swap to Minimalist Rev 1 GUI!
    and Sync Mode (Barrier Alternative)
        Note over W,P: In SYNC mode, Worker pauses at turn boundaries<br/>(WORKER: WAIT SYNC) until Presenter publishes & returns<br/>a guaranteed-fresh contract.json.
    end

    Note over W,P: Presenter later evolves Rev 1 -> Rev 2 asynchronously
    W->>D: call_ui_op("old_rev1_op", args, expectedRevision=1)
    D->>F: Read live manifest.json -> activeRevision = 2
    alt Op still exists or has alias in Rev 2
        D->>F: Execute Rev 2 op atomically -> state/*.json
        D-->>W: ok: true, revisionChanged: true, availableOps
    else Op removed or signature changed in Rev 2
        D->>F: Append op_fallback to work/events.jsonl (zero data loss!)
        D-->>W: ok: false, reason: "contract_updated", full Rev 2 contract
        W->>D: Immediately adapt & call Rev 2 op
    end
```

---

### 3. Single-Writer Ownership & Isolated Direct Presenter Chat

Neither agent ever mutates a file owned by the other — eliminating race conditions even on a bare POSIX filesystem without a database:

```mermaid
flowchart TD
    subgraph UserInputs["Two Isolated User Input Channels"]
        WorkerBar["Worker Prompt Dock &<br/>GUI Form / Action Intents"]
        PresenterBar["Presenter Direct Chat Popover<br/>UI-Only Layout & Control Demands"]
    end

    subgraph RemoteFiles["~/.aossh/apps/<app-id>/ (Single-Writer Files)"]
        Inbox["inbox.jsonl<br/>(Read ONLY by Worker)"]
        Events["work/events.jsonl<br/>(Written by Worker)"]
        Activity["work/activity.json<br/>(Busy + UI Freshness Telemetry)"]
        PInbox["presenter_inbox.jsonl &<br/>presenter_chat.jsonl<br/>(Read ONLY by Presenter)"]
        Revs["revisions/000N/ (Immutable)<br/>+ manifest.json (Atomic mv)"]
        State["state/*.json (Atomic mv)"]
    end

    WorkerBar --> Inbox
    Inbox --> WorkerAgent["Worker Agent"]
    WorkerAgent --> Events
    WorkerAgent --> Activity
    WorkerAgent -->|"Late-bound OpDispatcher"| State

    PresenterBar --> PInbox
    Events -->|"Read-only observation"| PresenterAgent["Presenter Agent"]
    PInbox -->|"Never wakes/interrupts Worker"| PresenterAgent
    PresenterAgent --> Revs
    PresenterAgent --> State
    PresenterAgent --> Activity
```

| File / Directory | Owner (Writer) | Purpose & Guarantees |
| --- | --- | --- |
| `manifest.json` | Presenter (bridge on init/mode switch) | Atomically swapped (`tmp` + `mv`); `revision: 0` = raw streaming chat fallback. |
| `revisions/000N/` | Presenter | Immutable once published: `screen.json`, `contract.json`, `ops/*.sh`, `actions/*.sh`. |
| `state/<key>.json` | OpDispatcher / GUI actions / Presenter seeding | Atomically swapped JSON backing UI data bindings; incompatible schema changes use new versioned keys (e.g. `stages_v2`). |
| `work/events.jsonl` | Worker (+ system/action status) | Append-only NDJSON stream of reasoning deltas, commands, live stdout/stderr, `op_call`, and `op_fallback`. |
| `work/activity.json` | Worker & Presenter | Tracks live `worker.status`, `presenter.status`, `workerEventSeq`, `presenterReviewedSeq`, and `presentationBehind`. |
| `inbox.jsonl` | Bridge (from `[TO: WORKER]` & GUI inbox actions) | Append-only Worker inbox. Never polluted by direct Presenter UI chat. |
| `presenter_inbox.jsonl` & `presenter_chat.jsonl` | Bridge & Presenter | Dedicated UI-only channel so you can demand layout/control changes without interrupting or confusing the Worker. |

---

### 4. Dual Visual Design System

`aossh` deliberately uses **two contrasting visual worlds** (see [docs/STYLE_GUIDE.md](docs/STYLE_GUIDE.md)):
1. **Outer `aossh` Wrapper (Minimalist BIOS Style):** A single compact cobalt top bar, calm deep-navy sidebar, and unified bottom dock — flat color-block hierarchy with minimal borders, two live agent busy indicators (**Worker** and **Presenter**), and quick bottom popovers for both **Worker Raw Stream** and isolated **Presenter Chat**.
2. **Inner Built-in Presenter Components (Minimalist Editorial Web UI):** Quiet paper canvas (`#eef1f5`), clear section groupings, borderless pure-white cards elevated by consistent bottom-right shadows (`inset` → `section` → `card` → `control` → `modal`), `IBM Plex Sans` + `IBM Plex Mono`, zero rounded corners (except 7px circular status dots and radio inputs), subtle desaturated semantic colors, and zero animating hover states.

### 5. Security & Reliability Guarantees
- **Loopback-first, Tailscale-ready:** Binds `127.0.0.1` by default; `--tailscale` binds strictly to the host's Tailscale IPv4 (`100.x.y.z`) and enforces `?token=<session-token>` + `HttpOnly; SameSite=Strict` cookie auth + `Origin` checks.
- **No browser-supplied shell commands:** GUI clicks can only invoke named actions declared in the active revision's `contract.json` (checked against `manifest.revision` so clicks on a retiring screen cannot trigger mismatched scripts).
- **Strict shell quoting & stdin payloads:** Every remote identifier is validated against strict allowlists and POSIX single-quoted; payload JSON passes exclusively on `stdin`.
- **Resilient failure handling:** Malformed revisions preserve the last valid screen with a diagnostic banner; disconnects disable actions and mark data stale; mutations are never auto-retried.

---

## Quick Start

### 1. Install & Build
```bash
bun install
bun run build
```

### 2. Instant Zero-API-Key Demo (Local or Over SSH)
Starts at **Revision 0** (raw streaming reasoning + live commands), evolves to **Revision 1** and **Revision 2** (demonstrating aliased ops, `op_fallback` recovery, shell actions, interactive feedback forms, live busy telemetry, and direct Presenter chat):

```bash
# Local async demo
bun run demo

# Local barrier-synced demo
bun run src/cli.ts demo --mode sync

# Demo over real SSH (zero remote installation!)
bun run src/cli.ts demo --host <your-ssh-host>

# Demo over SSH, serving the GUI on your Tailscale network
bun run src/cli.ts demo --host <your-ssh-host> --tailscale
```

Open the printed URL (`http://127.0.0.1:4177` locally, or the tokenized Tailscale URL remotely).

### 3. Live Open-Ended Agents (Pi Meta-Harness: Worker + Presenter)
`aossh` automatically reuses existing Pi credentials (`~/.pi/agent/auth.json` & `~/.pi/agent/models.json`) as well as standard provider env vars (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) or `--api-key-file`. Supports mid-turn steering, independent Worker/Presenter **Stop** abort controls, and session token/cost telemetry inside the **Contract** drawer.

```bash
# Zero-config if already logged into Pi (~/.pi/agent/auth.json)
bun run src/cli.ts serve --host <your-ssh-host> --tailscale

# OpenRouter (defaults to google/gemini-4-neon; supports any OpenRouter slug)
OPENROUTER_API_KEY=... bun run src/cli.ts serve \
  --host <your-ssh-host> \
  --tailscale \
  --agents \
  --provider openrouter \
  --model google/gemini-4-neon \
  --thinking medium

# Or read the API key from a file (keeps secrets out of shell history/argv)
bun run src/cli.ts serve --host <your-ssh-host> --tailscale --agents \
  --provider openrouter --model google/gemini-4-neon --api-key-file /path/to/key

# Anthropic / OpenAI / Google Gemini (local or SSH)
ANTHROPIC_API_KEY=... bun run src/cli.ts serve --local --agents --cwd /path/to/project
OPENAI_API_KEY=...    bun run src/cli.ts serve --local --agents --cwd /path/to/project
GEMINI_API_KEY=...    bun run src/cli.ts serve --local --agents --cwd /path/to/project

# Mix different models for Worker and Presenter
OPENROUTER_API_KEY=... bun run src/cli.ts serve --local --agents \
  --provider openrouter \
  --worker-model google/gemini-4-neon \
  --presenter-model google/gemini-4-neon \
  --mode sync
```

### 4. Connect Any External Worker via Built-in MCP Server
Exposes core tools (`aossh_get_contract`, `aossh_call_op`, `aossh_emit_event`, `aossh_read_inbox`, `aossh_sync_presenter`) plus dynamically mirrored `ui_<op>` tools with `notifications/tools/list_changed` on every revision swap:

```bash
bun run src/cli.ts mcp --app <app-id> --host <your-ssh-host>
# or --local
```

### 5. Useful CLI Commands
```bash
bun run src/cli.ts new "Payments Refactor" --app payments --mode sync --host <ssh-host>
bun run src/cli.ts op --app payments set_progress '{"current":3,"total":5}' --rev 1 --host <ssh-host>
bun run src/cli.ts inspect --app payments --host <ssh-host>
bun run src/cli.ts run --app payments --host <ssh-host>   # headless Worker + Presenter
```

---

## Project Layout

```text
src/
  shared/
    schema.ts          # Zod schemas: Manifest, Screen, Contract, Ops, Actions, Events, Activity, Chat, WS Protocol
    bindings.ts        # Safe dot-path resolver (zero JS eval) & declarative state mutation engine
    validation.ts      # Safe IDs, script guards, POSIX shell quoting
  transport/
    types.ts           # Transport interface (arbitrary remote path I/O, AbortSignal, home resolution)
    ssh.ts             # Hardened OpenSSH ControlMaster (short ControlPath, MaxSessions budgeting, auto-reconnect)
    local.ts           # Identical local filesystem Transport
  core/
    app-store.ts       # Single-writer remote store, atomic publishing, revision-guarded actions, activity & chat
    op-dispatcher.ts   # Staleness-proof Worker -> Presenter op dispatcher (aliases, op_fallback, inline refresh)
  harness/
    pi-models.ts       # Pi AuthStorage + ModelRegistry resolver (~/.pi/agent/auth.json, env, --api-key-file, OpenRouter)
    remote-ops.ts      # SSH-backed Pi Read/Write/Edit/Bash/Find/Ls operations + remote-safe grep tool
    prompts.ts         # Open-ended Worker & Presenter system prompts
    pi-worker.ts       # Pi AgentSession wrapper for Worker (live streaming, mid-turn steering, dynamic contract refresh)
    pi-presenter.ts    # Isolated Pi AgentSession wrapper for Presenter (UI publishing + direct UI-only chat)
    meta-harness.ts    # DualAgentMetaHarness coordinating async/sync modes, steering, and independent abort
    demo-runner.ts     # Zero-API-key interactive end-to-end demo
  mcp/
    server.ts          # Zero-dep stdio JSON-RPC 2.0 MCP server with dynamic ui_<op> tools
  bridge/
    server.ts          # Loopback/Tailscale HTTP + WebSocket bridge with token/cookie & Origin auth
  web/
    App.tsx            # BIOS Setup Utility wrapper + live busy/freshness telemetry + isolated prompt routing
    styles.css         # Dual BIOS chrome + Minimalist built-in component design system
    components/        # ScreenRenderer, RawStreamView, PresenterChatPanel, ContractDrawer, MarkdownView
    hooks/useBridge.ts # Reconnecting WS client (zero mutation auto-retry)
  cli.ts               # CLI entrypoint
docs/
  PROTOCOL.md          # Remote file protocol & security invariants
  PROMPTS.md           # Agent prompt notes & external MCP setup
  STYLE_GUIDE.md       # BIOS wrapper vs. built-in component style guide
tests/                 # Unit + end-to-end test suite (bun test)
```

## Testing & Verification
```bash
bun run typecheck
bun run build
bun test
```
