import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { DemoAgentRunner } from "../src/harness/demo-runner.ts";
import { resolvePiRuntime } from "../src/harness/pi-models.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import type { BridgeServerMessage } from "../src/shared/schema.ts";
import { LocalTransport } from "../src/transport/local.ts";

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn().catch(() => {});
  }
});

describe("BridgeServer security & live demo end-to-end", () => {
  test("rejects foreign Origin and invalid auth tokens on WS and API", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-bridge-test-"));
    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });
    const bridge = new BridgeServer({ transport, port: 0, authToken: "secret-token-123" });
    const info = await bridge.start();
    cleanupFns.push(async () => {
      await bridge.stop();
      await fs.rm(root, { recursive: true, force: true });
    });

    // Foreign Origin rejected on /api/bootstrap
    const badOriginResp = await fetch(`${info.url}/api/bootstrap`, {
      headers: { origin: "https://evil.example" },
    });
    expect(badOriginResp.status).toBe(403);

    // Invalid token rejected on /ws
    const badTokenResp = await fetch(`${info.url}/ws?token=wrong`);
    expect(badTokenResp.status).toBe(401);

    // Valid health check succeeds
    const health = await fetch(`${info.url}/api/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; connected: boolean };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.connected).toBe(true);
  });

  test("enforces token/cookie auth on non-loopback bind and reads OPENROUTER_API_KEY_FILE", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-remote-test-"));
    const keyFile = path.join(root, "openrouter.key");
    await fs.writeFile(keyFile, "sk-or-test-key-123\n", "utf8");

    const piRuntime = resolvePiRuntime("worker", {
      provider: "openrouter",
      model: "google/gemini-4-neon",
      apiKeyFile: keyFile,
    });
    expect(piRuntime?.model.provider).toBe("openrouter");
    expect(piRuntime?.model.id).toBe("google/gemini-4-neon");
    expect(piRuntime?.model.baseUrl).toBe("https://openrouter.ai/api/v1");

    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });
    const bridge = new BridgeServer({
      transport,
      hostname: "0.0.0.0",
      port: 0,
      authToken: "remote-secret",
      allowedHosts: ["box.tailnet.ts.net"],
    });
    const info = await bridge.start();
    cleanupFns.push(async () => {
      await bridge.stop();
      await fs.rm(root, { recursive: true, force: true });
    });

    // Unauthenticated root request must be rejected on non-loopback bind
    const unauth = await fetch(`http://127.0.0.1:${info.port}/`);
    expect(unauth.status).toBe(401);

    // Tokenized request succeeds, sets session cookie, and injects dynamic wsUrl
    const authed = await fetch(`http://127.0.0.1:${info.port}/?token=remote-secret`, {
      headers: { host: `box.tailnet.ts.net:${info.port}` },
    });
    expect(authed.status).toBe(200);
    const setCookie = authed.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("aossh_token=remote-secret");
    const html = await authed.text();
    expect(html).toContain(`ws://box.tailnet.ts.net:${info.port}/ws?token=remote-secret`);

    // Subsequent request with cookie only succeeds
    const withCookie = await fetch(`http://127.0.0.1:${info.port}/api/bootstrap`, {
      headers: {
        host: `box.tailnet.ts.net:${info.port}`,
        cookie: "aossh_token=remote-secret",
      },
    });
    expect(withCookie.status).toBe(200);
  });

  test("full async DemoAgentRunner flows Rev 0 -> Rev 1 -> Rev 2 with op_fallback recovery and GUI form roundtrip", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-demo-test-"));
    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });

    const runners = new Map<string, DemoAgentRunner>();
    const bridge = new BridgeServer({
      transport,
      port: 0,
      authToken: "demo-tok",
      defaultWorkspaceCwd: process.cwd(),
      agentAttachment: {
        label: "Demo",
        async ensureApp(appId, workspaceCwd) {
          if (runners.has(appId)) return;
          const r = new DemoAgentRunner({ store: bridge.store, appId, workspaceCwd });
          runners.set(appId, r);
          await r.start();
        },
        async notifyPresenterInbox(appId) {
          await runners.get(appId)?.notifyPresenterInbox();
        },
        stopAll() {
          for (const r of runners.values()) r.stop();
          runners.clear();
        },
      },
    });

    const info = await bridge.start();
    cleanupFns.push(async () => {
      await bridge.stop();
      await fs.rm(root, { recursive: true, force: true });
    });

    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=demo-tok`);
    const received: BridgeServerMessage[] = [];

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });

    ws.onmessage = (evt) => {
      received.push(JSON.parse(String(evt.data)) as BridgeServerMessage);
    };

    // Create a brand new app at Rev 0 with an initial prompt!
    ws.send(
      JSON.stringify({
        type: "create_app",
        requestId: "c1",
        appId: "live-demo",
        title: "Live Demo",
        mode: "async",
        initialPrompt: "Inspect workspace and build cockpit",
      }),
    );

    // Wait for Rev 2 to appear (async demo progresses Rev 0 -> Rev 1 -> Rev 2 + stale-op fallback)
    const deadline = Date.now() + 14_000;
    let sawRev2 = false;
    while (Date.now() < deadline) {
      const latestSnap = [...received]
        .reverse()
        .find((m) => m.type === "app_snapshot");
      if (latestSnap && latestSnap.type === "app_snapshot" && latestSnap.snapshot.manifest.revision >= 2) {
        sawRev2 = true;
        break;
      }
      await Bun.sleep(150);
    }

    expect(sawRev2).toBe(true);

    // Wait briefly for Worker to finish stale-op fallback + recovery on rev 2
    await Bun.sleep(1200);

    const { events } = await bridge.store.readEventsTail("live-demo", 200);
    expect(events.some((e) => e.type === "worker_reasoning")).toBe(true);
    expect(events.some((e) => e.type === "command_start")).toBe(true);
    expect(events.some((e) => e.type === "command_end")).toBe(true);
    expect(events.some((e) => e.type === "op_fallback" && e.op === "upsert_check")).toBe(true);
    expect(events.some((e) => e.type === "op_call" && e.op === "record_stage" && e.ok)).toBe(true);

    // Submit the Rev 2 GUI feedback form over WebSocket and verify round-trip!
    ws.send(
      JSON.stringify({
        type: "invoke_action",
        requestId: "form-1",
        appId: "live-demo",
        revision: 2,
        action: "submit_direction",
        payload: { focus: "security", autoChecks: true, notes: "Check permissions" },
      }),
    );

    const formDeadline = Date.now() + 5000;
    let formAcked = false;
    while (Date.now() < formDeadline) {
      if (
        received.some(
          (m) => m.type === "action_result" && m.result.requestId === "form-1" && m.result.ok,
        )
      ) {
        formAcked = true;
        break;
      }
      await Bun.sleep(100);
    }
    expect(formAcked).toBe(true);

    // Invoke a real POSIX shell action on Rev 2!
    ws.send(
      JSON.stringify({
        type: "invoke_action",
        requestId: "diag-1",
        appId: "live-demo",
        revision: 2,
        action: "run_diagnostics",
      }),
    );

    const diagDeadline = Date.now() + 5000;
    let diagStdout = "";
    while (Date.now() < diagDeadline) {
      const msg = received.find(
        (m) => m.type === "action_result" && m.result.requestId === "diag-1",
      );
      if (msg && msg.type === "action_result") {
        expect(msg.result.ok).toBe(true);
        diagStdout = msg.result.stdout ?? "";
        break;
      }
      await Bun.sleep(100);
    }
    expect(diagStdout).toContain("Diagnostics OK");

    // Verify Direct Presenter Chat isolates completely from Worker inbox.jsonl!
    const inboxBefore = await bridge.store.readInboxFromOffset("live-demo", 0);
    ws.send(
      JSON.stringify({
        type: "send_presenter_prompt",
        requestId: "pchat-1",
        appId: "live-demo",
        text: "Put the diagnostics table first and keep the layout super concise",
      }),
    );

    const pchatDeadline = Date.now() + 5000;
    let gotPresenterReply = false;
    while (Date.now() < pchatDeadline) {
      const chat = await bridge.store.readPresenterChatTail("live-demo", 20);
      if (chat.messages.some((m) => m.role === "presenter")) {
        gotPresenterReply = true;
        break;
      }
      await Bun.sleep(100);
    }
    expect(gotPresenterReply).toBe(true);

    // Worker inbox MUST be completely untouched by direct Presenter chat!
    const inboxAfter = await bridge.store.readInboxFromOffset("live-demo", 0);
    expect(inboxAfter.items.length).toBe(inboxBefore.items.length);

    // Activity state tracks workerEventSeq & presentationBehind accurately
    const act = await bridge.store.readActivity("live-demo");
    expect(act.presenter.status).toBe("done");
    expect(act.presentationBehind).toBe(false);

    // Simulate Worker doing newer work ahead of Presenter -> presentationBehind flips true!
    const ahead = await bridge.store.updateActivity("live-demo", (cur) => ({
      ...cur,
      worker: { status: "working", detail: "Running tests...", updatedAt: new Date().toISOString() },
      workerEventSeq: cur.workerEventSeq + 2,
    }));
    expect(ahead.presentationBehind).toBe(true);
    expect(ahead.unpresentedEventCount).toBe(2);

    ws.close();
  }, 20_000);
});
