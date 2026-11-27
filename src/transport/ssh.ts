import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AppWatchChange,
  AppWatchChangeKind,
  ExecOptions,
  ExecResult,
  Transport,
  WatchHandle,
} from "./types.ts";
import { assertSafeId, shellQuote } from "../shared/validation.ts";

export interface SshTransportOptions {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  remoteBaseDir?: string; // defaults to "$HOME/.aossh"
  maxConcurrentChannels?: number;
  connectTimeoutSec?: number;
  sshBinary?: string;
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

/**
 * OpenSSH ControlMaster multiplexed transport.
 *
 * Remote host requirements: ONLY sshd + POSIX /bin/sh + coreutils (mkdir, cat, mv, chmod, ls, wc, tail, sleep).
 * Zero remote daemon, zero Python/Node/Bun dependency, zero port forwarding.
 */
export class SshTransport implements Transport {
  readonly kind = "ssh" as const;
  readonly label: string;
  readonly baseDir: string;

  private readonly hostTarget: string;
  private readonly port?: number;
  private readonly identityFile?: string;
  private readonly sshBin: string;
  private readonly connectTimeoutSec: number;
  private readonly semaphore: Semaphore;
  private readonly customBaseDir?: string;

  private controlDir: string | null = null;
  private controlSocket: string | null = null;
  private masterProc: ReturnType<typeof Bun.spawn> | null = null;
  private connected = false;
  private connectingPromise: Promise<void> | null = null;
  private closed = false;
  private readonly watchers = new Set<WatchHandle>();
  private readonly connectionListeners = new Set<
    (connected: boolean, detail?: string) => void
  >();

  constructor(options: SshTransportOptions) {
    this.hostTarget = options.user ? `${options.user}@${options.host}` : options.host;
    this.port = options.port;
    this.identityFile = options.identityFile;
    this.sshBin = options.sshBinary ?? "ssh";
    this.connectTimeoutSec = options.connectTimeoutSec ?? 15;
    this.semaphore = new Semaphore(options.maxConcurrentChannels ?? 6);
    this.customBaseDir = options.remoteBaseDir;
    this.baseDir = options.remoteBaseDir ?? "~/.aossh";
    this.label = `ssh://${this.hostTarget}${this.port ? `:${this.port}` : ""}`;
  }

  isConnected(): boolean {
    return this.connected && !this.closed;
  }

