# Worker & Presenter Prompts

The live prompts used by the Pi Meta-Harness live in [src/harness/prompts.ts](../src/harness/prompts.ts). They are designed to be **completely open-ended and project-agnostic**:

- **Worker** focuses exclusively on the user's real task (exploring, editing, building, running commands, verifying), streaming clear reasoning/output, reading GUI inputs from `inbox.jsonl`, and calling whatever `ops` the Presenter exposes—without wasting tokens designing UIs.
- **Presenter** observes the user's prompt, project workspace, and live Worker stream to anticipate how the user wants to oversee and interact with *that specific task* right now:
  - Interactive **forms** (`kind: "inbox"`) when structured decisions or preferences save back-and-forth typing.
  - **Operational controls** (`kind: "shell"`) for starting/stopping dev servers, running tests/builds, or probing health.
  - **Stats, tables, checklists, progress bars, logs, and Markdown briefs** organized cleanly into grids, sections, and tabs.
  - Fast declarative `kind: "state"` **ops** exposed back to the Worker (with backward-compatible `aliases` when evolving across revisions).

## Using with External Agents (MCP)
If you want to connect Claude Code, Codex, OpenCode, or another MCP-compatible agent as the **Worker**:
1. Start the bridge: `bun run src/cli.ts serve --host <ssh-host> --no-agents` (or `--local --no-agents`).
2. Register `bun run /path/to/aossh/src/cli.ts mcp --app <app-id> --host <ssh-host>` as an MCP server in your agent.
3. Give your Worker the guidelines from `buildWorkerSystemPrompt` in [src/harness/prompts.ts](../src/harness/prompts.ts).
