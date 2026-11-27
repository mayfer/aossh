import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { AgentUsageStats, InboxItem } from "../shared/schema.ts";
import { makeId } from "../shared/validation.ts";
import type { ResolvedPiRuntime } from "./pi-models.ts";
import { buildWorkerSystemPrompt } from "./prompts.ts";
import { createRemoteCodingToolDefinitions } from "./remote-ops.ts";

export interface PiWorkerOptions {
  store: AppStore;
  dispatcher: OpDispatcher;
  runtime: ResolvedPiRuntime;
  appId: string;
  workspaceCwd: string;
}

const callUiOpSchema = Type.Object({
  op: Type.String({ description: "Op name declared in the active Presenter contract" }),
  args: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "Arguments object matching the op argsSchema",
    }),
  ),
  expectedRevision: Type.Optional(
    Type.Number({ description: "The Presenter revision number you believe is active" }),
  ),
});

const emptySchema = Type.Object({});

/**
 * Worker agent backed by Pi (`@mariozechner/pi-coding-agent` AgentSession).
 *
 * Uses Pi for the entire agent loop, context compaction, auto-retry, multi-provider auth,
 * mid-turn steering (`steer()`), abort (`abort()`), and coding tools (`read`, `bash`,
 * `edit`, `write`, `find`, `ls`, `grep`) — all plugged into aossh's remote SSH/local Transport.
 */
export class PiWorkerAgent {
  private session: AgentSession | null = null;
  private initPromise: Promise<AgentSession> | null = null;
  private unsubscribe: (() => void) | null = null;
  private inboxOffset = 0;
  private lastKnownRevision = 0;
  private abortedByUser = false;

  // Streaming buffer state for smooth events.jsonl updates
  private reasoningStreamId: string | null = null;
  private textStreamId: string | null = null;
  private reasoningBuf = "";
  private textBuf = "";
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushChain = Promise.resolve();

  constructor(private readonly options: PiWorkerOptions) {}

  setInboxOffset(offset: number): void {
    this.inboxOffset = offset;
  }

  get isStreaming(): boolean {
    return Boolean(this.session?.isStreaming);
  }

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

