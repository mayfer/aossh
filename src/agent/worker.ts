import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { InboxItem } from "../shared/schema.ts";
import { makeId } from "../shared/validation.ts";
import {
  runLlmTurn,
  type LlmConfig,
  type LlmMessage,
  type LlmToolDef,
} from "./llm.ts";
import { buildWorkerSystemPrompt } from "./prompts.ts";
import { WorkspaceToolbox } from "./tools.ts";

export interface WorkerAgentOptions {
  store: AppStore;
  dispatcher: OpDispatcher;
  llm: LlmConfig;
  appId: string;
  workspaceCwd?: string;
  maxToolRounds?: number;
}

const WORKER_TOOLS: LlmToolDef[] = [
  {
    name: "run_command",
    description:
      "Execute a shell command in the project workspace (streams live stdout/stderr to the user).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "POSIX shell command to run" },
        timeoutMs: { type: "number", description: "Optional timeout in ms (default 45000)" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "Read a text file in the project workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path to file" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Atomically create or overwrite a file in the project workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to file" },
        content: { type: "string", description: "Full file contents" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_files",
    description: "List files in the project workspace up to maxDepth.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default '.')" },
        maxDepth: { type: "number", description: "Depth 1-4 (default 2)" },
      },
    },
  },
  {
    name: "get_ui_contract",
    description:
      "Inspect the active Presenter GUI revision, its summary, and all exposed UI ops.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "call_ui_op",
    description:
      "Invoke a Presenter-exposed UI op to update the live GUI directly. Late-bound and staleness-proof.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", description: "Op name declared in the Presenter contract" },
        args: { type: "object", description: "Arguments object matching op argsSchema" },
        expectedRevision: {
          type: "number",
          description: "The revision number you believe is active",
        },
      },
      required: ["op"],
    },
  },
  {
    name: "read_inbox",
    description:
      "Check for any newly arrived user prompts, GUI form submissions, or button intents.",
    parameters: { type: "object", properties: {} },
  },
];

export class WorkerAgent {
  private readonly toolbox: WorkspaceToolbox;
  private readonly history: LlmMessage[] = [];
  private inboxOffset = 0;
  private lastKnownRevision = 0;

  constructor(private readonly options: WorkerAgentOptions) {
    this.toolbox = new WorkspaceToolbox(
      options.store,
      options.appId,
      options.workspaceCwd,
    );
  }

  setInboxOffset(offset: number): void {
    this.inboxOffset = offset;
  }

  private async setWorkerActivity(
    status: "idle" | "working" | "waiting_sync" | "error",
    detail: string,
    bumpSeq = false,
  ): Promise<void> {
    await this.options.store
      .updateActivity(this.options.appId, (cur) => ({
        ...cur,
        worker: {
          status,
          detail: detail.slice(0, 180),
          updatedAt: new Date().toISOString(),
        },
        workerEventSeq: cur.workerEventSeq + (bumpSeq ? 1 : 0),
      }))
      .catch(() => {});
  }

