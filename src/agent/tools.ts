import type { AppStore } from "../core/app-store.ts";
import { makeId, shellQuote } from "../shared/validation.ts";

/**
 * Executes workspace commands and file operations through the Transport
 * (so everything runs on the remote SSH machine when connected via SSH, or locally in --local mode).
 * Streams live command_start / command_output / command_end events to work/events.jsonl.
 */
export class WorkspaceToolbox {
  constructor(
    private readonly store: AppStore,
    private readonly appId: string,
    private readonly cwd?: string,
  ) {}

  async runCommand(command: string, timeoutMs = 45_000): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
  }> {
    const commandId = makeId("cmd");
    await this.store.appendEvent(this.appId, {
      type: "command_start",
      commandId,
      command,
      cwd: this.cwd,
    });

    // Batch streaming chunks slightly (~80ms) to avoid hammering SSH with 1-byte appends
    let stdoutBuf = "";
    let stderrBuf = "";
    let flushing = Promise.resolve();

    const flush = (stream: "stdout" | "stderr") => {
      const chunk = stream === "stdout" ? stdoutBuf : stderrBuf;
      if (!chunk) return;
      if (stream === "stdout") stdoutBuf = "";
      else stderrBuf = "";
      flushing = flushing.then(() =>
        this.store
          .appendEvent(this.appId, {
            type: "command_output",
            commandId,
            stream,
            chunk: chunk.slice(0, 8192),
          })
          .then(() => undefined)
          .catch(() => undefined),
      );
    };

    const flushTimer = setInterval(() => {
      flush("stdout");
      flush("stderr");
    }, 120);

    try {
      const res = await this.store.transport.execCommand(command, {
        cwd: this.cwd,
        timeoutMs,
        onStdout: (c) => {
          stdoutBuf += c;
          if (stdoutBuf.length >= 1024) flush("stdout");
        },
        onStderr: (c) => {
          stderrBuf += c;
          if (stderrBuf.length >= 1024) flush("stderr");
        },
      });
      clearInterval(flushTimer);
      flush("stdout");
      flush("stderr");
      await flushing;

      await this.store.appendEvent(this.appId, {
        type: "command_end",
        commandId,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
      });

      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: res.durationMs,
      };
    } catch (err) {
      clearInterval(flushTimer);
      await flushing;
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.appendEvent(this.appId, {
        type: "command_output",
        commandId,
        stream: "stderr",
        chunk: msg,
      });
      await this.store.appendEvent(this.appId, {
        type: "command_end",
        commandId,
        exitCode: 1,
        durationMs: 0,
      });
      return { exitCode: 1, stdout: "", stderr: msg, durationMs: 0 };
    }
  }

  async readWorkspaceFile(filePath: string, maxBytes = 64_000): Promise<string> {
    const cmd = `if [ ! -f ${shellQuote(filePath)} ]; then printf '__AOSSH_ENOENT__'; exit 0; fi; head -c ${Math.floor(maxBytes)} ${shellQuote(filePath)}`;
    const res = await this.store.transport.execCommand(cmd, {
      cwd: this.cwd,
      timeoutMs: 10_000,
    });
    if (res.stdout === "__AOSSH_ENOENT__") {
      throw new Error(`File not found: ${filePath}`);
    }
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed reading ${filePath}`);
    }
    return res.stdout;
  }

  async writeWorkspaceFile(filePath: string, content: string): Promise<void> {
    const rand = crypto.randomUUID().slice(0, 8);
    const cmd = [
      `P=${shellQuote(filePath)}`,
      `mkdir -p "$(dirname "$P")"`,
      `TMP="$P.tmp.$$.${rand}"`,
      `cat > "$TMP"`,
      `mv -f "$TMP" "$P"`,
    ].join("; ");
    const res = await this.store.transport.execCommand(cmd, {
      cwd: this.cwd,
      stdin: content,
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed writing ${filePath}`);
    }
  }

  async listWorkspaceFiles(dirPath = ".", maxDepth = 2): Promise<string[]> {
    const safeDepth = Math.max(1, Math.min(4, Math.floor(maxDepth)));
    const cmd = `find ${shellQuote(dirPath)} -maxdepth ${safeDepth} -not -path '*/.git*' -not -path '*/node_modules*' 2>/dev/null | head -n 120`;
    const res = await this.store.transport.execCommand(cmd, {
      cwd: this.cwd,
      timeoutMs: 10_000,
    });
    return res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
  }
}
