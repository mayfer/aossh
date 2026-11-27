import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { Contract, InboxItem, Screen } from "../shared/schema.ts";
import { makeId } from "../shared/validation.ts";
import type { WatchHandle } from "../transport/types.ts";
import { WorkspaceToolbox } from "./tools.ts";

export interface DemoRunnerOptions {
  store: AppStore;
  appId: string;
  workspaceCwd?: string;
}

/**
 * Self-contained zero-API-key interactive demo of Worker + Presenter.
 *
 * Demonstrates the full lifecycle in either `async` or `sync` mode:
 * 1. Revision 0: raw streaming chat (reasoning deltas, real shell commands + stdout/stderr, assistant text).
 * 2. Revision 1: Presenter adapts & ships a tailored Workspace Readiness GUI with live ops + shell actions + interactive form.
 * 3. Revision 2: Presenter evolves the GUI mid-flight (adding Tabs, Metrics, Diagnostics table, renaming an op & aliasing another)
 *    to visibly prove late-bound aliasing AND `op_fallback` + inline contract refresh with zero lost updates!
 * 4. Bidirectional loop: reacts to ANY user prompt, form submission, or button click arriving in inbox.jsonl.
 */
export class DemoAgentRunner {
  private readonly dispatcher: OpDispatcher;
  private readonly toolbox: WorkspaceToolbox;
  private watchHandle: WatchHandle | null = null;
  private inboxOffset = 0;
  private presenterInboxOffset = 0;
  private busy = false;
  private presenterBusy = false;
  private stopped = false;
  private phase = 0;
  private workerSeenRev = 0;

  constructor(private readonly options: DemoRunnerOptions) {
    this.dispatcher = new OpDispatcher(options.store);
    this.toolbox = new WorkspaceToolbox(
      options.store,
      options.appId,
      options.workspaceCwd,
    );
  }

