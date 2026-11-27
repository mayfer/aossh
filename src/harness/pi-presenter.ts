import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import type { AppStore } from "../core/app-store.ts";
import {
  ContractSchema,
  ScreenSchema,
  StateMutationKindSchema,
  type AgentUsageStats,
  type Contract,
  type PresenterChatMessage,
  type WorkEvent,
} from "../shared/schema.ts";
import type { ResolvedPiRuntime } from "./pi-models.ts";
import { PRESENTER_SYSTEM_PROMPT } from "./prompts.ts";
import { createRemoteReadOnlyToolDefinitions } from "./remote-ops.ts";

export interface PiPresenterOptions {
  store: AppStore;
  runtime: ResolvedPiRuntime;
  appId: string;
  workspaceCwd: string;
}

const publishRevisionSchema = Type.Object({
  title: Type.Optional(Type.String({ description: "App title shown in header/sidebar" })),
  description: Type.Optional(Type.String({ description: "Short description of the app" })),
  presenterNote: Type.Optional(
    Type.String({ description: "Brief note on what changed in this revision and why" }),
  ),
  screen: Type.Record(Type.String(), Type.Any(), {
    description: "Declarative Screen JSON (schemaVersion: 1, title, stateKeys, components)",
  }),
  contract: Type.Record(Type.String(), Type.Any(), {
    description: "Contract JSON (schemaVersion: 1, summary, ops[], actions[])",
  }),
  initialState: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "Map of stateKey -> initial JSON data seeded before flipping manifest",
    }),
  ),
  opScripts: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "Optional scriptFilename -> POSIX /bin/sh content for shell ops",
    }),
  ),
  actionScripts: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "Optional scriptFilename -> POSIX /bin/sh content for shell actions",
    }),
  ),
});

const patchStateSchema = Type.Object({
  stateKey: Type.String(),
  mutation: Type.Union([
    Type.Literal("set"),
    Type.Literal("merge"),
    Type.Literal("set_path"),
    Type.Literal("upsert_item"),
    Type.Literal("append_item"),
    Type.Literal("remove_item"),
    Type.Literal("append_log"),
    Type.Literal("increment"),
  ]),
  path: Type.Optional(Type.String()),
  idField: Type.Optional(Type.String()),
  payload: Type.Any(),
});

const keepCurrentUiSchema = Type.Object({
  reason: Type.String({ description: "Brief reason why no revision is needed yet" }),
});

const updateAttentionProfileSchema = Type.Object({
  addUserSignals: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Durable user psychology / attention preferences observed from chats or direct Presenter requests",
    }),
  ),
  addDismissedPatterns: Type.Optional(
    Type.Array(Type.String(), {
      description: "UI widgets or patterns the user rejected or asked to remove",
    }),
  ),
  recordEarnedLens: Type.Optional(
    Type.Object({
      id: Type.String(),
      kind: Type.String(),
      title: Type.String(),
      reason: Type.String(),
    }),
  ),
});

/**
 * Isolated Presenter agent backed by Pi (`@mariozechner/pi-coding-agent` AgentSession).
 *
 * Has read-only remote workspace tools (`read`, `ls`, `find`, `grep` over SSH/local)
 * plus atomic UI publication tools (`publish_revision`, `patch_state`, `keep_current_ui`).
 * Completely isolated from the Worker session so direct UI chat never interrupts work.
 */
export class PiPresenterAgent {
  private session: AgentSession | null = null;
  private initPromise: Promise<AgentSession> | null = null;
  private runningPromise: Promise<Contract | null> | null = null;

  // Per-pass results recorded by tool executions
  private lastPublishedContract: Contract | null = null;
  private lastPublishedRevision: number | undefined;
  private lastToolSummary = "";
  private abortedByUser = false;

  constructor(private readonly options: PiPresenterOptions) {}

  getStats(): AgentUsageStats | undefined {
    if (!this.session) return undefined;
    const s = this.session.getSessionStats();
    const ctx = this.session.getContextUsage();
    return {
      inputTokens: s.tokens.input,
      outputTokens: s.tokens.output,
      totalTokens: s.tokens.total,
      costUsd: s.cost,
      contextPercent:
        ctx?.percent !== null && ctx?.percent !== undefined
          ? Math.round(ctx.percent)
          : undefined,
    };
  }