  private async streamLlmAndEmit(
    messages: LlmMessage[],
    signal?: AbortSignal,
  ) {
    const reasoningStreamId = makeId("rsn");
    const textStreamId = makeId("txt");
    let reasoningBuf = "";
    let textBuf = "";
    let markedReasoning = false;
    let markedResponding = false;
    let flushing = Promise.resolve();

    const flush = (kind: "reasoning" | "text", done = false) => {
      if (kind === "reasoning") {
        if (!reasoningBuf && !done) return;
        const chunk = reasoningBuf;
        reasoningBuf = "";
        flushing = flushing.then(() =>
          this.options.store
            .appendEvent(this.options.appId, {
              type: "worker_reasoning",
              streamId: reasoningStreamId,
              text: chunk,
              done,
            })
            .then(() => undefined)
            .catch(() => undefined),
        );
      } else {
        if (!textBuf && !done) return;
        const chunk = textBuf;
        textBuf = "";
        flushing = flushing.then(() =>
          this.options.store
            .appendEvent(this.options.appId, {
              type: "worker_text",
              streamId: textStreamId,
              text: chunk,
              done,
            })
            .then(() => undefined)
            .catch(() => undefined),
        );
      }
    };

    const timer = setInterval(() => {
      flush("reasoning");
      flush("text");
    }, 140);

    try {
      const result = await runLlmTurn(
        this.options.llm,
        messages,
        WORKER_TOOLS,
        {
          onReasoningDelta: (delta) => {
            if (!markedReasoning) {
              markedReasoning = true;
              void this.setWorkerActivity("working", "Reasoning through next step...");
            }
            reasoningBuf += delta;
            if (reasoningBuf.length >= 160) flush("reasoning");
          },
          onTextDelta: (delta) => {
            if (!markedResponding) {
              markedResponding = true;
              void this.setWorkerActivity("working", "Writing response...");
            }
            textBuf += delta;
            if (textBuf.length >= 160) flush("text");
          },
        },
        signal,
      );
      clearInterval(timer);
      if (result.reasoning) flush("reasoning", true);
      if (result.text) flush("text", true);
      await flushing;
      return result;
    } catch (err) {
      clearInterval(timer);
      await flushing;
      throw err;
    }
  }

