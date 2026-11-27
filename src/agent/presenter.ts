import type { AppStore } from "../core/app-store.ts";
import {
  ContractSchema,
  ScreenSchema,
  StateMutationKindSchema,
  type Contract,
  type PresenterChatMessage,
  type WorkEvent,
} from "../shared/schema.ts";
import {
  runLlmTurn,
  type LlmConfig,
  type LlmMessage,
  type LlmToolDef,
} from "./llm.ts";
import { PRESENTER_SYSTEM_PROMPT } from "./prompts.ts";
import { WorkspaceToolbox } from "./tools.ts";

export interface PresenterAgentOptions {
  store: AppStore;
  llm: LlmConfig;
  appId: string;
  workspaceCwd?: string;
}

const PRESENTER_TOOLS: LlmToolDef[] = [
  {
    name: "inspect_workspace",
    description: "List files in the project workspace to understand project type and tooling.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default '.')" },
        maxDepth: { type: "number", description: "Depth 1-3 (default 2)" },
      },
    },
  },
  {
    name: "read_workspace_file",
    description: "Read a file from the project workspace (e.g. package.json, README.md, Makefile).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
      },
      required: ["path"],
    },
  },
  {
    name: "publish_revision",
    description:
      "Validate and atomically publish a new immutable GUI revision (screen.json, contract.json, optional shell scripts, and initialState).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "App title shown in header/sidebar" },
        description: { type: "string", description: "Short description of the app" },
        presenterNote: {
          type: "string",
          description: "Brief explanation of what changed in this revision and why",
        },
        screen: {
          type: "object",
          description: "Declarative Screen JSON (schemaVersion: 1, title, stateKeys, components)",
        },
        contract: {
          type: "object",
          description: "Contract JSON (schemaVersion: 1, summary, ops[], actions[])",
        },
        initialState: {
          type: "object",
          description: "Map of stateKey -> initial JSON data to seed before flipping manifest",
        },
        opScripts: {
          type: "object",
          description: "Optional map of scriptFilename -> POSIX /bin/sh content for shell ops",
        },
        actionScripts: {
          type: "object",
          description: "Optional map of scriptFilename -> POSIX /bin/sh content for shell actions",
        },
      },
      required: ["screen", "contract"],
    },
  },
  {
    name: "patch_state",
    description:
      "Update a state/<stateKey>.json file without publishing a new revision (use when layout is already right and only data needs refresh).",
    parameters: {
      type: "object",
      properties: {
        stateKey: { type: "string" },
        mutation: {
          type: "string",
          enum: [
            "set",
            "merge",
            "set_path",
            "upsert_item",
            "append_item",
            "remove_item",
            "append_log",
            "increment",
          ],
        },
        path: { type: "string" },
        idField: { type: "string" },
        payload: {},
      },
      required: ["stateKey", "mutation", "payload"],
    },
  },
  {
    name: "keep_current_ui",
    description: "Explicitly decide that the current GUI revision is already well-suited.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Brief reason why no revision is needed yet" },
      },
      required: ["reason"],
    },
  },
];

export class PresenterAgent {
  private readonly toolbox: WorkspaceToolbox;
  private runningPromise: Promise<Contract | null> | null = null;

  constructor(private readonly options: PresenterAgentOptions) {
    this.toolbox = new WorkspaceToolbox(
      options.store,
      options.appId,
      options.workspaceCwd,
    );
  }

