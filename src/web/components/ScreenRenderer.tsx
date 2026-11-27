import React, { useMemo, useState } from "react";
import { getByPath, resolveBinding } from "../../shared/bindings.ts";
import type {
  ActionButtonItem,
  Contract,
  FormField,
  Screen,
  ScreenNode,
  TargetedResponse,
  Tone,
  WorkEvent,
} from "../../shared/schema.ts";
import { MarkdownView } from "./MarkdownView.tsx";

interface ScreenRendererProps {
  screen: Screen;
  contract: Contract | null;
  state: Record<string, unknown>;
  events: WorkEvent[];
  revision: number;
  disabled: boolean;
  pendingActions: Record<string, boolean>;
  onInvokeAction: (action: string, payload?: unknown) => Promise<void>;
  stagedResponses?: Record<string, TargetedResponse>;
  onStageResponse?: (resp: TargetedResponse) => void;
  onUnstageResponse?: (id: string) => void;
  onSendSingleResponse?: (resp: TargetedResponse) => Promise<void>;
}

interface ConfirmRequest {
  message: string;
  action: string;
  payload?: unknown;
}

function toneButtonClass(tone?: Tone): string {
  switch (tone) {
    case "primary":
      return "p-btn p-btn-primary";
    case "danger":
      return "p-btn p-btn-danger";
    case "success":
      return "p-btn p-btn-success";
    case "warning":
      return "p-btn p-btn-warning";
    default:
      return "p-btn";
  }
}

function statusTagClass(stateVal: string): string {
  switch (stateVal.toLowerCase()) {
    case "success":
    case "ready":
    case "ok":
    case "healthy":
    case "active":
    case "atomic":
      return "p-tag p-tag-success";
    case "running":
    case "thinking":
    case "info":
      return "p-tag p-tag-info";
    case "warning":
    case "waiting":
    case "stale":
      return "p-tag p-tag-warning";
    case "error":
    case "failed":
    case "danger":
      return "p-tag p-tag-danger";
    default:
      return "p-tag";
  }
}

