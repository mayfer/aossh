import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { AppStore } from "../core/app-store.ts";
import type {
  BridgeClientMessage,
  BridgeServerMessage,
  Contract,
  CoordinationMode,
  Screen,
} from "../shared/schema.ts";
import { assertSafeId } from "../shared/validation.ts";
import type { Transport, WatchHandle } from "../transport/types.ts";

export interface AgentAttachment {
  label: string;
  ensureApp(appId: string, workspaceCwd?: string): Promise<void>;
  triggerPresenterSync?(appId: string): Promise<Contract | null>;
  notifyInbox?(appId: string): Promise<void>;
  notifyPresenterInbox?(appId: string): Promise<void>;
  abortAgent?(appId: string, target: "worker" | "presenter"): Promise<void>;
  stopAll?(): void;
}

export interface BridgeServerOptions {
  transport: Transport;
  hostname?: string;
  port?: number;
  allowedHosts?: string[];
  webDistDir?: string;
  devCorsOrigin?: string;
  authToken?: string;
  defaultAppId?: string;
  defaultWorkspaceCwd?: string;
  agentAttachment?: AgentAttachment;
}

interface WsClientData {
  id: string;
  selectedAppId: string | null;
}

interface ActiveAppWatcher {
  appId: string;
  handle: WatchHandle;
  eventsOffset: number;
  presenterChatOffset: number;
  lastGoodRevision: { screen: Screen; contract: Contract } | null;
  subscribers: Set<ServerWebSocket<WsClientData>>;
  refreshingManifest: boolean;
  refreshingEvents: boolean;
  refreshingState: boolean;
  refreshingActivity: boolean;
  refreshingPresenterChat: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const COOKIE_NAME = "aossh_token";

function isLoopbackHostname(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export class BridgeServer {
  readonly store: AppStore;
  readonly token: string;
  readonly hostname: string;
  readonly isLoopback: boolean;
  private readonly allowedHosts: string[];
  private readonly webDistDir: string;
  private readonly devCorsOrigin?: string;
  private readonly allClients = new Set<ServerWebSocket<WsClientData>>();
  private readonly watchers = new Map<string, ActiveAppWatcher>();
  private server: Server<WsClientData> | null = null;
  private unsubscribeConn: (() => void) | null = null;
  private resolvedDefaultCwd: string | null = null;

  constructor(private readonly options: BridgeServerOptions) {
    this.store = new AppStore(options.transport);
    this.token = options.authToken ?? crypto.randomBytes(24).toString("hex");
    this.hostname = options.hostname ?? "127.0.0.1";
    this.isLoopback = isLoopbackHostname(this.hostname);
    this.allowedHosts = (options.allowedHosts ?? []).map((h) => h.replace(/\.$/, ""));
    this.webDistDir =
      options.webDistDir ?? path.resolve(import.meta.dir, "../../dist/web");
    this.devCorsOrigin = options.devCorsOrigin;
    this.resolvedDefaultCwd = options.defaultWorkspaceCwd ?? null;
  }

  private async getDefaultWorkspaceCwd(): Promise<string | undefined> {
    if (this.resolvedDefaultCwd) return this.resolvedDefaultCwd;
    try {
      this.resolvedDefaultCwd = await this.options.transport.resolveHomeDir();
      return this.resolvedDefaultCwd;
    } catch {
      return undefined;
    }
  }

  get port(): number {
    return this.server?.port ?? this.options.port ?? 4177;
  }

  get url(): string {
    const base = `http://${this.hostname}:${this.port}`;
    return this.isLoopback ? base : `${base}/?token=${this.token}`;
  }

  private isAllowedOrigin(req: Request): boolean {
    const origin = req.headers.get("origin");
    if (!origin) return true;

    const allowed = new Set<string>([
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`,
      `http://${this.hostname}:${this.port}`,
      `https://${this.hostname}:${this.port}`,
    ]);

    const reqHost = req.headers.get("host");
    if (reqHost) {
      allowed.add(`http://${reqHost}`);
      allowed.add(`https://${reqHost}`);
    }

    for (const h of this.allowedHosts) {
      allowed.add(`http://${h}`);
      allowed.add(`https://${h}`);
      allowed.add(`http://${h}:${this.port}`);
      allowed.add(`https://${h}:${this.port}`);
    }

    if (this.devCorsOrigin) allowed.add(this.devCorsOrigin);
    return allowed.has(origin);
  }

  private getRequestToken(req: Request, url: URL): string | null {
    const queryToken = url.searchParams.get("token");
    if (queryToken) return queryToken;
    const cookies = parseCookies(req.headers.get("cookie"));
    return cookies[COOKIE_NAME] ?? null;
  }

  private isHttpAuthorized(req: Request, url: URL): boolean {
    if (this.isLoopback) return true;
    return this.getRequestToken(req, url) === this.token;
  }

  private buildWsUrl(req: Request, url: URL): string {
    const reqHost = req.headers.get("host") ?? `${this.hostname}:${this.port}`;
    const forwardedProto = req.headers.get("x-forwarded-proto");
    const isSecure = forwardedProto === "https" || url.protocol === "https:";
    return `${isSecure ? "wss" : "ws"}://${reqHost}/ws?token=${this.token}`;
  }

  async start(): Promise<{ url: string; token: string; port: number; hostname: string }> {
    await this.options.transport.ensureConnected();

    if (this.options.transport.onConnectionChange) {
      this.unsubscribeConn = this.options.transport.onConnectionChange((connected, detail) => {
        this.broadcastAll({ type: "connection_status", connected, detail });
      });
    }

    const self = this;

    this.server = Bun.serve<WsClientData>({
      hostname: this.hostname,
      port: this.options.port ?? 4177,
      fetch(req, server) {
        const url = new URL(req.url);
        const origin = req.headers.get("origin");

        if (url.pathname === "/ws") {
          if (!self.isAllowedOrigin(req)) {
            return new Response("Forbidden origin", { status: 403 });
          }
          const token = self.getRequestToken(req, url);
          if (token !== self.token) {
            return new Response("Unauthorized session token", { status: 401 });
          }
          const upgraded = server.upgrade(req, {
            data: {
              id: crypto.randomUUID().slice(0, 8),
              selectedAppId: null,
            },
          });
          if (!upgraded) {
            return new Response("WebSocket upgrade failed", { status: 400 });
          }
          return undefined;
        }

        if (url.pathname === "/api/health") {
          if (!self.isAllowedOrigin(req)) {
            return new Response("Forbidden origin", { status: 403 });
          }
          return Response.json({
            ok: true,
            connected: self.options.transport.isConnected(),
            transportKind: self.options.transport.kind,
            targetLabel: self.options.transport.label,
            agentAttached: Boolean(self.options.agentAttachment),
          });
        }

        if (url.pathname === "/api/bootstrap") {
          if (!self.isAllowedOrigin(req)) {
            return new Response("Forbidden origin", { status: 403 });
          }
          if (!self.isHttpAuthorized(req, url)) {
            return new Response("Unauthorized: include ?token=<session-token>", { status: 401 });
          }
          const headers: Record<string, string> = {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          };
          if (self.devCorsOrigin && origin === self.devCorsOrigin) {
            headers["access-control-allow-origin"] = self.devCorsOrigin;
          }
          return new Response(
            JSON.stringify({
              token: self.token,
              wsUrl: self.buildWsUrl(req, url),
              targetLabel: self.options.transport.label,
              transportKind: self.options.transport.kind,
            }),
            { headers },
          );
        }

        if (!self.isHttpAuthorized(req, url)) {
          return new Response(
            "Unauthorized — open the tokenized URL printed by aossh (?token=...).",
            { status: 401, headers: { "content-type": "text/plain; charset=utf-8" } },
          );
        }

        return self.serveStatic(req, url);
      },
      websocket: {
        open(ws) {
          self.allClients.add(ws);
          self.send(ws, {
            type: "hello",
            targetLabel: self.options.transport.label,
            transportKind: self.options.transport.kind,
            connected: self.options.transport.isConnected(),
            agentAttached: Boolean(self.options.agentAttachment),
            agentProvider: self.options.agentAttachment?.label,
            defaultAppId: self.options.defaultAppId,
          });
          void self.sendAppsList(ws);
        },
        message(ws, raw) {
          const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
          let msg: BridgeClientMessage;
          try {
            msg = JSON.parse(text) as BridgeClientMessage;
          } catch {
            return;
          }
          void self.handleClientMessage(ws, msg);
        },
        close(ws) {
          self.allClients.delete(ws);
          self.detachClientFromWatcher(ws);
        },
      },
    });

    return { url: this.url, token: this.token, port: this.port, hostname: this.hostname };
  }

  private serveStatic(req: Request, url: URL): Response {
    const pathname = url.pathname;
    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    if (cleanPath.includes("..")) {
      return new Response("Bad Request", { status: 400 });
    }
    const candidate = path.resolve(this.webDistDir, cleanPath.slice(1));
    if (!candidate.startsWith(this.webDistDir)) {
      return new Response("Forbidden", { status: 403 });
    }

    const extraHeaders: Record<string, string> = {};
    if (!this.isLoopback && url.searchParams.get("token") === this.token) {
      extraHeaders["set-cookie"] =
        `${COOKIE_NAME}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/`;
    }

    let filePath = candidate;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const indexFallback = path.join(this.webDistDir, "index.html");
      if (!fs.existsSync(indexFallback)) {
        return new Response(
          `<!doctype html><html><body style="font-family:monospace;padding:2rem;background:#0e1116;color:#e6edf3">
          <h2>aossh bridge running on ${this.url}</h2>
          <p>Web UI bundle not built yet. Run <code>bun run build:web</code> (or start Vite dev server with <code>bun run dev</code>).</p>
          </body></html>`,
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", ...extraHeaders },
          },
        );
      }
      filePath = indexFallback;
    }

    const ext = path.extname(filePath);
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";

    if (filePath.endsWith("index.html")) {
      const html = fs.readFileSync(filePath, "utf8");
      const bootstrapScript = `<script>window.__AOSSH_BOOTSTRAP__=${JSON.stringify({
        token: this.token,
        wsUrl: this.buildWsUrl(req, url),
        targetLabel: this.options.transport.label,
        transportKind: this.options.transport.kind,
      })};</script>`;
      const injected = html.includes("</head>")
        ? html.replace("</head>", `${bootstrapScript}</head>`)
        : `${bootstrapScript}${html}`;
      return new Response(injected, {
        headers: {
          "content-type": mime,
          "cache-control": "no-store",
          ...extraHeaders,
        },
      });
    }

    return new Response(Bun.file(filePath), {
      headers: { "content-type": mime, ...extraHeaders },
    });
  }

