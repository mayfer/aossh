import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppStore } from "../src/core/app-store.ts";
import { OpDispatcher } from "../src/core/op-dispatcher.ts";
import { LocalTransport } from "../src/transport/local.ts";

const tempDirs: string[] = [];

async function makeTempStore(): Promise<{ store: AppStore; dispatcher: OpDispatcher; root: string }> {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".aossh-test-"));
  tempDirs.push(root);
  const transport = new LocalTransport({ baseDir: root, pollIntervalMs: 50 });
  await transport.ensureConnected();
  const store = new AppStore(transport);
  const dispatcher = new OpDispatcher(store);
  return { store, dispatcher, root };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("AppStore & staleness-proof OpDispatcher", () => {
  test("rev 0 op call records op_fallback cleanly without crashing", async () => {
    const { store, dispatcher } = await makeTempStore();
    await store.createApp({ appId: "my-app", title: "My App", mode: "async" });

    const res = await dispatcher.call("my-app", {
      op: "set_progress",
      args: { current: 1, total: 5 },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("no_revision_yet");
      expect(res.fallbackRecorded).toBe(true);
    }

    const { events } = await store.readEventsTail("my-app", 20);
    expect(events.some((e) => e.type === "op_fallback" && e.op === "set_progress")).toBe(true);
  });

  test("handles rev 1 -> rev 2 hot-swap with aliased ops, stale-op fallback, inline contract refresh, and revision-guarded actions", async () => {
    const { store, dispatcher } = await makeTempStore();
    await store.createApp({ appId: "release", title: "Release App", mode: "async" });

    // Publish Rev 1
    await store.publishRevision("release", {
      screen: {
        schemaVersion: 1,
        title: "Release v1",
        stateKeys: ["overview", "checks"],
        components: [
          { type: "progress", data: "overview.progress" },
          { type: "checklist", data: "checks.items" },
        ],
      },
      contract: {
        schemaVersion: 1,
        summary: "Rev 1 contract",
        ops: [
          {
            name: "set_progress",
            description: "Set progress",
            kind: "state",
            stateKey: "overview",
            mutation: "merge",
            path: "progress",
          },
          {
            name: "upsert_check",
            description: "Upsert check",
            kind: "state",
            stateKey: "checks",
            mutation: "upsert_item",
            path: "items",
          },
        ],
        actions: [
          {
            name: "ping_host",
            kind: "shell",
            script: "ping_host.sh",
          },
        ],
      },
      initialState: {
        overview: { progress: { current: 0, total: 3 } },
        checks: { items: [] },
      },
      actionScripts: {
        "ping_host.sh": "#!/bin/sh\necho pong-v1\n",
      },
    });

    // Worker calls rev 1 ops
    const r1 = await dispatcher.call("release", {
      op: "upsert_check",
      args: { id: "c1", label: "Build", complete: true },
      expectedRevision: 1,
    });
    expect(r1.ok).toBe(true);

    // Presenter hot-swaps to Rev 2 asynchronously:
    // - renames set_progress -> update_progress (keeps alias)
    // - removes upsert_check in favor of record_stage
    // - adds inbox form action + shell action
    await store.publishRevision("release", {
      screen: {
        schemaVersion: 1,
        title: "Release v2",
        stateKeys: ["overview", "stages_v2"],
        components: [
          { type: "progress", data: "overview.progress" },
          { type: "checklist", data: "stages_v2.items" },
        ],
      },
      contract: {
        schemaVersion: 1,
        summary: "Rev 2 contract",
        ops: [
          {
            name: "update_progress",
            aliases: ["set_progress"],
            description: "Update progress",
            kind: "state",
            stateKey: "overview",
            mutation: "merge",
            path: "progress",
          },
          {
            name: "record_stage",
            description: "Record stage",
            kind: "state",
            stateKey: "stages_v2",
            mutation: "upsert_item",
            path: "items",
            argsSchema: {
              id: { type: "string", required: true },
              label: { type: "string", required: true },
              complete: { type: "boolean", required: true },
            },
          },
        ],
        actions: [
          {
            name: "ping_host",
            kind: "shell",
            script: "ping_host.sh",
          },
          {
            name: "submit_feedback",
            kind: "inbox",
            inboxKind: "form_submit",
          },
        ],
      },
      initialState: {
        stages_v2: { items: [] },
      },
      actionScripts: {
        "ping_host.sh": "#!/bin/sh\ncat >/dev/null\necho pong-v2\n",
      },
    });

    // 1. Aliased op from rev 1 transparently succeeds on rev 2 with revisionChanged=true!
    const aliasCall = await dispatcher.call("release", {
      op: "set_progress",
      args: { current: 2, total: 3 },
      expectedRevision: 1,
    });
    expect(aliasCall.ok).toBe(true);
    if (aliasCall.ok) {
      expect(aliasCall.resolvedOp).toBe("update_progress");
      expect(aliasCall.activeRevision).toBe(2);
      expect(aliasCall.revisionChanged).toBe(true);
      expect(aliasCall.availableOps?.some((o) => o.name === "record_stage")).toBe(true);
    }

    // 2. Removed op from rev 1 degrades to op_fallback + returns rev 2 contract inline!
    const staleCall = await dispatcher.call("release", {
      op: "upsert_check",
      args: { id: "c2", label: "Deploy", complete: true },
      expectedRevision: 1,
    });
    expect(staleCall.ok).toBe(false);
    if (!staleCall.ok) {
      expect(staleCall.reason).toBe("contract_updated");
      expect(staleCall.activeRevision).toBe(2);
      expect(staleCall.fallbackRecorded).toBe(true);
      expect(staleCall.contract?.revision).toBe(2);
      expect(staleCall.contract?.ops.some((o) => o.name === "record_stage")).toBe(true);
    }

    // Verify op_fallback was logged so Presenter sees the unapplied update
    const { events } = await store.readEventsTail("release", 50);
    expect(events.some((e) => e.type === "op_fallback" && e.op === "upsert_check")).toBe(true);

    // 3. Revision-guarded GUI action: clicking rev 1 button after rev 2 is active is rejected!
    const staleAction = await store.executeGuiAction("release", {
      requestId: "r-stale",
      revision: 1,
      action: "ping_host",
    });
    expect(staleAction.ok).toBe(false);
    expect(staleAction.staleRevision).toBe(true);

    // 4. Valid rev 2 shell action runs cleanly!
    const okAction = await store.executeGuiAction("release", {
      requestId: "r-ok",
      revision: 2,
      action: "ping_host",
      payload: { target: "localhost" },
    });
    expect(okAction.ok).toBe(true);
    expect(okAction.stdout?.trim()).toBe("pong-v2");

    // 5. Form inbox action lands in inbox.jsonl!
    const formAction = await store.executeGuiAction("release", {
      requestId: "r-form",
      revision: 2,
      action: "submit_feedback",
      payload: { choice: "postgres" },
    });
    expect(formAction.ok).toBe(true);
    const { items } = await store.readInboxFromOffset("release", 0);
    expect(items.length).toBe(1);
    expect(items[0]?.kind).toBe("form_submit");
    expect((items[0]?.payload as Record<string, unknown>)?.choice).toBe("postgres");
  });

  test("preserves last valid screen if a subsequent revision on disk is malformed", async () => {
    const { store } = await makeTempStore();
    await store.createApp({ appId: "resilient", title: "Resilient" });
    const rev1 = await store.publishRevision("resilient", {
      screen: {
        schemaVersion: 1,
        title: "Good Screen",
        stateKeys: [],
        components: [{ type: "markdown", content: "All good" }],
      },
      contract: { schemaVersion: 1, summary: "Rev 1", ops: [], actions: [] },
    });

    // Simulate a broken revision 2 written manually
    await store.transport.writeFileAtomic("apps/resilient/revisions/0002/screen.json", "{ broken json");
    await store.transport.writeFileAtomic("apps/resilient/revisions/0002/contract.json", "{}");
    await store.transport.writeFileAtomic(
      "apps/resilient/manifest.json",
      JSON.stringify({ ...rev1.manifest, revision: 2 }),
    );

    const { snapshot } = await store.getSnapshot("resilient", 20, {
      screen: rev1.screen,
      contract: rev1.contract,
    });
    expect(snapshot.revisionError).toContain("Malformed revision 2");
    expect(snapshot.screen?.title).toBe("Good Screen");
  });

  test("supports live mode switching between async and sync", async () => {
    const { store } = await makeTempStore();
    const created = await store.createApp({ appId: "modes", title: "Modes", mode: "async" });
    expect(created.mode).toBe("async");

    const updated = await store.updateMode("modes", "sync");
    expect(updated.mode).toBe("sync");
    const reread = await store.readManifest("modes");
    expect(reread?.mode).toBe("sync");
  });
});

// Keep os import used cleanly if needed in future tests
void os;
