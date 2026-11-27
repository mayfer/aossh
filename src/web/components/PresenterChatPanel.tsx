import React, { useEffect, useRef, useState } from "react";
import type { AppActivityState, PresenterChatMessage } from "../../shared/schema.ts";

interface PresenterChatPanelProps {
  messages: PresenterChatMessage[];
  activity: AppActivityState;
  disabled: boolean;
  onSend: (text: string) => Promise<void>;
  onClose: () => void;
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

export function PresenterChatPanel({
  messages,
  activity,
  disabled,
  onSend,
  onClose,
}: PresenterChatPanelProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  const presenterBusy =
    activity.presenter.status === "working" || activity.presenter.status === "publishing";

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [messages.length, presenterBusy]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || disabled || sending) return;
    setSending(true);
    try {
      await onSend(trimmed);
      setText("");
    } finally {
      setSending(false);
    }
  };

  return (
    <aside className="bios-pchat-pane">
      <div className="bios-pchat-head">
        <div>
          <div className="bios-pchat-title">DIRECT PRESENTER CHANNEL</div>
          <div className="bios-pchat-sub">
            ISOLATED FROM WORKER · UI-ONLY DEMANDS
          </div>
        </div>
        <button className="bios-btn" onClick={onClose}>
          [X]
        </button>
      </div>

      <div className="bios-pchat-status">
        <span>
          STATUS:{" "}
          <strong className={presenterBusy ? "bios-txt-cyan" : "bios-txt-green"}>
            {activity.presenter.status.toUpperCase()}
          </strong>
        </span>
        {activity.presenter.detail && (
          <span className="bios-txt-muted" title={activity.presenter.detail}>
            {activity.presenter.detail}
          </span>
        )}
      </div>

      <div className="bios-pchat-messages">
        {messages.length === 0 && (
          <div className="bios-pchat-empty">
            <div>NO DIRECT MESSAGES YET.</div>
            <p>
              Ask the Presenter directly to adjust layout, add forms, surface metrics, add
              server start/stop buttons, or reorganize tabs. Your messages here NEVER go to the
              Worker or interrupt ongoing work.
            </p>
          </div>
        )}

        {messages.map((m) => (
          <div
            key={m.id}
            className={`bios-pchat-msg ${m.role === "user" ? "user" : "presenter"}`}
          >
            <div className="bios-pchat-meta">
              <span>
                {m.role === "user" ? "YOU -> PRESENTER" : "PRESENTER"}
                {m.revision !== undefined ? ` [REV ${m.revision}]` : ""}
              </span>
              <span>{formatTime(m.ts)}</span>
            </div>
            <div className="bios-pchat-body">{m.text}</div>
          </div>
        ))}

        {presenterBusy && (
          <div className="bios-pchat-msg working">
            <span className="bios-blink">■</span> PRESENTER ACTIVELY UPDATING UI...
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="bios-pchat-form" onSubmit={handleSubmit}>
        <textarea
          className="bios-input"
          rows={2}
          disabled={disabled || sending}
          placeholder="Tell Presenter how to change the UI (Worker will not see this)..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit(e);
            }
          }}
        />
        <button
          type="submit"
          className="bios-btn bios-btn-cyan"
          disabled={disabled || sending || !text.trim()}
        >
          {sending ? "[SENDING]" : "[SEND TO PRESENTER]"}
        </button>
      </form>
    </aside>
  );
}
