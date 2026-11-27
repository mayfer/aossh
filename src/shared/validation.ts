export const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const SAFE_SCRIPT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function isSafeId(value: string): boolean {
  return SAFE_ID_RE.test(value) && !value.includes("..");
}

export function assertSafeId(value: string, label = "identifier"): string {
  if (!isSafeId(value)) {
    throw new Error(
      `Invalid ${label} "${value}": must match ${SAFE_ID_RE.source} without ".."`,
    );
  }
  return value;
}

export function assertSafeScriptName(value: string): string {
  if (!SAFE_SCRIPT_RE.test(value) || value.includes("..")) {
    throw new Error(
      `Invalid script name "${value}": must be a single safe filename without path separators`,
    );
  }
  return value;
}

export function formatRevision(revision: number): string {
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error(`Invalid revision number: ${revision}`);
  }
  return String(revision).padStart(4, "0");
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function slugifyAppId(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/-+$/, "")
    .slice(0, 48);
  return cleaned || `app-${Date.now().toString(36)}`;
}

export function isForbiddenPathKey(segment: string): boolean {
  return FORBIDDEN_PATH_KEYS.has(segment);
}

export function makeId(prefix: string): string {
  const rand = crypto.randomUUID().slice(0, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
