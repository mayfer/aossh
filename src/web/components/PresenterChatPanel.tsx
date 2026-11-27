import React, { useEffect, useRef } from "react";
import type { AppActivityState, PresenterChatMessage } from "../../shared/schema.ts";

interface PresenterChatPanelProps {
  messages: PresenterChatMessage[];
  activity: AppActivityState;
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

export function PresenterChatPanel({ messages, activity }: PresenterChatPanelProps) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const presenterBusy =
    activity.presenter.status === "working" || activity.presenter.status === "publishing";

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [messages.length, presenterBusy]);

  return (
    <div className="pchat-stream">
      <div className="pchat-stack">
        {messages.length === 0 && (
          <div className="pchat-empty">
            Direct channel to the Presenter only — messages sent here adjust layout, forms, stats,
            or controls without interrupting or confusing the Worker.
          </div>
        )}

        {messages.map((m) => (
          <div
            key={m.id}
            className={`pchat-msg ${m.role === "user" ? "user" : "presenter"}`}
          >
            <div className="pchat-meta">
              <span>
                {m.role === "user" ? "YOU -> PRESENTER" : "PRESENTER"}
                {m.revision !== undefined ? ` · REV ${m.revision}` : ""}
              </span>
              <span>{formatTime(m.ts)}</span>
            </div>
            <div className="pchat-body">{m.text}</div>
          </div>
        ))}

        {presenterBusy && (
          <div className="pchat-msg working">
            <span className="bios-blink">●</span> Presenter updating UI
            {activity.presenter.detail ? ` — ${activity.presenter.detail}` : "..."}
          </div>
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}