  private async setPresenterActivity(
    status: "idle" | "working" | "publishing" | "done" | "error",
    detail: string,
    opts?: { reviewedSeq?: number; lastRevision?: number },
  ): Promise<void> {
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        presenter: {
          status,
          detail: detail.slice(0, 180),
          updatedAt: new Date().toISOString(),
          lastRevision: opts?.lastRevision ?? cur.presenter.lastRevision,
        },
        presenterReviewedSeq:
          opts?.reviewedSeq !== undefined
            ? Math.max(cur.presenterReviewedSeq, opts.reviewedSeq)
            : cur.presenterReviewedSeq,
      }))
      .catch(() => {});
  }

  /**
   * Single-flight evaluation: inspects latest Worker events + current revision + state
   * + any direct user presentation directives, then publishes/patches/keeps UI.
   */
  async evaluateAndUpdate(reason: string, signal?: AbortSignal): Promise<Contract | null> {
    if (this.runningPromise) {
      return this.runningPromise;
    }
    this.runningPromise = this.runOnce({ reason, directMessages: [] }, signal).finally(() => {
      this.runningPromise = null;
    });
    return this.runningPromise;
  }

  /**
   * Handles direct User -> Presenter chat messages without interrupting or confusing the Worker.
   * If a background Presenter pass is already running, waits for it first so user demands are never lost.
   */
  async handleDirectChat(
    directMessages: PresenterChatMessage[],
    signal?: AbortSignal,
  ): Promise<Contract | null> {
    if (directMessages.length === 0) return null;
    if (this.runningPromise) {
      await this.runningPromise.catch(() => {});
    }
    const reason = `Direct user UI request: "${directMessages[directMessages.length - 1]!.text.slice(0, 80)}"`;
    this.runningPromise = this.runOnce({ reason, directMessages }, signal).finally(() => {
      this.runningPromise = null;
    });
    return this.runningPromise;
  }

  private async runOnce(
    params: { reason: string; directMessages: PresenterChatMessage[] },
    signal?: AbortSignal,
  ): Promise<Contract | null> {
    const appId = this.options.appId;
    const manifest = await this.options.store.readManifest(appId);
    if (!manifest) return null;

    // Capture the Worker event sequence BEFORE starting so any Worker events that arrive
    // mid-Presenter-run keep `presentationBehind` accurately true!
    const preActivity = await this.options.store.readActivity(appId);
    const snapshotWorkerSeq = preActivity.workerEventSeq;
    const isDirect = params.directMessages.length > 0;

    await this.setPresenterActivity(
      "working",
      isDirect
        ? "Applying your direct Presenter chat request..."
        : `Analyzing stream (${params.reason})...`,
    );

    await this.options.store.appendEvent(appId, {
      type: "presenter_status",
      phase: "thinking",
      revision: manifest.revision,
      message: isDirect
        ? `Presenter responding to direct user UI request...`
        : `Presenter reviewing task (${params.reason})...`,
    });

    try {
      const { snapshot } = await this.options.store.getSnapshot(appId, 120);
      const condensedEvents = condenseEventsForPresenter(snapshot.events);
      const chatHistoryText = snapshot.presenterChat
        .slice(-16)
        .map(
          (m) =>
            `${m.role === "user" ? "USER" : "PRESENTER"}${m.revision !== undefined ? ` (rev ${m.revision})` : ""}: ${m.text}`,
        )
        .join("\n");

      const directSection = isDirect
        ? [
            "",
            "## DIRECT USER MESSAGE TO PRESENTER (HIGHEST PRIORITY)",
            params.directMessages.map((m) => `USER: ${m.text}`).join("\n"),
            "",
            "Fulfill the user's presentation/UI request now (using `publish_revision` or `patch_state` as appropriate), AND finish with a concise plain-text reply confirming what you changed for the user.",
          ].join("\n")
        : "";

      const contextPrompt = [
        `Trigger reason: ${params.reason}`,
        `App: "${manifest.title}" (${manifest.appId}), coordination mode: ${manifest.mode}, current revision: ${manifest.revision}`,
        `Workspace cwd: ${manifest.workspaceCwd ?? this.options.workspaceCwd ?? "(default)"}`,
        "",
        "## Current Published Screen & Contract",
        snapshot.screen
          ? JSON.stringify(
              {
                screen: snapshot.screen,
                contract: snapshot.contract,
              },
              null,
              2,
            )
          : "(None yet — currently at revision 0 raw streaming chat. If the user's goal is clear enough to add real value, design and publish Revision 1 now!)",
        "",
        "## Current State Files",
        Object.keys(snapshot.state).length > 0
          ? JSON.stringify(snapshot.state, null, 2).slice(0, 8000)
          : "(empty)",
        ...(chatHistoryText
          ? ["", "## Prior Direct User <-> Presenter Chat Directives (preserve these preferences!)", chatHistoryText]
          : []),
        "",
        "## Recent Worker & User Activity Stream (newest last)",
        condensedEvents || "(no events yet)",
        directSection,
        "",
        "Decide the best action: inspect the workspace if helpful, then call `publish_revision`, `patch_state`, or `keep_current_ui`.",
      ].join("\n");

      const messages: LlmMessage[] = [
        { role: "system", content: PRESENTER_SYSTEM_PROMPT },
        { role: "user", content: contextPrompt },
      ];

      let latestContract: Contract | null = snapshot.contract;
      let publishedRev: number | undefined;
      let lastAssistantText = "";
      let actionSummary = "";

      for (let round = 0; round < 5; round++) {
        if (signal?.aborted) break;
        const turn = await runLlmTurn(
          this.options.llm,
          messages,
          PRESENTER_TOOLS,
          {},
          signal,
        );

        if (turn.text.trim()) {
          lastAssistantText = turn.text.trim();
        }

        messages.push({
          role: "assistant",
          content: turn.text,
          reasoningDetails: turn.reasoningDetails,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
        });

        if (turn.toolCalls.length === 0) break;

        let toolCompletedGoal = false;
        for (const tc of turn.toolCalls) {
          if (tc.name === "publish_revision") {
            await this.setPresenterActivity(
              "publishing",
              `Publishing Revision ${manifest.revision + 1}...`,
            );
          }
          const out = await this.executeTool(tc.name, tc.arguments);
          if (out.publishedContract) {
            latestContract = out.publishedContract;
            publishedRev = out.publishedContract.revision;
            actionSummary = `Published Revision ${publishedRev} (${out.publishedContract.ops.length} ops, ${out.publishedContract.actions.length} actions).`;
            toolCompletedGoal = true;
          } else if (out.summary) {
            actionSummary = out.summary;
          }
          if (out.done) toolCompletedGoal = true;
          messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            content: out.content,
          });
        }

        // For direct chat, allow one final short confirmation message if the model hasn't spoken yet
        if (toolCompletedGoal && (!isDirect || lastAssistantText)) break;
      }

      const finalManifest = await this.options.store.readManifest(appId);
      const finalRev = finalManifest?.revision ?? manifest.revision;

      if (isDirect) {
        const reply =
          lastAssistantText ||
          actionSummary ||
          `Updated presentation (currently on revision ${finalRev}).`;
        await this.options.store.appendPresenterChat(appId, {
          role: "presenter",
          text: reply,
          revision: publishedRev ?? finalRev,
          done: true,
        });
      }

      await this.setPresenterActivity(
        "done",
        publishedRev !== undefined
          ? `Published rev ${publishedRev} — up to date`
          : finalRev > 0
            ? `Up to date (rev ${finalRev})`
            : "Reviewed stream (rev 0)",
        { reviewedSeq: snapshotWorkerSeq, lastRevision: finalRev },
      );

      await this.options.store.appendEvent(appId, {
        type: "presenter_status",
        phase: manifest.mode === "sync" ? "synced" : "idle",
        revision: finalRev,
        message: `Presenter up to date at revision ${finalRev}.`,
      });
      return latestContract;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.setPresenterActivity("error", msg.slice(0, 160));
      if (isDirect) {
        await this.options.store.appendPresenterChat(appId, {
          role: "presenter",
          text: `Failed to apply UI change: ${msg.slice(0, 300)}`,
          revision: manifest.revision,
          done: true,
        });
      }
      await this.options.store.appendEvent(appId, {
        type: "presenter_status",
        phase: "error",
        revision: manifest.revision,
        message: `Presenter error: ${msg.slice(0, 300)}`,
      });
      return null;
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; publishedContract?: Contract; summary?: string; done?: boolean }> {
    const appId = this.options.appId;
    try {
      switch (name) {
        case "inspect_workspace": {
          const files = await this.toolbox.listWorkspaceFiles(
            typeof args.path === "string" ? args.path : ".",
            typeof args.maxDepth === "number" ? args.maxDepth : 2,
          );
          return { content: JSON.stringify({ files }) };
        }

        case "read_workspace_file": {
          const content = await this.toolbox.readWorkspaceFile(String(args.path ?? ""), 16_000);
          return { content };
        }

        case "publish_revision": {
          const rawScreen = args.screen as Record<string, unknown>;
          const rawContract = args.contract as Record<string, unknown>;
          const currentManifest = await this.options.store.readManifest(appId);
          const nextRev = (currentManifest?.revision ?? 0) + 1;

          const screen = ScreenSchema.parse({
            schemaVersion: 1,
            ...rawScreen,
          });
          const contract = ContractSchema.parse({
            schemaVersion: 1,
            ...rawContract,
            revision: nextRev,
          });

          const declaredActions = new Set(contract.actions.map((a) => a.name));
          const missingActions = collectScreenActionRefs(screen.components).filter(
            (ref) => !declaredActions.has(ref),
          );
          if (missingActions.length > 0) {
            return {
              content: JSON.stringify({
                ok: false,
                error: `Screen references undeclared action(s): ${missingActions.join(", ")}. Add them to contract.actions and call publish_revision again.`,
              }),
            };
          }

          const published = await this.options.store.publishRevision(appId, {
            title: typeof args.title === "string" ? args.title : undefined,
            description: typeof args.description === "string" ? args.description : undefined,
            presenterNote:
              typeof args.presenterNote === "string" ? args.presenterNote : undefined,
            screen,
            contract,
            initialState:
              typeof args.initialState === "object" && args.initialState !== null
                ? (args.initialState as Record<string, unknown>)
                : undefined,
            opScripts:
              typeof args.opScripts === "object" && args.opScripts !== null
                ? (args.opScripts as Record<string, string>)
                : undefined,
            actionScripts:
              typeof args.actionScripts === "object" && args.actionScripts !== null
                ? (args.actionScripts as Record<string, string>)
                : undefined,
          });

          return {
            content: JSON.stringify({
              ok: true,
              revision: published.manifest.revision,
              ops: published.contract.ops.map((o) => o.name),
              actions: published.contract.actions.map((a) => a.name),
            }),
            publishedContract: published.contract,
            done: true,
          };
        }

        case "patch_state": {
          const stateKey = String(args.stateKey ?? "");
          const mutation = StateMutationKindSchema.parse(args.mutation);
          await this.options.store.mutateState(
            appId,
            {
              stateKey,
              mutation,
              path: typeof args.path === "string" ? args.path : undefined,
              idField: typeof args.idField === "string" ? args.idField : undefined,
            },
            args.payload,
          );
          return {
            content: JSON.stringify({ ok: true, stateKey }),
            summary: `Patched state/${stateKey}.json directly.`,
            done: true,
          };
        }

        case "keep_current_ui": {
          return {
            content: JSON.stringify({ ok: true, kept: true, reason: args.reason }),
            summary: `Kept current UI: ${String(args.reason ?? "")}`,
            done: true,
          };
        }

        default:
          return { content: JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) };
      }
    } catch (err) {
      return {
        content: JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          hint: "Fix the schema error and call publish_revision again.",
        }),
      };
    }
  }
}

