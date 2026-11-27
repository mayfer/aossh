import React, { useEffect, useMemo, useRef } from "react";
import type { WorkEvent } from "../../shared/schema.ts";
import { MarkdownView } from "./MarkdownView.tsx";

interface RawStreamViewProps {
  events: WorkEvent[];
  revision: number;
  hasAgent: boolean;
  onQuickPrompt?: (text: string) => void;
}

type RenderEntry =
  | { kind: "user"; id: string; ts: string; source: string; text: string }
  | { kind: "reasoning"; id: string; ts: string; text: string; done: boolean }
  | { kind: "assistant"; id: string; ts: string; text: string; done: boolean }
  | {
      kind: "command";
      id: string;
      ts: string;
      command: string;
      cwd?: string;
      stdout: string;
      stderr: string;
      exitCode?: number;
      durationMs?: number;
    }
  | {
      kind: "op_call";
      id: string;
      ts: string;
      op: string;
      revision: number;
      args: unknown;
      ok: boolean;
      summary?: string;
    }
  | {
      kind: "op_fallback";
      id: string;
      ts: string;
      op: string;
      fromRevision?: number;
      activeRevision: number;
      args: unknown;
      reason: string;
    }
  | {
      kind: "presenter";
      id: string;
      ts: string;
      phase: string;
      message: string;
      revision?: number;
    }
  | {
      kind: "action_run";
      id: string;
      ts: string;
      action: string;
      revision: number;
      ok: boolean;
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      summary?: string;
    }
  | { kind: "tool"; id: string; ts: string; tool: string; detail: string; ok?: boolean }
  | { kind: "system"; id: string; ts: string; level: string; message: string };

