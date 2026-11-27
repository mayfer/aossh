import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ActionExecutionResult,
  AppSnapshot,
  AppSummary,
  BridgeClientMessage,
  BridgeServerMessage,
  CoordinationMode,
  PresenterChatMessage,
  TargetedResponse,
  WorkEvent,
} from "../../shared/schema.ts";

interface BootstrapInfo {
  token: string;
  wsUrl: string;
  targetLabel: string;
  transportKind: "ssh" | "local";
}

declare global {
  interface Window {
    __AOSSH_BOOTSTRAP__?: BootstrapInfo;
  }
}

export interface BridgeState {
  wsConnected: boolean;
  hostConnected: boolean;
  connectionDetail?: string;
  targetLabel: string;
  transportKind: "ssh" | "local";
  agentAttached: boolean;
  agentProvider?: string;
  apps: AppSummary[];
  selectedAppId: string | null;
  snapshot: AppSnapshot | null;
  pendingActions: Record<string, boolean>;
  lastActionResult: ActionExecutionResult | null;
  errorBanner: string | null;
}

const MAX_CLIENT_EVENTS = 1000;

export function useBridge() {
  const [state, setState] = useState<BridgeState>({
    wsConnected: false,
    hostConnected: false,
    targetLabel: "connecting...",
    transportKind: "local",
    agentAttached: false,
    apps: [],
    selectedAppId: null,
    snapshot: null,
    pendingActions: {},
    lastActionResult: null,
    errorBanner: null,
  });

  const wsRef = useRef<WebSocket | null>(null);
  const selectedAppRef = useRef<string | null>(null);
  const pendingResolvers = useRef<
    Map<string, (res: { ok: boolean; error?: string; appId?: string }) => void>
  >(new Map());
  const actionResolvers = useRef<Map<string, (res: ActionExecutionResult) => void>>(new Map());

  const sendRaw = useCallback((msg: BridgeClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  const selectApp = useCallback(
    (appId: string) => {
      selectedAppRef.current = appId;
      setState((prev) => ({
        ...prev,
        selectedAppId: appId,
        lastActionResult: null,
        errorBanner: null,
      }));
      sendRaw({ type: "select_app", appId });
    },
    [sendRaw],
  );

  useEffect(() => {
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const getBootstrap = async (): Promise<BootstrapInfo> => {
      if (window.__AOSSH_BOOTSTRAP__) return window.__AOSSH_BOOTSTRAP__;
      const resp = await fetch(
        `${window.location.protocol}//${window.location.hostname}:4177/api/bootstrap`,
      );
      if (!resp.ok) throw new Error("Failed to fetch bridge bootstrap config");
      return (await resp.json()) as BootstrapInfo;
    };

    const connect = async () => {
      if (closed) return;
      let boot: BootstrapInfo;
      try {
        boot = await getBootstrap();
      } catch (err) {
        setState((prev) => ({
          ...prev,
          wsConnected: false,
          hostConnected: false,
          connectionDetail: err instanceof Error ? err.message : "Bridge unavailable",
        }));
        reconnectTimer = setTimeout(connect, Math.min(4000, 600 * ++attempt));
        return;
      }

      if (closed) return;
      const ws = new WebSocket(boot.wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
        setState((prev) => ({
          ...prev,
          wsConnected: true,
          targetLabel: boot.targetLabel,
          transportKind: boot.transportKind,
          errorBanner: null,
        }));
        if (selectedAppRef.current) {
          ws.send(JSON.stringify({ type: "select_app", appId: selectedAppRef.current }));
        }
      };

      ws.onmessage = (evt) => {
        let msg: BridgeServerMessage;
        try {
          msg = JSON.parse(String(evt.data)) as BridgeServerMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case "hello": {
            setState((prev) => ({
              ...prev,
              wsConnected: true,
              hostConnected: msg.connected,
              targetLabel: msg.targetLabel,
              transportKind: msg.transportKind,
              agentAttached: msg.agentAttached,
              agentProvider: msg.agentProvider,
            }));
            if (!selectedAppRef.current && msg.defaultAppId) {
              selectedAppRef.current = msg.defaultAppId;
              setState((prev) => ({ ...prev, selectedAppId: msg.defaultAppId ?? null }));
              ws.send(JSON.stringify({ type: "select_app", appId: msg.defaultAppId }));
            }
            break;
          }

          case "connection_status": {
            setState((prev) => ({
              ...prev,
              hostConnected: msg.connected,
              connectionDetail: msg.detail,
            }));
            break;
          }

          case "apps_list": {
            setState((prev) => {
              const nextSelected = prev.selectedAppId ?? msg.apps[0]?.appId ?? null;
              if (!prev.selectedAppId && nextSelected) {
                selectedAppRef.current = nextSelected;
                ws.send(JSON.stringify({ type: "select_app", appId: nextSelected }));
              }
              return {
                ...prev,
                apps: msg.apps,
                selectedAppId: nextSelected,
              };
            });
            break;
          }

          case "app_snapshot": {
            setState((prev) => {
              if (
                prev.selectedAppId &&
                prev.selectedAppId !== msg.snapshot.manifest.appId
              ) {
                return prev;
              }
              selectedAppRef.current = msg.snapshot.manifest.appId;
              return {
                ...prev,
                selectedAppId: msg.snapshot.manifest.appId,
                snapshot: msg.snapshot,
              };
            });
            break;
          }

          case "state_update": {
            setState((prev) => {
              if (!prev.snapshot || prev.snapshot.manifest.appId !== msg.appId) {
                return prev;
              }
              return {
                ...prev,
                snapshot: {
                  ...prev.snapshot,
                  state: msg.state,
                  fetchedAt: new Date().toISOString(),
                },
              };
            });
            break;
          }

          case "activity_update": {
            setState((prev) => {
              if (!prev.snapshot || prev.snapshot.manifest.appId !== msg.appId) {
                return prev;
              }
              return {
                ...prev,
                snapshot: {
                  ...prev.snapshot,
                  activity: msg.activity,
                },
              };
            });
            break;
          }

          case "profile_update": {
            setState((prev) => {
              if (!prev.snapshot || prev.snapshot.manifest.appId !== msg.appId) {
                return prev;
              }
              return {
                ...prev,
                snapshot: {
                  ...prev.snapshot,
                  profile: msg.profile,
                },
              };
            });
            break;
          }

          case "presenter_chat_append": {
            setState((prev) => {
              if (!prev.snapshot || prev.snapshot.manifest.appId !== msg.appId) {
                return prev;
              }
              const existingIds = new Set(prev.snapshot.presenterChat.map((m) => m.id));
              const fresh = msg.messages.filter((m) => !existingIds.has(m.id));
              if (fresh.length === 0) return prev;
              const combined: PresenterChatMessage[] = [
                ...prev.snapshot.presenterChat,
                ...fresh,
              ].slice(-300);
              return {
                ...prev,
                snapshot: {
                  ...prev.snapshot,
                  presenterChat: combined,
                },
              };
            });
            break;
          }

          case "events_append": {
            setState((prev) => {
              if (!prev.snapshot || prev.snapshot.manifest.appId !== msg.appId) {
                return prev;
              }
              const existingIds = new Set(prev.snapshot.events.map((e) => e.id));
              const fresh = msg.events.filter((e) => !existingIds.has(e.id));
              if (fresh.length === 0) return prev;
              const combined: WorkEvent[] = [...prev.snapshot.events, ...fresh];
              const trimmed =
                combined.length > MAX_CLIENT_EVENTS
                  ? combined.slice(-MAX_CLIENT_EVENTS)
                  : combined;
              return {
                ...prev,
                snapshot: {
                  ...prev.snapshot,
                  events: trimmed,
                },
              };
            });
            break;
          }

          case "action_result": {
            const res = msg.result;
            const resolve = actionResolvers.current.get(res.requestId);
            if (resolve) {
              actionResolvers.current.delete(res.requestId);
              resolve(res);
            }
            setState((prev) => {
              const nextPending = { ...prev.pendingActions };
              delete nextPending[res.action];
              return {
                ...prev,
                pendingActions: nextPending,
                lastActionResult: res,
              };
            });
            break;
          }

          case "request_ack": {
            const resolve = pendingResolvers.current.get(msg.requestId);
            if (resolve) {
              pendingResolvers.current.delete(msg.requestId);
              resolve({ ok: msg.ok, error: msg.error, appId: msg.appId });
            }
            if (!msg.ok && msg.error) {
              setState((prev) => ({ ...prev, errorBanner: msg.error ?? null }));
            }
            break;
          }
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        for (const [reqId, resolve] of actionResolvers.current) {
          resolve({
            requestId: reqId,
            appId: selectedAppRef.current ?? "",
            action: "",
            revision: 0,
            ok: false,
            message:
              "Connection lost while action was in flight. Outcome is unknown — not retried automatically.",
          });
        }
        actionResolvers.current.clear();

        setState((prev) => ({
          ...prev,
          wsConnected: false,
          hostConnected: false,
          pendingActions: {},
          connectionDetail: "Bridge disconnected — reconnecting...",
        }));

        if (!closed) {
          reconnectTimer = setTimeout(connect, Math.min(4000, 500 * ++attempt));
        }
      };
    };

    void connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, []);

  const createApp = useCallback(
    async (input: {
      title: string;
      mode?: CoordinationMode;
      workspaceCwd?: string;
      initialPrompt?: string;
    }) => {
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const promise = new Promise<{ ok: boolean; error?: string; appId?: string }>((resolve) => {
        pendingResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({
        type: "create_app",
        requestId,
        title: input.title,
        mode: input.mode,
        workspaceCwd: input.workspaceCwd,
        initialPrompt: input.initialPrompt,
      });
      if (!sent) {
        pendingResolvers.current.delete(requestId);
        return { ok: false, error: "Not connected to bridge" };
      }
      return promise;
    },
    [sendRaw],
  );

  const sendPrompt = useCallback(
    async (appId: string, text: string) => {
      const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const promise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        pendingResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({ type: "send_prompt", requestId, appId, text });
      if (!sent) {
        pendingResolvers.current.delete(requestId);
        return { ok: false, error: "Disconnected — cannot send prompt" };
      }
      return promise;
    },
    [sendRaw],
  );

  const sendPresenterPrompt = useCallback(
    async (appId: string, text: string) => {
      const requestId = `preq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const promise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        pendingResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({ type: "send_presenter_prompt", requestId, appId, text });
      if (!sent) {
        pendingResolvers.current.delete(requestId);
        return { ok: false, error: "Disconnected — cannot reach Presenter" };
      }
      return promise;
    },
    [sendRaw],
  );

  const invokeAction = useCallback(
    async (
      appId: string,
      revision: number,
      action: string,
      payload?: unknown,
    ): Promise<ActionExecutionResult> => {
      const requestId = `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      setState((prev) => ({
        ...prev,
        pendingActions: { ...prev.pendingActions, [action]: true },
      }));

      const promise = new Promise<ActionExecutionResult>((resolve) => {
        actionResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({
        type: "invoke_action",
        requestId,
        appId,
        revision,
        action,
        payload,
      });
      if (!sent) {
        actionResolvers.current.delete(requestId);
        setState((prev) => {
          const next = { ...prev.pendingActions };
          delete next[action];
          return { ...prev, pendingActions: next };
        });
        return {
          requestId,
          appId,
          action,
          revision,
          ok: false,
          message: "Disconnected from host; action was not sent.",
        };
      }
      return promise;
    },
    [sendRaw],
  );

  const setMode = useCallback(
    async (appId: string, mode: CoordinationMode) => {
      const requestId = `mode_${Date.now().toString(36)}`;
      sendRaw({ type: "set_mode", requestId, appId, mode });
    },
    [sendRaw],
  );

  const triggerPresenterSync = useCallback(
    async (appId: string) => {
      const requestId = `sync_${Date.now().toString(36)}`;
      sendRaw({ type: "trigger_presenter_sync", requestId, appId });
    },
    [sendRaw],
  );

  const abortAgent = useCallback(
    async (appId: string, target: "worker" | "presenter") => {
      const requestId = `abort_${Date.now().toString(36)}`;
      sendRaw({ type: "abort_agent", requestId, appId, target });
    },
    [sendRaw],
  );

  const sendTargetedResponses = useCallback(
    async (appId: string, responses: TargetedResponse[], note?: string) => {
      const requestId = `tresp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const promise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        pendingResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({
        type: "send_targeted_responses",
        requestId,
        appId,
        responses,
        note,
      });
      if (!sent) {
        pendingResolvers.current.delete(requestId);
        return { ok: false, error: "Disconnected — cannot send responses" };
      }
      return promise;
    },
    [sendRaw],
  );

  const saveProjectTemplate = useCallback(
    async (appId: string) => {
      const requestId = `tmpl_${Date.now().toString(36)}`;
      const promise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        pendingResolvers.current.set(requestId, resolve);
      });
      const sent = sendRaw({ type: "save_project_template", requestId, appId });
      if (!sent) {
        pendingResolvers.current.delete(requestId);
        return { ok: false, error: "Disconnected" };
      }
      return promise;
    },
    [sendRaw],
  );

  const clearActionResult = useCallback(() => {
    setState((prev) => ({ ...prev, lastActionResult: null }));
  }, []);

  return {
    ...state,
    selectApp,
    createApp,
    sendPrompt,
    sendPresenterPrompt,
    sendTargetedResponses,
    saveProjectTemplate,
    invokeAction,
    setMode,
    triggerPresenterSync,
    abortAgent,
    clearActionResult,
  };
}