  private async setWorkerActivity(
    status: "idle" | "working" | "waiting_sync" | "error",
    detail: string,
    bumpSeq = false,
  ): Promise<void> {
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        worker: { status, detail, updatedAt: new Date().toISOString() },
        workerEventSeq: cur.workerEventSeq + (bumpSeq ? 1 : 0),
      }))
      .catch(() => {});
  }

  private async setPresenterActivity(
    status: "idle" | "working" | "publishing" | "done" | "error",
    detail: string,
    opts?: { catchUp?: boolean; lastRevision?: number },
  ): Promise<void> {
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        presenter: {
          status,
          detail,
          updatedAt: new Date().toISOString(),
          lastRevision: opts?.lastRevision ?? cur.presenter.lastRevision,
        },
        presenterReviewedSeq: opts?.catchUp ? cur.workerEventSeq : cur.presenterReviewedSeq,
      }))
      .catch(() => {});
  }

  async start(): Promise<void> {
    await this.options.store.transport.ensureConnected();
    this.watchHandle = this.options.store.transport.watchApp(this.options.appId, (change) => {
      if (this.stopped) return;
      if (change.kind === "inbox") {
        void this.drainInbox();
      } else if (change.kind === "presenter_inbox") {
        void this.drainPresenterInbox();
      }
    });
    await Promise.all([this.drainInbox(), this.drainPresenterInbox()]);
  }

  async notifyPresenterInbox(): Promise<void> {
    await this.drainPresenterInbox();
  }

  private async drainPresenterInbox(): Promise<void> {
    if (this.presenterBusy || this.stopped) return;
    const { items, nextOffset } = await this.options.store.readPresenterInboxFromOffset(
      this.options.appId,
      this.presenterInboxOffset,
    );
    if (items.length === 0) return;
    this.presenterInboxOffset = nextOffset;
    this.presenterBusy = true;

    try {
      for (const msg of items) {
        if (this.stopped) break;
        await this.setPresenterActivity(
          "working",
          `Handling direct UI request: "${msg.text.slice(0, 60)}"`,
        );
        await Bun.sleep(400);
        const manifest = await this.options.store.readManifest(this.options.appId);
        const rev = manifest?.revision ?? 0;
        if (rev === 0) {
          await this.publishRev1(`Direct request: ${msg.text.slice(0, 80)}`);
        } else {
          await this.options.store.mutateState(
            this.options.appId,
            { stateKey: "brief", mutation: "merge" },
            {
              markdown: `### Presentation Updated per Direct Request\n\n> ${msg.text}\n\n*(Applied directly by Presenter without interrupting the Worker.)*`,
            },
          );
        }
        const updatedManifest = await this.options.store.readManifest(this.options.appId);
        const nextRev = updatedManifest?.revision ?? rev;
        await this.options.store.appendPresenterChat(this.options.appId, {
          role: "presenter",
          text: `Applied your UI request ("${msg.text.slice(0, 100)}") without interrupting the Worker.`,
          revision: nextRev,
          done: true,
        });
        await this.setPresenterActivity("done", `Up to date (rev ${nextRev})`, {
          catchUp: true,
          lastRevision: nextRev,
        });
      }
    } finally {
      this.presenterBusy = false;
    }
  }

  async triggerPresenterSync(): Promise<Contract | null> {
    const manifest = await this.options.store.readManifest(this.options.appId);
    if (!manifest) return null;
    if (manifest.revision === 0) {
      return this.publishRev1("Manual Presenter sync from Rev 0");
    }
    if (manifest.revision === 1) {
      return this.publishRev2("Manual Presenter sync to Rev 2");
    }
    await this.options.store.appendEvent(this.options.appId, {
      type: "presenter_status",
      phase: "synced",
      revision: manifest.revision,
      message: `Presenter verified revision ${manifest.revision} is up to date.`,
    });
    const cur = await this.dispatcher.getCurrentContract(this.options.appId);
    return cur.contract;
  }

  private async streamReasoning(text: string): Promise<void> {
    const streamId = makeId("rsn");
    const chunks = chunkText(text, 28);
    for (let i = 0; i < chunks.length; i++) {
      if (this.stopped) return;
      await this.options.store.appendEvent(this.options.appId, {
        type: "worker_reasoning",
        streamId,
        text: chunks[i]!,
        done: i === chunks.length - 1,
      });
      await Bun.sleep(90);
    }
  }

  private async streamText(text: string): Promise<void> {
    const streamId = makeId("txt");
    const chunks = chunkText(text, 34);
    for (let i = 0; i < chunks.length; i++) {
      if (this.stopped) return;
      await this.options.store.appendEvent(this.options.appId, {
        type: "worker_text",
        streamId,
        text: chunks[i]!,
        done: i === chunks.length - 1,
      });
      await Bun.sleep(75);
    }
  }

  private async drainInbox(): Promise<void> {
    if (this.busy || this.stopped) return;
    const { items, nextOffset } = await this.options.store.readInboxFromOffset(
      this.options.appId,
      this.inboxOffset,
    );
    if (items.length === 0) return;
    this.inboxOffset = nextOffset;
    this.busy = true;

    try {
      for (const item of items) {
        if (this.stopped) break;
        await this.setWorkerActivity("working", "Processing input...", true);
        await this.handleItem(item);
      }
    } finally {
      await this.setWorkerActivity("idle", "Idle — ready for prompt");
      this.busy = false;
      // Check if more items arrived while busy
      const more = await this.options.store.readInboxFromOffset(
        this.options.appId,
        this.inboxOffset,
      );
      if (more.items.length > 0 && !this.stopped) {
        void this.drainInbox();
      }
    }
  }

  private async handleItem(item: InboxItem): Promise<void> {
    const manifest = await this.options.store.readManifest(this.options.appId);
    const mode = manifest?.mode ?? "async";

    if (this.phase === 0) {
      this.phase = 1;
      await this.runInitialDiscoveryAndEvolution(item.text ?? "Inspect project & set up live cockpit", mode);
      return;
    }

    // Handle follow-up GUI form submissions, action intents, or chat prompts
    if (item.kind === "form_submit") {
      await this.streamReasoning(
        `Received structured feedback from GUI form "${item.action}": ${JSON.stringify(item.payload)}. Applying user preferences and updating dashboard state.`,
      );
      const payload = (item.payload ?? {}) as Record<string, unknown>;
      await this.dispatcher.call(this.options.appId, {
        op: "append_activity",
        args: { line: `User submitted preferences: ${JSON.stringify(payload)}` },
        expectedRevision: this.workerSeenRev,
      });
      await this.dispatcher.call(this.options.appId, {
        op: "set_status",
        args: {
          state: "success",
          detail: `Configured focus="${String(payload.focus ?? "custom")}", autoChecks=${String(payload.autoChecks ?? false)}`,
        },
        expectedRevision: this.workerSeenRev,
      });
      if (this.workerSeenRev >= 2) {
        await this.dispatcher.call(this.options.appId, {
          op: "record_stage",
          args: {
            id: "user_feedback",
            label: `Applied user direction (${String(payload.focus ?? "default")})`,
            complete: true,
            note: String(payload.notes ?? "Captured via GUI form"),
          },
          expectedRevision: this.workerSeenRev,
        });
      }
      await this.streamText(
        `Got your form submission! Updated the workspace configuration (${JSON.stringify(payload)}) and logged it on the dashboard. Use any action button or prompt below to keep going.`,
      );
      return;
    }

    // Follow-up prompt or action intent
    const promptText = item.text ?? JSON.stringify(item.payload ?? {});
    await this.streamReasoning(
      `Thinking through user request: "${promptText}". I'll run a quick verification command and push updated telemetry to the active Presenter revision.`,
    );
    const cmdRes = await this.toolbox.runCommand(
      `printf 'Host: %s | Time: %s | Dir: %s\\n' "$(uname -n)" "$(date -Iseconds)" "$(pwd)"`,
    );
    const opRes = await this.dispatcher.call(this.options.appId, {
      op: "append_activity",
      args: { line: `Handled prompt: "${promptText.slice(0, 80)}" -> ${cmdRes.stdout.trim()}` },
      expectedRevision: this.workerSeenRev,
    });
    this.workerSeenRev = opRes.activeRevision;
    await this.streamText(
      `Done! Processed "${promptText}".\n\nCommand output:\n\`${cmdRes.stdout.trim()}\`\n\n(Active GUI revision: **rev ${this.workerSeenRev}**, mode: **${mode}**.)`,
    );
  }

  private async runInitialDiscoveryAndEvolution(
    userPrompt: string,
    mode: "async" | "sync",
  ): Promise<void> {
    // 1. Start at Revision 0 — user sees raw streaming reasoning + real commands!
    await this.streamReasoning(
      `User asked: "${userPrompt}". Right now we're at Revision 0 (raw streaming chat), so I'll inspect the remote environment and workspace first while streaming everything clearly.`,
    );

    const sysCmd = await this.toolbox.runCommand(
      `uname -srm && printf 'CWD: %s\\n' "$(pwd)" && ls -la | head -n 15`,
    );
    const fileCountCmd = await this.toolbox.runCommand(
      `find . -maxdepth 2 -not -path '*/.git*' -not -path '*/node_modules*' 2>/dev/null | wc -l`,
    );
    const fileCount = Number.parseInt(fileCountCmd.stdout.trim(), 10) || 0;

    await this.streamText(
      `Inspected the environment (${sysCmd.stdout.split("\n")[0]?.trim() || "POSIX host"}) and found **${fileCount}** entries in the workspace. Setting up live verification checks now.`,
    );

    // 2. Publish Revision 1 (either synchronously at barrier or asynchronously in parallel!)
    if (mode === "sync") {
      await this.options.store.appendEvent(this.options.appId, {
        type: "system",
        level: "info",
        message: "Sync barrier: Worker paused while Presenter builds Revision 1...",
      });
      await Bun.sleep(600);
      await this.publishRev1(`Initial workspace inspection (${fileCount} entries)`);
      this.workerSeenRev = 1;
    } else {
      // Async: Presenter builds Rev 1 concurrently while Worker keeps working
      await this.publishRev1(`Initial workspace inspection (${fileCount} entries)`);
      this.workerSeenRev = 1;
    }

    // 3. Worker updates Revision 1 directly via Presenter-exposed ops (0 LLM latency!)
    await this.streamReasoning(
      `Presenter published Revision 1! Calling its exposed ops (upsert_check, set_progress, append_activity) to stream progress into the GUI.`,
    );
    await this.dispatcher.call(this.options.appId, {
      op: "upsert_check",
      args: { id: "env", label: "Verify SSH/POSIX environment", complete: true, note: "POSIX sh ready" },
      expectedRevision: 1,
    });
    await this.dispatcher.call(this.options.appId, {
      op: "set_progress",
      args: { current: 2, total: 4, status: "running", detail: "2 / 4 checks completed" },
      expectedRevision: 1,
    });
    await Bun.sleep(900);

    await this.dispatcher.call(this.options.appId, {
      op: "upsert_check",
      args: {
        id: "workspace",
        label: "Scan workspace structure",
        complete: true,
        note: `${fileCount} files discovered`,
      },
      expectedRevision: 1,
    });
    await this.dispatcher.call(this.options.appId, {
      op: "set_progress",
      args: { current: 3, total: 4, status: "running", detail: "3 / 4 checks completed" },
      expectedRevision: 1,
    });
    await this.dispatcher.call(this.options.appId, {
      op: "append_activity",
      args: { line: `Workspace scan finished (${fileCount} entries).` },
      expectedRevision: 1,
    });
    await Bun.sleep(1000);

    // 4. Presenter evolves GUI to Revision 2 (adds Tabs, Metrics, Diagnostics Table, renames upsert_check -> record_stage)
    await this.publishRev2(
      mode === "async"
        ? "Async evolution to multi-tab cockpit while Worker is still holding rev 1 contract"
        : "Sync barrier evolution to multi-tab cockpit (rev 2)",
    );

    if (mode === "async") {
      // Demonstrate staleness protection in async mode!
      await this.streamReasoning(
        `Continuing work using my last-known Revision 1 op names ("set_progress" and "upsert_check") — even though Presenter just hot-swapped to Revision 2 in parallel!`,
      );

      // (a) Backward-compatible alias: set_progress -> update_progress transparently succeeds!
      const aliasRes = await this.dispatcher.call(this.options.appId, {
        op: "set_progress",
        args: { current: 4, total: 4, status: "success", detail: "4 / 4 stages complete" },
        expectedRevision: 1,
      });

      // (b) Breaking change: upsert_check was replaced by record_stage -> safe op_fallback + inline contract refresh!
      const staleRes = await this.dispatcher.call(this.options.appId, {
        op: "upsert_check",
        args: {
          id: "diagnostics",
          label: "Run live host diagnostics",
          complete: true,
          note: "Sent via stale rev 1 op name — recovered automatically!",
        },
        expectedRevision: 1,
      });

      if (!staleRes.ok && staleRes.reason === "contract_updated") {
        this.workerSeenRev = staleRes.activeRevision;
        await this.streamReasoning(
          `OpDispatcher caught my stale rev 1 op "upsert_check", preserved the payload in work/events.jsonl (op_fallback), and returned Revision ${staleRes.activeRevision}'s contract inline! Switching immediately to "record_stage".`,
        );
        await this.dispatcher.call(this.options.appId, {
          op: "record_stage",
          args: {
            id: "diagnostics",
            label: "Run live host diagnostics",
            complete: true,
            note: "Adapted cleanly to rev 2 record_stage op",
          },
          expectedRevision: this.workerSeenRev,
        });
      } else {
        this.workerSeenRev = aliasRes.activeRevision;
      }
    } else {
      // Sync mode: Worker already received the guaranteed-fresh Rev 2 contract at the barrier
      this.workerSeenRev = 2;
      await this.streamReasoning(
        `Sync barrier handed me Revision 2's fresh contract before resuming — calling "update_progress" and "record_stage" directly with zero stale calls.`,
      );
      await this.dispatcher.call(this.options.appId, {
        op: "update_progress",
        args: { current: 4, total: 4, status: "success", detail: "4 / 4 stages complete" },
        expectedRevision: 2,
      });
      await this.dispatcher.call(this.options.appId, {
        op: "record_stage",
        args: {
          id: "diagnostics",
          label: "Run live host diagnostics",
          complete: true,
          note: "Executed cleanly on rev 2 after sync barrier",
        },
        expectedRevision: 2,
      });
    }

    await this.dispatcher.call(this.options.appId, {
      op: "set_status",
      args: { state: "success", detail: "Ready — try the buttons, table actions, or feedback form!" },
      expectedRevision: this.workerSeenRev,
    });

    await this.streamText(
      `Revision 2 cockpit is live! Try clicking **Run Live Diagnostics**, submitting the **Direction & Preferences** form, switching between **GUI / Split / Raw Stream**, or toggling **ASYNC / SYNC** mode in the header.`,
    );
  }

  private async publishRev1(note: string): Promise<Contract> {
    await this.setPresenterActivity("working", `Drafting Revision 1 (${note})...`);
    await this.options.store.appendEvent(this.options.appId, {
      type: "presenter_status",
      phase: "thinking",
      revision: 0,
      message: `Presenter drafting Revision 1 (${note})...`,
    });
    await Bun.sleep(450);
    await this.setPresenterActivity("publishing", "Publishing Revision 1...");

    const screen: Screen = {
      schemaVersion: 1,
      title: "Workspace Cockpit",
      subtitle: "Live status, checks, and quick steering",
      stateKeys: ["overview", "checks", "activity"],
      components: [
        {
          type: "grid",
          columns: 2,
          children: [
            {
              type: "status",
              label: "Task Status",
              data: "overview.status",
            },
            {
              type: "progress",
              label: "Readiness Progress",
              data: "overview.progress",
            },
          ],
        },
        {
          type: "action_bar",
          label: "Quick Remote Commands",
          actions: [
            { label: "Run Host Check", action: "run_host_check", tone: "primary" },
            { label: "List Top Files", action: "list_top_files", tone: "secondary" },
          ],
        },
        {
          type: "checklist",
          label: "Verification Checks",
          data: "checks.items",
          toggleAction: "toggle_check",
        },
        {
          type: "log",
          label: "Activity Feed",
          data: "activity.lines",
          maxLines: 80,
        },
      ],
    };

    const contract: Omit<Contract, "revision"> = {
      schemaVersion: 1,
      summary:
        "Revision 1 Workspace Cockpit: update status via set_status, progress via set_progress, checklist items via upsert_check, and log lines via append_activity.",
      ops: [
        {
          name: "set_status",
          description: "Update the top-level status banner",
          kind: "state",
          stateKey: "overview",
          mutation: "merge",
          path: "status",
          argsSchema: {
            state: { type: "string", required: true },
            detail: { type: "string" },
          },
        },
        {
          name: "set_progress",
          description: "Update readiness progress bar",
          kind: "state",
          stateKey: "overview",
          mutation: "merge",
          path: "progress",
          argsSchema: {
            current: { type: "number", required: true },
            total: { type: "number", required: true },
            status: { type: "string" },
            detail: { type: "string" },
          },
        },
        {
          name: "upsert_check",
          description: "Add or update a verification check item",
          kind: "state",
          stateKey: "checks",
          mutation: "upsert_item",
          path: "items",
          idField: "id",
          argsSchema: {
            id: { type: "string", required: true },
            label: { type: "string", required: true },
            complete: { type: "boolean", required: true },
            note: { type: "string" },
          },
        },
        {
          name: "append_activity",
          description: "Append a line to the activity log panel",
          kind: "state",
          stateKey: "activity",
          mutation: "append_log",
          path: "lines",
          maxItems: 100,
          argsSchema: {
            line: { type: "string", required: true },
          },
        },
      ],
      actions: [
        {
          name: "run_host_check",
          description: "Run a quick POSIX host health check over SSH",
          kind: "shell",
          script: "run_host_check.sh",
        },
        {
          name: "list_top_files",
          description: "List workspace top-level files",
          kind: "shell",
          script: "list_top_files.sh",
        },
        {
          name: "toggle_check",
          description: "Toggle a checklist item completion state",
          kind: "state_patch",
          stateKey: "checks",
          mutation: "upsert_item",
          path: "items",
          idField: "id",
          notifyInbox: true,
        },
      ],
    };

    const published = await this.options.store.publishRevision(this.options.appId, {
      title: "Workspace Cockpit",
      presenterNote: note,
      screen,
      contract,
      initialState: {
        overview: {
          status: { state: "running", detail: "Inspecting workspace & running initial checks" },
          progress: { current: 1, total: 4, status: "running", detail: "1 / 4 checks completed" },
        },
        checks: {
          items: [
            { id: "bootstrap", label: "Bootstrap app & raw stream", complete: true, note: "Rev 0 active" },
            { id: "env", label: "Verify SSH/POSIX environment", complete: false },
            { id: "workspace", label: "Scan workspace structure", complete: false },
            { id: "diagnostics", label: "Run live host diagnostics", complete: false },
          ],
        },
        activity: {
          lines: ["[presenter] Published revision 1 from Worker stream."],
        },
      },
      actionScripts: {
        "run_host_check.sh": `#!/bin/sh
set -eu
printf 'Host: %s | Load: %s | Time: %s\\n' "$(uname -n)" "$(uptime | sed 's/.*load average/load average/' 2>/dev/null || echo n/a)" "$(date '+%H:%M:%S')"
`,
        "list_top_files.sh": `#!/bin/sh
set -eu
ls -1A | head -n 20
`,
      },
    });

    await this.setPresenterActivity("done", "Published rev 1 — up to date", {
      catchUp: true,
      lastRevision: published.manifest.revision,
    });
    return published.contract;
  }

  private async publishRev2(note: string): Promise<Contract> {
    await this.setPresenterActivity("working", `Evolving GUI to Revision 2 (${note})...`);
    await this.options.store.appendEvent(this.options.appId, {
      type: "presenter_status",
      phase: "thinking",
      revision: 1,
      message: `Presenter evolving GUI to Revision 2 (${note})...`,
    });
    await Bun.sleep(450);
    await this.setPresenterActivity("publishing", "Publishing Revision 2...");

    const existingState = await this.options.store.readState(this.options.appId);
    const prevChecks =
      ((existingState.checks as { items?: unknown[] } | undefined)?.items) ?? [];
    const prevActivity =
      ((existingState.activity as { lines?: string[] } | undefined)?.lines) ?? [];

    const screen: Screen = {
      schemaVersion: 1,
      title: "Adaptive Project Cockpit",
      subtitle: "Rev 2 — tabbed controls, live metrics, diagnostics table, and direct steering form",
      stateKeys: ["overview", "stages_v2", "metrics", "services", "activity", "brief"],
      components: [
        {
          type: "grid",
          columns: 4,
          children: [
            {
              type: "status",
              label: "Agent Status",
              data: "overview.status",
            },
            {
              type: "metric",
              label: "Stages Done",
              value: { $bind: "overview.progress.current", fallback: 0 },
              unit: "/ 4",
              tone: "success",
            },
            {
              type: "metric",
              label: "Active Revision",
              value: { $bind: "metrics.revision", fallback: 2 },
              delta: "hot-swapped",
              trend: "up",
              tone: "info",
            },
            {
              type: "metric",
              label: "Diagnostics Runs",
              value: { $bind: "metrics.diagRuns", fallback: 1 },
              tone: "primary",
            },
          ],
        },
        {
          type: "progress",
          label: "Overall Pipeline Progress",
          data: "overview.progress",
        },
        {
          type: "tabs",
          defaultTab: "control",
          tabs: [
            {
              id: "control",
              label: "Control & Stages",
              children: [
                {
                  type: "action_bar",
                  label: "Remote Operations (over SSH / POSIX sh)",
                  actions: [
                    { label: "Run Live Diagnostics", action: "run_diagnostics", tone: "primary" },
                    { label: "Check Disk & Memory", action: "check_resources", tone: "secondary" },
                    {
                      label: "Request Worker Summary",
                      action: "request_summary",
                      tone: "secondary",
                      payload: { request: "Summarize current workspace health and next steps" },
                    },
                  ],
                },
                {
                  type: "checklist",
                  label: "Pipeline Stages (Interactive)",
                  data: "stages_v2.items",
                  toggleAction: "toggle_stage",
                },
                {
                  type: "log",
                  label: "Live Activity Log",
                  data: "activity.lines",
                  maxLines: 120,
                },
              ],
            },
            {
              id: "feedback",
              label: "Feedback & Steering Form",
              children: [
                {
                  type: "form",
                  label: "Steer the Worker Directly",
                  description:
                    "Submits structured choices directly to inbox.jsonl so the Worker adapts without free-form back-and-forth.",
                  action: "submit_direction",
                  submitLabel: "Send Preferences to Worker",
                  fields: [
                    {
                      name: "focus",
                      label: "Next Priority Focus",
                      type: "select",
                      required: true,
                      defaultValue: "reliability",
                      options: [
                        { label: "Reliability & Edge Cases", value: "reliability" },
                        { label: "Speed & Latency", value: "speed" },
                        { label: "Feature Expansion", value: "features" },
                        { label: "Security Audit", value: "security" },
                      ],
                    },
                    {
                      name: "autoChecks",
                      label: "Run verification checks automatically after each change",
                      type: "checkbox",
                      defaultValue: true,
                    },
                    {
                      name: "notes",
                      label: "Extra Notes for Worker",
                      type: "textarea",
                      placeholder: "Any constraints, target endpoints, or specific goals...",
                    },
                  ],
                },
              ],
            },
            {
              id: "services",
              label: "Host Probes & Brief",
              children: [
                {
                  type: "table",
                  label: "Host Checks & Targets",
                  data: "services.rows",
                  columns: [
                    { key: "name", label: "Target", kind: "code" },
                    { key: "status", label: "Status", kind: "badge" },
                    { key: "detail", label: "Detail", kind: "text" },
                  ],
                  rowActions: [
                    { label: "Probe", action: "probe_target", tone: "secondary" },
                  ],
                },
                {
                  type: "markdown",
                  label: "Architecture Notes",
                  data: "brief.markdown",
                },
              ],
            },
          ],
        },
      ],
    };

    const contract: Omit<Contract, "revision"> = {
      schemaVersion: 1,
      summary:
        "Revision 2 Adaptive Project Cockpit: use `record_stage` (replaces rev 1 `upsert_check`), `update_progress` (alias: `set_progress`), `set_status`, `append_activity`, and `bump_diag_runs`.",
      ops: [
        {
          name: "set_status",
          description: "Update the top status card",
          kind: "state",
          stateKey: "overview",
          mutation: "merge",
          path: "status",
          argsSchema: {
            state: { type: "string", required: true },
            detail: { type: "string" },
          },
        },
        {
          name: "update_progress",
          aliases: ["set_progress"],
          description: "Update overall pipeline progress (aliased to rev 1 set_progress)",
          kind: "state",
          stateKey: "overview",
          mutation: "merge",
          path: "progress",
          argsSchema: {
            current: { type: "number", required: true },
            total: { type: "number", required: true },
            status: { type: "string" },
            detail: { type: "string" },
          },
        },
        {
          name: "record_stage",
          description: "Upsert a stage item in stages_v2.items (replaces rev 1 upsert_check)",
          kind: "state",
          stateKey: "stages_v2",
          mutation: "upsert_item",
          path: "items",
          idField: "id",
          argsSchema: {
            id: { type: "string", required: true },
            label: { type: "string", required: true },
            complete: { type: "boolean", required: true },
            note: { type: "string" },
          },
        },
        {
          name: "append_activity",
          description: "Append a line to the live activity log",
          kind: "state",
          stateKey: "activity",
          mutation: "append_log",
          path: "lines",
          maxItems: 120,
          argsSchema: {
            line: { type: "string", required: true },
          },
        },
        {
          name: "bump_diag_runs",
          description: "Increment diagnostics counter",
          kind: "state",
          stateKey: "metrics",
          mutation: "increment",
          path: "diagRuns",
        },
      ],
      actions: [
        {
          name: "run_diagnostics",
          description: "Run live POSIX diagnostics script",
          kind: "shell",
          script: "run_diagnostics.sh",
        },
        {
          name: "check_resources",
          description: "Check disk and memory usage",
          kind: "shell",
          script: "check_resources.sh",
        },
        {
          name: "request_summary",
          description: "Ask Worker to summarize workspace health via inbox",
          kind: "inbox",
          inboxKind: "action_intent",
        },
        {
          name: "submit_direction",
          description: "Send structured form preferences to Worker inbox",
          kind: "inbox",
          inboxKind: "form_submit",
        },
        {
          name: "toggle_stage",
          description: "Toggle a pipeline stage item",
          kind: "state_patch",
          stateKey: "stages_v2",
          mutation: "upsert_item",
          path: "items",
          idField: "id",
          notifyInbox: true,
        },
        {
          name: "probe_target",
          description: "Probe a selected target row and notify Worker",
          kind: "inbox",
          inboxKind: "action_intent",
        },
      ],
    };

    const published = await this.options.store.publishRevision(this.options.appId, {
      title: "Adaptive Project Cockpit",
      presenterNote: note,
      screen,
      contract,
      initialState: {
        stages_v2: { items: prevChecks },
        metrics: { revision: 2, diagRuns: 1 },
        services: {
          rows: [
            { id: "posix", name: "/bin/sh", status: "ready", detail: "POSIX shell verified" },
            { id: "state", name: "state/*.json", status: "atomic", detail: "tmp+mv atomic swaps" },
            { id: "contract", name: "revisions/0002", status: "active", detail: "Late-bound ops + fallback" },
          ],
        },
        activity: {
          lines: [
            ...prevActivity,
            "[presenter] Hot-swapped to revision 2 (new tabs, metrics, form, and stages_v2).",
          ],
        },
        brief: {
          markdown: [
            "### How Worker + Presenter Stay Race-Free",
            "",
            "- **Immutable revisions:** Every layout (`screen.json`) + `contract.json` + scripts lives in `revisions/000N/`.",
            "- **Atomic switch:** `manifest.json` swaps atomically via `mv` only *after* state & scripts are written.",
            "- **Staleness-proof ops:** Old aliased ops (`set_progress` → `update_progress`) keep working transparently; removed ops (`upsert_check`) safely fall back to `work/events.jsonl` and return the fresh contract inline.",
            "- **Sync or Async:** Switch between `ASYNC` (parallel) and `SYNC` (barrier) at any time from the header.",
          ].join("\n"),
        },
      },
      actionScripts: {
        "run_diagnostics.sh": `#!/bin/sh
set -eu
printf 'Diagnostics OK @ %s\\n' "$(date -Iseconds)"
printf 'Kernel: %s\\n' "$(uname -srm)"
printf 'Shell:  %s\\n' "$(command -v sh)"
`,
        "check_resources.sh": `#!/bin/sh
set -eu
df -h . 2>/dev/null | head -n 2
free -h 2>/dev/null | head -n 2 || true
`,
      },
    });

    await this.setPresenterActivity("done", "Published rev 2 — up to date", {
      catchUp: true,
      lastRevision: published.manifest.revision,
    });
    return published.contract;
  }

  stop(): void {
    this.stopped = true;
    this.watchHandle?.close();
    this.watchHandle = null;
  }
}

function chunkText(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    out.push(text.slice(i, i + size));
  }
  return out.length > 0 ? out : [""];
}
