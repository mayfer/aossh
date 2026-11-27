# App over SSH — revised MVP proposal

Status: revised scope for approval. Development has not started; the sketch uses sample data.

**Purpose:** Each AI task gets its own live app. Agents publish a screen definition and backend scripts on a remote machine. A browser renders the screen using a ready-made component library; all task logic and persistent data remain remote, accessed through SSH over Tailscale.

## Client architecture

Use a web UI with a small locally installed bridge, initially on Linux:

`Browser ↔ localhost WebSocket bridge ↔ shared SSH connection over Tailscale ↔ task commands and event streams`

An ordinary browser cannot connect directly to SSH's raw TCP socket; see [Chrome's Direct Sockets documentation](https://developer.chrome.com/docs/iwa/direct-sockets). The bridge serves the browser UI and forwards structured requests using existing SSH configuration, credentials, and host verification. This requires one local installation, then opening the UI in a normal browser.

The bridge listens only on loopback, checks request origin and session authorization, and keeps SSH credentials outside the browser. Local HTTP serves the UI; a local WebSocket carries messages. No remote HTTP server, per-task listening port, or SSH port forwarding is required.

**No server-side installation or Python dependency:** require existing SSH access, tailnet connectivity, a POSIX shell, and ordinary Unix utilities such as `cat`, `find`, `printf`, and `sleep`. Keep manifest parsing, JSON validation, message routing, and subscriptions in the local bridge. Reuse one SSH transport with separate exec channels for file reads, actions, and event streams. No general-purpose remote helper, additional language runtime, package manager, daemon, root access, or service configuration is required. Agent-generated app files and persistent state remain on the server. Example actions use shell scripts and existing executables; individual tasks declare their own command requirements. Report missing prerequisites rather than installing them.

Scope: one user, one connected host, multiple task apps, one app open at a time. Existing Tailscale connectivity and working SSH access are prerequisites. Agent execution stays in the user's existing workflow.

## Ready-made components

Agents compose a versioned JSON screen schema. They do not need to generate HTML, install frontend dependencies, or implement standard loading/error states.

| Component | Built-in behavior |
| --- | --- |
| Table | Columns, empty state, row actions |
| Checklist | Items, completion state, toggle action |
| Form | Text, number, select, checkbox, submit, validation |
| Metric | Label, value, optional unit |
| Progress | Current value, total, status |
| Log | Bounded initial snapshot and pushed updates |
| Markdown | Sanitized formatted text, no embedded HTML |
| Action | Button, pending state, error, optional confirmation |
| Status | Connection, task state, success/error indication |

Simple sections and responsive rows arrange components. Bindings connect returned data to component properties and user events to declared actions. Bindings resolve data paths; they do not evaluate JavaScript. Custom HTML/components are deferred.

## Agent publishing contract

Publish under `~/.aossh/apps/<task-id>/`. An `app.json` manifest identifies the app, current revision, `screen.json`, named actions, and an optional event-stream command. Each revision contains its screen and backend scripts. The agent writes a complete release, then atomically replaces the manifest. The client fetches and validates these files; requests reference a revision so screen and action definitions remain consistent.

Illustrative screen schema for the “Release readiness” sketch:

```json
{
  "schemaVersion": 1,
  "title": "Release readiness",
  "load": "get_release",
  "subscribe": true,
  "components": [
    { "type": "checklist", "data": "checks" },
    { "type": "progress", "data": "completion" },
    { "type": "action", "label": "Run remaining checks", "action": "run_checks" },
    { "type": "log", "label": "Remote activity", "data": "activity" }
  ]
}
```

The `get_release` action can simply run `cat` on a state file containing `checks`, `completion`, and `activity`; the local bridge parses the JSON. Checklist items contain `id`, `label`, and `complete`; progress contains `current` and `total`; activity begins as a bounded text snapshot. These test results are read-only; a checklist for human decisions can declare a toggle action. The manifest maps each action to an executable and arguments, with an explicit input/output format. Plain-text inputs support simple shell actions; JSON input is available only to actions that can parse it. No shell-based general JSON parser is required. Actions finish by refreshing read data; subscriptions deliver further state and activity updates. Provide this working example and concise instructions to agents.

## Execution and live updates

The local bridge validates publications and resolves action names. OpenSSH connection sharing keeps one authenticated transport open, with bounded concurrent exec channels. Each action gets its own stdin/stdout/stderr and exit status, so independent actions and subscriptions do not block each other. The bridge adds request IDs and wraps results/events for the browser. Browser messages select declared actions; they cannot supply shell commands. OpenSSH sends remote commands as shell text, so quote every validated executable/argument deliberately and pass payload bytes on stdin without interpolation.

Load an initial snapshot and open an app's declared event command when available. Its long-lived SSH channel carries newline-delimited JSON events; the client parses complete lines, caps message sizes and queues, and drains stderr separately. Commands must flush events promptly. Plain command output can also become log events in the bridge. No runtime is required to forward an existing event file or command's output.

Changes from independent agents without an event source use periodic file reads over shared SSH channels, initially once per second. This is near-real-time polling, not native filesystem notifications; app-provided events are pushed as they arrive. Newly published apps/revisions should appear within five seconds on a healthy connection. A revision replaces the displayed screen; preserving unsaved input across revisions is outside scope.

Commands have bounded execution time. Clean up session processes on normal closure, but do not promise that a dropped connection kills arbitrary remote descendants. Reconnection opens new channels, resubscribes, and retrieves a fresh snapshot. Durable jobs, guaranteed cancellation of arbitrary subprocess trees, and event replay are deferred.

The MVP assumes trusted generated backend scripts, running with the SSH user's permissions. Invalid publications keep the last valid screen. Disconnection disables actions and shows stale data clearly. Never automatically retry a mutation: a lost response means its outcome is unknown.

## Acceptance and deferred scope

An agent publishes “Release readiness” with three of five checks complete; it appears within five seconds. “Run remaining checks” executes a bounded command and refreshes completion and activity. Results persist remotely and survive reopening. A revised layout appears automatically. Malformed screens and disconnected actions fail clearly; reconnection does not replay a mutation.

Deferred: arbitrary frontend code, multiple simultaneous hosts, terminals, credential management, agent orchestration, persistent jobs, marketplaces, and multi-user access. A future tailnet-hosted shared gateway could enable install-free access from phones and other browsers, with separate authentication and deployment work.

Approval is requested for this revised web-client, local-bridge, component-schema scope before implementation.