  onConnectionChange(listener: (connected: boolean, detail?: string) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private notifyConnection(connected: boolean, detail?: string): void {
    const changed = this.connected !== connected;
    this.connected = connected;
    if (changed || detail) {
      for (const listener of this.connectionListeners) {
        listener(connected, detail);
      }
    }
  }

  private baseSshArgs(): string[] {
    const args: string[] = [
      "-o",
      "BatchMode=yes",
      "-o",
      `ConnectTimeout=${this.connectTimeoutSec}`,
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "LogLevel=ERROR",
    ];
    if (this.controlSocket) {
      args.push("-o", `ControlPath=${this.controlSocket}`);
    }
    if (this.port) {
      args.push("-p", String(this.port));
    }
    if (this.identityFile) {
      args.push("-i", this.identityFile);
    }
    return args;
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error("SshTransport is closed");
    if (this.connected && this.masterProc) return;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = this.connectInternal().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  private async connectInternal(): Promise<void> {
    if (!this.controlDir) {
      this.controlDir = await fs.mkdtemp(path.join(os.tmpdir(), "aossh-ctl-"));
      await fs.chmod(this.controlDir, 0o700);
      this.controlSocket = path.join(this.controlDir, "ctl.sock");
    }

    const args = [
      this.sshBin,
      "-M",
      "-N",
      "-T",
      "-o",
      "ControlMaster=yes",
      "-o",
      "ControlPersist=no",
      ...this.baseSshArgs(),
      this.hostTarget,
    ];

    const proc = Bun.spawn(args, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.masterProc = proc;

    let stderrBuf = "";
    const stderrReader = (async () => {
      if (!proc.stderr) return;
      const decoder = new TextDecoder();
      const reader = proc.stderr.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          stderrBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // ignore
      }
    })();

    // Poll until the ControlMaster socket responds to `-O check` or exits
    const deadline = Date.now() + this.connectTimeoutSec * 1000 + 2000;
    let exitedEarly = false;
    proc.exited.then((code) => {
      exitedEarly = true;
      if (this.masterProc === proc) {
        this.masterProc = null;
        if (!this.closed) {
          this.notifyConnection(
            false,
            `SSH control master exited (code ${code})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
          );
        }
      }
    });

    while (Date.now() < deadline) {
      if (exitedEarly) {
        await stderrReader;
        throw new Error(
          `Failed to establish SSH connection to ${this.hostTarget}: ${stderrBuf.trim() || "connection closed"}`,
        );
      }
      const check = Bun.spawn(
        [this.sshBin, "-O", "check", ...this.baseSshArgs(), this.hostTarget],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      const code = await check.exited;
      if (code === 0) {
        this.notifyConnection(true, `Connected to ${this.hostTarget}`);
        return;
      }
      await Bun.sleep(150);
    }

    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    throw new Error(
      `Timed out waiting for SSH ControlMaster to ${this.hostTarget}${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
    );
  }

  private sanitizeRelPath(relPath: string): string {
    const cleaned = relPath.replace(/^\/+/, "");
    if (cleaned.split("/").includes("..")) {
      throw new Error(`Unsafe remote relative path: ${relPath}`);
    }
    return cleaned;
  }

  private remoteBaseExpr(): string {
    if (this.customBaseDir) {
      return `BASE=${shellQuote(this.customBaseDir)}`;
    }
    return `BASE="$HOME/.aossh"`;
  }

  private remoteTargetExpr(relPath: string): string {
    const cleaned = this.sanitizeRelPath(relPath);
    if (!cleaned) {
      return `${this.remoteBaseExpr()}; TARGET="$BASE"`;
    }
    return `${this.remoteBaseExpr()}; TARGET="$BASE/"${shellQuote(cleaned)}`;
  }

  private async runMux(remoteShCommand: string, options: ExecOptions = {}): Promise<ExecResult> {
    await this.ensureConnected();
    return this.semaphore.run(async () => {
      const started = Date.now();
      const timeoutMs = options.timeoutMs ?? 30_000;

      const args = [
        this.sshBin,
        "-T",
        "-o",
        "ControlMaster=no",
        ...this.baseSshArgs(),
        this.hostTarget,
        "--",
        remoteShCommand,
      ];

      const proc = Bun.spawn(args, {
        stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, timeoutMs);

      const readStream = async (
        stream: ReadableStream<Uint8Array> | null,
        onChunk?: (chunk: string) => void,
      ): Promise<string> => {
        if (!stream) return "";
        const decoder = new TextDecoder();
        const reader = stream.getReader();
        let acc = "";
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            acc += text;
            if (text) onChunk?.(text);
          }
          const tail = decoder.decode();
          if (tail) {
            acc += tail;
            onChunk?.(tail);
          }
        } catch {
          // stream aborted
        }
        return acc;
      };

      const [stdout, stderr, exitCode] = await Promise.all([
        readStream(proc.stdout, options.onStdout),
        readStream(proc.stderr, options.onStderr),
        proc.exited,
      ]);
      clearTimeout(timer);

      if (exitCode === 255 && !timedOut) {
        this.notifyConnection(false, stderr.trim() || "SSH channel closed");
      }

      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout,
        stderr: timedOut ? `${stderr}\n[aossh] Remote command timed out after ${timeoutMs}ms` : stderr,
        durationMs: Date.now() - started,
        timedOut,
      };
    });
  }

  async mkdirp(relPath: string): Promise<void> {
    const cmd = `${this.remoteTargetExpr(relPath)}; mkdir -p "$TARGET"`;
    const res = await this.runMux(cmd);
    if (res.exitCode !== 0) {
      throw new Error(`Remote mkdirp failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  async readFile(relPath: string): Promise<string | null> {
    const cmd = `${this.remoteTargetExpr(relPath)}; if [ ! -f "$TARGET" ]; then exit 44; fi; cat "$TARGET"`;
    const res = await this.runMux(cmd);
    if (res.exitCode === 44) return null;
    if (res.exitCode !== 0) {
      throw new Error(`Remote readFile failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  async readTailLines(
    relPath: string,
    maxLines: number,
  ): Promise<{ lines: string[]; byteSize: number }> {
    const safeLines = Math.max(1, Math.min(5000, Math.floor(maxLines)));
    const cmd = [
      this.remoteTargetExpr(relPath),
      `if [ ! -f "$TARGET" ]; then printf '0\\n'; exit 0; fi`,
      `SZ=$(wc -c < "$TARGET" | tr -d ' \\t')`,
      `printf '%s\\n' "$SZ"`,
      `tail -n ${safeLines} "$TARGET"`,
    ].join("; ");
    const res = await this.runMux(cmd);
    if (res.exitCode !== 0) {
      throw new Error(`Remote readTailLines failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
    const firstNl = res.stdout.indexOf("\n");
    if (firstNl < 0) return { lines: [], byteSize: 0 };
    const byteSize = Number.parseInt(res.stdout.slice(0, firstNl).trim(), 10) || 0;
    const body = res.stdout.slice(firstNl + 1);
    const lines = body.split("\n").filter((l) => l.length > 0);
    return { lines, byteSize };
  }

  async readFromOffset(
    relPath: string,
    byteOffset: number,
  ): Promise<{ chunk: string; nextOffset: number }> {
    const safeOffset = Math.max(0, Math.floor(byteOffset));
    const cmd = [
      this.remoteTargetExpr(relPath),
      `if [ ! -f "$TARGET" ]; then printf '0\\n'; exit 0; fi`,
      `SZ=$(wc -c < "$TARGET" | tr -d ' \\t')`,
      `printf '%s\\n' "$SZ"`,
      `if [ "$SZ" -gt ${safeOffset} ]; then tail -c +$((${safeOffset} + 1)) "$TARGET"; elif [ "$SZ" -lt ${safeOffset} ]; then cat "$TARGET"; fi`,
    ].join("; ");
    const res = await this.runMux(cmd);
    if (res.exitCode !== 0) {
      throw new Error(`Remote readFromOffset failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
    const firstNl = res.stdout.indexOf("\n");
    if (firstNl < 0) return { chunk: "", nextOffset: safeOffset };
    const nextOffset = Number.parseInt(res.stdout.slice(0, firstNl).trim(), 10) || 0;
    const chunk = res.stdout.slice(firstNl + 1);
    return { chunk, nextOffset };
  }

  async writeFileAtomic(relPath: string, content: string, mode?: number): Promise<void> {
    const chmodPart =
      mode !== undefined ? `chmod ${mode.toString(8)} "$TMP"; ` : "";
    const rand = crypto.randomUUID().slice(0, 8);
    const cmd = [
      this.remoteTargetExpr(relPath),
      `mkdir -p "$(dirname "$TARGET")"`,
      `TMP="$TARGET.tmp.$$.${rand}"`,
      `cat > "$TMP"`,
      `${chmodPart}mv -f "$TMP" "$TARGET"`,
    ].join("; ");
    const res = await this.runMux(cmd, { stdin: content });
    if (res.exitCode !== 0) {
      throw new Error(`Remote writeFileAtomic failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  async appendLine(relPath: string, line: string): Promise<void> {
    const cmd = [
      this.remoteTargetExpr(relPath),
      `mkdir -p "$(dirname "$TARGET")"`,
      `cat >> "$TARGET"`,
    ].join("; ");
    const res = await this.runMux(cmd, { stdin: `${line}\n` });
    if (res.exitCode !== 0) {
      throw new Error(`Remote appendLine failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  async listDir(relPath: string): Promise<string[]> {
    const cmd = [
      this.remoteTargetExpr(relPath),
      `if [ ! -d "$TARGET" ]; then exit 0; fi`,
      `ls -1A "$TARGET"`,
    ].join("; ");
    const res = await this.runMux(cmd);
    if (res.exitCode !== 0) {
      throw new Error(`Remote listDir failed (${res.exitCode}): ${res.stderr.trim()}`);
    }
    return res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
  }

  async execScript(relScriptPath: string, options: ExecOptions = {}): Promise<ExecResult> {
    const envPrefix = buildSafeEnvPrefix(options.env);
    const cwdPrefix = options.cwd ? `cd ${shellQuote(options.cwd)} && ` : "";
    const cmd = [
      this.remoteTargetExpr(relScriptPath),
      `if [ ! -f "$TARGET" ]; then printf 'Script not found: %s\\n' "$TARGET" >&2; exit 127; fi`,
      `${cwdPrefix}${envPrefix}/bin/sh "$TARGET"`,
    ].join("; ");
    return this.runMux(cmd, options);
  }

  async execCommand(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const envPrefix = buildSafeEnvPrefix(options.env);
    const cwdPrefix = options.cwd ? `cd ${shellQuote(options.cwd)} && ` : "";
    const cmd = `${cwdPrefix}${envPrefix}/bin/sh -c ${shellQuote(command)}`;
    return this.runMux(cmd, options);
  }

  /**
   * Opens one long-lived SSH exec channel running a zero-install inline POSIX sh watcher.
   * Fingerprints manifest.json, state/, work/events.jsonl, and inbox.jsonl via POSIX `ls -ln`
   * and emits single-word change tokens whenever anything changes.
   */
  watchApp(
    appId: string,
    onChange: (change: AppWatchChange) => void,
    onError?: (error: Error) => void,
  ): WatchHandle {
    assertSafeId(appId, "appId");
    let stopped = false;
    let watchProc: ReturnType<typeof Bun.spawn> | null = null;

    const watcherScript = [
      `${this.remoteBaseExpr()}`,
      `APP="$BASE/apps/"${shellQuote(appId)}`,
      `sig_cksum() { if [ -f "$1" ]; then cksum "$1" 2>/dev/null; else printf 'missing'; fi; }`,
      `sig_size() { if [ -f "$1" ]; then wc -c < "$1" 2>/dev/null | tr -d ' \\t'; else printf '0'; fi; }`,
      `sig_state() { if [ -d "$1" ]; then (cd "$1" 2>/dev/null && for f in *.json; do [ -f "$f" ] && cksum "$f" 2>/dev/null; done) | tr '\\n' '|'; else printf 'missing'; fi; }`,
      `LM=""; LS=""; LE=""; LI=""; LA=""; LPI=""; LPC=""`,
      `while true; do`,
      `  CM=$(sig_cksum "$APP/manifest.json")`,
      `  CS=$(sig_state "$APP/state")`,
      `  CE=$(sig_size "$APP/work/events.jsonl")`,
      `  CI=$(sig_size "$APP/inbox.jsonl")`,
      `  CA=$(sig_cksum "$APP/work/activity.json")`,
      `  CPI=$(sig_size "$APP/presenter_inbox.jsonl")`,
      `  CPC=$(sig_size "$APP/presenter_chat.jsonl")`,
      `  if [ "$CM" != "$LM" ]; then LM="$CM"; printf 'manifest\\n'; fi`,
      `  if [ "$CS" != "$LS" ]; then LS="$CS"; printf 'state\\n'; fi`,
      `  if [ "$CE" != "$LE" ]; then LE="$CE"; printf 'events\\n'; fi`,
      `  if [ "$CI" != "$LI" ]; then LI="$CI"; printf 'inbox\\n'; fi`,
      `  if [ "$CA" != "$LA" ]; then LA="$CA"; printf 'activity\\n'; fi`,
      `  if [ "$CPI" != "$LPI" ]; then LPI="$CPI"; printf 'presenter_inbox\\n'; fi`,
      `  if [ "$CPC" != "$LPC" ]; then LPC="$CPC"; printf 'presenter_chat\\n'; fi`,
      `  sleep 1`,
      `done`,
    ].join("\n");

    const start = async () => {
      try {
        await this.ensureConnected();
        if (stopped) return;
        const args = [
          this.sshBin,
          "-T",
          "-o",
          "ControlMaster=no",
          ...this.baseSshArgs(),
          this.hostTarget,
          "--",
          "/bin/sh",
        ];
        watchProc = Bun.spawn(args, {
          stdin: new TextEncoder().encode(watcherScript),
          stdout: "pipe",
          stderr: "pipe",
        });

        if (watchProc.stdout && typeof watchProc.stdout !== "number") {
          const reader = watchProc.stdout.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const raw of lines) {
              const token = raw.trim() as AppWatchChangeKind;
              if (
                token === "manifest" ||
                token === "state" ||
                token === "events" ||
                token === "inbox" ||
                token === "activity" ||
                token === "presenter_inbox" ||
                token === "presenter_chat" ||
                token === "heartbeat"
              ) {
                onChange({ kind: token });
              }
            }
          }
        }
        const code = await watchProc.exited;
        if (!stopped && code !== 0) {
          onError?.(new Error(`Remote watcher exited with code ${code}`));
        }
      } catch (err) {
        if (!stopped) {
          onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    void start();

    const handle: WatchHandle = {
      close: () => {
        stopped = true;
        this.watchers.delete(handle);
        try {
          watchProc?.kill("SIGTERM");
        } catch {
          // ignore
        }
      },
    };
    this.watchers.add(handle);
    return handle;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const w of this.watchers) {
      w.close();
    }
    this.watchers.clear();

    if (this.controlSocket) {
      try {
        const exitProc = Bun.spawn(
          [this.sshBin, "-O", "exit", ...this.baseSshArgs(), this.hostTarget],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        await exitProc.exited;
      } catch {
        // ignore
      }
    }
    try {
      this.masterProc?.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.masterProc = null;
    this.notifyConnection(false, "Disconnected");
    if (this.controlDir) {
      await fs.rm(this.controlDir, { recursive: true, force: true }).catch(() => {});
      this.controlDir = null;
      this.controlSocket = null;
    }
  }
}

function buildSafeEnvPrefix(env?: Record<string, string>): string {
  if (!env) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (/^[A-Z_][A-Z0-9_]*$/.test(k)) {
      parts.push(`${k}=${shellQuote(v)}`);
    }
  }
  return parts.length > 0 ? `${parts.join(" ")} ` : "";
}
