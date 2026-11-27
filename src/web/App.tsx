import React, { useEffect, useState } from "react";
import { defaultActivityState, type CoordinationMode } from "../shared/schema.ts";
import { ContractDrawer } from "./components/ContractDrawer.tsx";
import { PresenterChatPanel } from "./components/PresenterChatPanel.tsx";
import { RawStreamView } from "./components/RawStreamView.tsx";
import { ScreenRenderer } from "./components/ScreenRenderer.tsx";
import { useBridge } from "./hooks/useBridge.ts";

type StreamDrawerTab = "closed" | "worker" | "presenter";
type PromptTarget = "worker" | "presenter";

export function App() {
  const bridge = useBridge();
  const [drawerTab, setDrawerTab] = useState<StreamDrawerTab>("closed");
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [promptTarget, setPromptTarget] = useState<PromptTarget>("worker");
  const [promptText, setPromptText] = useState("");
  const [sendingPrompt, setSendingPrompt] = useState(false);
  const [showContract, setShowContract] = useState(false);
  const [showNewModal, setShowNewModal] = useState(false);

  const [newTitle, setNewTitle] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [newMode, setNewMode] = useState<CoordinationMode>("async");
  const [newPrompt, setNewPrompt] = useState("");
  const [creatingApp, setCreatingApp] = useState(false);

  const [seenWorkerCount, setSeenWorkerCount] = useState(0);
  const [seenPresenterCount, setSeenPresenterCount] = useState(0);

  const snapshot = bridge.snapshot;
  const manifest = snapshot?.manifest;
  const activity = snapshot?.activity ?? defaultActivityState();
  const isConnected = bridge.wsConnected && bridge.hostConnected;
  const hasScreen = Boolean(snapshot?.screen && (manifest?.revision ?? 0) > 0);
  const workerEventCount = snapshot?.events.length ?? 0;
  const presenterMsgCount = snapshot?.presenterChat.length ?? 0;

  // Close drawer cleanly when switching to a Rev 0 app (since Rev 0 already renders the full raw stream)
  useEffect(() => {
    if (!hasScreen && drawerTab === "worker") {
      setDrawerTab("closed");
    }
  }, [hasScreen, drawerTab]);

  // Reset unread cursors when switching apps or viewing a stream
  useEffect(() => {
    setSeenWorkerCount(workerEventCount);
    setSeenPresenterCount(presenterMsgCount);
  }, [bridge.selectedAppId]);

  useEffect(() => {
    if (!hasScreen || drawerTab === "worker") {
      setSeenWorkerCount(workerEventCount);
    }
  }, [hasScreen, drawerTab, workerEventCount]);

  useEffect(() => {
    if (drawerTab === "presenter") {
      setSeenPresenterCount(presenterMsgCount);
    }
  }, [drawerTab, presenterMsgCount]);

  // Escape closes modals first, then collapses bottom stream popover
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showNewModal) {
        setShowNewModal(false);
      } else if (showContract) {
        setShowContract(false);
      } else if (drawerTab !== "closed") {
        setDrawerTab("closed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showNewModal, showContract, drawerTab]);

  const workerUnread =
    hasScreen && drawerTab !== "worker" ? Math.max(0, workerEventCount - seenWorkerCount) : 0;
  const presenterUnread =
    drawerTab !== "presenter" ? Math.max(0, presenterMsgCount - seenPresenterCount) : 0;

  const workerBusy =
    activity.worker.status === "working" || activity.worker.status === "waiting_sync";
  const presenterBusy =
    activity.presenter.status === "working" || activity.presenter.status === "publishing";

  const toggleDrawer = (tab: "worker" | "presenter") => {
    setPromptTarget(tab);
    setDrawerTab((cur) => (cur === tab ? "closed" : tab));
  };

  const handleSendPrompt = async (overrideText?: string, forceTarget?: PromptTarget) => {
    const text = (overrideText ?? promptText).trim();
    if (!text || !isConnected) return;
    const target = forceTarget ?? promptTarget;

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
          setDrawerTab("presenter");
        }
        if (res.ok && !overrideText) setPromptText("");
      } else if (target === "presenter") {
        const res = await bridge.sendPresenterPrompt(bridge.selectedAppId, text);
        setDrawerTab("presenter");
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
                {manifest.revision === 0 ? "REV 0" : `REV ${manifest.revision}`}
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
                  onClick={() => (hasScreen ? toggleDrawer("worker") : undefined)}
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
                  onClick={() => toggleDrawer("presenter")}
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

          {/* Compact Flat Controls (no brackets, no noisy borders) */}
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
              title="Ask Presenter to inspect latest work and update GUI"
            >
              Sync UI
            </button>
          )}

          {snapshot && (
            <button
              className="bios-btn"
              onClick={() => setShowContract(true)}
              title="Inspect Presenter contract, exposed ops, and state"
            >
              Contract ({snapshot.contract?.ops.length ?? 0})
            </button>
          )}

          <span className={`bios-link-badge ${isConnected ? "ok" : "err"}`}>
            {isConnected ? "LIVE" : "OFFLINE"}
          </span>
        </div>
      </header>

      {/* Main Split: Quiet BIOS Sidebar + Viewport */}
      <div className="bios-body">
        <aside className="bios-sidebar">
          <div className="bios-sidebar-top">
            <span className="bios-sidebar-label">APPS</span>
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
                No apps yet. Type a prompt below or click + New.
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
                    <span>REV {app.revision}</span>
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

        {/* Center Column: Alerts + Canvas + Bottom Stream Popover + Unified Prompt Bar */}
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
              {snapshot.screen ? "Keeping last valid screen." : "Showing raw stream."}
            </div>
          )}

          {bridge.errorBanner && <div className="bios-alert err">{bridge.errorBanner}</div>}

          {/* Primary Viewport */}
          <div className="bios-viewport-wrap">
            {hasScreen && snapshot?.screen ? (
              <div className="bios-canvas-scroll">
                <ScreenRenderer
                  key={`${manifest?.appId ?? ""}-rev-${manifest?.revision ?? 0}`}
                  screen={snapshot.screen}
                  contract={snapshot.contract}
                  state={snapshot.state}
                  events={snapshot.events}
                  revision={manifest?.revision ?? 0}
                  disabled={!isConnected}
                  pendingActions={bridge.pendingActions}
                  onInvokeAction={async (action, payload) => {
                    if (!manifest) return;
                    await bridge.invokeAction(manifest.appId, manifest.revision, action, payload);
                  }}
                />
              </div>
            ) : (
              <div className="bios-raw-scroll">
                <RawStreamView
                  events={snapshot?.events ?? []}
                  revision={manifest?.revision ?? 0}
                  hasAgent={bridge.agentAttached}
                  onQuickPrompt={
                    isConnected ? (text) => void handleSendPrompt(text, "worker") : undefined
                  }
                />
              </div>
            )}

            {/* Bottom Popover Drawer for Quick Access to Worker Stream & Direct Presenter Chat */}
            {drawerTab !== "closed" && snapshot && (
              <div className={`bios-popover ${drawerExpanded ? "expanded" : ""}`}>
                <div className="bios-popover-head">
                  <div className="bios-popover-tabs">
                    {hasScreen && (
                      <button
                        type="button"
                        className={`bios-popover-tab ${drawerTab === "worker" ? "active" : ""}`}
                        onClick={() => {
                          setDrawerTab("worker");
                          setPromptTarget("worker");
                        }}
                      >
                        <span className={workerBusy ? "bios-txt-yellow bios-blink" : "bios-txt-muted"}>
                          ●
                        </span>
                        <span>Worker Raw Stream</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`bios-popover-tab ${drawerTab === "presenter" ? "active-cyan" : ""}`}
                      onClick={() => {
                        setDrawerTab("presenter");
                        setPromptTarget("presenter");
                      }}
                    >
                      <span
                        className={presenterBusy ? "bios-txt-cyan bios-blink" : "bios-txt-muted"}
                      >
                        ●
                      </span>
                      <span>Presenter Chat (Isolated)</span>
                    </button>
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
                      onClick={() => setDrawerTab("closed")}
                    >
                      Hide
                    </button>
                  </div>
                </div>

                <div className="bios-popover-body">
                  {drawerTab === "worker" ? (
                    <RawStreamView
                      events={snapshot.events}
                      revision={manifest?.revision ?? 0}
                      hasAgent={bridge.agentAttached}
                    />
                  ) : (
                    <PresenterChatPanel
                      messages={snapshot.presenterChat}
                      activity={activity}
                    />
                  )}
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

          {/* Unified Bottom BIOS Command Bar with Quick Popover Toggles for Both Streams */}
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
                className={`bios-dock-tab ${promptTarget === "worker" ? "selected" : ""} ${
                  drawerTab === "worker" ? "open" : ""
                }`}
                onClick={() => {
                  if (hasScreen) {
                    toggleDrawer("worker");
                  } else {
                    setPromptTarget("worker");
                    setDrawerTab("closed");
                  }
                }}
                title={
                  hasScreen
                    ? "Toggle Worker raw chat stream popover & target Worker"
                    : "Target Worker"
                }
              >
                <span className={workerBusy ? "bios-txt-yellow bios-blink" : "bios-txt-muted"}>
                  ●
                </span>
                <span>Worker</span>
                {workerUnread > 0 && (
                  <span className="bios-unread-badge">
                    {workerUnread > 99 ? "99+" : workerUnread}
                  </span>
                )}
                {hasScreen && (
                  <span className="bios-caret">{drawerTab === "worker" ? "▾" : "▴"}</span>
                )}
              </button>

              <button
                type="button"
                className={`bios-dock-tab ${promptTarget === "presenter" ? "selected-cyan" : ""} ${
                  drawerTab === "presenter" ? "open" : ""
                }`}
                onClick={() => toggleDrawer("presenter")}
                title="Toggle isolated Presenter direct chat popover & target Presenter (never interrupts Worker)"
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
                <span className="bios-caret">{drawerTab === "presenter" ? "▾" : "▴"}</span>
              </button>
            </div>

            <textarea
              className="bios-prompt-input"
              rows={1}
              disabled={!isConnected || sendingPrompt}
              placeholder={
                promptTarget === "presenter"
                  ? "Direct to Presenter (UI/layout demands only — Worker won't see this)..."
                  : manifest
                    ? `Message Worker for "${manifest.title}"...`
                    : "Type a prompt to start a new Revision 0 app..."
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
              disabled={!isConnected || sendingPrompt || !promptText.trim()}
            >
              {sendingPrompt ? "Sending" : "Send"}
            </button>
          </form>
        </main>
      </div>

      {/* Contract Inspector */}
      {showContract && snapshot && (
        <ContractDrawer snapshot={snapshot} onClose={() => setShowContract(false)} />
      )}

      {/* New App Dialog */}
      {showNewModal && (
        <div className="bios-modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form
            className="bios-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateApp}
          >
            <div className="bios-modal-head">
              <div>
                <div className="bios-modal-title">New Agent App</div>
                <div className="bios-modal-sub">
                  Starts at Revision 0 raw stream until Presenter publishes Revision 1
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
                <label>App Title *</label>
                <input
                  className="bios-input"
                  required
                  placeholder="e.g. Payments API Refactor"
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
                <label>Initial Worker Prompt (optional)</label>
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
                  {creatingApp ? "Creating..." : "Create App"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
