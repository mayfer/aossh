import type { AppStore } from "../core/app-store.ts";
import { OpDispatcher } from "../core/op-dispatcher.ts";
import type { Contract } from "../shared/schema.ts";
import type { WatchHandle } from "../transport/types.ts";
import type { ResolvedPiRuntime } from "./pi-models.ts";
import { PiPresenterAgent } from "./pi-presenter.ts";
import { PiWorkerAgent } from "./pi-worker.ts";

export interface DualAgentMetaHarnessOptions {
  store: AppStore;
  appId: string;
  workerRuntime: ResolvedPiRuntime;
  presenterRuntime: ResolvedPiRuntime;
  workspaceCwd: string;
  asyncDebounceMs?: number;
}

/**
 * Dual-agent Pi Meta-Harness coordinating Worker + Presenter over any Transport (SSH or local).
 *
 * Responsibilities (pure orchestration — Pi handles the agent loop, tools, retries & compaction):
 * 1. Routes Worker inbox (`inbox.jsonl`) -> PiWorkerAgent (with true mid-turn steering!).
 * 2. Routes isolated Presenter chat (`presenter_inbox.jsonl`) -> PiPresenterAgent (never interrupts Worker!).
 * 3. Supports live-switchable `async` (parallel) and `sync` (barrier) coordination modes.
 * 4. Exposes live abort/stop controls for either agent independently.
 */
export class DualAgentMetaHarness {
  private readonly dispatcher: OpDispatcher;
  private readonly worker: PiWorkerAgent;
  private readonly presenter: PiPresenterAgent;
  private readonly asyncDebounceMs: number;

  private watchHandle: WatchHandle | null = null;
  private inboxOffset = 0;
  private presenterInboxOffset = 0;
  private eventsOffset = 0;
  private drainingInbox = false;
  private pendingInboxDrain = false;
  private drainingPresenterInbox = false;
  private pendingPresenterDrain = false;
  private asyncTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPresenterReason: string | null = null;
  private midTurnActivityCount = 0;
  private stopped = false;

  constructor(private readonly options: DualAgentMetaHarnessOptions) {
    this.dispatcher = new OpDispatcher(options.store);
    this.worker = new PiWorkerAgent({
      store: options.store,
      dispatcher: this.dispatcher,
      runtime: options.workerRuntime,
      appId: options.appId,
      workspaceCwd: options.workspaceCwd,
    });
    this.presenter = new PiPresenterAgent({
      store: options.store,
      runtime: options.presenterRuntime,
      appId: options.appId,
      workspaceCwd: options.workspaceCwd,
    });
    this.asyncDebounceMs = options.asyncDebounceMs ?? 2500;
  }

  async start(): Promise<void> {
    const appId = this.options.appId;
    await this.options.store.transport.ensureConnected();

    const eventsInit = await this.options.store.readEventsTail(appId, 20);
    this.eventsOffset = eventsInit.nextOffset;

    // If re-attaching to an existing app that already has agent history, fast-forward
    // inbox offsets to EOF so we never replay old prompts on restart!
    const hasPriorAgentHistory = eventsInit.events.some((e) => e.type !== "user_prompt");
    if (hasPriorAgentHistory) {
      const [inboxInit, pInboxInit] = await Promise.all([
        this.options.store.readInboxFromOffset(appId, 0),
        this.options.store.readPresenterInboxFromOffset(appId, 0),
      ]);
      this.inboxOffset = inboxInit.nextOffset;
      this.worker.setInboxOffset(inboxInit.nextOffset);
      this.presenterInboxOffset = pInboxInit.nextOffset;
    }

    // Clear any stale "working" / "publishing" status left behind by a prior crashed/restarted process
    await this.options.store
      .updateActivity(appId, (cur) => ({
        ...cur,
        worker:
          cur.worker.status === "working" || cur.worker.status === "waiting_sync"
            ? { ...cur.worker, status: "idle", detail: "Idle", updatedAt: new Date().toISOString() }
            : cur.worker,
        presenter:
          cur.presenter.status === "working" || cur.presenter.status === "publishing"
            ? {
                ...cur.presenter,
                status: "idle",
                detail: "Idle",
                updatedAt: new Date().toISOString(),
              }
            : cur.presenter,
      }))
      .catch(() => {});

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

    if (!hasPriorAgentHistory) {
      await Promise.all([this.drainInbox(), this.drainPresenterInbox()]);
    }
  }