  private async setWorkerActivity(
    status: "idle" | "working" | "waiting_sync" | "error",
    detail: string,
    bumpSeq = false,
  ): Promise<void> {
    const stats = this.getStats();
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        worker: {
          status,
          detail: detail.slice(0, 180),
          updatedAt: new Date().toISOString(),
          stats: stats ?? cur.worker.stats,
        },
        workerEventSeq: cur.workerEventSeq + (bumpSeq ? 1 : 0),
      }))
      .catch(() => {});
  }

  private flushStreams(done = false): Promise<void> {
    const appId = this.options.appId;

    if (this.reasoningStreamId && (this.reasoningBuf || done)) {
      const id = this.reasoningStreamId;
      const chunk = this.reasoningBuf;
      this.reasoningBuf = "";
      if (done) this.reasoningStreamId = null;
      this.flushChain = this.flushChain.then(() =>
        this.options.store
          .appendEvent(appId, {
            type: "worker_reasoning",
            streamId: id,
            text: chunk,
            done,
          })
          .then(() => undefined)
          .catch(() => undefined),
      );
    }

    if (this.textStreamId && (this.textBuf || done)) {
      const id = this.textStreamId;
      const chunk = this.textBuf;
      this.textBuf = "";
      if (done) this.textStreamId = null;
      this.flushChain = this.flushChain.then(() =>
        this.options.store
          .appendEvent(appId, {
            type: "worker_text",
            streamId: id,
            text: chunk,
            done,
          })
          .then(() => undefined)
          .catch(() => undefined),
      );
    }

    return this.flushChain;
  }

  private buildAosshTools(): ToolDefinition<any, any>[] {
    const appId = this.options.appId;

    const getUiContractTool: ToolDefinition<typeof emptySchema> = {
      name: "get_ui_contract",
      label: "get_ui_contract",
      description:
        "Inspect the active Presenter GUI revision, its summary, and all exposed UI ops.",
      promptSnippet: "Inspect active Presenter GUI revision and exposed ops",
      parameters: emptySchema,
      execute: async () => {
        const current = await this.options.dispatcher.getCurrentContract(appId);
        this.lastKnownRevision = current.activeRevision;
        return {
          content: [{ type: "text", text: JSON.stringify(current, null, 2) }],
          details: { activeRevision: current.activeRevision },
        };
      },
    };

    const callUiOpTool: ToolDefinition<typeof callUiOpSchema> = {
      name: "call_ui_op",
      label: "call_ui_op",
      description:
        "Invoke a Presenter-exposed UI op to update the live GUI directly. Late-bound and staleness-proof; returns the fresh contract inline if the GUI revision changed.",
      promptSnippet: "Invoke a Presenter-exposed UI op to update live GUI state",
      parameters: callUiOpSchema,
      execute: async (_toolCallId, params) => {
        const expectedRevision =
          params.expectedRevision ??
          (this.lastKnownRevision > 0 ? this.lastKnownRevision : undefined);
        const res = await this.options.dispatcher.call(appId, {
          op: params.op,
          args: params.args ?? {},
          expectedRevision,
        });
        this.lastKnownRevision = res.activeRevision;
        if (!res.ok && res.fallbackRecorded) {
          await this.setWorkerActivity("working", `Fallback logged for op "${params.op}"`, true);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      },
    };

    const readInboxTool: ToolDefinition<typeof emptySchema> = {
      name: "read_inbox",
      label: "read_inbox",
      description:
        "Check for any newly arrived user prompts, GUI form submissions, or button intents.",
      promptSnippet: "Check for new user prompts or GUI form submissions",
      parameters: emptySchema,
      execute: async () => {
        const { items, nextOffset } = await this.options.store.readInboxFromOffset(
          appId,
          this.inboxOffset,
        );
        this.inboxOffset = nextOffset;
        return {
          content: [{ type: "text", text: JSON.stringify({ items }, null, 2) }],
          details: { count: items.length },
        };
      },
    };

    return [getUiContractTool, callUiOpTool, readInboxTool];
  }

  private async ensureSession(): Promise<AgentSession> {
    if (this.session) return this.session;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const appId = this.options.appId;
      const cwd = this.options.workspaceCwd;
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: true },
        retry: { enabled: true, maxRetries: 3 },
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
        extensionFactories: [
          (pi) => {
            // Refresh the Worker's system prompt dynamically on EVERY turn so the active
            // Presenter contract & coordination mode are never stale!
            pi.on("before_agent_start", async () => {
              const manifest = await this.options.store.readManifest(appId);
              const current = await this.options.dispatcher.getCurrentContract(appId);
              this.lastKnownRevision = current.activeRevision;
              return {
                systemPrompt: buildWorkerSystemPrompt({
                  appId,
                  mode: manifest?.mode ?? "async",
                  workspaceCwd: manifest?.workspaceCwd ?? cwd,
                  targetLabel: this.options.store.transport.label,
                  contract: current.contract,
                }),
              };
            });
          },
        ],
      });
      await resourceLoader.reload();

      const remoteCodingTools = createRemoteCodingToolDefinitions(
        cwd,
        this.options.store.transport,
        {
          onCommandStart: async (commandId, command, cmdCwd) => {
            await this.setWorkerActivity("working", `$ ${command.slice(0, 90)}`);
            await this.options.store.appendEvent(appId, {
              type: "command_start",
              commandId,
              command,
              cwd: cmdCwd,
            });
          },
          onCommandOutput: async (commandId, stream, chunk) => {
            await this.options.store.appendEvent(appId, {
              type: "command_output",
              commandId,
              stream,
              chunk,
            });
          },
          onCommandEnd: async (commandId, exitCode, durationMs) => {
            await this.options.store.appendEvent(appId, {
              type: "command_end",
              commandId,
              exitCode,
              durationMs,
            });
            await this.setWorkerActivity("working", `Command exited (${exitCode})`, true);
          },
        },
      );

      const { session } = await createAgentSession({
        cwd,
        authStorage: this.options.runtime.authStorage,
        modelRegistry: this.options.runtime.modelRegistry,
        model: this.options.runtime.model,
        thinkingLevel: this.options.runtime.thinkingLevel,
        noTools: "builtin",
        customTools: [...remoteCodingTools, ...this.buildAosshTools()],
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
      });

      this.unsubscribe = session.subscribe((evt) => {
        this.handleSessionEvent(evt);
      });

      this.flushTimer = setInterval(() => {
        void this.flushStreams(false);
      }, 130);

      this.session = session;
      return session;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private handleSessionEvent(event: AgentSessionEvent): void {
    const appId = this.options.appId;

    switch (event.type) {
      case "message_update": {
        const sub = event.assistantMessageEvent;
        if (sub.type === "thinking_start") {
          this.reasoningStreamId = makeId("rsn");
          this.reasoningBuf = "";
          void this.setWorkerActivity("working", "Reasoning...");
        } else if (sub.type === "thinking_delta") {
          if (!this.reasoningStreamId) this.reasoningStreamId = makeId("rsn");
          this.reasoningBuf += sub.delta;
          if (this.reasoningBuf.length >= 160) void this.flushStreams(false);
        } else if (sub.type === "thinking_end") {
          void this.flushStreams(true);
        } else if (sub.type === "text_start") {
          this.textStreamId = makeId("txt");
          this.textBuf = "";
          void this.setWorkerActivity("working", "Responding...");
        } else if (sub.type === "text_delta") {
          if (!this.textStreamId) this.textStreamId = makeId("txt");
          this.textBuf += sub.delta;
          if (this.textBuf.length >= 160) void this.flushStreams(false);
        } else if (sub.type === "text_end") {
          void this.flushStreams(true);
          void this.setWorkerActivity("working", "Completed response", true);
        }
        break;
      }

      case "tool_execution_start": {
        const argsStr = JSON.stringify(event.args ?? {}).slice(0, 220);
        if (event.toolName !== "bash") {
          void this.setWorkerActivity("working", `${event.toolName}: ${argsStr.slice(0, 80)}`);
        }
        void this.options.store
          .appendEvent(appId, {
            type: "tool_call",
            tool: event.toolName,
            argsSummary: argsStr,
          })
          .catch(() => {});
        break;
      }

      case "tool_execution_end": {
        const bump =
          event.toolName === "edit" ||
          event.toolName === "write" ||
          event.toolName === "bash";
        void this.options.store
          .appendEvent(appId, {
            type: "tool_result",
            tool: event.toolName,
            ok: !event.isError,
            summary: summarizeToolResult(event.result),
          })
          .catch(() => {});
        if (bump) {
          void this.setWorkerActivity("working", `Finished ${event.toolName}`, true);
        }
        break;
      }

      case "auto_retry_start":
        void this.setWorkerActivity(
          "working",
          `Retrying (${event.attempt}/${event.maxAttempts})...`,
        );
        void this.options.store
          .appendEvent(appId, {
            type: "system",
            level: "warn",
            message: `Worker retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`,
          })
          .catch(() => {});
        break;

      case "compaction_start":
        void this.setWorkerActivity("working", "Compacting context...");
        void this.options.store
          .appendEvent(appId, {
            type: "system",
            level: "info",
            message: `Worker compacting session context (${event.reason})...`,
          })
          .catch(() => {});
        break;

      case "agent_end":
        void this.flushStreams(true);
        break;
    }
  }

  private formatInboxItems(items: InboxItem[]): string {
    return items
      .map((item) => {
        if (item.kind === "prompt") {
          return `[User Prompt]\n${item.text ?? ""}`;
        }
        if (item.kind === "form_submit") {
          return `[User Submitted GUI Form "${item.action ?? "form"}" (rev ${item.revision})]\n${JSON.stringify(item.payload ?? {}, null, 2)}`;
        }
        return `[User Triggered GUI Action "${item.action ?? "action"}" (rev ${item.revision})]\n${item.text ?? JSON.stringify(item.payload ?? {})}`;
      })
      .join("\n\n");
  }

  /**
   * If Worker is currently streaming, steers Pi mid-turn cleanly via `session.steer()`.
   * Otherwise starts a new Pi turn and calls `onTurnEnd` upon completion.
   */
  async processOrSteer(
    items: InboxItem[],
    hooks?: { onTurnEnd?: () => Promise<void> },
  ): Promise<void> {
    if (items.length === 0) return;
    const session = await this.ensureSession();
    const formatted = this.formatInboxItems(items);

    if (session.isStreaming) {
      await session.steer(formatted);
      await this.options.store.appendEvent(this.options.appId, {
        type: "system",
        level: "info",
        message: "Queued mid-turn steering input for Worker.",
      });
      return;
    }

    this.abortedByUser = false;
    await this.setWorkerActivity("working", "Starting turn...", true);

    try {
      await session.prompt(formatted);
      await this.flushStreams(true);

      if (this.abortedByUser) {
        return;
      }

      const manifest = await this.options.store.readManifest(this.options.appId);
      if (manifest?.mode === "sync" && hooks?.onTurnEnd) {
        await this.setWorkerActivity("waiting_sync", "Waiting for Presenter sync barrier...");
        await hooks.onTurnEnd();
      } else if (hooks?.onTurnEnd) {
        await hooks.onTurnEnd();
      }

      await this.setWorkerActivity("idle", "Idle");
    } catch (err) {
      await this.flushStreams(true);
      if (this.abortedByUser) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      await this.setWorkerActivity("error", msg);
      throw err;
    }
  }

  async abort(): Promise<void> {
    if (!this.session) return;
    this.abortedByUser = true;
    await this.session.abort();
    await this.flushStreams(true);
    await this.options.store.appendEvent(this.options.appId, {
      type: "system",
      level: "warn",
      message: "Worker aborted by user.",
    });
    await this.setWorkerActivity("idle", "Aborted by user");
  }

  dispose(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.session?.dispose();
    this.session = null;
  }
}

function summarizeToolResult(result: unknown): string {
  if (!result || typeof result !== "object") return "completed";
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  const firstText = content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  if (!firstText) return "completed";
  return firstText.replace(/\s+/g, " ").trim().slice(0, 180);
}
