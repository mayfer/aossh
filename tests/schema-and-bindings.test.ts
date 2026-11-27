import { describe, expect, test } from "bun:test";
import {
  applyStateMutation,
  getByPath,
  resolveBinding,
  validateArgsAgainstSchema,
} from "../src/shared/bindings.ts";
import { ContractSchema, ScreenSchema } from "../src/shared/schema.ts";
import {
  assertSafeId,
  assertSafeScriptName,
  formatRevision,
  shellQuote,
} from "../src/shared/validation.ts";

describe("validation & shell safety", () => {
  test("accepts valid identifiers and rejects traversal or metacharacters", () => {
    expect(assertSafeId("my-app_01.v2")).toBe("my-app_01.v2");
    expect(() => assertSafeId("../escape")).toThrow();
    expect(() => assertSafeId("a/b")).toThrow();
    expect(() => assertSafeId("foo;rm -rf /")).toThrow();
    expect(() => assertSafeId(".hidden")).toThrow();
    expect(() => assertSafeScriptName("sub/run.sh")).toThrow();
    expect(assertSafeScriptName("run_checks.sh")).toBe("run_checks.sh");
    expect(formatRevision(0)).toBe("0000");
    expect(formatRevision(12)).toBe("0012");
  });

  test("shellQuote neutralizes quotes and command substitutions", () => {
    const hostile = "hello 'world' $(rm -rf /) `id` $HOME";
    const quoted = shellQuote(hostile);
    expect(quoted).toBe("'hello '\\''world'\\'' $(rm -rf /) `id` $HOME'");
  });
});

describe("safe bindings & state mutations", () => {
  test("resolves nested paths and blocks prototype traversal", () => {
    const state = {
      overview: { progress: { current: 3, total: 5 }, tags: ["a", "b"] },
    };
    expect(getByPath(state, "overview.progress.current")).toBe(3);
    expect(getByPath(state, "overview.tags.1")).toBe("b");
    expect(getByPath(state, "__proto__.polluted")).toBeUndefined();
    expect(getByPath(state, "overview.constructor.prototype")).toBeUndefined();
    expect(
      resolveBinding({ $bind: "overview.missing", fallback: "N/A" }, state),
    ).toBe("N/A");
    expect(resolveBinding({ $bind: "overview.progress.total" }, state)).toBe(5);
    expect(resolveBinding("literal-value", state)).toBe("literal-value");
  });

  test("applies declarative state mutations cleanly and immutably", () => {
    let data: unknown = { items: [{ id: "a", label: "A", complete: false }], count: 1 };

    // upsert update
    data = applyStateMutation(
      data,
      { stateKey: "checks", mutation: "upsert_item", path: "items", idField: "id" },
      { id: "a", complete: true },
    );
    expect(getByPath(data, "items.0.complete")).toBe(true);
    expect(getByPath(data, "items.0.label")).toBe("A");

    // upsert insert
    data = applyStateMutation(
      data,
      { stateKey: "checks", mutation: "upsert_item", path: "items", idField: "id" },
      { id: "b", label: "B", complete: false },
    );
    expect((getByPath(data, "items") as unknown[]).length).toBe(2);

    // remove
    data = applyStateMutation(
      data,
      { stateKey: "checks", mutation: "remove_item", path: "items", idField: "id" },
      { id: "a" },
    );
    expect((getByPath(data, "items") as Array<{ id: string }>).map((x) => x.id)).toEqual(["b"]);

    // increment
    data = applyStateMutation(
      data,
      { stateKey: "checks", mutation: "increment", path: "count" },
      { delta: 4 },
    );
    expect(getByPath(data, "count")).toBe(5);

    // bounded append_log
    data = applyStateMutation(
      data,
      { stateKey: "checks", mutation: "append_log", path: "logs", maxItems: 2 },
      { line: "l1\nl2\nl3" },
    );
    expect(getByPath(data, "logs")).toEqual(["l2", "l3"]);
  });

  test("validates op args against argsSchema", () => {
    const schema = {
      id: { type: "string" as const, required: true },
      count: { type: "number" as const },
      mode: { type: "string" as const, enum: ["fast", "safe"] },
    };
    expect(validateArgsAgainstSchema({ id: "x", count: 2, mode: "safe" }, schema).ok).toBe(true);
    expect(validateArgsAgainstSchema({ count: 2 }, schema).ok).toBe(false);
    expect(validateArgsAgainstSchema({ id: "x", mode: "bad" }, schema).ok).toBe(false);
  });
});

describe("screen & contract schemas", () => {
  test("parses rich nested screen and contract", () => {
    const screen = ScreenSchema.parse({
      schemaVersion: 1,
      title: "Service Cockpit",
      stateKeys: ["overview", "checks"],
      components: [
        {
          type: "grid",
          columns: 2,
          children: [
            { type: "status", label: "API", data: "overview.status" },
            { type: "metric", label: "Latency", value: { $bind: "overview.latencyMs", fallback: 0 }, unit: "ms" },
          ],
        },
        {
          type: "form",
          label: "Feedback",
          action: "submit_feedback",
          fields: [
            { name: "choice", label: "Choice", type: "select", options: ["a", "b"], required: true },
          ],
        },
      ],
    });
    expect(screen.components.length).toBe(2);

    const contract = ContractSchema.parse({
      schemaVersion: 1,
      revision: 1,
      summary: "Service cockpit contract",
      ops: [
        {
          name: "set_latency",
          aliases: ["update_latency"],
          description: "Update latency metric",
          kind: "state",
          stateKey: "overview",
          mutation: "set_path",
          path: "latencyMs",
        },
      ],
      actions: [
        {
          name: "submit_feedback",
          kind: "inbox",
          inboxKind: "form_submit",
        },
      ],
    });
    expect(contract.ops[0]?.aliases).toEqual(["update_latency"]);
  });
});