  async processUserItems(
    items: InboxItem[],
    hooks?: {
      onStepComplete?: () => Promise<void>;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    if (items.length === 0) return;

    const formattedInput = items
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

    this.history.push({ role: "user", content: formattedInput });
    await this.setWorkerActivity("working", "Processing user request...", true);

    const maxRounds = this.options.maxToolRounds ?? 12;

    try {
      for (let round = 0; round < maxRounds; round++) {
        if (hooks?.signal?.aborted) break;

        const manifest = await this.options.store.readManifest(this.options.appId);
        const { contract, activeRevision } = await this.options.dispatcher.getCurrentContract(
          this.options.appId,
        );
        this.lastKnownRevision = activeRevision;

        const systemPrompt = buildWorkerSystemPrompt({
          appId: this.options.appId,
          mode: manifest?.mode ?? "async",
          workspaceCwd: manifest?.workspaceCwd ?? this.options.workspaceCwd,
          contract,
        });

        const messages: LlmMessage[] = [
          { role: "system", content: systemPrompt },
          ...this.history.slice(-30),
        ];

        await this.setWorkerActivity("working", `Model turn ${round + 1}...`);
        const turn = await this.streamLlmAndEmit(messages, hooks?.signal);

        this.history.push({
          role: "assistant",
          content: turn.text,
          reasoning: turn.reasoning || undefined,
          reasoningDetails: turn.reasoningDetails,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
        });

        if (turn.text.trim()) {
          await this.setWorkerActivity("working", "Completed response", true);
        }

        if (turn.toolCalls.length === 0) {
          if (manifest?.mode === "sync") {
            await this.setWorkerActivity(
              "waiting_sync",
              "Waiting on Presenter sync barrier...",
            );
          }
          await hooks?.onStepComplete?.();
          await this.setWorkerActivity("idle", "Idle — ready for prompt");
          return;
        }

        for (const tc of turn.toolCalls) {
          const resultStr = await this.executeTool(tc.name, tc.arguments);
          this.history.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            content: resultStr,
          });
        }

        if (manifest?.mode === "sync" && round === 1) {
          await this.setWorkerActivity(
            "waiting_sync",
            "Sync barrier — waiting for Presenter...",
          );
          await hooks?.onStepComplete?.();
          await this.setWorkerActivity("working", "Resuming after Presenter sync...");
        }
      }

      await hooks?.onStepComplete?.();
      await this.setWorkerActivity("idle", "Idle — ready for prompt");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.setWorkerActivity("error", msg);
      throw err;
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const appId = this.options.appId;
    await this.options.store.appendEvent(appId, {
      type: "tool_call",
      tool: name,
      argsSummary: JSON.stringify(args).slice(0, 300),
    });

    try {
      switch (name) {
        case "run_command": {
          const command = String(args.command ?? "");
          const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 45_000;
          await this.setWorkerActivity("working", `Running: $ ${command.slice(0, 90)}`);
          const res = await this.toolbox.runCommand(command, timeoutMs);
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: res.exitCode === 0,
            summary: `exit ${res.exitCode} (${res.durationMs}ms)`,
          });
          await this.setWorkerActivity(
            "working",
            `Finished command (exit ${res.exitCode})`,
            true,
          );
          return JSON.stringify({
            exitCode: res.exitCode,
            durationMs: res.durationMs,
            stdout: res.stdout.slice(0, 12_000),
            stderr: res.stderr.slice(0, 4_000),
          });
        }

        case "read_file": {
          const filePath = String(args.path ?? "");
          await this.setWorkerActivity("working", `Reading ${filePath}`);
          const content = await this.toolbox.readWorkspaceFile(filePath);
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: true,
            summary: `Read ${filePath} (${content.length} chars)`,
          });
          return content.slice(0, 20_000);
        }

        case "write_file": {
          const filePath = String(args.path ?? "");
          const content = String(args.content ?? "");
          await this.setWorkerActivity("working", `Writing ${filePath}`);
          await this.toolbox.writeWorkspaceFile(filePath, content);
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: true,
            summary: `Wrote ${filePath} (${content.length} chars)`,
          });
          await this.setWorkerActivity("working", `Updated ${filePath}`, true);
          return JSON.stringify({ ok: true, path: filePath, bytes: content.length });
        }

        case "list_files": {
          const dir = typeof args.path === "string" ? args.path : ".";
          const depth = typeof args.maxDepth === "number" ? args.maxDepth : 2;
          await this.setWorkerActivity("working", `Listing files in ${dir}`);
          const files = await this.toolbox.listWorkspaceFiles(dir, depth);
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: true,
            summary: `Listed ${files.length} entries in ${dir}`,
          });
          return JSON.stringify({ files });
        }

        case "get_ui_contract": {
          const current = await this.options.dispatcher.getCurrentContract(appId);
          this.lastKnownRevision = current.activeRevision;
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: true,
            summary: `Active rev ${current.activeRevision} (${current.contract?.ops.length ?? 0} ops)`,
          });
          return JSON.stringify(current, null, 2);
        }

        case "call_ui_op": {
          const op = String(args.op ?? "");
          await this.setWorkerActivity("working", `Calling UI op: ${op}`);
          const expectedRevision =
            typeof args.expectedRevision === "number"
              ? args.expectedRevision
              : this.lastKnownRevision > 0
                ? this.lastKnownRevision
                : undefined;
          const res = await this.options.dispatcher.call(appId, {
            op,
            args: args.args ?? {},
            expectedRevision,
          });
          this.lastKnownRevision = res.activeRevision;
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: res.ok,
            summary: res.ok
              ? `op "${res.resolvedOp}" succeeded on rev ${res.activeRevision}`
              : `${res.reason}: ${res.error.slice(0, 140)}`,
          });
          if (!res.ok && res.fallbackRecorded) {
            await this.setWorkerActivity("working", `Fallback logged for op "${op}"`, true);
          }
          return JSON.stringify(res, null, 2);
        }

        case "read_inbox": {
          const { items, nextOffset } = await this.options.store.readInboxFromOffset(
            appId,
            this.inboxOffset,
          );
          this.inboxOffset = nextOffset;
          await this.options.store.appendEvent(appId, {
            type: "tool_result",
            tool: name,
            ok: true,
            summary: `${items.length} new inbox item(s)`,
          });
          return JSON.stringify({ items });
        }

        default:
          return JSON.stringify({ error: `Unknown tool "${name}"` });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.options.store.appendEvent(appId, {
        type: "tool_result",
        tool: name,
        ok: false,
        summary: msg.slice(0, 200),
      });
      return JSON.stringify({ ok: false, error: msg });
    }
  }
}
