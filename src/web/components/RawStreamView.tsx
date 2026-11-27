import React, { useEffect, useMemo, useRef, useState } from "react";
import type { WorkEvent } from "../../shared/schema.ts";
import { MarkdownView } from "./MarkdownView.tsx";

interface RawStreamViewProps {
  events: WorkEvent[];
  revision: number;
  hasAgent: boolean;
  workerBusy?: boolean;
  compact?: boolean;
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

interface ConversationTurn {
  id: string;
  user?: Extract<RenderEntry, { kind: "user" }>;
  trace: RenderEntry[];
  assistantReplies: Array<Extract<RenderEntry, { kind: "assistant" }>>;
  hasRunningCmd: boolean;
  failedCmds: number;
  cmdCount: number;
  toolCount: number;
  reasoningChars: number;
  totalDurationMs: number;
}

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

function groupIntoTurns(entries: RenderEntry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | null = null;

  const ensureTurn = (id: string): ConversationTurn => {
    if (!current) {
      current = {
        id,
        trace: [],
        assistantReplies: [],
        hasRunningCmd: false,
        failedCmds: 0,
        cmdCount: 0,
        toolCount: 0,
        reasoningChars: 0,
        totalDurationMs: 0,
      };
      turns.push(current);
    }
    return current;
  };

  for (const entry of entries) {
    if (entry.kind === "user") {
      current = {
        id: entry.id,
        user: entry,
        trace: [],
        assistantReplies: [],
        hasRunningCmd: false,
        failedCmds: 0,
        cmdCount: 0,
        toolCount: 0,
        reasoningChars: 0,
        totalDurationMs: 0,
      };
      turns.push(current);
      continue;
    }

    if (entry.kind === "system" && turns.length === 0) {
      // Skip initial system boot notice in clean mode unless expanded in raw mode
      continue;
    }

    const turn = ensureTurn(entry.id);
    if (entry.kind === "assistant") {
      turn.assistantReplies.push(entry);
    } else {
      turn.trace.push(entry);
      if (entry.kind === "command") {
        turn.cmdCount++;
        if (entry.exitCode === undefined) turn.hasRunningCmd = true;
        else if (entry.exitCode !== 0) turn.failedCmds++;
        if (entry.durationMs) turn.totalDurationMs += entry.durationMs;
      } else if (entry.kind === "tool" && entry.ok === undefined) {
        turn.toolCount++;
      } else if (entry.kind === "reasoning") {
        turn.reasoningChars += entry.text.length;
      }
    }
  }

  return turns;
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function describeActiveStep(trace: RenderEntry[]): { title: string; tail?: string } | null {
  for (let i = trace.length - 1; i >= 0; i--) {
    const e = trace[i]!;
    if (e.kind === "command") {
      const combined = (e.stdout + (e.stderr ? `\n${e.stderr}` : "")).trim();
      const tail = combined ? combined.split("\n").slice(-5).join("\n") : undefined;
      return { title: `$ ${e.command}`, tail };
    }
    if (e.kind === "tool") {
      return { title: `${e.tool} ${e.detail.slice(0, 100)}` };
    }
    if (e.kind === "reasoning") {
      const lastLine = e.text.trim().split("\n").pop()?.slice(0, 140);
      return { title: "Thinking...", tail: lastLine };
    }
  }
  return null;
}

function renderTraceItem(entry: RenderEntry) {
  switch (entry.kind) {
    case "reasoning":
      return (
        <div key={entry.id} className="trace-item reasoning">
          <div className="trace-item-head">
            <span>Reasoning {!entry.done ? "(streaming)" : ""}</span>
            <span>{formatTime(entry.ts)}</span>
          </div>
          <div className="trace-item-body">{entry.text}</div>
        </div>
      );

    case "command": {
      const done = entry.exitCode !== undefined;
      const ok = entry.exitCode === 0;
      return (
        <div key={entry.id} className="trace-item command">
          <div className="trace-cmd-head">
            <span className="trace-cmd-text">$ {entry.command}</span>
            <span className={`p-tag ${!done ? "p-tag-info" : ok ? "p-tag-success" : "p-tag-danger"}`}>
              {!done ? "running" : `exit ${entry.exitCode} · ${formatDuration(entry.durationMs ?? 0)}`}
            </span>
          </div>
          {(entry.stdout || entry.stderr) && (
            <pre className="trace-cmd-out">
              {entry.stdout}
              {entry.stderr && <span className="trace-stderr">{entry.stderr}</span>}
            </pre>
          )}
        </div>
      );
    }

    case "tool":
      return (
        <div key={entry.id} className="trace-item meta">
          <div className="trace-item-head">
            <span>
              {entry.tool} {entry.ok === undefined ? "call" : entry.ok ? "ok" : "error"}
            </span>
            <span>{formatTime(entry.ts)}</span>
          </div>
          <div className="trace-mono">{entry.detail}</div>
        </div>
      );

    case "op_call":
      return (
        <div key={entry.id} className="trace-item meta">
          <div className="trace-item-head">
            <span>
              ui op · {entry.op} (rev {entry.revision})
            </span>
            <span>{entry.ok ? "ok" : "err"}</span>
          </div>
          <div className="trace-mono">{entry.summary ?? JSON.stringify(entry.args)}</div>
        </div>
      );

    case "op_fallback":
      return (
        <div key={entry.id} className="trace-item warn">
          <div className="trace-item-head">
            <span>
              stale op recovered · {entry.op} (rev {entry.fromRevision ?? "?"} -&gt; {entry.activeRevision})
            </span>
            <span>{formatTime(entry.ts)}</span>
          </div>
          <div className="trace-mono">{entry.reason}</div>
        </div>
      );

    case "action_run":
      return (
        <div key={entry.id} className="trace-item command">
          <div className="trace-cmd-head">
            <span className="trace-cmd-text">action · {entry.action}</span>
            <span className={`p-tag ${entry.ok ? "p-tag-success" : "p-tag-danger"}`}>
              {entry.ok ? "ok" : `exit ${entry.exitCode ?? 1}`}
            </span>
          </div>
          {(entry.stdout || entry.stderr || entry.summary) && (
            <pre className="trace-cmd-out">
              {entry.stdout || entry.summary}
              {entry.stderr && <span className="trace-stderr">{entry.stderr}</span>}
            </pre>
          )}
        </div>
      );

    case "presenter":
      return (
        <div key={entry.id} className="trace-item presenter">
          <div className="trace-item-head">
            <span>
              presenter · {entry.phase}
              {entry.revision !== undefined ? ` (rev ${entry.revision})` : ""}
            </span>
            <span>{formatTime(entry.ts)}</span>
          </div>
          <div className="trace-mono">{entry.message}</div>
        </div>
      );

    case "system":
      return (
        <div key={entry.id} className={`trace-item ${entry.level === "error" ? "warn" : "meta"}`}>
          <div className="trace-mono">
            [{formatTime(entry.ts)}] {entry.message}
          </div>
        </div>
      );

    default:
      return null;
  }
}

export function RawStreamView({
  events,
  revision,
  hasAgent,
  workerBusy = false,
  compact = false,
}: RawStreamViewProps) {
  const [viewMode, setViewMode] = useState<"clean" | "raw">("clean");
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const entries = useMemo(() => coalesceEvents(events), [events]);
  const turns = useMemo(() => groupIntoTurns(entries), [entries]);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [entries.length]);

  const hasConversation = turns.length > 0;

  return (
    <div className={`chat-canvas ${compact ? "compact" : ""}`}>
      <div className="chat-header-bar">
        <span className="p-eyebrow">
          {revision === 0 ? "Conversation · Rev 0" : `Conversation · Live Stream`}
        </span>
        <div className="chat-mode-switch">
          <button
            type="button"
            className={`chat-mode-btn ${viewMode === "clean" ? "active" : ""}`}
            onClick={() => setViewMode("clean")}
          >
            Clean
          </button>
          <button
            type="button"
            className={`chat-mode-btn ${viewMode === "raw" ? "active" : ""}`}
            onClick={() => setViewMode("raw")}
          >
            Raw ({entries.length})
          </button>
        </div>
      </div>

      <div className="chat-stack">
        {!hasConversation && viewMode === "clean" && (
          <div className="chat-empty-card">
            <div className="p-eyebrow">READY</div>
            <h3 className="chat-empty-title">Start working normally</h3>
            <p className="p-card-desc">
              Chat directly with your Pi Worker over SSH. Work traces stay neatly collapsed by
              default, and the Presenter will only add targeted attention cards (critical risks,
              decisions, blast radius) once real complexity earns them.
            </p>
            {!hasAgent && (
              <p className="p-field-help">
                No built-in agent attached — prompts append to inbox.jsonl for external agents.
              </p>
            )}
          </div>
        )}

        {viewMode === "clean"
          ? turns.map((turn, idx) => {
              const isLatest = idx === turns.length - 1;
              const isTurnActive =
                isLatest &&
                (workerBusy ||
                  turn.hasRunningCmd ||
                  turn.assistantReplies.some((a) => !a.done));
              const isExpanded = Boolean(expandedTraces[turn.id]);
              const activeStep = isTurnActive ? describeActiveStep(turn.trace) : null;

              const traceParts: string[] = [];
              if (turn.cmdCount > 0) {
                traceParts.push(
                  `${turn.cmdCount} ${turn.cmdCount === 1 ? "cmd" : "cmds"}${
                    turn.failedCmds > 0 ? ` (${turn.failedCmds} failed)` : ""
                  }`,
                );
              }
              if (turn.toolCount > 0) {
                traceParts.push(`${turn.toolCount} ${turn.toolCount === 1 ? "tool" : "tools"}`);
              }
              if (turn.reasoningChars > 0) {
                const k =
                  turn.reasoningChars >= 1000
                    ? `${(turn.reasoningChars / 1000).toFixed(1)}k`
                    : `${turn.reasoningChars}`;
                traceParts.push(`${k} reasoning`);
              }
              if (turn.totalDurationMs > 0) {
                traceParts.push(formatDuration(turn.totalDurationMs));
              }

              return (
                <div key={turn.id} className="chat-turn">
                  {turn.user && (
                    <div className="chat-user-card">
                      <div className="chat-card-meta">
                        <span className="p-eyebrow">
                          {turn.user.source === "form"
                            ? "You · Targeted Response"
                            : turn.user.source === "action"
                              ? "You · Action"
                              : "You"}
                        </span>
                        <span className="chat-ts">{formatTime(turn.user.ts)}</span>
                      </div>
                      <div className="chat-user-text">{turn.user.text}</div>
                    </div>
                  )}

                  {turn.trace.length > 0 && (
                    <div className="chat-trace-wrap">
                      <button
                        type="button"
                        className={`chat-trace-toggle ${turn.failedCmds > 0 ? "has-err" : ""}`}
                        onClick={() =>
                          setExpandedTraces((p) => ({ ...p, [turn.id]: !p[turn.id] }))
                        }
                      >
                        <span className="chat-trace-left">
                          <span>{isExpanded ? "▾" : "▸"}</span>
                          <span>
                            {isTurnActive ? "Working" : "Work trace"}
                            {traceParts.length > 0 ? ` · ${traceParts.join(" · ")}` : ` · ${turn.trace.length} events`}
                          </span>
                        </span>
                        <span className="chat-ts">{isExpanded ? "Hide" : "Inspect"}</span>
                      </button>

                      {!isExpanded && isTurnActive && activeStep && (
                        <div className="chat-live-ticker">
                          <div className="chat-live-title">{activeStep.title}</div>
                          {activeStep.tail && (
                            <pre className="chat-live-tail">{activeStep.tail}</pre>
                          )}
                        </div>
                      )}

                      {isExpanded && (
                        <div className="chat-trace-body">
                          {turn.trace.map((item) => renderTraceItem(item))}
                        </div>
                      )}
                    </div>
                  )}

                  {turn.assistantReplies.map((reply) => (
                    <div key={reply.id} className="chat-worker-card">
                      <div className="chat-card-meta">
                        <span className="p-eyebrow">
                          Worker {!reply.done ? "· Streaming" : ""}
                        </span>
                        <span className="chat-ts">{formatTime(reply.ts)}</span>
                      </div>
                      <MarkdownView content={reply.text} />
                    </div>
                  ))}
                </div>
              );
            })
          : entries.map((entry) => {
              if (entry.kind === "user") {
                return (
                  <div key={entry.id} className="chat-user-card">
                    <div className="chat-card-meta">
                      <span className="p-eyebrow">USER · {entry.source}</span>
                      <span className="chat-ts">{formatTime(entry.ts)}</span>
                    </div>
                    <div className="chat-user-text">{entry.text}</div>
                  </div>
                );
              }
              if (entry.kind === "assistant") {
                return (
                  <div key={entry.id} className="chat-worker-card">
                    <div className="chat-card-meta">
                      <span className="p-eyebrow">WORKER {!entry.done ? "· STREAMING" : ""}</span>
                      <span className="chat-ts">{formatTime(entry.ts)}</span>
                    </div>
                    <MarkdownView content={entry.text} />
                  </div>
                );
              }
              return renderTraceItem(entry);
            })}
        <div ref={endRef} />
      </div>
    </div>
  );
}
