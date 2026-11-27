import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { BridgeServer } from "../src/bridge/server.ts";
import { AppStore } from "../src/core/app-store.ts";
import { resolvePiRuntime } from "../src/harness/pi-models.ts";
import {
  createRemoteCodingToolDefinitions,
  createRemoteReadOnlyToolDefinitions,
} from "../src/harness/remote-ops.ts";
import { ScreenSchema, type BridgeServerMessage } from "../src/shared/schema.ts";
import { LocalTransport } from "../src/transport/local.ts";

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn().catch(() => {});
  }
});

describe("Pi Meta-Harness remote operations & runtime", () => {
  test("resolvePiRuntime supports custom OpenRouter models via --api-key-file", async () => {
    const dir = await fs.mkdtemp(path.join(process.cwd(), ".aossh-pi-auth-"));
    cleanupFns.push(() => fs.rm(dir, { recursive: true, force: true }));

    const keyFile = path.join(dir, "or.key");
    await fs.writeFile(keyFile, "sk-or-v1-unit-test-token\n", "utf8");

    const runtime = resolvePiRuntime("worker", {
      provider: "openrouter",
      model: "google/gemini-4-neon",
      apiKeyFile: keyFile,
      thinkingLevel: "high",
    });

    expect(runtime).not.toBeNull();
    expect(runtime!.model.provider).toBe("openrouter");
    expect(runtime!.model.id).toBe("google/gemini-4-neon");
    expect(runtime!.model.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(runtime!.thinkingLevel).toBe("high");
    expect(runtime!.modelRegistry.hasConfiguredAuth(runtime!.model)).toBe(true);
  });

  test("remote Pi coding tools (read/write/edit/bash/grep/find/ls) operate cleanly over Transport", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-pi-ops-"));
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    cleanupFns.push(() => fs.rm(root, { recursive: true, force: true }));

    const transport = new LocalTransport({ baseDir: path.join(root, "state"), pollIntervalMs: 80 });
    await transport.ensureConnected();
    cleanupFns.push(() => transport.close());

    const store = new AppStore(transport);
    await store.createApp({ appId: "ops-app", title: "Ops App", workspaceCwd: workspace });

    const cmdEvents: string[] = [];
    const codingTools = createRemoteCodingToolDefinitions(workspace, transport, {
      onCommandStart: async (commandId, command, cwd) => {
        cmdEvents.push(`start:${command}`);
        await store.appendEvent("ops-app", { type: "command_start", commandId, command, cwd });
      },
      onCommandOutput: async (commandId, stream, chunk) => {
        cmdEvents.push(`out:${chunk}`);
        await store.appendEvent("ops-app", { type: "command_output", commandId, stream, chunk });
      },
      onCommandEnd: async (commandId, exitCode, durationMs) => {
        cmdEvents.push(`end:${exitCode}`);
        await store.appendEvent("ops-app", { type: "command_end", commandId, exitCode, durationMs });
      },
    });
    const readOnlyTools = createRemoteReadOnlyToolDefinitions(workspace, transport);

    const names = codingTools.map((t) => t.name);
    expect(names).toEqual(["read", "bash", "edit", "write", "find", "ls", "grep"]);
    expect(readOnlyTools.map((t) => t.name)).toEqual(["read", "find", "ls", "grep"]);

    const byName = Object.fromEntries(codingTools.map((t) => [t.name, t]));
    const fakeCtx = {} as Parameters<NonNullable<typeof byName.read>["execute"]>[4];

    // Write file via Pi WriteTool backed by Transport
    await byName.write!.execute(
      "c1",
      { path: "hello.txt", content: "alpha\nbeta\ngamma\n" },
      undefined,
      undefined,
      fakeCtx,
    );

    // Edit file via Pi EditTool backed by Transport
    await byName.edit!.execute(
      "c2",
      { path: "hello.txt", edits: [{ oldText: "beta", newText: "BETA_UPDATED" }] },
      undefined,
      undefined,
      fakeCtx,
    );

    // Read file via Pi ReadTool backed by Transport
    const readRes = await byName.read!.execute("c3", { path: "hello.txt" }, undefined, undefined, fakeCtx);
    const readText = readRes.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(readText).toContain("BETA_UPDATED");

    // Grep via remote-safe grep tool
    const grepRes = await byName.grep!.execute(
      "c4",
      { pattern: "BETA_UPDATED", path: "." },
      undefined,
      undefined,
      fakeCtx,
    );
    const grepText = grepRes.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(grepText).toContain("hello.txt");

    // Ls & Find via Pi tools backed by Transport
    const lsRes = await byName.ls!.execute("c5", { path: "." }, undefined, undefined, fakeCtx);
    const lsText = lsRes.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(lsText).toContain("hello.txt");

    const findRes = await byName.find!.execute(
      "c6",
      { pattern: "*.txt", path: "." },
      undefined,
      undefined,
      fakeCtx,
    );
    const findText = findRes.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(findText).toContain("hello.txt");

    // Bash tool streams command_start/output/end to work/events.jsonl
    const bashRes = await byName.bash!.execute(
      "c7",
      { command: "printf 'hello-from-bash\\n'" },
      undefined,
      undefined,
      fakeCtx,
    );
    const bashText = bashRes.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(bashText).toContain("hello-from-bash");

    const { events } = await store.readEventsTail("ops-app", 50);
    expect(events.some((e) => e.type === "command_start")).toBe(true);
    expect(events.some((e) => e.type === "command_output" && e.chunk.includes("hello-from-bash"))).toBe(true);
    expect(events.some((e) => e.type === "command_end" && e.exitCode === 0)).toBe(true);

    // AbortSignal cancels long-running remote command cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const abortRes = await transport.execCommand("sleep 10", { cwd: workspace, signal: ac.signal });
    expect(abortRes.aborted).toBe(true);
  });

  test("BridgeServer routes abort_agent and notifyInbox cleanly", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-abort-test-"));
    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });

    const aborted: Array<{ appId: string; target: string }> = [];
    const notifiedInbox: string[] = [];

    const bridge = new BridgeServer({
      transport,
      port: 0,
      authToken: "abort-tok",
      agentAttachment: {
        label: "Mock Pi Harness",
        async ensureApp() {},
        async notifyInbox(appId) {
          notifiedInbox.push(appId);
        },
        async abortAgent(appId, target) {
          aborted.push({ appId, target });
        },
      },
    });
    const info = await bridge.start();
    cleanupFns.push(async () => {
      await bridge.stop();
      await fs.rm(root, { recursive: true, force: true });
    });

    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=abort-tok`);
    const msgs: BridgeServerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (evt) => {
      msgs.push(JSON.parse(String(evt.data)) as BridgeServerMessage);
    };

    ws.send(
      JSON.stringify({
        type: "create_app",
        requestId: "r1",
        appId: "steer-app",
        title: "Steer App",
        initialPrompt: "Start working",
      }),
    );

    const waitAck = async (reqId: string) => {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const hit = msgs.find((m) => m.type === "request_ack" && m.requestId === reqId);
        if (hit && hit.type === "request_ack") return hit;
        await Bun.sleep(40);
      }
      throw new Error(`Timed out waiting for ack ${reqId}`);
    };

    expect((await waitAck("r1")).ok).toBe(true);
    expect(notifiedInbox).toContain("steer-app");

    ws.send(
      JSON.stringify({
        type: "abort_agent",
        requestId: "r2",
        appId: "steer-app",
        target: "worker",
      }),
    );
    expect((await waitAck("r2")).ok).toBe(true);
    expect(aborted).toEqual([{ appId: "steer-app", target: "worker" }]);

    // Seed a decision & triage state file and verify multi-aspect send_targeted_responses!
    await bridge.store.writeStateKey("steer-app", "decisions", {
      items: [
        { id: "dec-1", question: "Migration mode?", options: [{ value: "lazy", label: "Lazy" }], resolved: false },
      ],
    });
    await bridge.store.writeStateKey("steer-app", "risks", {
      items: [
        { id: "sec-1", title: "Hardcoded dev secret", severity: "critical", status: "open" },
      ],
    });

    ws.send(
      JSON.stringify({
        type: "send_targeted_responses",
        requestId: "r3",
        appId: "steer-app",
        responses: [
          {
            id: "sec-1",
            aspect: "security",
            title: "Hardcoded dev secret",
            choice: "fix_now",
            choiceLabel: "Remove fallback now",
            stateKey: "risks",
          },
          {
            id: "dec-1",
            aspect: "decision",
            title: "Migration mode?",
            choice: "lazy",
            choiceLabel: "Lazy",
            note: "Add metric counter",
            stateKey: "decisions",
          },
          {
            id: "br-2",
            aspect: "blast_radius",
            title: "src/auth/middleware.ts",
            note: "Do not break /admin legacy header",
          },
        ],
        note: "Run full test suite after applying",
      }),
    );

    expect((await waitAck("r3")).ok).toBe(true);

    // Verify formatted multi-aspect directive arrived in inbox.jsonl
    const inbox = await bridge.store.readInboxFromOffset("steer-app", 0);
    const batchItem = inbox.items.find((i) => i.action === "targeted_responses");
    expect(batchItem).toBeDefined();
    expect(batchItem!.text).toContain("[Targeted Responses (3 aspects)]");
    expect(batchItem!.text).toContain("Remove fallback now");
    expect(batchItem!.text).toContain("Add metric counter");
    expect(batchItem!.text).toContain("Do not break /admin legacy header");
    expect(batchItem!.text).toContain("Run full test suite after applying");

    // Verify optimistic state updates marked matching items resolved/accepted!
    const decState = (await bridge.store.readStateKey("steer-app", "decisions")) as {
      items: Array<{ id: string; resolved?: boolean; chosenValue?: string; userNote?: string }>;
    };
    expect(decState.items[0]?.resolved).toBe(true);
    expect(decState.items[0]?.chosenValue).toBe("lazy");
    expect(decState.items[0]?.userNote).toBe("Add metric counter");

    const riskState = (await bridge.store.readStateKey("steer-app", "risks")) as {
      items: Array<{ id: string; status?: string; chosenLabel?: string }>;
    };
    expect(riskState.items[0]?.status).toBe("accepted");
    expect(riskState.items[0]?.chosenLabel).toBe("Remove fallback now");

    // Verify save_project_template works cleanly
    ws.send(JSON.stringify({ type: "save_project_template", requestId: "r4", appId: "steer-app" }));
    expect((await waitAck("r4")).ok).toBe(true);

    ws.close();
  });

  test("parses opinionated attention primitives and shares AttentionProfile across threads in same workspace", async () => {
    const parsed = ScreenSchema.parse({
      schemaVersion: 1,
      title: "Auth Audit",
      stateKeys: ["brief", "risks", "decisions", "impact"],
      components: [
        { type: "triage_list", label: "Security & Blockers", category: "security", data: "risks.items" },
        { type: "decision_list", label: "Decisions Needed", data: "decisions.items" },
        { type: "blast_radius", label: "Blast Radius", data: "impact" },
        { type: "brief", label: "TL;DR", data: "brief" },
      ],
    });
    expect(parsed.components.length).toBe(4);

    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-profile-test-"));
    cleanupFns.push(() => fs.rm(root, { recursive: true, force: true }));
    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });
    await transport.ensureConnected();
    cleanupFns.push(() => transport.close());

    const store = new AppStore(transport);
    const sharedWorkspace = "/srv/apps/sweetgrass";

    await store.createApp({ appId: "thread-1", title: "Thread 1", workspaceCwd: sharedWorkspace });
    await store.updateProfile("thread-1", (cur) => ({
      ...cur,
      userSignals: ["Always isolate security warnings at top", "Prefer 1-line blast radius summaries"],
      dismissedPatterns: ["Speculative 4-column metric grids"],
      earnedLenses: [
        {
          id: "sec",
          kind: "triage_list",
          title: "Security Alerts",
          reason: "Found hardcoded dev JWT fallback",
          addedAtRev: 1,
        },
      ],
    }));

    // Create a brand-new thread in the SAME workspace -> should automatically inherit userSignals & dismissedPatterns!
    await store.createApp({ appId: "thread-2", title: "Thread 2", workspaceCwd: sharedWorkspace });
    const prof2 = await store.readProfile("thread-2");
    expect(prof2.userSignals).toContain("Always isolate security warnings at top");
    expect(prof2.userSignals).toContain("Prefer 1-line blast radius summaries");
    expect(prof2.dismissedPatterns).toContain("Speculative 4-column metric grids");
    // Earned lenses are thread-specific so new thread starts clean at Rev 0!
    expect(prof2.earnedLenses).toEqual([]);
  });
});