  private async setPresenterActivity(
    status: "idle" | "working" | "publishing" | "done" | "error",
    detail: string,
    opts?: { reviewedSeq?: number; lastRevision?: number },
  ): Promise<void> {
    const stats = this.getStats();
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        presenter: {
          status,
          detail: detail.slice(0, 180),
          updatedAt: new Date().toISOString(),
          lastRevision: opts?.lastRevision ?? cur.presenter.lastRevision,
          stats: stats ?? cur.presenter.stats,
        },
        presenterReviewedSeq:
          opts?.reviewedSeq !== undefined
            ? Math.max(cur.presenterReviewedSeq, opts.reviewedSeq)
            : cur.presenterReviewedSeq,
      }))
      .catch(() => {});
  }

  private buildPresenterTools(): ToolDefinition<any, any>[] {
    const appId = this.options.appId;

    const publishRevisionTool: ToolDefinition<typeof publishRevisionSchema> = {
      name: "publish_revision",
      label: "publish_revision",
      description:
        "Validate and atomically publish a new immutable GUI revision (screen.json, contract.json, optional POSIX shell scripts, and initialState).",
      promptSnippet: "Validate and atomically publish a new GUI revision",
      parameters: publishRevisionSchema,
      execute: async (_toolCallId, params) => {
        try {
          const currentManifest = await this.options.store.readManifest(appId);
          const nextRev = (currentManifest?.revision ?? 0) + 1;

          await this.setPresenterActivity("publishing", `Publishing Revision ${nextRev}...`);

          const screen = ScreenSchema.parse({
            schemaVersion: 1,
            ...params.screen,
          });
          const contract = ContractSchema.parse({
            schemaVersion: 1,
            ...params.contract,
            revision: nextRev,
          });

          const declaredActions = new Set(contract.actions.map((a) => a.name));
          const missingActions = collectScreenActionRefs(screen.components).filter(
            (ref) => !declaredActions.has(ref),
          );
          if (missingActions.length > 0) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: false,
                    error: `Screen references undeclared action(s): ${missingActions.join(", ")}. Add them to contract.actions and call publish_revision again.`,
                  }),
                },
              ],
              details: { ok: false },
            };
          }

          const published = await this.options.store.publishRevision(appId, {
            title: params.title,
            description: params.description,
            presenterNote: params.presenterNote,
            screen,
            contract,
            initialState: params.initialState,
            opScripts: params.opScripts,
            actionScripts: params.actionScripts,
          });

          this.lastPublishedContract = published.contract;
          this.lastPublishedRevision = published.manifest.revision;
          this.lastToolSummary = `Published Revision ${published.manifest.revision} (${published.contract.ops.length} ops, ${published.contract.actions.length} actions).`;

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  revision: published.manifest.revision,
                  ops: published.contract.ops.map((o) => o.name),
                  actions: published.contract.actions.map((a) => a.name),
                }),
              },
            ],
            details: { ok: true, revision: published.manifest.revision },
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                  hint: "Fix the schema error and call publish_revision again.",
                }),
              },
            ],
            details: { ok: false },
          };
        }
      },
    };

    const patchStateTool: ToolDefinition<typeof patchStateSchema> = {
      name: "patch_state",
      label: "patch_state",
      description:
        "Update a state/<stateKey>.json file without publishing a new revision when the current layout is already ideal.",
      promptSnippet: "Patch a GUI state file without bumping revision",
      parameters: patchStateSchema,
      execute: async (_toolCallId, params) => {
        const mutation = StateMutationKindSchema.parse(params.mutation);
        await this.options.store.mutateState(
          appId,
          {
            stateKey: params.stateKey,
            mutation,
            path: params.path,
            idField: params.idField,
          },
          params.payload,
        );
        this.lastToolSummary = `Patched state/${params.stateKey}.json directly.`;
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, stateKey: params.stateKey }) }],
          details: { ok: true },
        };
      },
    };

    const keepCurrentUiTool: ToolDefinition<typeof keepCurrentUiSchema> = {
      name: "keep_current_ui",
      label: "keep_current_ui",
      description:
        "Explicitly keep the current UI (including staying at Rev 0 pure chat when no extra surface is earned yet).",
      promptSnippet: "Keep the current UI unchanged (default when chat is enough)",
      parameters: keepCurrentUiSchema,
      execute: async (_toolCallId, params) => {
        this.lastToolSummary = `Kept current UI: ${params.reason}`;
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, kept: true }) }],
          details: { ok: true },
        };
      },
    };

    const updateAttentionProfileTool: ToolDefinition<typeof updateAttentionProfileSchema> = {
      name: "update_attention_profile",
      label: "update_attention_profile",
      description:
        "Persist learned user attention psychology, dismissed UI patterns, or newly earned lenses (shared across threads in this workspace).",
      promptSnippet: "Persist learned user attention preferences & earned lenses",
      parameters: updateAttentionProfileSchema,
      execute: async (_toolCallId, params) => {
        const manifest = await this.options.store.readManifest(appId).catch(() => null);
        const rev = manifest?.revision ?? 0;
        const next = await this.options.store.updateProfile(appId, (cur) => {
          const mergeUniq = (a: string[], b?: string[]) =>
            Array.from(new Set([...a, ...(b ?? []).map((s) => s.trim()).filter(Boolean)])).slice(-40);
          const lenses = [...cur.earnedLenses];
          if (params.recordEarnedLens) {
            const idx = lenses.findIndex((l) => l.id === params.recordEarnedLens!.id);
            const entry = {
              ...params.recordEarnedLens,
              addedAtRev: rev,
            };
            if (idx >= 0) lenses[idx] = entry;
            else lenses.push(entry);
          }
          return {
            ...cur,
            userSignals: mergeUniq(cur.userSignals, params.addUserSignals),
            dismissedPatterns: mergeUniq(cur.dismissedPatterns, params.addDismissedPatterns),
            earnedLenses: lenses.slice(-24),
          };
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, profile: next }) }],
          details: { ok: true },
        };
      },
    };

    return [publishRevisionTool, patchStateTool, keepCurrentUiTool, updateAttentionProfileTool];
  }

  private async ensureSession(): Promise<AgentSession> {
    if (this.session) return this.session;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const cwd = this.options.workspaceCwd;
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: true },
        retry: { enabled: true, maxRetries: 2 },
      });

      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: getAgentDir(),
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: PRESENTER_SYSTEM_PROMPT,
      });
      await resourceLoader.reload();

      const readOnlyTools = createRemoteReadOnlyToolDefinitions(
        cwd,
        this.options.store.transport,
      );

      const { session } = await createAgentSession({
        cwd,
        authStorage: this.options.runtime.authStorage,
        modelRegistry: this.options.runtime.modelRegistry,
        model: this.options.runtime.model,
        thinkingLevel: this.options.runtime.thinkingLevel,
        noTools: "builtin",
        customTools: [...readOnlyTools, ...this.buildPresenterTools()],
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
      });

      this.session = session;
      return session;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  async evaluateAndUpdate(reason: string): Promise<Contract | null> {
    if (this.runningPromise) return this.runningPromise;
    this.runningPromise = this.runPass({ reason, directMessages: [] }).finally(() => {
      this.runningPromise = null;
    });
    return this.runningPromise;
  }

  async handleDirectChat(directMessages: PresenterChatMessage[]): Promise<Contract | null> {
    if (directMessages.length === 0) return null;
    if (this.runningPromise) {
      await this.runningPromise.catch(() => {});
    }
    const reason = `Direct UI request: "${directMessages[directMessages.length - 1]!.text.slice(0, 80)}"`;
    this.runningPromise = this.runPass({ reason, directMessages }).finally(() => {
      this.runningPromise = null;
    });
    return this.runningPromise;
  }

  private async runPass(params: {
    reason: string;
    directMessages: PresenterChatMessage[];
  }): Promise<Contract | null> {
    const appId = this.options.appId;
    const manifest = await this.options.store.readManifest(appId);
    if (!manifest) return null;

    const preActivity = await this.options.store.readActivity(appId);
    const snapshotWorkerSeq = preActivity.workerEventSeq;
    const isDirect = params.directMessages.length > 0;

    this.lastPublishedContract = null;
    this.lastPublishedRevision = undefined;
    this.lastToolSummary = "";
    this.abortedByUser = false;

    await this.setPresenterActivity(
      "working",
      isDirect ? "Applying your Presenter chat request..." : `Reviewing (${params.reason})...`,
    );

    await this.options.store.appendEvent(appId, {
      type: "presenter_status",
      phase: "thinking",
      revision: manifest.revision,
      message: isDirect
        ? "Presenter applying direct user UI request..."
        : `Presenter reviewing task (${params.reason})...`,
    });

    try {
      const session = await this.ensureSession();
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
            "Apply this UI/presentation request now (`publish_revision` or `patch_state`), then reply briefly confirming what changed.",
          ].join("\n")
        : "";

      const profileBlock = [
        "## Learned User Attention Profile (workspace-shared psychology)",
        snapshot.profile.userSignals.length > 0
          ? `User cares about:\n${snapshot.profile.userSignals.map((s) => `- ${s}`).join("\n")}`
          : "User signals: (none learned yet — observe carefully what the user focuses on)",
        ...(snapshot.profile.dismissedPatterns.length > 0
          ? [
              `Avoid / dismissed patterns:\n${snapshot.profile.dismissedPatterns.map((s) => `- ${s}`).join("\n")}`,
            ]
          : []),
        ...(snapshot.profile.earnedLenses.length > 0
          ? [
              `Earned lenses so far:\n${snapshot.profile.earnedLenses
                .map((l) => `- [${l.kind}] ${l.title} (rev ${l.addedAtRev}): ${l.reason}`)
                .join("\n")}`,
            ]
          : []),
      ].join("\n");

      const prompt = [
        `Trigger: ${params.reason}`,
        `App: "${manifest.title}" (${manifest.appId}), mode=${manifest.mode}, current revision=${manifest.revision}, cwd=${manifest.workspaceCwd ?? this.options.workspaceCwd}`,
        "",
        profileBlock,
        "",
        "## Current Published Screen & Contract",
        snapshot.screen
          ? JSON.stringify({ screen: snapshot.screen, contract: snapshot.contract }, null, 2)
          : "(Revision 0 — clean chat only. Stay at Rev 0 via `keep_current_ui` unless genuine complexity, risks, decisions, or blast radius earned a surgical card!)",
        "",
        "## Current State Files",
        Object.keys(snapshot.state).length > 0
          ? JSON.stringify(snapshot.state, null, 2).slice(0, 8000)
          : "(empty)",
        ...(chatHistoryText
          ? ["", "## Prior Direct Presenter Chat Preferences (preserve these!)", chatHistoryText]
          : []),
        "",
        "## Recent Worker & User Activity Stream (newest last)",
        condensedEvents || "(no events yet)",
        directSection,
        "",
        "Remember: earn every pixel! Call `keep_current_ui` if chat is already optimal, `patch_state` if only data changed, or `publish_revision` to add ONLY the 1–2 earned surfaces warranted right now. Call `update_attention_profile` if you learned a durable user preference.",
      ].join("\n");

      await session.prompt(prompt);
      if (this.abortedByUser) {
        return snapshot.contract;
      }

      const finalManifest = await this.options.store.readManifest(appId);
      const finalRev = finalManifest?.revision ?? manifest.revision;

      if (isDirect) {
        const reply =
          session.getLastAssistantText()?.trim() ||
          this.lastToolSummary ||
          `Updated presentation (revision ${finalRev}).`;
        await this.options.store.appendPresenterChat(appId, {
          role: "presenter",
          text: reply,
          revision: this.lastPublishedRevision ?? finalRev,
          done: true,
        });
      }

      await this.setPresenterActivity(
        "done",
        this.lastPublishedRevision !== undefined
          ? `Published rev ${this.lastPublishedRevision}`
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

      return this.lastPublishedContract ?? snapshot.contract;
    } catch (err) {
      if (this.abortedByUser) {
        return null;
      }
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

  async abort(): Promise<void> {
    if (!this.session) return;
    this.abortedByUser = true;
    await this.session.abort();
    await this.setPresenterActivity("idle", "Aborted by user");
  }

  dispose(): void {
    this.session?.dispose();
    this.session = null;
  }
}

function collectScreenActionRefs(nodes: unknown[]): string[] {
  const refs = new Set<string>();
  const walk = (node: Record<string, unknown>) => {
    if (typeof node.action === "string") refs.add(node.action);
    if (typeof node.toggleAction === "string") refs.add(node.toggleAction);
    if (typeof node.respondAction === "string") refs.add(node.respondAction);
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
        if (prev.length < 1200) cmdOutputs.set(evt.commandId, prev + evt.chunk);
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
      case "tool_call":
        lines.push(`TOOL_CALL ${evt.tool}: ${evt.argsSummary.slice(0, 180)}`);
        break;
      case "tool_result":
        if (!evt.ok || evt.tool === "edit" || evt.tool === "write") {
          lines.push(`TOOL_RESULT ${evt.tool} ok=${evt.ok}: ${evt.summary.slice(0, 180)}`);
        }
        break;
      case "action_run":
        lines.push(`GUI_ACTION rev=${evt.revision} ${evt.action} ok=${evt.ok} ${evt.summary ?? ""}`);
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