  private send(ws: ServerWebSocket<WsClientData>, msg: BridgeServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket already closing
    }
  }

  private broadcastAll(msg: BridgeServerMessage): void {
    const encoded = JSON.stringify(msg);
    for (const ws of this.allClients) {
      try {
        ws.send(encoded);
      } catch {
        // ignore
      }
    }
  }

  private broadcastApp(appId: string, msg: BridgeServerMessage): void {
    const watcher = this.watchers.get(appId);
    if (!watcher) return;
    const encoded = JSON.stringify(msg);
    for (const ws of watcher.subscribers) {
      try {
        ws.send(encoded);
      } catch {
        // ignore
      }
    }
  }

  private async sendAppsList(ws?: ServerWebSocket<WsClientData>): Promise<void> {
    try {
      const apps = await this.store.listApps();
      if (ws) this.send(ws, { type: "apps_list", apps });
      else this.broadcastAll({ type: "apps_list", apps });
    } catch {
      // ignore when disconnected
    }
  }

  private detachClientFromWatcher(ws: ServerWebSocket<WsClientData>): void {
    const prevApp = ws.data.selectedAppId;
    if (!prevApp) return;
    ws.data.selectedAppId = null;
    const watcher = this.watchers.get(prevApp);
    if (!watcher) return;
    watcher.subscribers.delete(ws);
    if (watcher.subscribers.size === 0) {
      watcher.handle.close();
      this.watchers.delete(prevApp);
    }
  }

  private async attachClientToApp(
    ws: ServerWebSocket<WsClientData>,
    appId: string,
  ): Promise<void> {
    assertSafeId(appId, "appId");
    this.detachClientFromWatcher(ws);
    ws.data.selectedAppId = appId;

    let watcher = this.watchers.get(appId);
    if (!watcher) {
      const { snapshot, eventsOffset, presenterChatOffset } = await this.store.getSnapshot(
        appId,
        500,
      );
      const lastGood =
        snapshot.screen && snapshot.contract
          ? { screen: snapshot.screen, contract: snapshot.contract }
          : null;

      const entry: ActiveAppWatcher = {
        appId,
        eventsOffset,
        presenterChatOffset,
        lastGoodRevision: lastGood,
        subscribers: new Set([ws]),
        refreshingManifest: false,
        refreshingEvents: false,
        refreshingState: false,
        refreshingActivity: false,
        refreshingPresenterChat: false,
        handle: { close() {} },
      };

      entry.handle = this.options.transport.watchApp(
        appId,
        (change) => {
          if (change.kind === "manifest") {
            void this.refreshManifestForWatcher(entry);
          } else if (change.kind === "state") {
            void this.refreshStateForWatcher(entry);
          } else if (change.kind === "events") {
            void this.refreshEventsForWatcher(entry);
          } else if (change.kind === "activity") {
            void this.refreshActivityForWatcher(entry);
          } else if (change.kind === "presenter_chat") {
            void this.refreshPresenterChatForWatcher(entry);
          }
        },
        (err) => {
          this.broadcastAll({
            type: "connection_status",
            connected: this.options.transport.isConnected(),
            detail: err.message,
          });
        },
      );

      this.watchers.set(appId, entry);
      watcher = entry;
      this.send(ws, { type: "app_snapshot", snapshot });
    } else {
      watcher.subscribers.add(ws);
      const { snapshot } = await this.store.getSnapshot(
        appId,
        500,
        watcher.lastGoodRevision,
      );
      this.send(ws, { type: "app_snapshot", snapshot });
    }

    if (this.options.agentAttachment) {
      const manifest = await this.store.readManifest(appId).catch(() => null);
      const fallbackCwd = await this.getDefaultWorkspaceCwd();
      void this.options.agentAttachment
        .ensureApp(appId, manifest?.workspaceCwd ?? fallbackCwd)
        .catch(() => {});
    }
  }

  private async refreshManifestForWatcher(watcher: ActiveAppWatcher): Promise<void> {
    if (watcher.refreshingManifest) return;
    watcher.refreshingManifest = true;
    try {
      const { snapshot, eventsOffset, presenterChatOffset } = await this.store.getSnapshot(
        watcher.appId,
        500,
        watcher.lastGoodRevision,
      );
      if (snapshot.screen && snapshot.contract && !snapshot.revisionError) {
        watcher.lastGoodRevision = {
          screen: snapshot.screen,
          contract: snapshot.contract,
        };
      }
      watcher.eventsOffset = eventsOffset;
      watcher.presenterChatOffset = presenterChatOffset;
      this.broadcastApp(watcher.appId, { type: "app_snapshot", snapshot });
      await this.sendAppsList();
    } catch {
      // ignore transient error
    } finally {
      watcher.refreshingManifest = false;
    }
  }

  private async refreshActivityForWatcher(watcher: ActiveAppWatcher): Promise<void> {
    if (watcher.refreshingActivity) return;
    watcher.refreshingActivity = true;
    try {
      const activity = await this.store.readActivity(watcher.appId);
      this.broadcastApp(watcher.appId, {
        type: "activity_update",
        appId: watcher.appId,
        activity,
      });
    } catch {
      // ignore
    } finally {
      watcher.refreshingActivity = false;
    }
  }

  private async refreshPresenterChatForWatcher(watcher: ActiveAppWatcher): Promise<void> {
    if (watcher.refreshingPresenterChat) return;
    watcher.refreshingPresenterChat = true;
    try {
      const { messages, nextOffset } = await this.store.readPresenterChatFromOffset(
        watcher.appId,
        watcher.presenterChatOffset,
      );
      watcher.presenterChatOffset = nextOffset;
      if (messages.length > 0) {
        this.broadcastApp(watcher.appId, {
          type: "presenter_chat_append",
          appId: watcher.appId,
          messages,
        });
      }
    } catch {
      // ignore
    } finally {
      watcher.refreshingPresenterChat = false;
    }
  }

  private async refreshStateForWatcher(watcher: ActiveAppWatcher): Promise<void> {
    if (watcher.refreshingState) return;
    watcher.refreshingState = true;
    try {
      const state = await this.store.readState(watcher.appId);
      this.broadcastApp(watcher.appId, {
        type: "state_update",
        appId: watcher.appId,
        state,
      });
    } catch {
      // ignore transient error
    } finally {
      watcher.refreshingState = false;
    }
  }

  private async refreshEventsForWatcher(watcher: ActiveAppWatcher): Promise<void> {
    if (watcher.refreshingEvents) return;
    watcher.refreshingEvents = true;
    try {
      const { events, nextOffset } = await this.store.readEventsFromOffset(
        watcher.appId,
        watcher.eventsOffset,
      );
      watcher.eventsOffset = nextOffset;
      if (events.length > 0) {
        this.broadcastApp(watcher.appId, {
          type: "events_append",
          appId: watcher.appId,
          events,
        });
      }
    } catch {
      // ignore transient error
    } finally {
      watcher.refreshingEvents = false;
    }
  }

  private async handleClientMessage(
    ws: ServerWebSocket<WsClientData>,
    msg: BridgeClientMessage,
  ): Promise<void> {
    try {
      switch (msg.type) {
        case "ping":
          this.send(ws, { type: "pong" });
          return;

        case "list_apps":
          await this.sendAppsList(ws);
          return;

        case "select_app":
          await this.attachClientToApp(ws, msg.appId);
          return;

        case "create_app": {
          const fallbackCwd = await this.getDefaultWorkspaceCwd();
          const manifest = await this.store.createApp({
            appId: msg.appId,
            title: msg.title,
            mode: msg.mode ?? "async",
            workspaceCwd: msg.workspaceCwd ?? fallbackCwd,
          });
          if (this.options.agentAttachment) {
            await this.options.agentAttachment.ensureApp(
              manifest.appId,
              manifest.workspaceCwd ?? fallbackCwd,
            );
          }
          if (msg.initialPrompt && msg.initialPrompt.trim()) {
            const text = msg.initialPrompt.trim();
            await this.store.appendEvent(manifest.appId, {
              type: "user_prompt",
              text,
              source: "chat",
            });
            await this.store.appendInbox(manifest.appId, {
              kind: "prompt",
              revision: 0,
              text,
            });
            if (this.options.agentAttachment?.notifyInbox) {
              void this.options.agentAttachment.notifyInbox(manifest.appId);
            }
          }
          await this.sendAppsList();
          await this.attachClientToApp(ws, manifest.appId);
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: manifest.appId,
          });
          return;
        }

        case "send_prompt": {
          assertSafeId(msg.appId, "appId");
          const text = msg.text.trim();
          if (!text) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: "Prompt cannot be empty",
            });
            return;
          }
          const manifest = await this.store.readManifest(msg.appId);
          if (!manifest) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: `App "${msg.appId}" not found`,
            });
            return;
          }
          if (this.options.agentAttachment) {
            const fallbackCwd = await this.getDefaultWorkspaceCwd();
            await this.options.agentAttachment.ensureApp(
              msg.appId,
              manifest.workspaceCwd ?? fallbackCwd,
            );
          }
          await this.store.appendEvent(msg.appId, {
            type: "user_prompt",
            text,
            source: "chat",
          });
          await this.store.appendInbox(msg.appId, {
            kind: "prompt",
            revision: manifest.revision,
            text,
          });
          const watcher = this.watchers.get(msg.appId);
          if (watcher) void this.refreshEventsForWatcher(watcher);
          if (this.options.agentAttachment?.notifyInbox) {
            void this.options.agentAttachment.notifyInbox(msg.appId);
          }
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "send_presenter_prompt": {
          assertSafeId(msg.appId, "appId");
          const text = msg.text.trim();
          if (!text) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: "Presenter message cannot be empty",
            });
            return;
          }
          const manifest = await this.store.readManifest(msg.appId);
          if (!manifest) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: `App "${msg.appId}" not found`,
            });
            return;
          }
          if (this.options.agentAttachment) {
            const fallbackCwd = await this.getDefaultWorkspaceCwd();
            await this.options.agentAttachment.ensureApp(
              msg.appId,
              manifest.workspaceCwd ?? fallbackCwd,
            );
          }
          // Strictly isolated from Worker inbox.jsonl and work/events.jsonl!
          await this.store.appendPresenterChat(msg.appId, {
            role: "user",
            text,
            revision: manifest.revision,
            done: true,
          });
          await this.store.appendPresenterInbox(msg.appId, text);
          const watcher = this.watchers.get(msg.appId);
          if (watcher) void this.refreshPresenterChatForWatcher(watcher);
          if (this.options.agentAttachment?.notifyPresenterInbox) {
            void this.options.agentAttachment.notifyPresenterInbox(msg.appId);
          }
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "invoke_action": {
          if (!this.options.transport.isConnected()) {
            this.send(ws, {
              type: "action_result",
              result: {
                requestId: msg.requestId,
                appId: msg.appId,
                action: msg.action,
                revision: msg.revision,
                ok: false,
                message: "Disconnected from host; actions are disabled until reconnected.",
              },
            });
            return;
          }
          const result = await this.store.executeGuiAction(msg.appId, {
            requestId: msg.requestId,
            revision: msg.revision,
            action: msg.action,
            payload: msg.payload,
          });
          this.send(ws, { type: "action_result", result });
          const watcher = this.watchers.get(msg.appId);
          if (watcher) {
            void this.refreshStateForWatcher(watcher);
            void this.refreshEventsForWatcher(watcher);
          }
          if (result.ok && this.options.agentAttachment?.notifyInbox) {
            void this.options.agentAttachment.notifyInbox(msg.appId);
          }
          return;
        }

        case "set_mode": {
          assertSafeId(msg.appId, "appId");
          const mode: CoordinationMode = msg.mode === "sync" ? "sync" : "async";
          await this.store.updateMode(msg.appId, mode);
          const watcher = this.watchers.get(msg.appId);
          if (watcher) void this.refreshManifestForWatcher(watcher);
          else await this.sendAppsList();
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "trigger_presenter_sync": {
          assertSafeId(msg.appId, "appId");
          if (!this.options.agentAttachment?.triggerPresenterSync) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: "No Presenter agent is attached to this bridge.",
            });
            return;
          }
          const fallbackCwd = await this.getDefaultWorkspaceCwd();
          const manifest = await this.store.readManifest(msg.appId).catch(() => null);
          await this.options.agentAttachment.ensureApp(
            msg.appId,
            manifest?.workspaceCwd ?? fallbackCwd,
          );
          void this.options.agentAttachment.triggerPresenterSync(msg.appId);
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "send_targeted_responses": {
          assertSafeId(msg.appId, "appId");
          const manifest = await this.store.readManifest(msg.appId);
          if (!manifest) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: `App "${msg.appId}" not found`,
            });
            return;
          }
          if (this.options.agentAttachment) {
            const fallbackCwd = await this.getDefaultWorkspaceCwd();
            await this.options.agentAttachment.ensureApp(
              msg.appId,
              manifest.workspaceCwd ?? fallbackCwd,
            );
          }
          const { updatedState } = await this.store.submitTargetedResponses(
            msg.appId,
            msg.responses,
            msg.note,
          );
          const watcher = this.watchers.get(msg.appId);
          if (watcher) {
            void this.refreshEventsForWatcher(watcher);
            if (updatedState) void this.refreshStateForWatcher(watcher);
          }
          if (this.options.agentAttachment?.notifyInbox) {
            void this.options.agentAttachment.notifyInbox(msg.appId);
          }
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "save_project_template": {
          assertSafeId(msg.appId, "appId");
          const profile = await this.store.saveProjectTemplate(msg.appId);
          this.broadcastApp(msg.appId, {
            type: "profile_update",
            appId: msg.appId,
            profile,
          });
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }

        case "abort_agent": {
          assertSafeId(msg.appId, "appId");
          if (!this.options.agentAttachment?.abortAgent) {
            this.send(ws, {
              type: "request_ack",
              requestId: msg.requestId,
              ok: false,
              error: "No live agent attachment supports abort.",
            });
            return;
          }
          await this.options.agentAttachment.abortAgent(msg.appId, msg.target);
          this.send(ws, {
            type: "request_ack",
            requestId: msg.requestId,
            ok: true,
            appId: msg.appId,
          });
          return;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if ("requestId" in msg && typeof msg.requestId === "string") {
        this.send(ws, {
          type: "request_ack",
          requestId: msg.requestId,
          ok: false,
          error: message,
        });
      }
    }
  }

  async stop(): Promise<void> {
    this.options.agentAttachment?.stopAll?.();
    this.unsubscribeConn?.();
    for (const watcher of this.watchers.values()) {
      watcher.handle.close();
    }
    this.watchers.clear();
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    await this.options.transport.close();
  }
}