function collectScreenActionRefs(nodes: unknown[]): string[] {
  const refs = new Set<string>();
  const walk = (node: Record<string, unknown>) => {
    if (typeof node.action === "string") refs.add(node.action);
    if (typeof node.toggleAction === "string") refs.add(node.toggleAction);
    if (Array.isArray(node.actions)) {
      for (const a of node.actions) {
        if (
          typeof a === "object" &&
          a !== null &&
          typeof (a as Record<string, unknown>).action === "string"
        ) {
          refs.add((a as Record<string, unknown>).action as string);
        }
      }
    }
    if (Array.isArray(node.rowActions)) {
      for (const a of node.rowActions) {
        if (
          typeof a === "object" &&
          a !== null &&
          typeof (a as Record<string, unknown>).action === "string"
        ) {
          refs.add((a as Record<string, unknown>).action as string);
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) {
        if (typeof c === "object" && c !== null) walk(c as Record<string, unknown>);
      }
    }
    if (Array.isArray(node.tabs)) {
      for (const t of node.tabs) {
        if (
          typeof t === "object" &&
          t !== null &&
          Array.isArray((t as Record<string, unknown>).children)
        ) {
          for (const c of (t as Record<string, unknown>).children as unknown[]) {
            if (typeof c === "object" && c !== null) walk(c as Record<string, unknown>);
          }
        }
      }
    }
  };
  for (const n of nodes) {
    if (typeof n === "object" && n !== null) walk(n as Record<string, unknown>);
  }
  return Array.from(refs);
}

function condenseEventsForPresenter(events: WorkEvent[]): string {
  const lines: string[] = [];
  const reasoningMap = new Map<string, string>();
  const textMap = new Map<string, string>();
  const cmdOutputs = new Map<string, string>();

  for (const evt of events) {
    switch (evt.type) {
      case "user_prompt":
        lines.push(`USER (${evt.source}): ${evt.text}`);
        break;
      case "worker_reasoning": {
        const next = (reasoningMap.get(evt.streamId) ?? "") + evt.text;
        reasoningMap.set(evt.streamId, next);
        if (evt.done) {
          lines.push(`WORKER_REASONING: ${next.slice(0, 600)}`);
          reasoningMap.delete(evt.streamId);
        }
        break;
      }
      case "worker_text": {
        const next = (textMap.get(evt.streamId) ?? "") + evt.text;
        textMap.set(evt.streamId, next);
        if (evt.done) {
          lines.push(`WORKER_TEXT: ${next.slice(0, 1200)}`);
          textMap.delete(evt.streamId);
        }
        break;
      }
      case "command_start":
        lines.push(`CMD_START [${evt.commandId}]: $ ${evt.command}`);
        break;
      case "command_output": {
        const prev = cmdOutputs.get(evt.commandId) ?? "";
        if (prev.length < 1200) {
          cmdOutputs.set(evt.commandId, prev + evt.chunk);
        }
        break;
      }
      case "command_end": {
        const out = (cmdOutputs.get(evt.commandId) ?? "").trim().slice(0, 800);
        lines.push(
          `CMD_END [${evt.commandId}] exit=${evt.exitCode} (${evt.durationMs}ms)${out ? `\n  output: ${out}` : ""}`,
        );
        cmdOutputs.delete(evt.commandId);
        break;
      }
      case "op_call":
        lines.push(
          `OP_CALL rev=${evt.revision} ${evt.op}(${JSON.stringify(evt.args).slice(0, 200)}) -> ok=${evt.ok}`,
        );
        break;
      case "op_fallback":
        lines.push(
          `OP_FALLBACK [MUST RECONCILE!] op="${evt.op}" fromRev=${evt.fromRevision ?? "?"} activeRev=${evt.activeRevision} args=${JSON.stringify(evt.args).slice(0, 300)} reason=${evt.reason}`,
        );
        break;
      case "action_run":
        lines.push(
          `GUI_ACTION rev=${evt.revision} ${evt.action} ok=${evt.ok} ${evt.summary ?? ""}`,
        );
        break;
      case "system":
        lines.push(`SYSTEM [${evt.level}]: ${evt.message}`);
        break;
      default:
        break;
    }
  }

  for (const [, pending] of reasoningMap) {
    if (pending.trim()) lines.push(`WORKER_REASONING (streaming): ${pending.slice(0, 400)}`);
  }
  for (const [, pending] of textMap) {
    if (pending.trim()) lines.push(`WORKER_TEXT (streaming): ${pending.slice(0, 600)}`);
  }

  return lines.slice(-60).join("\n");
}
