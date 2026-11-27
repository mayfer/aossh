import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { Contract } from "../shared/schema.ts";
import type { WatchHandle } from "../transport/types.ts";
import type { LlmConfig } from "./llm.ts";
import { PresenterAgent } from "./presenter.ts";
import { WorkerAgent } from "./worker.ts";

export interface AgentOrchestratorOptions {
  store: AppStore;
  appId: string;
  workerLlm: LlmConfig;
  presenterLlm: LlmConfig;
  workspaceCwd?: string;
  asyncDebounceMs?: number;
}

/**
 * Coordinates Worker + Presenter on a single app in either `async` or `sync` mode,
 * AND runs a completely isolated direct-chat lane (`presenter_inbox.jsonl`) so the user
 * can chat directly with the Presenter without interrupting or confusing the Worker.
 */
export class AgentOrchestrator {
  private readonly dispatcher: OpDispatcher;
  private readonly worker: WorkerAgent;
  private readonly presenter: PresenterAgent;
  private readonly asyncDebounceMs: number;

  private watchHandle: WatchHandle | null = null;
  private inboxOffset = 0;
  private presenterInboxOffset = 0;
  private eventsOffset = 0;
  private workerBusy = false;
  private pendingInboxCheck = false;
  private presenterInboxBusy = false;
  private pendingPresenterInboxCheck = false;
  private asyncTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPresenterReason: string | null = null;
  private abortController = new AbortController();
  private stopped = false;

  constructor(private readonly options: AgentOrchestratorOptions) {
    this.dispatcher = new OpDispatcher(options.store);
    this.worker = new WorkerAgent({
      store: options.store,
      dispatcher: this.dispatcher,
      llm: options.workerLlm,
      appId: options.appId,
      workspaceCwd: options.workspaceCwd,
    });
    this.presenter = new PresenterAgent({
      store: options.store,
      llm: options.presenterLlm,
      appId: options.appId,
      workspaceCwd: options.workspaceCwd,
    });
    this.asyncDebounceMs = options.asyncDebounceMs ?? 2500;
  }

  async start(): Promise<void> {
    const appId = this.options.appId;
    await this.options.store.transport.ensureConnected();

    const eventsInit = await this.options.store.readEventsTail(appId, 1);
    this.eventsOffset = eventsInit.nextOffset;

    this.watchHandle = this.options.store.transport.watchApp(appId, (change) => {
      if (this.stopped) return;
      if (change.kind === "inbox") {
        void this.drainInbox();
      } else if (change.kind === "presenter_inbox") {
        void this.drainPresenterInbox();
      } else if (change.kind === "events") {
        void this.onEventsChanged();
      }
    });

    await Promise.all([this.drainInbox(), this.drainPresenterInbox()]);
  }

  async triggerPresenterSync(reason = "Manual sync requested"): Promise<Contract | null> {
    return this.presenter.evaluateAndUpdate(reason, this.abortController.signal);
  }

  async notifyPresenterInbox(): Promise<void> {
    await this.drainPresenterInbox();
  }

  private async drainPresenterInbox(): Promise<void> {
    if (this.presenterInboxBusy) {
      this.pendingPresenterInboxCheck = true;
      return;
    }

    const { items, nextOffset } = await this.options.store.readPresenterInboxFromOffset(
      this.options.appId,
      this.presenterInboxOffset,
    );
    if (items.length === 0) return;

    this.presenterInboxOffset = nextOffset;
    this.presenterInboxBusy = true;

    try {
      await this.presenter.handleDirectChat(items, this.abortController.signal);
    } finally {
      this.presenterInboxBusy = false;
      if (this.pendingPresenterInboxCheck && !this.stopped) {
        this.pendingPresenterInboxCheck = false;
        void this.drainPresenterInbox();
      }
    }
  }

  private async drainInbox(): Promise<void> {
    if (this.workerBusy) {
      this.pendingInboxCheck = true;
      return;
    }

    const { items, nextOffset } = await this.options.store.readInboxFromOffset(
      this.options.appId,
      this.inboxOffset,
    );
    if (items.length === 0) return;

    this.inboxOffset = nextOffset;
    this.worker.setInboxOffset(nextOffset);
    this.workerBusy = true;

    try {
      const manifest = await this.options.store.readManifest(this.options.appId);
      const isSync = manifest?.mode === "sync";

      if (!isSync) {
        this.scheduleAsyncPresenter("New user prompt received");
      }

      await this.worker.processUserItems(items, {
        signal: this.abortController.signal,
        onStepComplete: async () => {
          const current = await this.options.store.readManifest(this.options.appId);
          if (current?.mode === "sync") {
            await this.presenter.evaluateAndUpdate(
              "Sync barrier after Worker turn",
              this.abortController.signal,
            );
          } else {
            this.scheduleAsyncPresenter("Worker completed turn", 600);
          }
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.options.store.appendEvent(this.options.appId, {
        type: "system",
        level: "error",
        message: `Worker error: ${msg}`,
      });
    } finally {
      this.workerBusy = false;
      if (this.pendingInboxCheck && !this.stopped) {
        this.pendingInboxCheck = false;
        void this.drainInbox();
      }
    }
  }

  private async onEventsChanged(): Promise<void> {
    const manifest = await this.options.store.readManifest(this.options.appId);
    if (!manifest || manifest.mode !== "async") return;

    const { events, nextOffset } = await this.options.store.readEventsFromOffset(
      this.options.appId,
      this.eventsOffset,
    );
    this.eventsOffset = nextOffset;
    if (events.length === 0) return;

    const hasFallback = events.some((e) => e.type === "op_fallback");
    const hasSignificant = events.some(
      (e) =>
        e.type === "user_prompt" ||
        e.type === "command_end" ||
        e.type === "action_run" ||
        (e.type === "worker_text" && e.done),
    );

    if (hasFallback) {
      this.scheduleAsyncPresenter("Worker emitted op_fallback — reconcile into UI", 300);
    } else if (hasSignificant) {
      this.scheduleAsyncPresenter("Significant Worker activity");
    }
  }

  private scheduleAsyncPresenter(reason: string, delayMs = this.asyncDebounceMs): void {
    this.pendingPresenterReason = reason;
    if (this.asyncTimer) return;
    this.asyncTimer = setTimeout(() => {
      this.asyncTimer = null;
      const r = this.pendingPresenterReason ?? "Periodic async update";
      this.pendingPresenterReason = null;
      if (!this.stopped) {
        void this.presenter.evaluateAndUpdate(r, this.abortController.signal);
      }
    }, delayMs);
  }

  stop(): void {
    this.stopped = true;
    this.abortController.abort();
    if (this.asyncTimer) {
      clearTimeout(this.asyncTimer);
      this.asyncTimer = null;
    }
    this.watchHandle?.close();
    this.watchHandle = null;
  }
}
