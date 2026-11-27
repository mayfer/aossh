import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AppWatchChange,
  ExecOptions,
  ExecResult,
  PathStat,
  Transport,
  WatchHandle,
} from "./types.ts";
import { assertSafeId } from "../shared/validation.ts";

export interface LocalTransportOptions {
  baseDir?: string;
  label?: string;
  pollIntervalMs?: number;
}

export class LocalTransport implements Transport {
  readonly kind = "local" as const;
  readonly label: string;
  readonly baseDir: string;
  private readonly pollIntervalMs: number;
  private closed = false;

  constructor(options: LocalTransportOptions = {}) {
    const rawBase = options.baseDir ?? path.join(os.homedir(), ".aossh");
    this.baseDir = path.resolve(rawBase);
    this.label = options.label ?? `local (${this.baseDir})`;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
  }

  isConnected(): boolean {
    return !this.closed;
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new Error("LocalTransport is closed");
    }
    await fs.mkdir(this.baseDir, { recursive: true });
  }

  async resolveHomeDir(): Promise<string> {
    return os.homedir();
  }

  private resolveSafe(relPath: string): string {
    const normalized = relPath.replace(/^\/+/, "");
    if (normalized.split("/").includes("..")) {
      throw new Error(`Unsafe relative path: ${relPath}`);
    }
    const full = path.resolve(this.baseDir, normalized);
    if (full !== this.baseDir && !full.startsWith(this.baseDir + path.sep)) {
      throw new Error(`Path escapes baseDir: ${relPath}`);
    }
    return full;
  }

  async mkdirp(relPath: string): Promise<void> {
    const full = this.resolveSafe(relPath);
    await fs.mkdir(full, { recursive: true });
  }

  async readFile(relPath: string): Promise<string | null> {
    const full = this.resolveSafe(relPath);
    try {
      return await fs.readFile(full, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async readTailLines(
    relPath: string,
    maxLines: number,
  ): Promise<{ lines: string[]; byteSize: number }> {
    const full = this.resolveSafe(relPath);
    try {
      const buf = await fs.readFile(full);
      const text = buf.toString("utf8");
      const allLines = text.split("\n").filter((l) => l.length > 0);
      const lines = allLines.length > maxLines ? allLines.slice(-maxLines) : allLines;
      return { lines, byteSize: buf.byteLength };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { lines: [], byteSize: 0 };
      }
      throw err;
    }
  }

  async readFromOffset(
    relPath: string,
    byteOffset: number,
  ): Promise<{ chunk: string; nextOffset: number }> {
    const full = this.resolveSafe(relPath);
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(full, "r");
      const stat = await handle.stat();
      if (stat.size <= byteOffset) {
        if (stat.size < byteOffset) {
          const buf = Buffer.alloc(stat.size);
          if (stat.size > 0) await handle.read(buf, 0, stat.size, 0);
          return { chunk: buf.toString("utf8"), nextOffset: stat.size };
        }
        return { chunk: "", nextOffset: stat.size };
      }
      const toRead = stat.size - byteOffset;
      const buf = Buffer.alloc(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, byteOffset);
      return {
        chunk: buf.subarray(0, bytesRead).toString("utf8"),
        nextOffset: byteOffset + bytesRead,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { chunk: "", nextOffset: 0 };
      }
      throw err;
    } finally {
      await handle?.close();
    }
  }

  async writeFileAtomic(relPath: string, content: string, mode?: number): Promise<void> {
    const full = this.resolveSafe(relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    await fs.writeFile(tmp, content, "utf8");
    if (mode !== undefined) {
      await fs.chmod(tmp, mode);
    }
    await fs.rename(tmp, full);
  }

  async appendLine(relPath: string, line: string): Promise<void> {
    const full = this.resolveSafe(relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.appendFile(full, `${line}\n`, "utf8");
  }

  async listDir(relPath: string): Promise<string[]> {
    const full = this.resolveSafe(relPath);
    try {
      const entries = await fs.readdir(full);
      return entries.sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  /* Arbitrary workspace path operations */

  async readPathBuffer(absPath: string): Promise<Buffer> {
    return fs.readFile(absPath);
  }

  async writePathAtomic(absPath: string, content: string | Buffer): Promise<void> {
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    const tmp = `${absPath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
    await fs.writeFile(tmp, content);
    await fs.rename(tmp, absPath);
  }

  async pathAccess(absPath: string, mode: "r" | "rw" = "r"): Promise<void> {
    const flags =
      mode === "rw" ? fsConstants.R_OK | fsConstants.W_OK : fsConstants.R_OK;
    await fs.access(absPath, flags);
  }

  async pathStat(absPath: string): Promise<PathStat> {
    try {
      const s = await fs.stat(absPath);
      return { exists: true, isDirectory: s.isDirectory(), size: s.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { exists: false, isDirectory: false, size: 0 };
      }
      throw err;
    }
  }

  async readPathDir(absPath: string): Promise<string[]> {
    return fs.readdir(absPath);
  }

  async mkdirpPath(absPath: string): Promise<void> {
    await fs.mkdir(absPath, { recursive: true });
  }

  async execScript(relScriptPath: string, options: ExecOptions = {}): Promise<ExecResult> {
    const full = this.resolveSafe(relScriptPath);
    return this.runProcess(["/bin/sh", full], options);
  }

  async execCommand(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return this.runProcess(["/bin/sh", "-c", command], options);
  }

  private async runProcess(cmd: string[], options: ExecOptions): Promise<ExecResult> {
    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: "",
        stderr: "Operation aborted",
        durationMs: 0,
        aborted: true,
      };
    }

    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? 60_000;
    const stdinBuf =
      options.stdin === undefined
        ? null
        : typeof options.stdin === "string"
          ? Buffer.from(options.stdin, "utf8")
          : Buffer.from(options.stdin);

    return new Promise<ExecResult>((resolve) => {
      // Spawn in its own process group (`detached: true`) so abort/timeout kills the
      // entire descendant process tree (e.g. `sleep` or child servers) with zero orphans.
      const child = nodeSpawn(cmd[0]!, cmd.slice(1), {
        cwd: options.cwd ?? process.cwd(),
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: [stdinBuf ? "pipe" : "ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const killTree = () => {
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // fall through to direct kill
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      };

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: aborted ? 130 : timedOut ? 124 : (code ?? 1),
          stdout,
          stderr: aborted
            ? `${stderr}\n[aossh] Command aborted`
            : timedOut
              ? `${stderr}\n[aossh] Command timed out after ${timeoutMs}ms`
              : stderr,
          durationMs: Date.now() - started,
          timedOut,
          aborted,
        });
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              killTree();
              finish(124);
            }, timeoutMs)
          : null;

      const onAbort = () => {
        aborted = true;
        killTree();
        finish(130);
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (stdinBuf && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinBuf);
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout += text;
        if (text) options.onStdout?.(text);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (text) options.onStderr?.(text);
      });

      child.on("error", (err) => {
        stderr += (stderr ? "\n" : "") + err.message;
        finish(1);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });
  }

  watchApp(
    appId: string,
    onChange: (change: AppWatchChange) => void,
    onError?: (error: Error) => void,
  ): WatchHandle {
    assertSafeId(appId, "appId");
    const appDir = this.resolveSafe(`apps/${appId}`);
    let stopped = false;
    let lastManifestSig = "";
    let lastStateSig = "";
    let lastEventsSig = "";
    let lastInboxSig = "";
    let lastActivitySig = "";
    let lastPresenterInboxSig = "";
    let lastPresenterChatSig = "";

    const statSig = async (p: string): Promise<string> => {
      try {
        const s = await fs.stat(p);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return "";
      }
    };

    const dirSig = async (p: string): Promise<string> => {
      try {
        const entries = (await fs.readdir(p)).filter((f) => !f.includes(".tmp.")).sort();
        const parts = await Promise.all(
          entries.map(async (name) => `${name}=${await statSig(path.join(p, name))}`),
        );
        return parts.join("|");
      } catch {
        return "";
      }
    };

    const tick = async () => {
      if (stopped || this.closed) return;
      try {
        const [mSig, sSig, eSig, iSig, aSig, piSig, pcSig] = await Promise.all([
          statSig(path.join(appDir, "manifest.json")),
          dirSig(path.join(appDir, "state")),
          statSig(path.join(appDir, "work", "events.jsonl")),
          statSig(path.join(appDir, "inbox.jsonl")),
          statSig(path.join(appDir, "work", "activity.json")),
          statSig(path.join(appDir, "presenter_inbox.jsonl")),
          statSig(path.join(appDir, "presenter_chat.jsonl")),
        ]);

        if (mSig !== lastManifestSig) {
          lastManifestSig = mSig;
          onChange({ kind: "manifest" });
        }
        if (sSig !== lastStateSig) {
          lastStateSig = sSig;
          onChange({ kind: "state" });
        }
        if (eSig !== lastEventsSig) {
          lastEventsSig = eSig;
          onChange({ kind: "events" });
        }
        if (iSig !== lastInboxSig) {
          lastInboxSig = iSig;
          onChange({ kind: "inbox" });
        }
        if (aSig !== lastActivitySig) {
          lastActivitySig = aSig;
          onChange({ kind: "activity" });
        }
        if (piSig !== lastPresenterInboxSig) {
          lastPresenterInboxSig = piSig;
          onChange({ kind: "presenter_inbox" });
        }
        if (pcSig !== lastPresenterChatSig) {
          lastPresenterChatSig = pcSig;
          onChange({ kind: "presenter_chat" });
        }
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const interval = setInterval(() => {
      void tick();
    }, this.pollIntervalMs);

    void tick();

    return {
      close: () => {
        stopped = true;
        clearInterval(interval);
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
