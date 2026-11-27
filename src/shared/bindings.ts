import type { ArgFieldSpec, BindingRef, StateMutationSpec } from "./schema.ts";
import { isForbiddenPathKey } from "./validation.ts";

export function isBindingRef(value: unknown): value is BindingRef {
  return (
    typeof value === "object" &&
    value !== null &&
    "$bind" in value &&
    typeof (value as Record<string, unknown>).$bind === "string"
  );
}

/**
 * Safely resolves dot-delimited data paths without JS eval or prototype traversal.
 * Example: getByPath({ checks: { items: [{ label: "a" }] } }, "checks.items.0.label") -> "a"
 */
export function getByPath(root: unknown, path: string): unknown {
  if (!path) return root;
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = root;
  for (const part of parts) {
    if (isForbiddenPathKey(part)) return undefined;
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function setByPath(root: unknown, path: string, value: unknown): unknown {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) return value;
  const cloneRoot: Record<string, unknown> =
    typeof root === "object" && root !== null && !Array.isArray(root)
      ? { ...(root as Record<string, unknown>) }
      : {};

  let cursor: Record<string, unknown> = cloneRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!;
    if (isForbiddenPathKey(seg)) {
      throw new Error(`Forbidden path segment: ${seg}`);
    }
    const existing = cursor[seg];
    const next =
      typeof existing === "object" && existing !== null && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {};
    cursor[seg] = next;
    cursor = next;
  }

  const last = parts[parts.length - 1]!;
  if (isForbiddenPathKey(last)) {
    throw new Error(`Forbidden path segment: ${last}`);
  }
  cursor[last] = value;
  return cloneRoot;
}

export function resolveBinding(value: unknown, state: Record<string, unknown>): unknown {
  if (isBindingRef(value)) {
    const resolved = getByPath(state, value.$bind);
    return resolved === undefined ? value.fallback : resolved;
  }
  return value;
}

export function applyStateMutation(
  current: unknown,
  spec: StateMutationSpec,
  payload: unknown,
): unknown {
  const path = spec.path?.trim() ?? "";
  const idField = spec.idField || "id";
  const maxItems = spec.maxItems ?? 500;

  switch (spec.mutation) {
    case "set": {
      if (path) return setByPath(current, path, payload);
      return payload;
    }

    case "set_path": {
      if (path) return setByPath(current, path, payload);
      if (
        typeof payload === "object" &&
        payload !== null &&
        "path" in payload &&
        typeof (payload as Record<string, unknown>).path === "string"
      ) {
        const obj = payload as Record<string, unknown>;
        return setByPath(current, obj.path as string, obj.value);
      }
      return payload;
    }

    case "merge": {
      const target = path ? getByPath(current, path) : current;
      const base =
        typeof target === "object" && target !== null && !Array.isArray(target)
          ? (target as Record<string, unknown>)
          : {};
      const patch =
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      const merged: Record<string, unknown> = { ...base };
      for (const [k, v] of Object.entries(patch)) {
        if (!isForbiddenPathKey(k)) {
          merged[k] = v;
        }
      }
      return path ? setByPath(current, path, merged) : merged;
    }

    case "upsert_item": {
      const target = path ? getByPath(current, path) : current;
      const arr = Array.isArray(target) ? [...target] : [];
      if (typeof payload !== "object" || payload === null) {
        throw new Error("upsert_item payload must be an object");
      }
      const item = payload as Record<string, unknown>;
      const itemId = item[idField];
      if (itemId === undefined || itemId === null) {
        throw new Error(`upsert_item payload is missing required "${idField}" field`);
      }
      const idx = arr.findIndex(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as Record<string, unknown>)[idField] === itemId,
      );
      if (idx >= 0) {
        const existing = arr[idx] as Record<string, unknown>;
        arr[idx] = { ...existing, ...item };
      } else {
        arr.push(item);
      }
      const bounded = arr.length > maxItems ? arr.slice(arr.length - maxItems) : arr;
      return path ? setByPath(current, path, bounded) : bounded;
    }

    case "append_item": {
      const target = path ? getByPath(current, path) : current;
      const arr = Array.isArray(target) ? [...target, payload] : [payload];
      const bounded = arr.length > maxItems ? arr.slice(arr.length - maxItems) : arr;
      return path ? setByPath(current, path, bounded) : bounded;
    }

    case "remove_item": {
      const target = path ? getByPath(current, path) : current;
      const arr = Array.isArray(target) ? target : [];
      const matchId =
        typeof payload === "object" && payload !== null
          ? (payload as Record<string, unknown>)[idField]
          : payload;
      const filtered = arr.filter(
        (entry) =>
          !(
            typeof entry === "object" &&
            entry !== null &&
            (entry as Record<string, unknown>)[idField] === matchId
          ),
      );
      return path ? setByPath(current, path, filtered) : filtered;
    }

    case "append_log": {
      const target = path ? getByPath(current, path) : current;
      const lines = Array.isArray(target)
        ? [...target.map(String)]
        : typeof target === "string" && target.length > 0
          ? target.split("\n")
          : [];
      const incoming =
        typeof payload === "string"
          ? payload
          : typeof payload === "object" &&
              payload !== null &&
              typeof (payload as Record<string, unknown>).line === "string"
            ? ((payload as Record<string, unknown>).line as string)
            : typeof payload === "object" &&
                payload !== null &&
                typeof (payload as Record<string, unknown>).message === "string"
              ? ((payload as Record<string, unknown>).message as string)
              : JSON.stringify(payload);
      lines.push(...incoming.split("\n"));
      const bounded = lines.length > maxItems ? lines.slice(lines.length - maxItems) : lines;
      return path ? setByPath(current, path, bounded) : bounded;
    }

    case "increment": {
      const target = path ? getByPath(current, path) : current;
      const currentNum = typeof target === "number" && Number.isFinite(target) ? target : 0;
      const delta =
        typeof payload === "number"
          ? payload
          : typeof payload === "object" &&
              payload !== null &&
              typeof (payload as Record<string, unknown>).delta === "number"
            ? ((payload as Record<string, unknown>).delta as number)
            : 1;
      const next = currentNum + delta;
      return path ? setByPath(current, path, next) : next;
    }
  }
}

export function validateArgsAgainstSchema(
  args: unknown,
  schema?: Record<string, ArgFieldSpec>,
): { ok: true } | { ok: false; error: string } {
  if (!schema || Object.keys(schema).length === 0) {
    return { ok: true };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, error: "Op arguments must be a JSON object" };
  }
  const obj = args as Record<string, unknown>;
  for (const [key, spec] of Object.entries(schema)) {
    const val = obj[key];
    if (val === undefined || val === null) {
      if (spec.required) {
        return { ok: false, error: `Missing required argument "${key}"` };
      }
      continue;
    }
    if (spec.type !== "any") {
      const actual = Array.isArray(val) ? "array" : typeof val;
      if (actual !== spec.type) {
        return {
          ok: false,
          error: `Argument "${key}" expected ${spec.type}, got ${actual}`,
        };
      }
    }
    if (spec.enum && spec.enum.length > 0 && !spec.enum.includes(String(val))) {
      return {
        ok: false,
        error: `Argument "${key}" must be one of: ${spec.enum.join(", ")}`,
      };
    }
  }
  return { ok: true };
}