  async triggerPresenterSync(reason = "Manual sync requested"): Promise<Contract | null> {
    return this.presenter.evaluateAndUpdate(reason);
  }

  async notifyInbox(): Promise<void> {
    await this.drainInbox();
  }

  async notifyPresenterInbox(): Promise<void> {
    await this.drainPresenterInbox();
  }

  async abortWorker(): Promise<void> {
    await this.worker.abort();
  }

  async abortPresenter(): Promise<void> {
    await this.presenter.abort();
  }

  private async drainPresenterInbox(): Promise<void> {
    if (this.drainingPresenterInbox) {
      this.pendingPresenterDrain = true;
      return;
    }

    const { items, nextOffset } = await this.options.store.readPresenterInboxFromOffset(
      this.options.appId,
      this.presenterInboxOffset,
    );
    if (items.length === 0) return;

    this.presenterInboxOffset = nextOffset;
    this.drainingPresenterInbox = true;

    try {
      await this.presenter.handleDirectChat(items);
    } finally {
      this.drainingPresenterInbox = false;
      if (this.pendingPresenterDrain && !this.stopped) {
        this.pendingPresenterDrain = false;
        void this.drainPresenterInbox();
      }
    }
  }

  private async drainInbox(): Promise<void> {
    if (this.drainingInbox && !this.worker.isStreaming) {
      this.pendingInboxDrain = true;
      return;
    }

    const { items, nextOffset } = await this.options.store.readInboxFromOffset(
      this.options.appId,
      this.inboxOffset,
    );
    if (items.length === 0) return;

    this.inboxOffset = nextOffset;
    this.worker.setInboxOffset(nextOffset);

    // If Worker is currently streaming, immediately steer Pi mid-turn!
    if (this.worker.isStreaming) {
      await this.worker.processOrSteer(items);
      return;
    }

    this.drainingInbox = true;
    this.midTurnActivityCount = 0;
    try {
      // Do NOT trigger Presenter prematurely on prompt arrival — wait until real work
      // happens (turn completion or substantial multi-step activity mid-turn).
      await this.worker.processOrSteer(items, {
        onTurnEnd: async () => {
          this.midTurnActivityCount = 0;
          const current = await this.options.store.readManifest(this.options.appId);
          if (current?.mode === "sync") {
            await this.presenter.evaluateAndUpdate("Sync barrier after Worker turn");
          } else {
            this.scheduleAsyncPresenter("Worker completed turn", 500);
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
      this.drainingInbox = false;
      if (this.pendingInboxDrain && !this.stopped) {
        this.pendingInboxDrain = false;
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
    const stepMilestones = events.filter(
      (e) =>
        e.type === "command_end" ||
        e.type === "action_run" ||
        (e.type === "tool_result" && (e.tool === "edit" || e.tool === "write")),
    ).length;

    if (hasFallback) {
      this.scheduleAsyncPresenter("Worker emitted op_fallback — reconcile into UI", 300);
    } else if (stepMilestones > 0) {
      // Only wake Presenter mid-turn once the Worker has crossed a genuine multi-step
      // complexity threshold (>= 3 real commands/file edits), avoiding speculative rev 1 noise.
      this.midTurnActivityCount += stepMilestones;
      if (this.midTurnActivityCount >= 3) {
        this.midTurnActivityCount = 0;
        this.scheduleAsyncPresenter("Multi-step Worker progress milestone", this.asyncDebounceMs);
      }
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
        void this.presenter.evaluateAndUpdate(r);
      }
    }, delayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.asyncTimer) {
      clearTimeout(this.asyncTimer);
      this.asyncTimer = null;
    }
    this.watchHandle?.close();
    this.watchHandle = null;
    this.worker.dispose();
    this.presenter.dispose();
  }
}
