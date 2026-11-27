import React, { useEffect, useState } from "react";
import {
  defaultActivityState,
  type CoordinationMode,
  type TargetedResponse,
} from "../shared/schema.ts";
import { ContractDrawer } from "./components/ContractDrawer.tsx";
import { PresenterChatPanel } from "./components/PresenterChatPanel.tsx";
import { RawStreamView } from "./components/RawStreamView.tsx";
import { ScreenRenderer } from "./components/ScreenRenderer.tsx";
import { useBridge } from "./hooks/useBridge.ts";

type PromptTarget = "worker" | "presenter";
type CockpitLayout = "split" | "board" | "chat";

export function App() {
  const bridge = useBridge();
  const [layoutMode, setLayoutMode] = useState<CockpitLayout>("split");
  const [presenterDrawerOpen, setPresenterDrawerOpen] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [promptTarget, setPromptTarget] = useState<PromptTarget>("worker");
  const [promptText, setPromptText] = useState("");
  const [sendingPrompt, setSendingPrompt] = useState(false);
  const [showContract, setShowContract] = useState(false);
  const [showNewModal, setShowNewModal] = useState(false);

  // Multi-aspect targeted responses staged across cards (answer 5 aspects in 5 ways, send as 1 turn!)
  const [stagedResponses, setStagedResponses] = useState<Record<string, TargetedResponse>>({});

  const [newTitle, setNewTitle] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [newMode, setNewMode] = useState<CoordinationMode>("async");
  const [newPrompt, setNewPrompt] = useState("");
  const [creatingApp, setCreatingApp] = useState(false);

  const [seenPresenterCount, setSeenPresenterCount] = useState(0);

  const snapshot = bridge.snapshot;
  const manifest = snapshot?.manifest;
  const activity = snapshot?.activity ?? defaultActivityState();
  const isConnected = bridge.wsConnected && bridge.hostConnected;
  const hasScreen = Boolean(
    snapshot?.screen &&
      snapshot.screen.components.length > 0 &&
      (manifest?.revision ?? 0) > 0,
  );
  const presenterMsgCount = snapshot?.presenterChat.length ?? 0;

  // Reset staged responses & unread cursors when switching apps
  useEffect(() => {
    setStagedResponses({});
    setSeenPresenterCount(presenterMsgCount);
  }, [bridge.selectedAppId]);

  useEffect(() => {
    if (presenterDrawerOpen) {
      setSeenPresenterCount(presenterMsgCount);
    }
  }, [presenterDrawerOpen, presenterMsgCount]);

  // Escape closes modals first, then collapses Presenter chat popover
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showNewModal) {
        setShowNewModal(false);
      } else if (showContract) {
        setShowContract(false);
      } else if (presenterDrawerOpen) {
        setPresenterDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showNewModal, showContract, presenterDrawerOpen]);

  const presenterUnread = !presenterDrawerOpen
    ? Math.max(0, presenterMsgCount - seenPresenterCount)
    : 0;

  const workerBusy =
    activity.worker.status === "working" || activity.worker.status === "waiting_sync";
  const presenterBusy =
    activity.presenter.status === "working" || activity.presenter.status === "publishing";

  const stagedList = Object.values(stagedResponses);

  const stageResponse = (resp: TargetedResponse) => {
    setStagedResponses((prev) => ({ ...prev, [resp.id]: resp }));
    setPromptTarget("worker");
  };

  const unstageResponse = (id: string) => {
    setStagedResponses((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleSendSingleResponse = async (resp: TargetedResponse) => {
    if (!bridge.selectedAppId || !isConnected) return;
    setSendingPrompt(true);
    try {
      const res = await bridge.sendTargetedResponses(bridge.selectedAppId, [resp]);
      if (res.ok) unstageResponse(resp.id);
    } finally {
      setSendingPrompt(false);
    }
  };

  const handleDispatchStaged = async (extraNote?: string) => {
    if (!bridge.selectedAppId || !isConnected || stagedList.length === 0) return;
    setSendingPrompt(true);
    try {
      const res = await bridge.sendTargetedResponses(
        bridge.selectedAppId,
        stagedList,
        extraNote?.trim() || undefined,
      );
      if (res.ok) {
        setStagedResponses({});
        if (extraNote !== undefined) setPromptText("");
      }
    } finally {
      setSendingPrompt(false);
    }
  };

  const handleSendPrompt = async (overrideText?: string, forceTarget?: PromptTarget) => {
    const text = (overrideText ?? promptText).trim();
    const target = forceTarget ?? promptTarget;
    if (!isConnected) return;

    // If sending to Worker while responses are staged, bundle them into ONE crisp structured turn!
    if (target === "worker" && bridge.selectedAppId && stagedList.length > 0 && !overrideText) {
      await handleDispatchStaged(text);
      return;
    }

    if (!text) return;

    setSendingPrompt(true);
    try {
      if (!bridge.selectedAppId) {
        const res = await bridge.createApp({
          title: text.slice(0, 48),
          mode: "async",
          initialPrompt: target === "worker" ? text : undefined,
        });
        if (res.ok && target === "presenter" && res.appId) {
          await bridge.sendPresenterPrompt(res.appId, text);
          setPresenterDrawerOpen(true);
        }
        if (res.ok && !overrideText) setPromptText("");
      } else if (target === "presenter") {
        const res = await bridge.sendPresenterPrompt(bridge.selectedAppId, text);
        setPresenterDrawerOpen(true);
        if (res.ok && !overrideText) setPromptText("");
      } else {
        const res = await bridge.sendPrompt(bridge.selectedAppId, text);
        if (res.ok && !overrideText) setPromptText("");
      }
    } finally {
      setSendingPrompt(false);
    }
  };

  const handleCreateApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setCreatingApp(true);
    try {
      const res = await bridge.createApp({
        title: newTitle.trim(),
        mode: newMode,
        workspaceCwd: newCwd.trim() || undefined,
        initialPrompt: newPrompt.trim() || undefined,
      });
      if (res.ok) {
        setShowNewModal(false);
        setNewTitle("");
        setNewCwd("");
        setNewPrompt("");
      }
    } finally {
      setCreatingApp(false);
    }
  };

  const workerStatusLabel =
    activity.worker.status === "working"
      ? "BUSY"
      : activity.worker.status === "waiting_sync"
        ? "SYNC WAIT"
        : activity.worker.status === "error"
          ? "ERROR"
          : "IDLE";

  const presenterStatusLabel =
    activity.presenter.status === "working"
      ? "BUSY"
      : activity.presenter.status === "publishing"
        ? "PUBLISHING"
        : activity.presenter.status === "error"
          ? "ERROR"
          : "IDLE";

  const showBoard = hasScreen && layoutMode !== "chat";
  const showChat = !hasScreen || layoutMode !== "board";

  return (
    <div className="bios-shell">
      {/* Single Minimalist BIOS Top Bar */}
      <header className="bios-topbar">
        <div className="bios-topbar-left">
          <span className="bios-brand">AOSSH</span>
          <span className="bios-host" title={bridge.targetLabel}>
            {bridge.targetLabel.replace(/^ssh:\/\//i, "")}
          </span>
          {manifest && (
            <>
              <span className="bios-divider">/</span>
              <span className="bios-app-title">{manifest.title}</span>
              <span className="bios-rev-chip">
                {manifest.revision === 0 ? "CHAT" : `REV ${manifest.revision}`}
              </span>
            </>
          )}
        </div>

        <div className="bios-topbar-right">
          {/* Two clean Agent Busy Indicators: Worker & Presenter */}
          {manifest && (
            <div className="bios-status-pair">
              <div className="bios-agent-group">
                <button
                  type="button"
                  className={`bios-agent-pill ${
                    workerBusy
                      ? "busy-worker"
                      : activity.worker.status === "error"
                        ? "err"
                        : "idle"
                  }`}
                  title={activity.worker.detail ?? "Worker status"}
                  onClick={() => {
                    if (hasScreen && layoutMode === "board") setLayoutMode("split");
                  }}
                >
                  <span className={workerBusy ? "bios-blink" : ""}>●</span>
                  <span>WORKER</span>
                  <span className="bios-pill-state">{workerStatusLabel}</span>
                  {workerBusy && activity.worker.detail && (
                    <span className="bios-pill-detail">{activity.worker.detail}</span>
                  )}
                </button>
                {workerBusy && bridge.agentAttached && (
                  <button
                    type="button"
                    className="bios-stop-btn"
                    disabled={!isConnected}
                    onClick={() => void bridge.abortAgent(manifest.appId, "worker")}
                    title="Abort current Worker turn and running command"
                  >
                    Stop
                  </button>
                )}
              </div>

              <div className="bios-agent-group">
                <button
                  type="button"
                  className={`bios-agent-pill ${
                    presenterBusy
                      ? "busy-presenter"
                      : activity.presenter.status === "error"
                        ? "err"
                        : "idle"
                  }`}
                  title={activity.presenter.detail ?? "Presenter status"}
                  onClick={() => {
                    setPresenterDrawerOpen((o) => !o);
                    setPromptTarget("presenter");
                  }}
                >
                  <span className={presenterBusy ? "bios-blink" : ""}>●</span>
                  <span>PRESENTER</span>
                  <span className="bios-pill-state">{presenterStatusLabel}</span>
                  {presenterBusy && activity.presenter.detail && (
                    <span className="bios-pill-detail">{activity.presenter.detail}</span>
                  )}
                </button>
                {presenterBusy && bridge.agentAttached && (
                  <button
                    type="button"
                    className="bios-stop-btn"
                    disabled={!isConnected}
                    onClick={() => void bridge.abortAgent(manifest.appId, "presenter")}
                    title="Abort current Presenter turn"
                  >
                    Stop
                  </button>
                )}
              </div>
            </div>
          )}

          {/* View Switcher (only appears once Presenter has earned >= 1 card) */}
          {hasScreen && (
            <div className="bios-seg">
              <button
                className={`bios-btn ${layoutMode === "split" ? "active" : ""}`}
                onClick={() => setLayoutMode("split")}
              >
                Split
              </button>
              <button
                className={`bios-btn ${layoutMode === "board" ? "active" : ""}`}
                onClick={() => setLayoutMode("board")}
              >
                Board
              </button>
              <button
                className={`bios-btn ${layoutMode === "chat" ? "active" : ""}`}
                onClick={() => setLayoutMode("chat")}
              >
                Chat
              </button>
            </div>
          )}

          {/* Async / Sync Coordination Toggle */}
          {manifest && (
            <div className="bios-seg">
              <button
                className={`bios-btn ${manifest.mode === "async" ? "active" : ""}`}
                disabled={!isConnected}
                onClick={() => void bridge.setMode(manifest.appId, "async")}
              >
                Async
              </button>
              <button
                className={`bios-btn ${manifest.mode === "sync" ? "active" : ""}`}
                disabled={!isConnected}
                onClick={() => void bridge.setMode(manifest.appId, "sync")}
              >
                Sync
              </button>
            </div>
          )}

          {manifest && bridge.agentAttached && (
            <button
              className="bios-btn"
              disabled={!isConnected || presenterBusy}
              onClick={() => void bridge.triggerPresenterSync(manifest.appId)}
              title="Ask Presenter to review the latest work and add or update earned cards"
            >
              Sync UI
            </button>
          )}

          {snapshot && (
            <button
              className="bios-btn"
              onClick={() => setShowContract(true)}
              title="Inspect Contract, Pi telemetry, and Learned Attention Profile"
            >
              Profile
            </button>
          )}

          <span className={`bios-link-badge ${isConnected ? "ok" : "err"}`}>
            {isConnected ? "LIVE" : "OFFLINE"}
          </span>
        </div>
      </header>

      {/* Main Split: Quiet BIOS Sidebar + Progressive Viewport */}
      <div className="bios-body">
        <aside className="bios-sidebar">
          <div className="bios-sidebar-top">
            <span className="bios-sidebar-label">THREADS</span>
            <button
              className="bios-btn bios-btn-accent"
              disabled={!isConnected}
              onClick={() => setShowNewModal(true)}
            >
              + New
            </button>
          </div>

          <div className="bios-app-list">
            {bridge.apps.length === 0 ? (
              <div className="bios-empty-list">
                No threads yet. Type a prompt below or click + New.
              </div>
            ) : (
              bridge.apps.map((app) => (
                <button
                  key={app.appId}
                  className={`bios-app-item ${bridge.selectedAppId === app.appId ? "active" : ""}`}
                  onClick={() => bridge.selectApp(app.appId)}
                >
                  <div className="bios-app-name">{app.title}</div>
                  <div className="bios-app-meta">
                    <span>{app.revision === 0 ? "CHAT" : `REV ${app.revision}`}</span>
                    <span>{app.mode.toUpperCase()}</span>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="bios-sidebar-foot">
            <div title={bridge.agentProvider}>
              {bridge.agentAttached ? (bridge.agentProvider ?? "Agents attached") : "External agents"}
            </div>
          </div>
        </aside>

        {/* Center Column: Alerts + Progressive Split Cockpit + Isolated Presenter Popover + Dock */}
        <main className="bios-main">
          {!isConnected && (
            <div className="bios-alert err">
              Disconnected — displaying stale data. Actions disabled; mutations never auto-retry.
              {bridge.connectionDetail ? ` (${bridge.connectionDetail})` : ""}
            </div>
          )}

          {snapshot?.revisionError && (
            <div className="bios-alert warn">
              Malformed revision {manifest?.revision}: {snapshot.revisionError}.{" "}
              {snapshot.screen ? "Keeping last valid board." : "Showing chat."}
            </div>
          )}

          {bridge.errorBanner && <div className="bios-alert err">{bridge.errorBanner}</div>}

          {/* Primary Progressive Viewport */}
          <div className="bios-viewport-wrap">
            <div className={`cockpit-split ${showBoard && showChat ? "dual" : "single"}`}>
              {showBoard && snapshot?.screen && (
                <div className="cockpit-board-pane">
                  <ScreenRenderer
                    key={`${manifest?.appId ?? ""}-rev-${manifest?.revision ?? 0}`}
                    screen={snapshot.screen}
                    contract={snapshot.contract}
                    state={snapshot.state}
                    events={snapshot.events}
                    revision={manifest?.revision ?? 0}
                    disabled={!isConnected}
                    pendingActions={bridge.pendingActions}
                    stagedResponses={stagedResponses}
                    onStageResponse={stageResponse}
                    onUnstageResponse={unstageResponse}
                    onSendSingleResponse={handleSendSingleResponse}
                    onInvokeAction={async (action, payload) => {
                      if (!manifest) return;
                      await bridge.invokeAction(manifest.appId, manifest.revision, action, payload);
                    }}
                  />
                </div>
              )}

              {showChat && (
                <div className={`cockpit-chat-pane ${showBoard ? "companion" : "solo"}`}>
                  <RawStreamView
                    events={snapshot?.events ?? []}
                    revision={manifest?.revision ?? 0}
                    hasAgent={bridge.agentAttached}
                    workerBusy={workerBusy}
                    compact={showBoard}
                  />
                </div>
              )}
            </div>

            {/* Bottom Popover Drawer for Isolated Direct Presenter Chat */}
            {presenterDrawerOpen && snapshot && (
              <div className={`bios-popover ${drawerExpanded ? "expanded" : ""}`}>
                <div className="bios-popover-head">
                  <div className="bios-popover-tabs">
                    <span className="bios-popover-tab active-cyan">
                      <span className={presenterBusy ? "bios-txt-cyan bios-blink" : ""}>●</span>
                      <span>Presenter Chat (UI-Only · Never Interrupts Worker)</span>
                    </span>
                  </div>

                  <div className="bios-popover-actions">
                    <button
                      type="button"
                      className="bios-btn"
                      onClick={() => setDrawerExpanded((e) => !e)}
                    >
                      {drawerExpanded ? "Compact" : "Expand"}
                    </button>
                    <button
                      type="button"
                      className="bios-btn"
                      onClick={() => {
                        setPresenterDrawerOpen(false);
                        setPromptTarget("worker");
                      }}
                    >
                      Hide
                    </button>
                  </div>
                </div>

                <div className="bios-popover-body">
                  <PresenterChatPanel messages={snapshot.presenterChat} activity={activity} />
                </div>
              </div>
            )}
          </div>

          {/* Last Action Output Strip */}
          {bridge.lastActionResult && (
            <div className={`bios-toast ${bridge.lastActionResult.ok ? "ok" : "err"}`}>
              <div className="bios-toast-head">
                <span>
                  {bridge.lastActionResult.action} —{" "}
                  {bridge.lastActionResult.ok ? "completed" : "failed"}
                  {bridge.lastActionResult.staleRevision ? " (stale revision)" : ""}
                  {bridge.lastActionResult.message ? `: ${bridge.lastActionResult.message}` : ""}
                </span>
                <button className="bios-btn" onClick={bridge.clearActionResult}>
                  Dismiss
                </button>
              </div>
              {(bridge.lastActionResult.stdout || bridge.lastActionResult.stderr) && (
                <pre className="bios-pre">
                  {bridge.lastActionResult.stdout}
                  {bridge.lastActionResult.stderr}
                </pre>
              )}
            </div>
          )}

          {/* Staged Multi-Aspect Responses Tray */}
          {stagedList.length > 0 && (
            <div className="bios-staged-tray">
              <div className="bios-staged-chips">
                <span className="bios-staged-label">
                  STAGED ({stagedList.length})
                </span>
                {stagedList.map((item) => (
                  <span key={item.id} className="bios-staged-chip">
                    <span className="bios-staged-aspect">{item.aspect}</span>
                    <span className="bios-staged-text">
                      {item.title.slice(0, 28)}
                      {item.choiceLabel ? ` → ${item.choiceLabel}` : ""}
                      {item.note ? ` · "${item.note.slice(0, 24)}"` : ""}
                    </span>
                    <button
                      type="button"
                      className="bios-staged-x"
                      onClick={() => unstageResponse(item.id)}
                      title="Remove staged response"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="bios-staged-actions">
                <button
                  type="button"
                  className="bios-btn"
                  onClick={() => setStagedResponses({})}
                >
                  Clear
                </button>
                <button
                  type="button"
                  className="bios-btn bios-btn-accent"
                  disabled={!isConnected || sendingPrompt}
                  onClick={() => void handleDispatchStaged(promptText)}
                >
                  Send {stagedList.length} {stagedList.length === 1 ? "Response" : "Responses"}
                </button>
              </div>
            </div>
          )}

          {/* Unified Bottom BIOS Command Bar */}
          <form
            className={`bios-dock ${promptTarget === "presenter" ? "mode-presenter" : "mode-worker"}`}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendPrompt();
            }}
          >
            <div className="bios-dock-toggles">
              <button
                type="button"
                className={`bios-dock-tab ${promptTarget === "worker" ? "selected" : ""}`}
                onClick={() => {
                  setPromptTarget("worker");
                  setPresenterDrawerOpen(false);
                }}
                title="Target Worker (sends engineering prompts & staged card responses)"
              >
                <span className={workerBusy ? "bios-txt-yellow bios-blink" : "bios-txt-muted"}>
                  ●
                </span>
                <span>Worker</span>
              </button>

              <button
                type="button"
                className={`bios-dock-tab ${promptTarget === "presenter" ? "selected-cyan" : ""}`}
                onClick={() => {
                  setPromptTarget("presenter");
                  setPresenterDrawerOpen((o) => !o);
                }}
                title="Toggle isolated Presenter direct chat (shape presentation & attention preferences without interrupting Worker)"
              >
                <span className={presenterBusy ? "bios-txt-cyan bios-blink" : "bios-txt-muted"}>
                  ●
                </span>
                <span>Presenter</span>
                {presenterUnread > 0 && (
                  <span className="bios-unread-badge cyan">
                    {presenterUnread > 99 ? "99+" : presenterUnread}
                  </span>
                )}
                <span className="bios-caret">{presenterDrawerOpen ? "▾" : "▴"}</span>
              </button>
            </div>

            <textarea
              className="bios-prompt-input"
              rows={1}
              disabled={!isConnected || sendingPrompt}
              placeholder={
                promptTarget === "presenter"
                  ? "Direct to Presenter (how to prioritize/show info — Worker won't see this)..."
                  : stagedList.length > 0
                    ? `Optional overall note to send with ${stagedList.length} staged response${stagedList.length === 1 ? "" : "s"} (or press Enter)...`
                    : manifest
                      ? `Message Worker for "${manifest.title}"...`
                      : "Type a prompt to start a new thread..."
              }
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendPrompt();
                }
              }}
            />

            <button
              className={`bios-btn ${promptTarget === "presenter" ? "bios-btn-cyan" : "bios-btn-accent"}`}
              type="submit"
              disabled={
                !isConnected ||
                sendingPrompt ||
                (!promptText.trim() && !(promptTarget === "worker" && stagedList.length > 0))
              }
            >
              {sendingPrompt
                ? "Sending"
                : promptTarget === "worker" && stagedList.length > 0
                  ? `Send (${stagedList.length})`
                  : "Send"}
            </button>
          </form>
        </main>
      </div>

      {/* Contract & Attention Profile Inspector */}
      {showContract && snapshot && (
        <ContractDrawer
          snapshot={snapshot}
          onSaveProjectTemplate={
            manifest && isConnected
              ? async () => {
                  await bridge.saveProjectTemplate(manifest.appId);
                }
              : undefined
          }
          onClose={() => setShowContract(false)}
        />
      )}

      {/* New Thread Dialog */}
      {showNewModal && (
        <div className="bios-modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form
            className="bios-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateApp}
          >
            <div className="bios-modal-head">
              <div>
                <div className="bios-modal-title">New Thread</div>
                <div className="bios-modal-sub">
                  Starts in clean Pi chat; inherits workspace attention preferences
                </div>
              </div>
              <button
                type="button"
                className="bios-btn"
                onClick={() => setShowNewModal(false)}
              >
                Close
              </button>
            </div>

            <div className="bios-modal-body">
              <div className="bios-field">
                <label>Title *</label>
                <input
                  className="bios-input"
                  required
                  placeholder="e.g. Auth Middleware Audit"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </div>

              <div className="bios-field">
                <label>Workspace Directory on Target Host (optional)</label>
                <input
                  className="bios-input"
                  placeholder="/path/to/project"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                />
              </div>

              <div className="bios-field">
                <label>Coordination Mode</label>
                <select
                  className="bios-input"
                  value={newMode}
                  onChange={(e) => setNewMode(e.target.value as CoordinationMode)}
                >
                  <option value="async">Async (parallel Worker + Presenter)</option>
                  <option value="sync">Sync (barrier-synced Presenter after turns)</option>
                </select>
              </div>

              <div className="bios-field">
                <label>Initial Prompt (optional)</label>
                <textarea
                  className="bios-input"
                  rows={3}
                  placeholder="What should the Worker start working on?"
                  value={newPrompt}
                  onChange={(e) => setNewPrompt(e.target.value)}
                />
              </div>

              <div className="bios-modal-actions">
                <button
                  type="button"
                  className="bios-btn"
                  onClick={() => setShowNewModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="bios-btn bios-btn-accent"
                  disabled={creatingApp || !newTitle.trim()}
                >
                  {creatingApp ? "Creating..." : "Create Thread"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
