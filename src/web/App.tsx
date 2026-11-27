import React, { useEffect, useState } from "react";
import { defaultActivityState, type CoordinationMode } from "../shared/schema.ts";
import { ContractDrawer } from "./components/ContractDrawer.tsx";
import { PresenterChatPanel } from "./components/PresenterChatPanel.tsx";
import { RawStreamView } from "./components/RawStreamView.tsx";
import { ScreenRenderer } from "./components/ScreenRenderer.tsx";
import { useBridge } from "./hooks/useBridge.ts";

type ViewMode = "gui" | "split" | "stream";
type PromptTarget = "worker" | "presenter";

export function App() {
  const bridge = useBridge();
  const [viewMode, setViewMode] = useState<ViewMode>("gui");
  const [promptTarget, setPromptTarget] = useState<PromptTarget>("worker");
  const [promptText, setPromptText] = useState("");
  const [sendingPrompt, setSendingPrompt] = useState(false);
  const [showContract, setShowContract] = useState(false);
  const [showPresenterChat, setShowPresenterChat] = useState(false);
  const [showNewModal, setShowNewModal] = useState(false);

  const [newTitle, setNewTitle] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [newMode, setNewMode] = useState<CoordinationMode>("async");
  const [newPrompt, setNewPrompt] = useState("");
  const [creatingApp, setCreatingApp] = useState(false);

  const snapshot = bridge.snapshot;
  const manifest = snapshot?.manifest;
  const activity = snapshot?.activity ?? defaultActivityState();
  const isConnected = bridge.wsConnected && bridge.hostConnected;
  const hasScreen = Boolean(snapshot?.screen && (manifest?.revision ?? 0) > 0);
  const effectiveView: ViewMode = hasScreen ? viewMode : "stream";

  useEffect(() => {
    if (manifest?.revision === 1) {
      setViewMode((prev) => (prev === "stream" ? "gui" : prev));
    }
  }, [manifest?.revision]);

  const workerBusy =
    activity.worker.status === "working" || activity.worker.status === "waiting_sync";
  const presenterBusy =
    activity.presenter.status === "working" || activity.presenter.status === "publishing";
  const behind = activity.presentationBehind;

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
          setShowPresenterChat(true);
        }
        if (res.ok && !overrideText) setPromptText("");
      } else if (target === "presenter") {
        const res = await bridge.sendPresenterPrompt(bridge.selectedAppId, text);
        setShowPresenterChat(true);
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

  return (
    <div className="bios-shell">
      {/* Top BIOS Title Bar */}
      <header className="bios-titlebar">
        <div className="bios-titlebar-left">
          <span className="bios-brand">AOSSH SETUP UTILITY v0.1</span>
          <span className="bios-sep">│</span>
          <span className="bios-target" title={bridge.targetLabel}>
            {bridge.targetLabel.toUpperCase()}
          </span>
        </div>
        <div className="bios-titlebar-right">
          <span className="bios-agent-label">
            AGENTS: {bridge.agentAttached ? (bridge.agentProvider ?? "ATTACHED") : "EXTERNAL"}
          </span>
          <span className={`bios-conn ${isConnected ? "ok" : "err"}`}>
            {isConnected ? "[LINK: UP]" : "[LINK: DOWN / STALE]"}
          </span>
        </div>
      </header>

      {/* Main BIOS Frame: Sidebar + Workspace + Optional Presenter Direct Chat */}
      <div className="bios-frame">
        {/* Left BIOS Menu Sidebar */}
        <aside className="bios-sidebar">
          <div className="bios-sidebar-head">
            <div className="bios-section-label">── APPS DIRECTORY ──</div>
            <button
              className="bios-btn bios-btn-primary bios-btn-full"
              disabled={!isConnected}
              onClick={() => setShowNewModal(true)}
            >
              [+ NEW AGENT APP]
            </button>
          </div>

          <div className="bios-app-list">
            {bridge.apps.length === 0 ? (
              <div className="bios-empty-list">
                NO APPS ON HOST.
                <br />
                SEND A PROMPT BELOW OR SELECT [+ NEW AGENT APP].
              </div>
            ) : (
              bridge.apps.map((app) => (
                <button
                  key={app.appId}
                  className={`bios-app-item ${bridge.selectedAppId === app.appId ? "active" : ""}`}
                  onClick={() => bridge.selectApp(app.appId)}
                >
                  <div className="bios-app-name">
                    {bridge.selectedAppId === app.appId ? "▶ " : "  "}
                    {app.title}
                  </div>
                  <div className="bios-app-meta">
                    <span>REV {app.revision}</span>
                    <span>{app.mode.toUpperCase()}</span>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="bios-sidebar-foot">
            <div>TRANSPORT: {bridge.transportKind.toUpperCase()}</div>
            <div>SHELL: ZERO-INSTALL POSIX</div>
          </div>
        </aside>

        {/* Center Pane: BIOS Command Bar + Busy Telemetry + Presenter/Raw Viewport + Bottom Prompt */}
        <main className="bios-main">
          {/* BIOS Top Control Bar */}
          <div className="bios-menubar">
            <div className="bios-menubar-left">
              <span className="bios-app-heading">
                {manifest ? manifest.title.toUpperCase() : "NO ACTIVE APP"}
              </span>
              {manifest && (
                <span className={`bios-tag ${manifest.revision === 0 ? "yellow" : "cyan"}`}>
                  {manifest.revision === 0 ? "REV 0 :: RAW STREAM" : `REV ${manifest.revision}`}
                </span>
              )}
            </div>

            <div className="bios-menubar-controls">
              {manifest && (
                <div className="bios-group" title="Coordination mode">
                  <button
                    className={`bios-btn ${manifest.mode === "async" ? "active" : ""}`}
                    disabled={!isConnected}
                    onClick={() => void bridge.setMode(manifest.appId, "async")}
                  >
                    [ASYNC]
                  </button>
                  <button
                    className={`bios-btn ${manifest.mode === "sync" ? "active" : ""}`}
                    disabled={!isConnected}
                    onClick={() => void bridge.setMode(manifest.appId, "sync")}
                  >
                    [SYNC]
                  </button>
                </div>
              )}

              {hasScreen && (
                <div className="bios-group" title="Viewport mode">
                  <button
                    className={`bios-btn ${effectiveView === "gui" ? "active" : ""}`}
                    onClick={() => setViewMode("gui")}
                  >
                    [GUI]
                  </button>
                  <button
                    className={`bios-btn ${effectiveView === "split" ? "active" : ""}`}
                    onClick={() => setViewMode("split")}
                  >
                    [SPLIT]
                  </button>
                  <button
                    className={`bios-btn ${effectiveView === "stream" ? "active" : ""}`}
                    onClick={() => setViewMode("stream")}
                  >
                    [RAW]
                  </button>
                </div>
              )}

              {manifest && bridge.agentAttached && (
                <button
                  className="bios-btn"
                  disabled={!isConnected || presenterBusy}
                  onClick={() => void bridge.triggerPresenterSync(manifest.appId)}
                >
                  {presenterBusy ? "[SYNCING...]" : "[SYNC UI]"}
                </button>
              )}

              {snapshot && (
                <button
                  className={`bios-btn ${showPresenterChat ? "active" : ""}`}
                  onClick={() => setShowPresenterChat((v) => !v)}
                >
                  [PRESENTER CHAT{snapshot.presenterChat.length > 0 ? ` (${snapshot.presenterChat.length})` : ""}]
                </button>
              )}

              {snapshot && (
                <button className="bios-btn" onClick={() => setShowContract(true)}>
                  [CONTRACT: {snapshot.contract?.ops.length ?? 0} OPS]
                </button>
              )}
            </div>
          </div>

          {/* Real-Time Busy & UI Freshness Telemetry Strip */}
          {manifest && (
            <div className="bios-telemetry">
              {/* Worker State */}
              <div
                className={`bios-telem-cell ${
                  activity.worker.status === "working"
                    ? "busy-worker"
                    : activity.worker.status === "waiting_sync"
                      ? "busy-sync"
                      : activity.worker.status === "error"
                        ? "err"
                        : "idle"
                }`}
              >
                <div className="bios-telem-head">
                  <span className="bios-telem-label">WORKER</span>
                  <span className="bios-telem-state">
                    {workerBusy && <span className="bios-blink">■ </span>}
                    {activity.worker.status === "working"
                      ? "BUSY"
                      : activity.worker.status === "waiting_sync"
                        ? "WAIT SYNC"
                        : activity.worker.status === "error"
                          ? "ERROR"
                          : "IDLE"}
                  </span>
                </div>
                <div className="bios-telem-detail" title={activity.worker.detail}>
                  {activity.worker.detail ?? "Ready"}
                </div>
              </div>

              {/* Presenter State */}
              <div
                className={`bios-telem-cell ${
                  presenterBusy
                    ? "busy-presenter"
                    : activity.presenter.status === "done"
                      ? "ok"
                      : activity.presenter.status === "error"
                        ? "err"
                        : "idle"
                }`}
              >
                <div className="bios-telem-head">
                  <span className="bios-telem-label">PRESENTER</span>
                  <span className="bios-telem-state">
                    {presenterBusy && <span className="bios-blink">■ </span>}
                    {activity.presenter.status === "working"
                      ? "BUILDING UI"
                      : activity.presenter.status === "publishing"
                        ? "PUBLISHING"
                        : activity.presenter.status === "done"
                          ? "DONE"
                          : activity.presenter.status === "error"
                            ? "ERROR"
                            : "IDLE"}
                  </span>
                </div>
                <div className="bios-telem-detail" title={activity.presenter.detail}>
                  {activity.presenter.detail ?? "Standing by"}
                </div>
              </div>

              {/* Sync / UI Freshness State */}
              <div
                className={`bios-telem-cell ${
                  presenterBusy
                    ? "busy-presenter"
                    : behind
                      ? "warn-behind"
                      : manifest.revision === 0
                        ? "idle"
                        : "ok"
                }`}
              >
                <div className="bios-telem-head">
                  <span className="bios-telem-label">UI FRESHNESS</span>
                  <span className="bios-telem-state">
                    {presenterBusy
                      ? "UPDATING UI..."
                      : behind
                        ? `WORKER AHEAD (+${activity.unpresentedEventCount})`
                        : manifest.revision === 0
                          ? "RAW STREAM"
                          : `CAUGHT UP (REV ${manifest.revision})`}
                  </span>
                </div>
                <div className="bios-telem-detail bios-telem-row">
                  <span>
                    {presenterBusy
                      ? workerBusy
                        ? "Worker active; Presenter updating UI in parallel"
                        : "Presenter finalizing latest UI revision"
                      : behind
                        ? workerBusy
                          ? "Worker active — newer updates not yet reflected in UI"
                          : "Newer Worker updates pending presentation"
                        : manifest.revision === 0
                          ? "Waiting for Presenter to publish Revision 1"
                          : "Presentation reflects latest Worker state"}
                  </span>
                  {behind && !presenterBusy && bridge.agentAttached && (
                    <button
                      className="bios-btn bios-btn-inline"
                      disabled={!isConnected}
                      onClick={() => void bridge.triggerPresenterSync(manifest.appId)}
                    >
                      [SYNC NOW]
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Error / Disconnect / Revision Warnings */}
          {!isConnected && (
            <div className="bios-banner err">
              <span>
                [DISCONNECTED] SHOWING STALE DATA. ACTIONS DISABLED; MUTATIONS NEVER AUTO-RETRY.{" "}
                {bridge.connectionDetail ? `(${bridge.connectionDetail})` : ""}
              </span>
            </div>
          )}

          {snapshot?.revisionError && (
            <div className="bios-banner warn">
              <span>
                [MALFORMED REV {manifest?.revision}] {snapshot.revisionError}.{" "}
                {snapshot.screen ? "KEEPING LAST VALID SCREEN." : "SHOWING RAW STREAM."}
              </span>
            </div>
          )}

          {bridge.errorBanner && (
            <div className="bios-banner err">
              <span>[ERROR] {bridge.errorBanner}</span>
            </div>
          )}

          {/* Embedded Viewport: Presenter Canvas (Minimalist Web UI) and/or Raw Stream */}
          <div className={`bios-viewport ${effectiveView === "split" ? "split" : ""}`}>
            {(effectiveView === "gui" || effectiveView === "split") && snapshot?.screen && (
              <div className="bios-pane-scroll presenter-host">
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
            )}

            {(effectiveView === "stream" || effectiveView === "split") && (
              <div
                className={`bios-pane-scroll raw-host ${effectiveView === "split" ? "split-divider" : ""}`}
              >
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
          </div>

          {/* Last Action Result Strip */}
          {bridge.lastActionResult && (
            <div className={`bios-toast ${bridge.lastActionResult.ok ? "ok" : "err"}`}>
              <div className="bios-toast-head">
                <span>
                  ACTION [{bridge.lastActionResult.action}]{" "}
                  {bridge.lastActionResult.ok ? "OK" : "FAILED"}
                  {bridge.lastActionResult.staleRevision ? " (STALE REV)" : ""}
                  {bridge.lastActionResult.message ? ` :: ${bridge.lastActionResult.message}` : ""}
                </span>
                <button className="bios-btn" onClick={bridge.clearActionResult}>
                  [DISMISS]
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

          {/* Bottom BIOS Command Bar with Isolated WORKER vs PRESENTER Target Toggle */}
          <form
            className={`bios-promptbar ${promptTarget === "presenter" ? "target-presenter" : "target-worker"}`}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendPrompt();
            }}
          >
            <div className="bios-target-switch">
              <button
                type="button"
                className={`bios-btn ${promptTarget === "worker" ? "active" : ""}`}
                onClick={() => setPromptTarget("worker")}
                title="Send task prompt directly to Worker (inbox.jsonl)"
              >
                [TO: WORKER]
              </button>
              <button
                type="button"
                className={`bios-btn ${promptTarget === "presenter" ? "active-cyan" : ""}`}
                onClick={() => setPromptTarget("presenter")}
                title="Chat directly with Presenter about UI/layout only — never interrupts Worker"
              >
                [TO: PRESENTER]
              </button>
            </div>
            <textarea
              className="bios-prompt-input"
              rows={1}
              disabled={!isConnected || sendingPrompt}
              placeholder={
                promptTarget === "presenter"
                  ? "DIRECT TO PRESENTER (UI demands only — Worker will NOT see or pause for this)..."
                  : manifest
                    ? `WORKER > Send task prompt for "${manifest.title}"...`
                    : "WORKER > Type your first prompt to start a new Revision 0 app..."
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
              className={`bios-btn ${promptTarget === "presenter" ? "bios-btn-cyan" : "bios-btn-primary"}`}
              type="submit"
              disabled={!isConnected || sendingPrompt || !promptText.trim()}
            >
              {sendingPrompt
                ? "[SENDING]"
                : promptTarget === "presenter"
                  ? "[SEND UI CMD]"
                  : "[SEND WORKER]"}
            </button>
          </form>
        </main>

        {/* Right Docked Direct Presenter Chat Panel */}
        {showPresenterChat && snapshot && manifest && (
          <PresenterChatPanel
            messages={snapshot.presenterChat}
            activity={activity}
            disabled={!isConnected}
            onSend={async (text) => {
              await bridge.sendPresenterPrompt(manifest.appId, text);
            }}
            onClose={() => setShowPresenterChat(false)}
          />
        )}
      </div>

      {/* Bottom Classic BIOS Legend Bar */}
      <footer className="bios-footer">
        <span>
          <strong className="bios-txt-yellow">ENTER</strong> Send
        </span>
        <span>
          <strong className="bios-txt-yellow">SHIFT+ENTER</strong> Newline
        </span>
        <span>
          <strong className="bios-txt-yellow">TO:WORKER</strong> Engineering Task
        </span>
        <span>
          <strong className="bios-txt-cyan">TO:PRESENTER</strong> UI-Only Direct Chat (Isolated)
        </span>
        <span className="bios-footer-right">BIOS WRAPPER :: BUILT-IN PRESENTER DESIGN SYSTEM</span>
      </footer>

      {/* Contract Inspector */}
      {showContract && snapshot && (
        <ContractDrawer snapshot={snapshot} onClose={() => setShowContract(false)} />
      )}

      {/* New App BIOS Dialog */}
      {showNewModal && (
        <div className="bios-modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form
            className="bios-modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateApp}
          >
            <div className="bios-modal-head">
              <div>
                <div className="bios-modal-title">CREATE NEW AGENT APP // REV 0</div>
                <div className="bios-modal-sub">
                  STARTS IN RAW STREAMING MODE UNTIL PRESENTER SHIPS REV 1
                </div>
              </div>
              <button
                type="button"
                className="bios-btn"
                onClick={() => setShowNewModal(false)}
              >
                [X]
              </button>
            </div>

            <div className="bios-modal-body">
              <div className="bios-field">
                <label>APP TITLE *</label>
                <input
                  className="bios-input"
                  required
                  placeholder="e.g. Payments API Refactor"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </div>

              <div className="bios-field">
                <label>WORKSPACE DIRECTORY ON TARGET HOST (OPTIONAL)</label>
                <input
                  className="bios-input"
                  placeholder="/path/to/project"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                />
              </div>

              <div className="bios-field">
                <label>COORDINATION MODE</label>
                <select
                  className="bios-input"
                  value={newMode}
                  onChange={(e) => setNewMode(e.target.value as CoordinationMode)}
                >
                  <option value="async">ASYNC (PARALLEL WORKER + PRESENTER, LATE-BOUND OPS)</option>
                  <option value="sync">SYNC (BARRIER-SYNCED PRESENTER AFTER TURNS)</option>
                </select>
              </div>

              <div className="bios-field">
                <label>INITIAL WORKER PROMPT (OPTIONAL)</label>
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
                  [CANCEL]
                </button>
                <button
                  type="submit"
                  className="bios-btn bios-btn-primary"
                  disabled={creatingApp || !newTitle.trim()}
                >
                  {creatingApp ? "[CREATING...]" : "[CREATE APP]"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