export function ScreenRenderer({
  screen,
  contract,
  state,
  events,
  disabled,
  pendingActions,
  onInvokeAction,
  stagedResponses = {},
  onStageResponse,
  onUnstageResponse,
  onSendSingleResponse,
}: ScreenRendererProps) {
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);

  const actionDefs = useMemo(() => {
    const map = new Map<string, { confirm?: string }>();
    for (const a of contract?.actions ?? []) {
      map.set(a.name, { confirm: a.confirm });
    }
    return map;
  }, [contract]);

  const requestAction = (action: string, payload?: unknown, inlineConfirm?: string) => {
    if (disabled) return;
    const confirmMsg = inlineConfirm ?? actionDefs.get(action)?.confirm;
    if (confirmMsg) {
      setConfirmReq({ message: confirmMsg, action, payload });
      return;
    }
    void onInvokeAction(action, payload);
  };

  return (
    <div className="presenter-canvas">
      <div className="p-stack">
        <header className="p-doc-header">
          <h2 className="p-doc-title">{screen.title}</h2>
          {screen.subtitle && <p className="p-doc-subtitle">{screen.subtitle}</p>}
        </header>

        {screen.components.map((node, idx) => (
          <NodeView
            key={node.id ?? `${node.type}-${idx}`}
            node={node}
            state={state}
            events={events}
            disabled={disabled}
            pendingActions={pendingActions}
            onRequestAction={requestAction}
            stagedResponses={stagedResponses}
            onStageResponse={onStageResponse}
            onUnstageResponse={onUnstageResponse}
            onSendSingleResponse={onSendSingleResponse}
          />
        ))}
      </div>

      {confirmReq && (
        <div className="p-modal-backdrop" onClick={() => setConfirmReq(null)}>
          <div className="p-modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="p-card-title" style={{ fontSize: 15 }}>
              Confirm Action
            </h3>
            <p className="p-card-desc">{confirmReq.message}</p>
            <div className="p-modal-actions">
              <button className="p-btn" onClick={() => setConfirmReq(null)}>
                Cancel
              </button>
              <button
                className="p-btn p-btn-primary"
                onClick={() => {
                  const req = confirmReq;
                  setConfirmReq(null);
                  void onInvokeAction(req.action, req.payload);
                }}
              >
                Confirm &amp; Run
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface NodeViewProps {
  node: ScreenNode;
  state: Record<string, unknown>;
  events: WorkEvent[];
  disabled: boolean;
  pendingActions: Record<string, boolean>;
  onRequestAction: (action: string, payload?: unknown, confirm?: string) => void;
  stagedResponses: Record<string, TargetedResponse>;
  onStageResponse?: (resp: TargetedResponse) => void;
  onUnstageResponse?: (id: string) => void;
  onSendSingleResponse?: (resp: TargetedResponse) => Promise<void>;
}

function NodeView(props: NodeViewProps) {
  const { node, state, events, disabled, pendingActions, onRequestAction } = props;
  switch (node.type) {
    case "section":
      return <SectionNodeView {...props} node={node} />;

    case "grid":
      return (
        <div className={`p-grid cols-${node.columns ?? 2}`}>
          {node.children.map((child, idx) => (
            <NodeView key={child.id ?? `${child.type}-${idx}`} {...props} node={child} />
          ))}
        </div>
      );

    case "row":
      return (
        <div className="p-row">
          {node.children.map((child, idx) => (
            <NodeView key={child.id ?? `${child.type}-${idx}`} {...props} node={child} />
          ))}
        </div>
      );

    case "tabs":
      return <TabsNodeView {...props} node={node} />;

    case "status": {
      const bound = node.data ? getByPath(state, node.data) : undefined;
      const boundObj =
        typeof bound === "object" && bound !== null
          ? (bound as Record<string, unknown>)
          : undefined;
      const stateStr = String(
        resolveBinding(node.state, state) ??
          boundObj?.state ??
          (typeof bound === "string" ? bound : "idle"),
      );
      const detail =
        resolveBinding(node.detail, state) ?? boundObj?.detail ?? boundObj?.message;
      const badge = resolveBinding(node.badge, state) ?? boundObj?.badge;
      return (
        <div className="p-card">
          <div className="p-card-header">
            <span className="p-eyebrow">{node.label ?? "Status"}</span>
            <span className={statusTagClass(stateStr)}>
              <span className="p-dot" />
              {badge ? String(badge) : stateStr}
            </span>
          </div>
          {detail !== undefined && detail !== null && (
            <p className="p-card-desc">{String(detail)}</p>
          )}
        </div>
      );
    }

    case "metric": {
      const bound = node.data ? getByPath(state, node.data) : undefined;
      const boundObj =
        typeof bound === "object" && bound !== null
          ? (bound as Record<string, unknown>)
          : undefined;
      const rawVal =
        node.value !== undefined
          ? resolveBinding(node.value, state)
          : boundObj
            ? boundObj.value
            : bound;
      const delta =
        node.delta !== undefined
          ? resolveBinding(node.delta, state)
          : boundObj?.delta;
      const unit = node.unit ?? (typeof boundObj?.unit === "string" ? boundObj.unit : undefined);
      const toneClass = node.tone ? `p-tone-${node.tone}` : "";
      const displayText = rawVal === undefined || rawVal === null ? "—" : String(rawVal);
      const isCompact = displayText.length > 10;

      return (
        <div className="p-card">
          <div className="p-eyebrow">{node.label}</div>
          <div className={`p-metric-value ${isCompact ? "compact" : ""} ${toneClass}`}>
            <span>{displayText}</span>
            {unit && <span className="p-metric-unit">{unit}</span>}
          </div>
          {delta !== undefined && delta !== null && (
            <div className={`p-metric-delta ${node.trend ?? ""}`}>{String(delta)}</div>
          )}
        </div>
      );
    }

    case "progress": {
      const bound = node.data ? getByPath(state, node.data) : undefined;
      const boundObj =
        typeof bound === "object" && bound !== null
          ? (bound as Record<string, unknown>)
          : undefined;
      const current = Number(
        resolveBinding(node.current, state) ?? boundObj?.current ?? 0,
      );
      const total = Number(
        resolveBinding(node.total, state) ?? boundObj?.total ?? 100,
      );
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((current / total) * 100))) : 0;
      const statusStr = String(
        resolveBinding(node.status, state) ?? boundObj?.status ?? "running",
      );
      const detail = resolveBinding(node.detail, state) ?? boundObj?.detail;

      return (
        <div className="p-card">
          <div className="p-card-header">
            <h4 className="p-card-title">{node.label ?? "Progress"}</h4>
            <span className={statusTagClass(statusStr)}>{pct}%</span>
          </div>
          <div className="p-progress-track">
            <div className={`p-progress-fill ${statusStr}`} style={{ width: `${pct}%` }} />
          </div>
          <div className="p-progress-meta">
            <span>{detail ? String(detail) : `${current} / ${total}`}</span>
            <span>
              {current} / {total}
            </span>
          </div>
        </div>
      );
    }

    case "checklist": {
      const raw = getByPath(state, node.data);
      const items = Array.isArray(raw)
        ? (raw as Array<Record<string, unknown>>)
        : [];
      const isPending = node.toggleAction ? Boolean(pendingActions[node.toggleAction]) : false;

      return (
        <div className="p-card">
          {node.label && (
            <div className="p-card-header">
              <h4 className="p-card-title">{node.label}</h4>
              <span className="p-tag">
                {items.filter((i) => Boolean(i.complete)).length} / {items.length}
              </span>
            </div>
          )}
          {items.length === 0 ? (
            <p className="p-card-desc">{node.emptyText ?? "No items yet."}</p>
          ) : (
            <div className="p-checklist">
              {items.map((item, idx) => {
                const id = String(item.id ?? idx);
                const label = String(item.label ?? item.name ?? id);
                const complete = Boolean(item.complete);
                const note = item.note ? String(item.note) : undefined;
                const badge = item.badge ? String(item.badge) : undefined;
                const interactive = Boolean(node.toggleAction) && !disabled && !isPending;
                return (
                  <div
                    key={id}
                    className={`p-checklist-row ${interactive ? "interactive" : ""}`}
                    onClick={() => {
                      if (interactive && node.toggleAction) {
                        onRequestAction(node.toggleAction, {
                          ...item,
                          id,
                          label,
                          complete: !complete,
                        });
                      }
                    }}
                  >
                    <span className={`p-check-box ${complete ? "done" : ""}`}>
                      {complete ? "✓" : ""}
                    </span>
                    <div className="p-checklist-content">
                      <div className="p-checklist-top">
                        <span className={`p-checklist-label ${complete ? "done" : ""}`}>
                          {label}
                        </span>
                        {badge && <span className="p-tag">{badge}</span>}
                      </div>
                      {note && <div className="p-checklist-note">{note}</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    case "table": {
      const raw = getByPath(state, node.data);
      const rows = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
      return (
        <div className="p-card">
          {node.label && (
            <div className="p-card-header">
              <h4 className="p-card-title">{node.label}</h4>
              <span className="p-tag">{rows.length} rows</span>
            </div>
          )}
          {rows.length === 0 ? (
            <p className="p-card-desc">{node.emptyText ?? "No rows to display."}</p>
          ) : (
            <div className="p-table-wrap">
              <table className="p-table">
                <thead>
                  <tr>
                    {node.columns.map((col) => (
                      <th key={col.key} style={{ textAlign: col.align ?? "left" }}>
                        {col.label}
                      </th>
                    ))}
                    {node.rowActions && node.rowActions.length > 0 && (
                      <th style={{ textAlign: "right" }}>Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, rIdx) => (
                    <tr key={String(row.id ?? rIdx)}>
                      {node.columns.map((col) => {
                        const val = getByPath(row, col.key);
                        const str = val === undefined || val === null ? "—" : String(val);
                        return (
                          <td key={col.key} style={{ textAlign: col.align ?? "left" }}>
                            {col.kind === "code" ? (
                              <span className="p-cell-code">{str}</span>
                            ) : col.kind === "badge" ? (
                              <span className={statusTagClass(str)}>{str}</span>
                            ) : col.kind === "number" ? (
                              <span className="p-cell-num">{str}</span>
                            ) : (
                              str
                            )}
                          </td>
                        );
                      })}
                      {node.rowActions && node.rowActions.length > 0 && (
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <div className="p-inline-actions">
                            {node.rowActions.map((ra, aIdx) => (
                              <button
                                key={`${ra.action}-${aIdx}`}
                                className={`${toneButtonClass(ra.tone)} p-btn-sm`}
                                disabled={disabled || Boolean(pendingActions[ra.action])}
                                onClick={() =>
                                  onRequestAction(
                                    ra.action,
                                    ra.payloadKey ? getByPath(row, ra.payloadKey) : row,
                                    ra.confirm,
                                  )
                                }
                              >
                                {pendingActions[ra.action] ? "Running..." : ra.label}
                              </button>
                            ))}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      );
    }

    case "form":
      return (
        <FormNodeView
          node={node}
          state={state}
          disabled={disabled}
          pending={Boolean(pendingActions[node.action])}
          onRequestAction={onRequestAction}
        />
      );

    case "action": {
      const isDisabled =
        disabled ||
        Boolean(pendingActions[node.action]) ||
        Boolean(node.disabledData && getByPath(state, node.disabledData));
      return (
        <div className="p-card">
          <div className="p-card-header">
            <div>
              <h4 className="p-card-title">{node.label}</h4>
              {node.description && <p className="p-card-desc">{node.description}</p>}
            </div>
            <button
              className={toneButtonClass(node.tone)}
              disabled={isDisabled}
              onClick={() => onRequestAction(node.action, node.payload, node.confirm)}
            >
              {pendingActions[node.action] ? "Running..." : node.label}
            </button>
          </div>
        </div>
      );
    }

    case "action_bar":
      return (
        <div className="p-card">
          {node.label && <h4 className="p-card-title">{node.label}</h4>}
          <div className="p-action-bar">
            {node.actions.map((item: ActionButtonItem, idx: number) => {
              const isDisabled =
                disabled ||
                Boolean(pendingActions[item.action]) ||
                Boolean(item.disabledData && getByPath(state, item.disabledData));
              return (
                <button
                  key={`${item.action}-${idx}`}
                  className={toneButtonClass(item.tone)}
                  disabled={isDisabled}
                  onClick={() => onRequestAction(item.action, item.payload, item.confirm)}
                >
                  {pendingActions[item.action] ? "Running..." : item.label}
                </button>
              );
            })}
          </div>
        </div>
      );

    case "log": {
      const maxLines = node.maxLines ?? 150;
      let lines: string[] = [];
      if (node.source === "events" || !node.data) {
        lines = events.slice(-maxLines).map((e) => {
          const ts = e.ts.slice(11, 19);
          if (e.type === "command_start") return `[${ts}] $ ${e.command}`;
          if (e.type === "command_output") return e.chunk.trimEnd();
          if (e.type === "command_end") return `[${ts}] (exit ${e.exitCode}, ${e.durationMs}ms)`;
          if (e.type === "op_call") return `[${ts}] op ${e.op} (rev ${e.revision}) ok=${e.ok}`;
          if (e.type === "op_fallback") return `[${ts}] fallback ${e.op}: ${e.reason}`;
          if (e.type === "action_run") return `[${ts}] action ${e.action}: ${e.summary ?? ""}`;
          if (e.type === "presenter_status") return `[${ts}] presenter: ${e.message}`;
          if (e.type === "system") return `[${ts}] ${e.message}`;
          if (e.type === "user_prompt") return `[${ts}] user: ${e.text}`;
          return `[${ts}] ${e.type}`;
        });
      } else {
        const raw = getByPath(state, node.data);
        if (Array.isArray(raw)) lines = raw.slice(-maxLines).map(String);
        else if (typeof raw === "string") lines = raw.split("\n").slice(-maxLines);
      }

      return (
        <div className="p-card">
          {node.label && (
            <div className="p-card-header">
              <h4 className="p-card-title">{node.label}</h4>
              <span className="p-tag">{lines.length} lines</span>
            </div>
          )}
          <div className="p-log-box">
            {lines.length > 0 ? lines.join("\n") : "No log output yet."}
          </div>
        </div>
      );
    }

    case "markdown": {
      const bound = node.data ? getByPath(state, node.data) : undefined;
      const content =
        node.content !== undefined
          ? resolveBinding(node.content, state)
          : bound;
      return (
        <div className="p-card">
          {node.label && <h4 className="p-card-title">{node.label}</h4>}
          <MarkdownView content={typeof content === "string" ? content : String(content ?? "")} />
        </div>
      );
    }

    case "brief":
      return <BriefNodeView node={node} state={state} />;

    case "triage_list":
      return <TriageListNodeView {...props} node={node} />;

    case "decision_list":
      return <DecisionListNodeView {...props} node={node} />;

    case "blast_radius":
      return <BlastRadiusNodeView {...props} node={node} />;
  }
}

function SectionNodeView(
  props: NodeViewProps & { node: Extract<ScreenNode, { type: "section" }> },
) {
  const { node } = props;
  const [collapsed, setCollapsed] = useState(Boolean(node.defaultCollapsed));
  return (
    <section className="p-section">
      {(node.title || node.description) && (
        <div
          className={`p-section-head ${node.collapsible ? "collapsible" : ""}`}
          onClick={() => {
            if (node.collapsible) setCollapsed((c) => !c);
          }}
        >
          <div>
            {node.title && <h3 className="p-section-title">{node.title}</h3>}
            {node.description && <p className="p-card-desc">{node.description}</p>}
          </div>
          {node.collapsible && (
            <span className="p-tag">{collapsed ? "Expand" : "Collapse"}</span>
          )}
        </div>
      )}
      {!collapsed && (
        <div className="p-section-body">
          {node.children.map((child, idx) => (
            <NodeView key={child.id ?? `${child.type}-${idx}`} {...props} node={child} />
          ))}
        </div>
      )}
    </section>
  );
}

function TabsNodeView(
  props: NodeViewProps & { node: Extract<ScreenNode, { type: "tabs" }> },
) {
  const { node, state } = props;
  const [activeId, setActiveId] = useState(node.defaultTab ?? node.tabs[0]?.id ?? "");
  const activeTab = node.tabs.find((t) => t.id === activeId) ?? node.tabs[0];

  return (
    <div className="p-tabs-wrap">
      <div className="p-tabs-bar">
        {node.tabs.map((tab) => {
          const badgeVal =
            tab.badge !== undefined ? resolveBinding(tab.badge, state) : undefined;
          return (
            <button
              key={tab.id}
              className={`p-tab-btn ${tab.id === activeTab?.id ? "active" : ""}`}
              onClick={() => setActiveId(tab.id)}
            >
              <span>{tab.label}</span>
              {badgeVal !== undefined && badgeVal !== null && (
                <span className="p-tag">{String(badgeVal)}</span>
              )}
            </button>
          );
        })}
      </div>
      {activeTab && (
        <div className="p-tabs-panel">
          {activeTab.children.map((child, idx) => (
            <NodeView key={child.id ?? `${child.type}-${idx}`} {...props} node={child} />
          ))}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   OPINIONATED ATTENTION-FIRST PRIMITIVES
   ========================================================================== */

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  breaking: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function severityTone(sev: string): string {
  switch (sev.toLowerCase()) {
    case "critical":
    case "breaking":
      return "danger";
    case "high":
      return "warning";
    case "medium":
      return "info";
    default:
      return "neutral";
  }
}

function rootStateKey(dataPath?: string): string | undefined {
  if (!dataPath) return undefined;
  const first = dataPath.split(".")[0]?.trim();
  return first || undefined;
}

function BriefNodeView({
  node,
  state,
}: {
  node: Extract<ScreenNode, { type: "brief" }>;
  state: Record<string, unknown>;
}) {
  const bound = node.data ? getByPath(state, node.data) : undefined;
  const boundObj =
    typeof bound === "object" && bound !== null ? (bound as Record<string, unknown>) : undefined;
  const headline = String(
    resolveBinding(node.headline, state) ?? boundObj?.headline ?? boundObj?.summary ?? "",
  );
  const statusVal = resolveBinding(node.status, state) ?? boundObj?.status;
  const nextStep = resolveBinding(node.nextStep, state) ?? boundObj?.nextStep;
  const rawBullets = resolveBinding(node.bullets, state) ?? boundObj?.bullets;
  const bullets = Array.isArray(rawBullets) ? rawBullets : [];

  return (
    <div className="p-card p-brief">
      <div className="p-card-header">
        <span className="p-eyebrow">{node.label ?? "TL;DR Brief"}</span>
        {statusVal !== undefined && statusVal !== null && (
          <span className={statusTagClass(String(statusVal))}>
            <span className="p-dot" />
            {String(statusVal)}
          </span>
        )}
      </div>
      {headline && <div className="p-brief-headline">{headline}</div>}
      {bullets.length > 0 && (
        <ul className="p-brief-bullets">
          {bullets.map((b, idx) => {
            if (typeof b === "string") {
              return (
                <li key={idx} className="p-brief-bullet">
                  <span>{b}</span>
                </li>
              );
            }
            const rec = (b ?? {}) as Record<string, unknown>;
            const tag = rec.tag ? String(rec.tag) : undefined;
            const tone = rec.tone ? String(rec.tone) : "default";
            const text = String(rec.text ?? rec.label ?? "");
            return (
              <li key={idx} className="p-brief-bullet">
                {tag && <span className={`p-tag p-tag-${tone}`}>{tag}</span>}
                <span>{text}</span>
              </li>
            );
          })}
        </ul>
      )}
      {nextStep !== undefined && nextStep !== null && String(nextStep).trim() && (
        <div className="p-brief-next">
          <span className="p-eyebrow">Next</span>
          <span>{String(nextStep)}</span>
        </div>
      )}
    </div>
  );
}

function TriageListNodeView({
  node,
  state,
  disabled,
  stagedResponses,
  onStageResponse,
  onUnstageResponse,
  onSendSingleResponse,
  onRequestAction,
}: NodeViewProps & { node: Extract<ScreenNode, { type: "triage_list" }> }) {
  const raw = getByPath(state, node.data);
  const rawItems = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [commentOpen, setCommentOpen] = useState<Record<string, boolean>>({});
  const [draftNotes, setDraftNotes] = useState<Record<string, string>>({});

  const category = node.category ?? "general";
  const sKey = rootStateKey(node.data);

  const sortedItems = useMemo(() => {
    return [...rawItems].sort((a, b) => {
      const aDone = ["fixed", "accepted", "dismissed"].includes(String(a.status ?? "")) || Boolean(a.resolved);
      const bDone = ["fixed", "accepted", "dismissed"].includes(String(b.status ?? "")) || Boolean(b.resolved);
      if (aDone !== bDone) return aDone ? 1 : -1;
      const ra = SEVERITY_RANK[String(a.severity ?? "info").toLowerCase()] ?? 4;
      const rb = SEVERITY_RANK[String(b.severity ?? "info").toLowerCase()] ?? 4;
      return ra - rb;
    });
  }, [rawItems]);

  const openCount = sortedItems.filter(
    (i) => !["fixed", "accepted", "dismissed"].includes(String(i.status ?? "")) && !i.resolved,
  ).length;

  const isCriticalCategory = category === "critical" || category === "security";

  return (
    <div className={`p-card ${isCriticalCategory && openCount > 0 ? "p-card-critical" : ""}`}>
      <div className="p-card-header">
        <div className="p-card-title-row">
          <h4 className="p-card-title">{node.label ?? "Attention Items"}</h4>
          <span className={`p-tag ${isCriticalCategory && openCount > 0 ? "p-tag-danger" : ""}`}>
            {openCount} open / {sortedItems.length}
          </span>
        </div>
      </div>

      {sortedItems.length === 0 ? (
        <p className="p-card-desc">{node.emptyText ?? "Nothing flagged here."}</p>
      ) : (
        <div className="p-triage-list">
          {sortedItems.map((item, idx) => {
            const id = String(item.id ?? `${category}-${idx}`);
            const title = String(item.title ?? item.label ?? id);
            const severity = String(item.severity ?? (isCriticalCategory ? "critical" : "medium")).toLowerCase();
            const tone = severityTone(severity);
            const summary = item.summary ? String(item.summary) : undefined;
            const detail = item.detail ? String(item.detail) : undefined;
            const status = String(item.status ?? (item.resolved ? "accepted" : "open")).toLowerCase();
            const isSettled = ["fixed", "accepted", "dismissed"].includes(status) || Boolean(item.resolved);
            const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
            const quickReplies = Array.isArray(item.quickReplies)
              ? (item.quickReplies as Array<{ label: string; value?: string; tone?: Tone }>)
              : [];

            const staged = stagedResponses[id];
            const isExpanded = Boolean(expandedIds[id]);
            const isCommentOpen = Boolean(commentOpen[id]);

            const stageChoice = (choiceVal: string, choiceLbl: string) => {
              const resp: TargetedResponse = {
                id,
                aspect: category,
                title,
                choice: choiceVal,
                choiceLabel: choiceLbl,
                note: draftNotes[id]?.trim() || staged?.note,
                stateKey: sKey,
              };
              if (node.respondAction && !onStageResponse) {
                onRequestAction(node.respondAction, resp);
              } else {
                onStageResponse?.(resp);
              }
            };

            return (
              <div
                key={id}
                className={`p-triage-item rail-${tone} ${isSettled ? "settled" : ""} ${staged ? "staged" : ""}`}
              >
                <div className="p-triage-top">
                  <div className="p-triage-title-wrap">
                    <span className={`p-tag p-tag-${tone}`}>{severity}</span>
                    <span className="p-triage-title">{title}</span>
                    {isSettled && (
                      <span className="p-tag p-tag-success">
                        {item.chosenLabel ? String(item.chosenLabel) : status}
                      </span>
                    )}
                    {staged && <span className="p-tag p-tag-info">STAGED</span>}
                  </div>
                  <div className="p-triage-meta-btns">
                    {detail && (
                      <button
                        type="button"
                        className="p-link-btn"
                        onClick={() => setExpandedIds((p) => ({ ...p, [id]: !p[id] }))}
                      >
                        {isExpanded ? "Hide details" : "Details"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="p-link-btn"
                      disabled={disabled}
                      onClick={() => setCommentOpen((p) => ({ ...p, [id]: !p[id] }))}
                    >
                      {isCommentOpen ? "Close" : "Respond"}
                    </button>
                  </div>
                </div>

                {summary && <div className="p-triage-summary">{summary}</div>}

                {tags.length > 0 && (
                  <div className="p-chip-row">
                    {tags.map((t) => (
                      <span key={t} className="p-mini-tag">
                        {t}
                      </span>
                    ))}
                  </div>
                )}

                {isExpanded && detail && (
                  <div className="p-detail-well">
                    <MarkdownView content={detail} />
                  </div>
                )}

                {(!isSettled || staged) && quickReplies.length > 0 && (
                  <div className="p-quick-replies">
                    {quickReplies.map((qr, qIdx) => {
                      const val = qr.value ?? qr.label;
                      const active = staged?.choice === val;
                      return (
                        <button
                          key={`${val}-${qIdx}`}
                          type="button"
                          disabled={disabled}
                          className={`p-btn p-btn-sm ${active ? "p-btn-primary" : qr.tone ? toneButtonClass(qr.tone) : ""}`}
                          onClick={() => {
                            if (active) onUnstageResponse?.(id);
                            else stageChoice(val, qr.label);
                          }}
                        >
                          {active ? `✓ ${qr.label}` : qr.label}
                        </button>
                      );
                    })}
                    {staged && onSendSingleResponse && (
                      <button
                        type="button"
                        disabled={disabled}
                        className="p-link-btn strong"
                        onClick={() => void onSendSingleResponse(staged)}
                      >
                        Send now
                      </button>
                    )}
                  </div>
                )}

                {isCommentOpen && (
                  <div className="p-inline-reply-box">
                    <input
                      className="p-input p-input-sm"
                      type="text"
                      disabled={disabled}
                      placeholder={`Targeted instruction on "${title}"...`}
                      value={draftNotes[id] ?? staged?.note ?? ""}
                      onChange={(e) => setDraftNotes((p) => ({ ...p, [id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const note = (draftNotes[id] ?? "").trim();
                          if (!note && !staged?.choice) return;
                          onStageResponse?.({
                            id,
                            aspect: category,
                            title,
                            choice: staged?.choice,
                            choiceLabel: staged?.choiceLabel,
                            note,
                            stateKey: sKey,
                          });
                          setCommentOpen((p) => ({ ...p, [id]: false }));
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="p-btn p-btn-sm p-btn-primary"
                      disabled={disabled || !(draftNotes[id] ?? "").trim()}
                      onClick={() => {
                        const note = (draftNotes[id] ?? "").trim();
                        if (!note) return;
                        onStageResponse?.({
                          id,
                          aspect: category,
                          title,
                          choice: staged?.choice,
                          choiceLabel: staged?.choiceLabel,
                          note,
                          stateKey: sKey,
                        });
                        setCommentOpen((p) => ({ ...p, [id]: false }));
                      }}
                    >
                      Stage
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DecisionListNodeView({
  node,
  state,
  disabled,
  stagedResponses,
  onStageResponse,
  onUnstageResponse,
  onSendSingleResponse,
}: NodeViewProps & { node: Extract<ScreenNode, { type: "decision_list" }> }) {
  const raw = getByPath(state, node.data);
  const items = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  const [notes, setNotes] = useState<Record<string, string>>({});
  const sKey = rootStateKey(node.data);

  const openItems = items.filter((d) => !d.resolved);
  const recommendable = openItems.filter((d) => typeof d.recommendation === "string" && d.recommendation);

  const stageAllRecommended = () => {
    for (const d of recommendable) {
      const id = String(d.id);
      const question = String(d.question ?? id);
      const recVal = String(d.recommendation);
      const opts = Array.isArray(d.options)
        ? (d.options as Array<{ value: string; label: string }>)
        : [];
      const match = opts.find((o) => o.value === recVal);
      onStageResponse?.({
        id,
        aspect: "decision",
        title: question,
        choice: recVal,
        choiceLabel: match?.label ?? recVal,
        note: notes[id]?.trim() || undefined,
        stateKey: sKey,
      });
    }
  };

  return (
    <div className="p-card p-card-decisions">
      <div className="p-card-header">
        <div className="p-card-title-row">
          <h4 className="p-card-title">{node.label ?? "Decisions Needed"}</h4>
          <span className={`p-tag ${openItems.length > 0 ? "p-tag-warning" : "p-tag-success"}`}>
            {openItems.length > 0 ? `${openItems.length} pending` : "All resolved"}
          </span>
        </div>
        {recommendable.length > 0 && onStageResponse && (
          <button
            type="button"
            className="p-btn p-btn-sm"
            disabled={disabled}
            onClick={stageAllRecommended}
            title="Stage the Worker's recommended options so you can review & send in one click"
          >
            Stage recommended ({recommendable.length})
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <p className="p-card-desc">{node.emptyText ?? "No pending decisions."}</p>
      ) : (
        <div className="p-decision-list">
          {items.map((item, idx) => {
            const id = String(item.id ?? `dec-${idx}`);
            const question = String(item.question ?? item.title ?? id);
            const context = item.context ? String(item.context) : undefined;
            const urgency = String(item.urgency ?? "recommended").toLowerCase();
            const recVal = item.recommendation ? String(item.recommendation) : undefined;
            const resolved = Boolean(item.resolved);
            const allowNote = item.allowNote !== false;
            const rawOpts = Array.isArray(item.options) ? item.options : [];
            const options = rawOpts.map((o) =>
              typeof o === "string"
                ? { value: o, label: o, hint: undefined }
                : {
                    value: String((o as Record<string, unknown>).value ?? (o as Record<string, unknown>).label ?? ""),
                    label: String((o as Record<string, unknown>).label ?? (o as Record<string, unknown>).value ?? ""),
                    hint: (o as Record<string, unknown>).hint
                      ? String((o as Record<string, unknown>).hint)
                      : undefined,
                  },
            );
            const staged = stagedResponses[id];

            return (
              <div
                key={id}
                className={`p-decision-card ${resolved ? "settled" : ""} ${staged ? "staged" : ""}`}
              >
                <div className="p-decision-head">
                  <span className="p-decision-question">{question}</span>
                  <div className="p-card-title-row">
                    {resolved ? (
                      <span className="p-tag p-tag-success">
                        ✓ {String(item.chosenLabel ?? item.chosenValue ?? "Answered")}
                      </span>
                    ) : (
                      <span
                        className={`p-tag ${
                          urgency === "blocking"
                            ? "p-tag-danger"
                            : urgency === "recommended"
                              ? "p-tag-warning"
                              : ""
                        }`}
                      >
                        {urgency}
                      </span>
                    )}
                    {staged && <span className="p-tag p-tag-info">STAGED</span>}
                  </div>
                </div>

                {context && <div className="p-triage-summary">{context}</div>}

                {!resolved && options.length > 0 && (
                  <div className="p-option-grid">
                    {options.map((opt) => {
                      const active = staged?.choice === opt.value;
                      const isRec = recVal === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={disabled}
                          className={`p-option-tile ${active ? "selected" : ""}`}
                          onClick={() => {
                            if (active) {
                              onUnstageResponse?.(id);
                            } else {
                              onStageResponse?.({
                                id,
                                aspect: "decision",
                                title: question,
                                choice: opt.value,
                                choiceLabel: opt.label,
                                note: notes[id]?.trim() || staged?.note,
                                stateKey: sKey,
                              });
                            }
                          }}
                        >
                          <div className="p-option-top">
                            <span className="p-option-label">
                              {active ? `✓ ${opt.label}` : opt.label}
                            </span>
                            {isRec && <span className="p-mini-tag rec">REC</span>}
                          </div>
                          {opt.hint && <div className="p-option-hint">{opt.hint}</div>}
                        </button>
                      );
                    })}
                  </div>
                )}

                {!resolved && allowNote && (
                  <div className="p-decision-note-row">
                    <input
                      className="p-input p-input-sm"
                      type="text"
                      disabled={disabled}
                      placeholder="Optional nuance or custom answer..."
                      value={notes[id] ?? staged?.note ?? ""}
                      onChange={(e) => {
                        const val = e.target.value;
                        setNotes((p) => ({ ...p, [id]: val }));
                        if (staged) {
                          onStageResponse?.({
                            ...staged,
                            note: val.trim() || undefined,
                          });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const noteVal = (notes[id] ?? "").trim();
                          if (!noteVal) return;
                          onStageResponse?.({
                            id,
                            aspect: "decision",
                            title: question,
                            choice: staged?.choice,
                            choiceLabel: staged?.choiceLabel,
                            note: noteVal,
                            stateKey: sKey,
                          });
                        }
                      }}
                    />
                    {!staged && (notes[id] ?? "").trim() && (
                      <button
                        type="button"
                        className="p-btn p-btn-sm"
                        disabled={disabled}
                        onClick={() => {
                          const noteVal = (notes[id] ?? "").trim();
                          if (!noteVal) return;
                          onStageResponse?.({
                            id,
                            aspect: "decision",
                            title: question,
                            note: noteVal,
                            stateKey: sKey,
                          });
                        }}
                      >
                        Stage
                      </button>
                    )}
                    {staged && onSendSingleResponse && (
                      <button
                        type="button"
                        className="p-btn p-btn-sm p-btn-primary"
                        disabled={disabled}
                        onClick={() => void onSendSingleResponse(staged)}
                      >
                        Send now
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function BlastRadiusNodeView({
  node,
  state,
  disabled,
  stagedResponses,
  onStageResponse,
  onUnstageResponse,
}: NodeViewProps & { node: Extract<ScreenNode, { type: "blast_radius" }> }) {
  const raw = getByPath(state, node.data);
  const isObj = typeof raw === "object" && raw !== null && !Array.isArray(raw);
  const summary = isObj && (raw as Record<string, unknown>).summary
    ? String((raw as Record<string, unknown>).summary)
    : undefined;
  const rawEntries = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>)
    : isObj && Array.isArray((raw as Record<string, unknown>).entries)
      ? ((raw as Record<string, unknown>).entries as Array<Record<string, unknown>>)
      : [];

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [replyOpen, setReplyOpen] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const sKey = rootStateKey(node.data);

  const sorted = useMemo(() => {
    return [...rawEntries].sort((a, b) => {
      const ra = SEVERITY_RANK[String(a.impact ?? "low").toLowerCase()] ?? 3;
      const rb = SEVERITY_RANK[String(b.impact ?? "low").toLowerCase()] ?? 3;
      return ra - rb;
    });
  }, [rawEntries]);

  return (
    <div className="p-card">
      <div className="p-card-header">
        <div className="p-card-title-row">
          <h4 className="p-card-title">{node.label ?? "Blast Radius & Impact"}</h4>
          <span className="p-tag">{sorted.length} areas</span>
        </div>
      </div>
      {summary && <p className="p-card-desc">{summary}</p>}

      {sorted.length === 0 ? (
        <p className="p-card-desc">{node.emptyText ?? "No cross-cutting changes recorded."}</p>
      ) : (
        <div className="p-blast-list">
          {sorted.map((entry, idx) => {
            const id = String(entry.id ?? `br-${idx}`);
            const area = String(entry.area ?? entry.module ?? entry.path ?? id);
            const impact = String(entry.impact ?? "medium").toLowerCase();
            const tone = severityTone(impact);
            const change = String(entry.change ?? entry.summary ?? "");
            const affects = Array.isArray(entry.affects) ? entry.affects.map(String) : [];
            const detail = entry.detail ? String(entry.detail) : undefined;
            const verified = entry.verified;
            const staged = stagedResponses[id];

            return (
              <div key={id} className={`p-blast-row rail-${tone} ${staged ? "staged" : ""}`}>
                <div className="p-triage-top">
                  <div className="p-triage-title-wrap">
                    <span className={`p-tag p-tag-${tone}`}>{impact}</span>
                    <span className="p-cell-code">{area}</span>
                    {verified === true && <span className="p-tag p-tag-success">verified</span>}
                    {verified === false && <span className="p-tag p-tag-warning">unverified</span>}
                    {staged && <span className="p-tag p-tag-info">STAGED</span>}
                  </div>
                  <div className="p-triage-meta-btns">
                    {detail && (
                      <button
                        type="button"
                        className="p-link-btn"
                        onClick={() => setExpanded((p) => ({ ...p, [id]: !p[id] }))}
                      >
                        {expanded[id] ? "Hide" : "Details"}
                      </button>
                    )}
                    {staged ? (
                      <button
                        type="button"
                        className="p-link-btn"
                        onClick={() => onUnstageResponse?.(id)}
                      >
                        Unstage
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="p-link-btn"
                        disabled={disabled}
                        onClick={() => setReplyOpen((p) => ({ ...p, [id]: !p[id] }))}
                      >
                        {replyOpen[id] ? "Close" : "Respond"}
                      </button>
                    )}
                  </div>
                </div>

                {change && <div className="p-triage-summary">{change}</div>}

                {affects.length > 0 && (
                  <div className="p-chip-row">
                    <span className="p-eyebrow" style={{ fontSize: 10 }}>
                      Affects:
                    </span>
                    {affects.map((a) => (
                      <span key={a} className="p-mini-tag mono">
                        {a}
                      </span>
                    ))}
                  </div>
                )}

                {expanded[id] && detail && (
                  <div className="p-detail-well">
                    <MarkdownView content={detail} />
                  </div>
                )}

                {replyOpen[id] && (
                  <div className="p-inline-reply-box">
                    <input
                      className="p-input p-input-sm"
                      type="text"
                      disabled={disabled}
                      placeholder={`Note / constraint on ${area}...`}
                      value={drafts[id] ?? ""}
                      onChange={(e) => setDrafts((p) => ({ ...p, [id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const note = (drafts[id] ?? "").trim();
                          if (!note) return;
                          onStageResponse?.({
                            id,
                            aspect: "blast_radius",
                            title: area,
                            note,
                            stateKey: sKey,
                          });
                          setReplyOpen((p) => ({ ...p, [id]: false }));
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="p-btn p-btn-sm p-btn-primary"
                      disabled={disabled || !(drafts[id] ?? "").trim()}
                      onClick={() => {
                        const note = (drafts[id] ?? "").trim();
                        if (!note) return;
                        onStageResponse?.({
                          id,
                          aspect: "blast_radius",
                          title: area,
                          note,
                          stateKey: sKey,
                        });
                        setReplyOpen((p) => ({ ...p, [id]: false }));
                      }}
                    >
                      Stage
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function FormNodeView({
  node,
  state,
  disabled,
  pending,
  onRequestAction,
}: {
  node: Extract<ScreenNode, { type: "form" }>;
  state: Record<string, unknown>;
  disabled: boolean;
  pending: boolean;
  onRequestAction: (action: string, payload?: unknown, confirm?: string) => void;
}) {
  const initialFromState = node.data
    ? (getByPath(state, node.data) as Record<string, unknown> | undefined)
    : undefined;

  const buildDefaults = (): Record<string, string | number | boolean> => {
    const out: Record<string, string | number | boolean> = {};
    for (const f of node.fields) {
      const fromState = initialFromState?.[f.name];
      if (fromState !== undefined) {
        out[f.name] = fromState as string | number | boolean;
      } else if (f.defaultValue !== undefined) {
        out[f.name] = f.defaultValue;
      } else if (f.type === "checkbox") {
        out[f.name] = false;
      } else if (f.type === "select" || f.type === "radio") {
        const first = f.options?.[0];
        out[f.name] = typeof first === "string" ? first : (first?.value ?? "");
      } else {
        out[f.name] = "";
      }
    }
    return out;
  };

  const [values, setValues] = useState<Record<string, string | number | boolean>>(buildDefaults);
  const [validationErr, setValidationErr] = useState<string | null>(null);

  const normalizeOptions = (f: FormField) =>
    (f.options ?? []).map((opt) =>
      typeof opt === "string" ? { label: opt, value: opt } : opt,
    );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationErr(null);

    const payload: Record<string, unknown> = {};
    for (const f of node.fields) {
      const raw = values[f.name];
      if (f.required) {
        if (f.type === "checkbox" && raw !== true) {
          setValidationErr(`"${f.label}" is required.`);
          return;
        }
        if (raw === undefined || raw === "") {
          setValidationErr(`"${f.label}" is required.`);
          return;
        }
      }
      if (f.type === "number" && raw !== "") {
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          setValidationErr(`"${f.label}" must be a valid number.`);
          return;
        }
        if (f.min !== undefined && num < f.min) {
          setValidationErr(`"${f.label}" must be at least ${f.min}.`);
          return;
        }
        if (f.max !== undefined && num > f.max) {
          setValidationErr(`"${f.label}" must be at most ${f.max}.`);
          return;
        }
        payload[f.name] = num;
      } else {
        payload[f.name] = raw;
      }
    }

    onRequestAction(node.action, payload);
    if (node.resetOnSubmit) {
      setValues(buildDefaults());
    }
  };

  return (
    <form className="p-card p-form" onSubmit={handleSubmit}>
      {node.label && <h4 className="p-card-title">{node.label}</h4>}
      {node.description && <p className="p-card-desc">{node.description}</p>}

      {node.fields.map((f) => {
        const val = values[f.name];
        return (
          <div key={f.name} className="p-field">
            {f.type !== "checkbox" && (
              <label className="p-field-label">
                {f.label}
                {f.required ? " *" : ""}
              </label>
            )}

            {f.type === "text" && (
              <input
                className="p-input"
                type="text"
                placeholder={f.placeholder}
                value={String(val ?? "")}
                disabled={disabled || pending}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
              />
            )}

            {f.type === "number" && (
              <input
                className="p-input"
                type="number"
                min={f.min}
                max={f.max}
                placeholder={f.placeholder}
                value={String(val ?? "")}
                disabled={disabled || pending}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
              />
            )}

            {f.type === "textarea" && (
              <textarea
                className="p-textarea"
                placeholder={f.placeholder}
                value={String(val ?? "")}
                disabled={disabled || pending}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
              />
            )}

            {f.type === "select" && (
              <select
                className="p-select"
                value={String(val ?? "")}
                disabled={disabled || pending}
                onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.value }))}
              >
                {normalizeOptions(f).map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}

            {f.type === "radio" && (
              <div className="p-radio-group">
                {normalizeOptions(f).map((opt) => (
                  <label key={opt.value} className="p-check-label">
                    <input
                      type="radio"
                      name={`${node.action}_${f.name}`}
                      value={opt.value}
                      checked={String(val) === opt.value}
                      disabled={disabled || pending}
                      onChange={() => setValues((p) => ({ ...p, [f.name]: opt.value }))}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            )}

            {f.type === "checkbox" && (
              <label className="p-check-label">
                <input
                  type="checkbox"
                  checked={Boolean(val)}
                  disabled={disabled || pending}
                  onChange={(e) => setValues((p) => ({ ...p, [f.name]: e.target.checked }))}
                />
                <span>{f.label}</span>
              </label>
            )}

            {f.helpText && <span className="p-field-help">{f.helpText}</span>}
          </div>
        );
      })}

      {validationErr && <div className="p-form-error">{validationErr}</div>}

      <div className="p-form-submit">
        <button className="p-btn p-btn-primary" type="submit" disabled={disabled || pending}>
          {pending ? "Submitting..." : (node.submitLabel ?? "Submit")}
        </button>
      </div>
    </form>
  );
}