function coalesceEvents(events: WorkEvent[]): RenderEntry[] {
  const entries: RenderEntry[] = [];
  const reasoningByStream = new Map<string, Extract<RenderEntry, { kind: "reasoning" }>>();
  const assistantByStream = new Map<string, Extract<RenderEntry, { kind: "assistant" }>>();
  const commandsById = new Map<string, Extract<RenderEntry, { kind: "command" }>>();

  for (const evt of events) {
    switch (evt.type) {
      case "user_prompt":
        entries.push({
          kind: "user",
          id: evt.id,
          ts: evt.ts,
          source: evt.source,
          text: evt.text,
        });
        break;

      case "worker_reasoning": {
        const existing = reasoningByStream.get(evt.streamId);
        if (existing) {
          existing.text += evt.text;
          if (evt.done) existing.done = true;
        } else {
          const entry: Extract<RenderEntry, { kind: "reasoning" }> = {
            kind: "reasoning",
            id: evt.streamId,
            ts: evt.ts,
            text: evt.text,
            done: Boolean(evt.done),
          };
          reasoningByStream.set(evt.streamId, entry);
          entries.push(entry);
        }
        break;
      }

      case "worker_text": {
        const existing = assistantByStream.get(evt.streamId);
        if (existing) {
          existing.text += evt.text;
          if (evt.done) existing.done = true;
        } else {
          const entry: Extract<RenderEntry, { kind: "assistant" }> = {
            kind: "assistant",
            id: evt.streamId,
            ts: evt.ts,
            text: evt.text,
            done: Boolean(evt.done),
          };
          assistantByStream.set(evt.streamId, entry);
          entries.push(entry);
        }
        break;
      }

      case "command_start": {
        const entry: Extract<RenderEntry, { kind: "command" }> = {
          kind: "command",
          id: evt.commandId,
          ts: evt.ts,
          command: evt.command,
          cwd: evt.cwd,
          stdout: "",
          stderr: "",
        };
        commandsById.set(evt.commandId, entry);
        entries.push(entry);
        break;
      }

      case "command_output": {
        const existing = commandsById.get(evt.commandId);
        if (existing) {
          if (evt.stream === "stdout") existing.stdout += evt.chunk;
          else existing.stderr += evt.chunk;
        }
        break;
      }

      case "command_end": {
        const existing = commandsById.get(evt.commandId);
        if (existing) {
          existing.exitCode = evt.exitCode;
          existing.durationMs = evt.durationMs;
        }
        break;
      }

      case "op_call":
        entries.push({
          kind: "op_call",
          id: evt.id,
          ts: evt.ts,
          op: evt.op,
          revision: evt.revision,
          args: evt.args,
          ok: evt.ok,
          summary: evt.summary,
        });
        break;

      case "op_fallback":
        entries.push({
          kind: "op_fallback",
          id: evt.id,
          ts: evt.ts,
          op: evt.op,
          fromRevision: evt.fromRevision,
          activeRevision: evt.activeRevision,
          args: evt.args,
          reason: evt.reason,
        });
        break;

      case "presenter_status":
        entries.push({
          kind: "presenter",
          id: evt.id,
          ts: evt.ts,
          phase: evt.phase,
          message: evt.message,
          revision: evt.revision,
        });
        break;

      case "action_run":
        entries.push({
          kind: "action_run",
          id: evt.id,
          ts: evt.ts,
          action: evt.action,
          revision: evt.revision,
          ok: evt.ok,
          exitCode: evt.exitCode,
          stdout: evt.stdout,
          stderr: evt.stderr,
          summary: evt.summary,
        });
        break;

      case "tool_call":
        entries.push({
          kind: "tool",
          id: evt.id,
          ts: evt.ts,
          tool: evt.tool,
          detail: evt.argsSummary,
        });
        break;

      case "tool_result":
        entries.push({
          kind: "tool",
          id: evt.id,
          ts: evt.ts,
          tool: evt.tool,
          detail: evt.summary,
          ok: evt.ok,
        });
        break;

      case "system":
        entries.push({
          kind: "system",
          id: evt.id,
          ts: evt.ts,
          level: evt.level,
          message: evt.message,
        });
        break;
    }
  }

  return entries;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function RawStreamView({
  events,
  revision,
  hasAgent,
  onQuickPrompt,
}: RawStreamViewProps) {
  const entries = useMemo(() => coalesceEvents(events), [events]);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [entries.length]);

  const hasNonSystem = entries.some((e) => e.kind !== "system");

  return (
    <div className="raw-stream-canvas">
      <div className="raw-stream-stack">
        {!hasNonSystem && revision === 0 && (
          <div className="raw-empty">
            <div className="raw-empty-badge">REVISION 0 // RAW WORKER STREAM CONSOLE</div>
            <h3>Waiting for Initial Prompt</h3>
            <p>
              No Presenter GUI has been built yet. Every Worker reasoning token, remote command,
              stdout/stderr line, and reply streams here verbatim. As soon as the Presenter
              publishes Revision 1, the workspace renders above in its tailored minimalist GUI.
            </p>
            {onQuickPrompt && (
              <div className="raw-empty-actions">
                <button
                  className="bios-btn bios-btn-primary"
                  onClick={() =>
                    onQuickPrompt(
                      "Inspect this workspace, check project health, and set up a live dashboard",
                    )
                  }
                >
                  [INSPECT WORKSPACE &amp; BUILD COCKPIT]
                </button>
                <button
                  className="bios-btn"
                  onClick={() =>
                    onQuickPrompt(
                      "Audit the environment and present a quick form so I can pick next priorities",
                    )
                  }
                >
                  [AUDIT &amp; ASK PRIORITIES VIA FORM]
                </button>
              </div>
            )}
            {!hasAgent && (
              <p className="raw-empty-note">
                No built-in agent attached — prompts append to inbox.jsonl for external agents.
              </p>
            )}
          </div>
        )}

        {entries.map((entry) => {
          switch (entry.kind) {
            case "user":
              return (
                <div key={entry.id} className="raw-entry user">
                  <div className="raw-entry-head">
                    <span>USER // {entry.source.toUpperCase()}</span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <div className="raw-entry-text">{entry.text}</div>
                </div>
              );

            case "reasoning":
              return (
                <div key={entry.id} className="raw-entry reasoning">
                  <div className="raw-entry-head">
                    <span>
                      WORKER REASONING {!entry.done ? "[STREAMING]" : ""}
                    </span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <div className="raw-entry-text">{entry.text}</div>
                </div>
              );

            case "assistant":
              return (
                <div key={entry.id} className="raw-entry assistant">
                  <div className="raw-entry-head">
                    <span>WORKER {!entry.done ? "[STREAMING]" : ""}</span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <MarkdownView content={entry.text} />
                </div>
              );

            case "command": {
              const done = entry.exitCode !== undefined;
              const ok = entry.exitCode === 0;
              return (
                <div key={entry.id} className="raw-entry command">
                  <div className="raw-cmd-head">
                    <span>$ {entry.command}</span>
                    <span className={`raw-exit ${!done ? "running" : ok ? "ok" : "err"}`}>
                      {!done
                        ? "RUNNING"
                        : `EXIT ${entry.exitCode} · ${entry.durationMs ?? 0}ms`}
                    </span>
                  </div>
                  {(entry.stdout || entry.stderr) && (
                    <pre className="raw-cmd-body">
                      {entry.stdout}
                      {entry.stderr && <span className="raw-stderr">{entry.stderr}</span>}
                    </pre>
                  )}
                </div>
              );
            }

            case "op_call":
              return (
                <div key={entry.id} className="raw-entry meta">
                  <div className="raw-entry-head">
                    <span>
                      UI OP :: {entry.op} [REV {entry.revision}]
                    </span>
                    <span>{entry.ok ? "OK" : "ERR"}</span>
                  </div>
                  <div className="raw-mono-line">
                    {entry.summary ?? JSON.stringify(entry.args)}
                  </div>
                </div>
              );

            case "op_fallback":
              return (
                <div key={entry.id} className="raw-entry fallback">
                  <div className="raw-entry-head">
                    <span>
                      STALE OP RECOVERED :: {entry.op} (REV {entry.fromRevision ?? "?"} -&gt; REV{" "}
                      {entry.activeRevision})
                    </span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <div className="raw-mono-line">{entry.reason}</div>
                  <pre className="raw-cmd-body">{JSON.stringify(entry.args, null, 2)}</pre>
                </div>
              );

            case "presenter":
              return (
                <div key={entry.id} className="raw-entry presenter">
                  <div className="raw-entry-head">
                    <span>
                      PRESENTER :: {entry.phase.toUpperCase()}
                      {entry.revision !== undefined ? ` [REV ${entry.revision}]` : ""}
                    </span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <div className="raw-mono-line">{entry.message}</div>
                </div>
              );

            case "action_run":
              return (
                <div key={entry.id} className="raw-entry command">
                  <div className="raw-cmd-head">
                    <span>
                      GUI ACTION :: {entry.action} [REV {entry.revision}]
                    </span>
                    <span className={`raw-exit ${entry.ok ? "ok" : "err"}`}>
                      {entry.ok ? "OK" : `EXIT ${entry.exitCode ?? 1}`}
                    </span>
                  </div>
                  {(entry.stdout || entry.stderr || entry.summary) && (
                    <pre className="raw-cmd-body">
                      {entry.stdout || entry.summary}
                      {entry.stderr && <span className="raw-stderr">{entry.stderr}</span>}
                    </pre>
                  )}
                </div>
              );

            case "tool":
              return (
                <div key={entry.id} className="raw-entry meta">
                  <div className="raw-entry-head">
                    <span>
                      TOOL {entry.ok === undefined ? "CALL" : "RESULT"} :: {entry.tool}
                    </span>
                    <span>{formatTime(entry.ts)}</span>
                  </div>
                  <div className="raw-mono-line">{entry.detail}</div>
                </div>
              );

            case "system":
              return (
                <div key={entry.id} className="raw-entry system">
                  [{formatTime(entry.ts)}] {entry.message}
                </div>
              );
          }
        })}
        <div ref={endRef} />
      </div>
    </div>
  );
}
