import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { DemoAgentRunner } from "../src/harness/demo-runner.ts";
import { AppStore } from "../src/core/app-store.ts";
import { LocalTransport } from "../src/transport/local.ts";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Sync mode & MCP stdio server", () => {
  test("sync mode DemoAgentRunner produces zero op_fallback events", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-sync-test-"));
    cleanupDirs.push(root);

    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 60 });
    await transport.ensureConnected();
    const store = new AppStore(transport);
    await store.createApp({
      appId: "sync-demo",
      title: "Sync Demo",
      mode: "sync",
      workspaceCwd: process.cwd(),
    });

    const runner = new DemoAgentRunner({
      store,
      appId: "sync-demo",
      workspaceCwd: process.cwd(),
    });
    await runner.start();

    await store.appendInbox("sync-demo", {
      kind: "prompt",
      revision: 0,
      text: "Verify sync barrier workflow",
    });

    const deadline = Date.now() + 14_000;
    let reachedRev2 = false;
    while (Date.now() < deadline) {
      const m = await store.readManifest("sync-demo");
      const { events } = await store.readEventsTail("sync-demo", 200);
      if (m && m.revision >= 2 && events.some((e) => e.type === "op_call" && e.op === "record_stage")) {
        reachedRev2 = true;
        break;
      }
      await Bun.sleep(150);
    }

    runner.stop();
    await transport.close();

    expect(reachedRev2).toBe(true);
    const { events } = await store.readEventsTail("sync-demo", 200);
    expect(events.some((e) => e.type === "op_fallback")).toBe(false);
    expect(events.some((e) => e.type === "op_call" && e.op === "record_stage" && e.ok)).toBe(true);
  }, 20_000);

  test("MCP stdio server exposes dynamic ui_<op> tools and handles staleness-proof calls", async () => {
    const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-mcp-test-"));
    cleanupDirs.push(root);

    const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 80 });
    await transport.ensureConnected();
    const store = new AppStore(transport);
    await store.createApp({ appId: "mcp-app", title: "MCP App" });
    await store.publishRevision("mcp-app", {
      screen: {
        schemaVersion: 1,
        title: "MCP Cockpit",
        stateKeys: ["stats"],
        components: [{ type: "metric", label: "Count", value: { $bind: "stats.count" } }],
      },
      contract: {
        schemaVersion: 1,
        summary: "Test MCP contract",
        ops: [
          {
            name: "bump_count",
            description: "Increment count by delta",
            kind: "state",
            stateKey: "stats",
            mutation: "increment",
            path: "count",
          },
        ],
        actions: [],
      },
      initialState: { stats: { count: 10 } },
    });
    await transport.close();

    const requests = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "ui_bump_count", arguments: { delta: 5 } },
      }),
    ].join("\n") + "\n";

    const proc = Bun.spawn(
      ["bun", "run", "src/cli.ts", "mcp", "--app", "mcp-app", "--local", "--root", root],
      {
        cwd: process.cwd(),
        stdin: new TextEncoder().encode(requests),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);

    const responses = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const initResp = responses.find((r) => r.id === 1);
    expect((initResp?.result as Record<string, unknown>)?.protocolVersion).toBe("2024-11-05");

    const listResp = responses.find((r) => r.id === 2);
    const tools = ((listResp?.result as { tools?: Array<{ name: string }> })?.tools) ?? [];
    expect(tools.some((t) => t.name === "aossh_call_op")).toBe(true);
    expect(tools.some((t) => t.name === "ui_bump_count")).toBe(true);

    const callResp = responses.find((r) => r.id === 3);
    const contentText = (
      (callResp?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text
    ) ?? "{}";
    const parsedCall = JSON.parse(contentText) as { ok: boolean; result: { count: number } };
    expect(parsedCall.ok).toBe(true);
    expect(parsedCall.result.count).toBe(15);
  });
});
