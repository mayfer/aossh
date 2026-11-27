import path from "node:path";
import { Type } from "typebox";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type EditOperations,
  type FindOperations,
  type LsOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@mariozechner/pi-coding-agent";
import { makeId, shellQuote } from "../shared/validation.ts";
import type { Transport } from "../transport/types.ts";

export interface BashStreamObserver {
  onCommandStart?(commandId: string, command: string, cwd: string): Promise<void> | void;
  onCommandOutput?(commandId: string, stream: "stdout" | "stderr", chunk: string): Promise<void> | void;
  onCommandEnd?(commandId: string, exitCode: number, durationMs: number): Promise<void> | void;
}

function resolveRemotePath(inputPath: string, baseCwd: string): string {
  const cleaned = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  if (!cleaned || cleaned === ".") return baseCwd;
  if (cleaned.startsWith("/")) return path.posix.normalize(cleaned);
  return path.posix.normalize(path.posix.join(baseCwd, cleaned));
}

export function createTransportBashOperations(
  transport: Transport,
  observer?: BashStreamObserver,
): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const commandId = makeId("cmd");
      await observer?.onCommandStart?.(commandId, command, cwd);

      let stdoutBuf = "";
      let stderrBuf = "";
      let flushing = Promise.resolve();

      const flush = (stream: "stdout" | "stderr") => {
        if (!observer?.onCommandOutput) return;
        const chunk = stream === "stdout" ? stdoutBuf : stderrBuf;
        if (!chunk) return;
        if (stream === "stdout") stdoutBuf = "";
        else stderrBuf = "";
        flushing = flushing.then(async () => {
          try {
            await observer.onCommandOutput?.(commandId, stream, chunk.slice(0, 8192));
          } catch {
            // ignore stream logging errors
          }
        });
      };

      const flushTimer = setInterval(() => {
        flush("stdout");
        flush("stderr");
      }, 110);

      const safeEnv: Record<string, string> = {};
      if (env) {
        for (const [k, v] of Object.entries(env)) {
          if (typeof v === "string" && /^[A-Z_][A-Z0-9_]*$/.test(k)) {
            safeEnv[k] = v;
          }
        }
      }

      try {
        const res = await transport.execCommand(command, {
          cwd,
          timeoutMs: timeout !== undefined ? timeout * 1000 : 60_000,
          signal,
          env: Object.keys(safeEnv).length > 0 ? safeEnv : undefined,
          onStdout: (chunk) => {
            onData(Buffer.from(chunk, "utf8"));
            stdoutBuf += chunk;
            if (stdoutBuf.length >= 1024) flush("stdout");
          },
          onStderr: (chunk) => {
            onData(Buffer.from(chunk, "utf8"));
            stderrBuf += chunk;
            if (stderrBuf.length >= 1024) flush("stderr");
          },
        });
        clearInterval(flushTimer);
        flush("stdout");
        flush("stderr");
        await flushing;
        await observer?.onCommandEnd?.(commandId, res.exitCode, res.durationMs);

        if (res.aborted) {
          throw new Error("aborted");
        }
        if (res.timedOut) {
          throw new Error(`timeout:${timeout ?? 60}`);
        }
        return { exitCode: res.exitCode };
      } catch (err) {
        clearInterval(flushTimer);
        await flushing;
        throw err;
      }
    },
  };
}

export function createTransportReadOperations(transport: Transport): ReadOperations {
  return {
    readFile: (absPath) => transport.readPathBuffer(absPath),
    access: (absPath) => transport.pathAccess(absPath, "r"),
    detectImageMimeType: async (absPath) => {
      const lower = absPath.toLowerCase();
      if (lower.endsWith(".png")) return "image/png";
      if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
      if (lower.endsWith(".gif")) return "image/gif";
      if (lower.endsWith(".webp")) return "image/webp";
      return null;
    },
  };
}

export function createTransportWriteOperations(transport: Transport): WriteOperations {
  return {
    writeFile: (absPath, content) => transport.writePathAtomic(absPath, content),
    mkdir: (dir) => transport.mkdirpPath(dir),
  };
}

export function createTransportEditOperations(transport: Transport): EditOperations {
  return {
    readFile: (absPath) => transport.readPathBuffer(absPath),
    writeFile: (absPath, content) => transport.writePathAtomic(absPath, content),
    access: (absPath) => transport.pathAccess(absPath, "rw"),
  };
}

