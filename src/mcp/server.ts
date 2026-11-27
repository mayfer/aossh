import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { Contract } from "../shared/schema.ts";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AosshMcpServerOptions {
  store: AppStore;
  appId: string;
  onSyncPresenter?: () => Promise<Contract | null>;
}

/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server.
 *
 * Exposes both stable core tools (`aossh_get_contract`, `aossh_call_op`,
 * `aossh_emit_event`, `aossh_read_inbox`, `aossh_sync_presenter`) AND
 * dynamically mirrors every op in the active Presenter revision as `ui_<op>`,
 * emitting `notifications/tools/list_changed` whenever manifest.json swaps revisions.
 *
 * Even if an external Worker calls an older `ui_<op>` name after a revision swap,
 * OpDispatcher guarantees late-bound routing or safe `op_fallback` + inline contract refresh.
 */
export class AosshMcpServer {
  private readonly dispatcher: OpDispatcher;
  private inboxOffset = 0;
  private lastSeenRevision = -1;

  constructor(private readonly options: AosshMcpServerOptions) {
    this.dispatcher = new OpDispatcher(options.store);
  }

  private writeMessage(msg: unknown): void {
    process.stdout.write(JSON.stringify(msg) + "\n");
  }

  private async buildToolList(): Promise<McpToolDef[]> {
    const coreTools: McpToolDef[] = [
      {
        name: "aossh_get_contract",
        description:
          "Fetch the active Presenter GUI revision, its summary, all exposed UI ops, and current state keys.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "aossh_call_op",
        description:
          "Invoke a Presenter-exposed UI update op (late-bound and staleness-proof; returns fresh contract inline if GUI revision changed).",
        inputSchema: {
          type: "object",
          properties: {
            op: { type: "string", description: "Op name declared in Presenter contract" },
            args: { type: "object", description: "Arguments matching the op schema" },
            expectedRevision: {
              type: "number",
              description: "Last revision you observed (optional; enables change hints)",
            },
          },
          required: ["op"],
        },
      },
      {
        name: "aossh_emit_event",
        description:
          "Append a permanent Tier-1 event (reasoning, status, text, or log) to work/events.jsonl. Never goes stale.",
        inputSchema: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["worker_reasoning", "worker_text", "system"],
              description: "Event category",
            },
            text: { type: "string", description: "Event content" },
          },
          required: ["kind", "text"],
        },
      },
      {
        name: "aossh_read_inbox",
        description:
          "Read new user prompts, form submissions, and GUI button intents from inbox.jsonl.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "aossh_sync_presenter",
        description:
          "Request a Presenter sync barrier (in sync mode, waits for Presenter to update the GUI and returns the fresh contract).",
        inputSchema: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Optional note on what milestone was reached" },
          },
        },
      },
    ];

    try {
      const { contract } = await this.dispatcher.getCurrentContract(this.options.appId);
      if (contract) {
        for (const op of contract.ops) {
          const props: Record<string, unknown> = {};
          const required: string[] = [];
          if (op.argsSchema) {
            for (const [k, spec] of Object.entries(op.argsSchema)) {
              props[k] = {
                type: spec.type === "any" ? undefined : spec.type,
                description: spec.description,
                ...(spec.enum ? { enum: spec.enum } : {}),
              };
              if (spec.required) required.push(k);
            }
          }
          coreTools.push({
            name: `ui_${op.name}`,
            description: `[Presenter rev ${contract.revision}] ${op.description}`,
            inputSchema: {
              type: "object",
              properties: props,
              ...(required.length > 0 ? { required } : {}),
            },
          });
        }
      }
    } catch {
      // Ignore if app not initialized yet
    }

    return coreTools;
  }

  private async handleToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
    const appId = this.options.appId;

    if (name === "aossh_get_contract") {
      const res = await this.dispatcher.getCurrentContract(appId);
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }

    if (name === "aossh_call_op") {
      const res = await this.dispatcher.call(appId, {
        op: String(args.op ?? ""),
        args: args.args ?? {},
        expectedRevision:
          typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        isError: !res.ok && res.reason === "execution_failed",
      };
    }

    if (name.startsWith("ui_")) {
      const opName = name.slice(3);
      const res = await this.dispatcher.call(appId, {
        op: opName,
        args,
        expectedRevision: this.lastSeenRevision > 0 ? this.lastSeenRevision : undefined,
      });
      this.lastSeenRevision = res.activeRevision;
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        isError: !res.ok && res.reason === "execution_failed",
      };
    }

    if (name === "aossh_emit_event") {
      const kind = String(args.kind ?? "system");
      const text = String(args.text ?? "");
      if (kind === "worker_reasoning") {
        await this.options.store.appendEvent(appId, {
          type: "worker_reasoning",
          streamId: `mcp_${Date.now().toString(36)}`,
          text,
          done: true,
        });
      } else if (kind === "worker_text") {
        await this.options.store.appendEvent(appId, {
          type: "worker_text",
          streamId: `mcp_${Date.now().toString(36)}`,
          text,
          done: true,
        });
      } else {
        await this.options.store.appendEvent(appId, {
          type: "system",
          level: "info",
          message: text,
        });
      }
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }

    if (name === "aossh_read_inbox") {
      const { items, nextOffset } = await this.options.store.readInboxFromOffset(
        appId,
        this.inboxOffset,
      );
      this.inboxOffset = nextOffset;
      return { content: [{ type: "text", text: JSON.stringify({ items }, null, 2) }] };
    }

    if (name === "aossh_sync_presenter") {
      const reason = typeof args.reason === "string" ? args.reason : "Worker requested sync";
      await this.options.store.appendEvent(appId, {
        type: "presenter_status",
        phase: "thinking",
        message: `Sync requested: ${reason}`,
      });
      if (this.options.onSyncPresenter) {
        const contract = await this.options.onSyncPresenter();
        return {
          content: [{ type: "text", text: JSON.stringify({ synced: true, contract }, null, 2) }],
        };
      }
      const current = await this.dispatcher.getCurrentContract(appId);
      return {
        content: [{ type: "text", text: JSON.stringify({ synced: false, current }, null, 2) }],
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    const id = req.id;
    try {
      switch (req.method) {
        case "initialize": {
          this.writeMessage({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: "aossh-presenter-mcp", version: "0.1.0" },
            },
          });
          return;
        }
        case "notifications/initialized":
          return;
        case "ping": {
          this.writeMessage({ jsonrpc: "2.0", id, result: {} });
          return;
        }
        case "tools/list": {
          const tools = await this.buildToolList();
          this.writeMessage({ jsonrpc: "2.0", id, result: { tools } });
          return;
        }
        case "tools/call": {
          const params = req.params ?? {};
          const toolName = String(params.name ?? "");
          const toolArgs =
            typeof params.arguments === "object" && params.arguments !== null
              ? (params.arguments as Record<string, unknown>)
              : {};
          const result = await this.handleToolCall(toolName, toolArgs);
          this.writeMessage({ jsonrpc: "2.0", id, result });
          return;
        }
        default: {
          if (id !== undefined && id !== null) {
            this.writeMessage({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Method not found: ${req.method}` },
            });
          }
        }
      }
    } catch (err) {
      if (id !== undefined && id !== null) {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }

  async start(): Promise<void> {
    await this.options.store.transport.ensureConnected();

    // Watch manifest changes and push MCP `notifications/tools/list_changed`
    const watch = this.options.store.transport.watchApp(this.options.appId, (change) => {
      if (change.kind !== "manifest") return;
      void this.options.store
        .readManifest(this.options.appId)
        .then((m) => {
          if (m && m.revision !== this.lastSeenRevision) {
            this.lastSeenRevision = m.revision;
            this.writeMessage({
              jsonrpc: "2.0",
              method: "notifications/tools/list_changed",
            });
          }
        })
        .catch(() => {});
    });

    const reader = Bun.stdin.stream().getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          try {
            const req = JSON.parse(trimmed) as JsonRpcRequest;
            await this.handleRequest(req);
          } catch {
            // ignore non-JSON noise
          }
        }
      }
    } finally {
      watch.close();
    }
  }
}