export function createTransportLsOperations(transport: Transport): LsOperations {
  return {
    exists: async (absPath) => (await transport.pathStat(absPath)).exists,
    stat: async (absPath) => {
      const s = await transport.pathStat(absPath);
      if (!s.exists) {
        const err = new Error(`ENOENT: no such file or directory '${absPath}'`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return { isDirectory: () => s.isDirectory };
    },
    readdir: (absPath) => transport.readPathDir(absPath),
  };
}

export function createTransportFindOperations(transport: Transport): FindOperations {
  return {
    exists: async (absPath) => (await transport.pathStat(absPath)).exists,
    glob: async (pattern, cwd, { limit }) => {
      // Convert simple glob patterns like "**/*.ts" or "*.json" into POSIX find -name/-path safely
      const safeLimit = Math.max(1, Math.min(1000, limit || 200));
      const baseNameMatch = pattern.includes("/") ? pattern.split("/").pop() || "*" : pattern;
      const cmd = [
        `cd ${shellQuote(cwd)}`,
        `find . -maxdepth 6 -not -path '*/.git*' -not -path '*/node_modules*' -name ${shellQuote(baseNameMatch)} 2>/dev/null | sed 's|^\\./||' | head -n ${safeLimit}`,
      ].join(" && ");
      const res = await transport.execCommand(cmd, { timeoutMs: 15_000 });
      return res.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    },
  };
}

const remoteGrepSchema = Type.Object({
  pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
  path: Type.Optional(Type.String({ description: "Directory or file to search (default '.')" })),
  glob: Type.Optional(Type.String({ description: "Optional filename glob filter, e.g. '*.ts'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
  literal: Type.Optional(Type.Boolean({ description: "Match literal string instead of regex" })),
  limit: Type.Optional(Type.Number({ description: "Max matching lines (default 100)" })),
});

/**
 * Remote-safe grep tool: uses `rg` on the remote host if installed, otherwise falls back
 * transparently to standard POSIX `grep -rn` (zero server-side installation required).
 */
export function createRemoteGrepToolDefinition(
  cwd: string,
  transport: Transport,
): ToolDefinition<typeof remoteGrepSchema> {
  return {
    name: "grep",
    label: "grep",
    description:
      "Search file contents on the target host for a pattern. Uses ripgrep if available on the host, otherwise falls back to POSIX grep.",
    promptSnippet: "Search file contents on the target host for patterns",
    parameters: remoteGrepSchema,
    async execute(_toolCallId, params, signal) {
      const target = resolveRemotePath(params.path ?? ".", cwd);
      const limit = Math.max(1, Math.min(300, params.limit ?? 100));
      const rgFlags: string[] = ["--no-heading", "--line-number", "--color=never"];
      const grepFlags: string[] = ["-rn", "--exclude-dir=.git", "--exclude-dir=node_modules"];
      if (params.ignoreCase) {
        rgFlags.push("-i");
        grepFlags.push("-i");
      }
      if (params.literal) {
        rgFlags.push("-F");
        grepFlags.push("-F");
      } else {
        grepFlags.push("-E");
      }
      if (params.glob) {
        rgFlags.push("-g", shellQuote(params.glob));
        grepFlags.push(`--include=${shellQuote(params.glob)}`);
      }

      const cmd = [
        `if command -v rg >/dev/null 2>&1; then`,
        `  rg ${rgFlags.join(" ")} -- ${shellQuote(params.pattern)} ${shellQuote(target)} 2>/dev/null | head -n ${limit}`,
        `else`,
        `  grep ${grepFlags.join(" ")} -- ${shellQuote(params.pattern)} ${shellQuote(target)} 2>/dev/null | head -n ${limit}`,
        `fi`,
      ].join("\n");

      const res = await transport.execCommand(cmd, { cwd, timeoutMs: 20_000, signal });
      const text = res.stdout.trim();
      return {
        content: [
          {
            type: "text",
            text: text || `No matches found for "${params.pattern}" in ${target}`,
          },
        ],
        details: { matchCount: text ? text.split("\n").length : 0 },
      };
    },
  };
}

export function createRemoteCodingToolDefinitions(
  cwd: string,
  transport: Transport,
  bashObserver?: BashStreamObserver,
): ToolDefinition<any, any>[] {
  return [
    createReadToolDefinition(cwd, { operations: createTransportReadOperations(transport) }),
    createBashToolDefinition(cwd, {
      operations: createTransportBashOperations(transport, bashObserver),
    }),
    createEditToolDefinition(cwd, { operations: createTransportEditOperations(transport) }),
    createWriteToolDefinition(cwd, { operations: createTransportWriteOperations(transport) }),
    createFindToolDefinition(cwd, { operations: createTransportFindOperations(transport) }),
    createLsToolDefinition(cwd, { operations: createTransportLsOperations(transport) }),
    createRemoteGrepToolDefinition(cwd, transport),
  ];
}

export function createRemoteReadOnlyToolDefinitions(
  cwd: string,
  transport: Transport,
): ToolDefinition<any, any>[] {
  return [
    createReadToolDefinition(cwd, { operations: createTransportReadOperations(transport) }),
    createFindToolDefinition(cwd, { operations: createTransportFindOperations(transport) }),
    createLsToolDefinition(cwd, { operations: createTransportLsOperations(transport) }),
    createRemoteGrepToolDefinition(cwd, transport),
  ];
}
