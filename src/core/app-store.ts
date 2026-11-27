import crypto from "node:crypto";
import {
  AppActivityStateSchema,
  AttentionProfileSchema,
  ContractSchema,
  defaultActivityState,
  defaultAttentionProfile,
  InboxItemSchema,
  ManifestSchema,
  PresenterChatMessageSchema,
  ScreenSchema,
  TargetedResponseSchema,
  WorkEventSchema,
  type ActionExecutionResult,
  type AppActivityState,
  type AppSnapshot,
  type AppSummary,
  type AttentionProfile,
  type Contract,
  type CoordinationMode,
  type InboxItem,
  type Manifest,
  type PresenterChatMessage,
  type Screen,
  type StateMutationSpec,
  type TargetedResponse,
  type WorkEvent,
} from "../shared/schema.ts";
import { applyStateMutation } from "../shared/bindings.ts";
import {
  assertSafeId,
  assertSafeScriptName,
  formatRevision,
  makeId,
  slugifyAppId,
} from "../shared/validation.ts";
import type { Transport } from "../transport/types.ts";

export interface CreateAppInput {
  appId?: string;
  title: string;
  description?: string;
  mode?: CoordinationMode;
  workspaceCwd?: string;
}

export interface PublishRevisionInput {
  title?: string;
  description?: string;
  presenterNote?: string;
  screen: Screen;
  contract: Omit<Contract, "revision"> & { revision?: number };
  initialState?: Record<string, unknown>;
  opScripts?: Record<string, string>;
  actionScripts?: Record<string, string>;
}

export class AppStore {
  private readonly stateLocks = new Map<string, Promise<void>>();

  constructor(readonly transport: Transport) {}

  appDir(appId: string): string {
    assertSafeId(appId, "appId");
    return `apps/${appId}`;
  }

  manifestPath(appId: string): string {
    return `${this.appDir(appId)}/manifest.json`;
  }

  eventsPath(appId: string): string {
    return `${this.appDir(appId)}/work/events.jsonl`;
  }

  inboxPath(appId: string): string {
    return `${this.appDir(appId)}/inbox.jsonl`;
  }

  activityPath(appId: string): string {
    return `${this.appDir(appId)}/work/activity.json`;
  }

  presenterInboxPath(appId: string): string {
    return `${this.appDir(appId)}/presenter_inbox.jsonl`;
  }

  presenterChatPath(appId: string): string {
    return `${this.appDir(appId)}/presenter_chat.jsonl`;
  }

  profilePath(appId: string): string {
    return `${this.appDir(appId)}/profile.json`;
  }

  projectProfilePath(workspaceCwd: string): string {
    const normalized = workspaceCwd.replace(/\/+$/, "") || "/";
    const base = normalized.split("/").filter(Boolean).pop() ?? "root";
    const slug = slugifyAppId(base).slice(0, 24);
    const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 10);
    return `projects/${slug}-${hash}/profile.json`;
  }

  statePath(appId: string, stateKey: string): string {
    assertSafeId(stateKey, "stateKey");
    return `${this.appDir(appId)}/state/${stateKey}.json`;
  }

  revDir(appId: string, revision: number): string {
    return `${this.appDir(appId)}/revisions/${formatRevision(revision)}`;
  }

  private async withStateLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.stateLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.stateLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.stateLocks.get(key) === chained) {
        this.stateLocks.delete(key);
      }
    }
  }

  async listApps(): Promise<AppSummary[]> {
    const ids = await this.transport.listDir("apps");
    const summaries: AppSummary[] = [];
    for (const id of ids) {
      if (!/^[a-zA-Z0-9]/.test(id)) continue;
      try {
        const manifest = await this.readManifest(id);
        if (!manifest) continue;
        summaries.push({
          appId: manifest.appId,
          title: manifest.title,
          description: manifest.description,
          revision: manifest.revision,
          mode: manifest.mode,
          updatedAt: manifest.updatedAt,
          presenterNote: manifest.presenterNote,
        });
      } catch {
        // Ignore broken app dirs when listing
      }
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  async createApp(input: CreateAppInput): Promise<Manifest> {
    const appId = assertSafeId(input.appId ? input.appId : slugifyAppId(input.title), "appId");
    const manifest: Manifest = ManifestSchema.parse({
      schemaVersion: 1,
      appId,
      title: input.title.trim() || appId,
      description: input.description,
      revision: 0,
      mode: input.mode ?? "async",
      workspaceCwd: input.workspaceCwd,
      updatedAt: new Date().toISOString(),
    });

    await this.transport.mkdirp(`${this.appDir(appId)}/work`);
    await this.transport.mkdirp(`${this.appDir(appId)}/state`);
    await this.transport.mkdirp(`${this.appDir(appId)}/revisions`);
    await this.transport.writeFileAtomic(
      this.manifestPath(appId),
      JSON.stringify(manifest, null, 2) + "\n",
    );

    // Seed this thread's attention profile from the workspace-level project profile if one exists
    if (manifest.workspaceCwd) {
      const shared = await this.readProjectProfile(manifest.workspaceCwd);
      if (shared && (shared.userSignals.length > 0 || shared.dismissedPatterns.length > 0)) {
        const seeded: AttentionProfile = {
          schemaVersion: 1,
          workspaceCwd: manifest.workspaceCwd,
          userSignals: [...shared.userSignals],
          dismissedPatterns: [...shared.dismissedPatterns],
          earnedLenses: [],
          projectTemplateSummary: shared.projectTemplateSummary,
          updatedAt: new Date().toISOString(),
        };
        await this.transport.writeFileAtomic(
          this.profilePath(appId),
          JSON.stringify(seeded, null, 2) + "\n",
        );
      }
    }

    await this.appendEvent(appId, {
      type: "system",
      level: "info",
      message: `Initialized "${manifest.title}" (${appId}) in ${manifest.mode} mode. Starting in clean chat — surfaces will appear progressively only as needed.`,
    });
    return manifest;
  }

  async readProjectProfile(workspaceCwd: string): Promise<AttentionProfile | null> {
    const raw = await this.transport.readFile(this.projectProfilePath(workspaceCwd));
    if (!raw) return null;
    try {
      return AttentionProfileSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async readProfile(appId: string): Promise<AttentionProfile> {
    const raw = await this.transport.readFile(this.profilePath(appId));
    if (raw) {
      try {
        return AttentionProfileSchema.parse(JSON.parse(raw));
      } catch {
        // fall through
      }
    }
    const manifest = await this.readManifest(appId).catch(() => null);
    if (manifest?.workspaceCwd) {
      const shared = await this.readProjectProfile(manifest.workspaceCwd);
      if (shared) {
        return {
          ...shared,
          earnedLenses: [],
        };
      }
    }
    return defaultAttentionProfile(manifest?.workspaceCwd);
  }

  async updateProfile(
    appId: string,
    updater: (current: AttentionProfile) => AttentionProfile,
  ): Promise<AttentionProfile> {
    return this.withStateLock(`__profile__:${appId}`, async () => {
      const current = await this.readProfile(appId);
      const manifest = await this.readManifest(appId).catch(() => null);
      const updated = AttentionProfileSchema.parse({
        ...updater(current),
        schemaVersion: 1,
        workspaceCwd: current.workspaceCwd ?? manifest?.workspaceCwd,
        updatedAt: new Date().toISOString(),
      });
      await this.transport.writeFileAtomic(
        this.profilePath(appId),
        JSON.stringify(updated, null, 2) + "\n",
      );

      // Propagate learned user psychology & dismissed patterns to workspace-level project profile
      const cwd = updated.workspaceCwd;
      if (cwd) {
        const projPath = this.projectProfilePath(cwd);
        const existingProj = (await this.readProjectProfile(cwd)) ?? defaultAttentionProfile(cwd);
        const mergeUniq = (a: string[], b: string[]) =>
          Array.from(new Set([...a, ...b])).slice(-40);
        const nextProj: AttentionProfile = AttentionProfileSchema.parse({
          ...existingProj,
          workspaceCwd: cwd,
          userSignals: mergeUniq(existingProj.userSignals, updated.userSignals),
          dismissedPatterns: mergeUniq(existingProj.dismissedPatterns, updated.dismissedPatterns),
          projectTemplateSummary:
            updated.projectTemplateSummary ?? existingProj.projectTemplateSummary,
          updatedAt: new Date().toISOString(),
        });
        await this.transport.writeFileAtomic(projPath, JSON.stringify(nextProj, null, 2) + "\n");
      }
      return updated;
    });
  }

  async saveProjectTemplate(appId: string): Promise<AttentionProfile> {
    const manifest = await this.readManifest(appId);
    if (!manifest) throw new Error(`App "${appId}" not found`);
    const rev = manifest.revision > 0 ? await this.readRevision(appId, manifest.revision) : null;
    const summary =
      rev && !("error" in rev)
        ? `Saved from "${manifest.title}" rev ${manifest.revision}: ${rev.contract.summary}`
        : `Saved attention preferences from "${manifest.title}"`;
    return this.updateProfile(appId, (cur) => ({
      ...cur,
      projectTemplateSummary: summary.slice(0, 600),
    }));
  }

  async submitTargetedResponses(
    appId: string,
    rawResponses: TargetedResponse[],
    additionalNote?: string,
  ): Promise<{ formattedText: string; updatedState: boolean }> {
    const manifest = await this.readManifest(appId);
    if (!manifest) throw new Error(`App "${appId}" not found`);
    const responses = rawResponses.map((r) => TargetedResponseSchema.parse(r));
    if (responses.length === 0 && !additionalNote?.trim()) {
      throw new Error("No responses or note provided");
    }

    const lines: string[] = [];
    if (responses.length > 0) {
      lines.push(
        `[Targeted Responses (${responses.length} ${responses.length === 1 ? "aspect" : "aspects"})]`,
      );
      responses.forEach((r, idx) => {
        const parts: string[] = [];
        if (r.choiceLabel || r.choice) {
          parts.push(`Choice: ${r.choiceLabel ?? r.choice}`);
        }
        if (r.note && r.note.trim()) {
          parts.push(`Note: ${r.note.trim()}`);
        }
        lines.push(
          `${idx + 1}. [${r.aspect.toUpperCase()} · ${r.id}] ${r.title} -> ${parts.join(" | ") || "Acknowledged"}`,
        );
      });
    }
    if (additionalNote && additionalNote.trim()) {
      if (lines.length > 0) lines.push("");
      lines.push(additionalNote.trim());
    }
    const formattedText = lines.join("\n");

    // Optimistically mark matching items in state files as responded/resolved so UI updates instantaneously
    let updatedState = false;
    const byStateKey = new Map<string, TargetedResponse[]>();
    for (const r of responses) {
      if (r.stateKey) {
        const arr = byStateKey.get(r.stateKey) ?? [];
        arr.push(r);
        byStateKey.set(r.stateKey, arr);
      }
    }

    const patchItemsInTree = (node: unknown, targets: Map<string, TargetedResponse>): boolean => {
      let changed = false;
      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && typeof item === "object" && "id" in item) {
            const id = String((item as Record<string, unknown>).id);
            const hit = targets.get(id);
            if (hit) {
              const rec = item as Record<string, unknown>;
              rec.resolved = true;
              if (hit.choice !== undefined) rec.chosenValue = hit.choice;
              if (hit.choiceLabel !== undefined) rec.chosenLabel = hit.choiceLabel;
              if (hit.note?.trim()) rec.userNote = hit.note.trim();
              if (!rec.status || rec.status === "open" || rec.status === "needs_input") {
                rec.status = "accepted";
              }
              changed = true;
            }
          }
        }
      } else if (node && typeof node === "object") {
        for (const val of Object.values(node as Record<string, unknown>)) {
          if (patchItemsInTree(val, targets)) changed = true;
        }
      }
      return changed;
    };

    for (const [stateKey, group] of byStateKey) {
      const targetMap = new Map(group.map((r) => [r.id, r]));
      await this.withStateLock(`${appId}:${stateKey}`, async () => {
        const current = await this.readStateKey(appId, stateKey);
        if (current && typeof current === "object") {
          const clone = structuredClone(current);
          if (patchItemsInTree(clone, targetMap)) {
            await this.transport.writeFileAtomic(
              this.statePath(appId, stateKey),
              JSON.stringify(clone, null, 2) + "\n",
            );
            updatedState = true;
          }
        }
      });
    }

    await this.appendEvent(appId, {
      type: "user_prompt",
      text: formattedText,
      source: "form",
    });
    await this.appendInbox(appId, {
      kind: "form_submit",
      revision: manifest.revision,
      action: "targeted_responses",
      text: formattedText,
      payload: { responses, note: additionalNote?.trim() || undefined },
    });

    return { formattedText, updatedState };
  }

  async readManifest(appId: string): Promise<Manifest | null> {
    const raw = await this.transport.readFile(this.manifestPath(appId));
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return ManifestSchema.parse(parsed);
  }

  async updateMode(appId: string, mode: CoordinationMode): Promise<Manifest> {
    const manifest = await this.readManifest(appId);
    if (!manifest) throw new Error(`App "${appId}" not found`);
    const next: Manifest = ManifestSchema.parse({
      ...manifest,
      mode,
      updatedAt: new Date().toISOString(),
    });
    await this.transport.writeFileAtomic(
      this.manifestPath(appId),
      JSON.stringify(next, null, 2) + "\n",
    );
    await this.appendEvent(appId, {
      type: "system",
      level: "info",
      message: `Coordination mode switched to ${mode.toUpperCase()}.`,
    });
    return next;
  }

  async readRevision(
    appId: string,
    revision: number,
  ): Promise<{ screen: Screen; contract: Contract } | { error: string }> {
    if (revision === 0) {
      return { error: "Revision 0 has no published presentation yet" };
    }
    const dir = this.revDir(appId, revision);
    const [screenRaw, contractRaw] = await Promise.all([
      this.transport.readFile(`${dir}/screen.json`),
      this.transport.readFile(`${dir}/contract.json`),
    ]);

    if (screenRaw === null) {
      return { error: `Missing screen.json in revision ${revision}` };
    }
    if (contractRaw === null) {
      return { error: `Missing contract.json in revision ${revision}` };
    }

    try {
      const screen = ScreenSchema.parse(JSON.parse(screenRaw));
      const contract = ContractSchema.parse(JSON.parse(contractRaw));
      if (contract.revision !== revision) {
        return {
          error: `Contract revision mismatch: expected ${revision}, got ${contract.revision}`,
        };
      }
      return { screen, contract };
    } catch (err) {
      return {
        error: `Malformed revision ${revision}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async readStateKey(appId: string, stateKey: string): Promise<unknown> {
    const raw = await this.transport.readFile(this.statePath(appId, stateKey));
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  async readState(appId: string, keys?: string[]): Promise<Record<string, unknown>> {
    let targetKeys = keys;
    if (!targetKeys) {
      const files = await this.transport.listDir(`${this.appDir(appId)}/state`);
      targetKeys = files
        .filter((f) => f.endsWith(".json") && !f.includes(".tmp."))
        .map((f) => f.slice(0, -5));
    }
    const entries = await Promise.all(
      targetKeys.map(async (k) => {
        try {
          const val = await this.readStateKey(appId, k);
          return [k, val] as const;
        } catch {
          return [k, undefined] as const;
        }
      }),
    );
    const state: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (v !== undefined) state[k] = v;
    }
    return state;
  }

  async writeStateKey(appId: string, stateKey: string, value: unknown): Promise<void> {
    const lockKey = `${appId}:${stateKey}`;
    await this.withStateLock(lockKey, async () => {
      await this.transport.writeFileAtomic(
        this.statePath(appId, stateKey),
        JSON.stringify(value, null, 2) + "\n",
      );
    });
  }

  async mutateState(
    appId: string,
    spec: StateMutationSpec,
    payload: unknown,
  ): Promise<unknown> {
    const lockKey = `${appId}:${spec.stateKey}`;
    return this.withStateLock(lockKey, async () => {
      const current = await this.readStateKey(appId, spec.stateKey);
      const next = applyStateMutation(current, spec, payload);
      await this.transport.writeFileAtomic(
        this.statePath(appId, spec.stateKey),
        JSON.stringify(next, null, 2) + "\n",
      );
      return next;
    });
  }

  /**
   * Atomically publishes a new immutable revision:
   * 1. Validates screen & contract strictly before touching remote files.
   * 2. Writes scripts & JSON into revisions/<nextRev>/ (invisible until manifest flips).
   * 3. Seeds any initialState keys atomically.
   * 4. Atomically swaps manifest.json to nextRev.
   */
  async publishRevision(
    appId: string,
    input: PublishRevisionInput,
  ): Promise<{ manifest: Manifest; screen: Screen; contract: Contract }> {
    const currentManifest = await this.readManifest(appId);
    if (!currentManifest) {
      throw new Error(`App "${appId}" does not exist`);
    }

    const nextRevision = currentManifest.revision + 1;
    const screen = ScreenSchema.parse(input.screen);
    const contract = ContractSchema.parse({
      ...input.contract,
      schemaVersion: 1,
      revision: nextRevision,
    });

    // Verify all shell op/action scripts exist in opScripts/actionScripts
    const opScripts = input.opScripts ?? {};
    const actionScripts = input.actionScripts ?? {};
    for (const op of contract.ops) {
      if (op.kind === "shell") {
        assertSafeScriptName(op.script);
        if (!(op.script in opScripts)) {
          throw new Error(`Op "${op.name}" references missing script "${op.script}"`);
        }
      }
    }
    for (const action of contract.actions) {
      if (action.kind === "shell") {
        assertSafeScriptName(action.script);
        if (!(action.script in actionScripts)) {
          throw new Error(`Action "${action.name}" references missing script "${action.script}"`);
        }
      }
    }

    const dir = this.revDir(appId, nextRevision);
    await this.transport.mkdirp(dir);

    for (const [name, content] of Object.entries(opScripts)) {
      assertSafeScriptName(name);
      await this.transport.writeFileAtomic(`${dir}/ops/${name}`, content, 0o755);
    }
    for (const [name, content] of Object.entries(actionScripts)) {
      assertSafeScriptName(name);
      await this.transport.writeFileAtomic(`${dir}/actions/${name}`, content, 0o755);
    }

    await this.transport.writeFileAtomic(
      `${dir}/screen.json`,
      JSON.stringify(screen, null, 2) + "\n",
    );
    await this.transport.writeFileAtomic(
      `${dir}/contract.json`,
      JSON.stringify(contract, null, 2) + "\n",
    );

    if (input.initialState) {
      for (const [key, val] of Object.entries(input.initialState)) {
        assertSafeId(key, "stateKey");
        await this.writeStateKey(appId, key, val);
      }
    }

    const nextManifest: Manifest = ManifestSchema.parse({
      ...currentManifest,
      title: input.title ?? screen.title ?? currentManifest.title,
      description: input.description ?? currentManifest.description,
      presenterNote: input.presenterNote ?? contract.summary.slice(0, 500),
      revision: nextRevision,
      updatedAt: new Date().toISOString(),
    });

    await this.transport.writeFileAtomic(
      this.manifestPath(appId),
      JSON.stringify(nextManifest, null, 2) + "\n",
    );

    await this.appendEvent(appId, {
      type: "presenter_status",
      phase: "publishing",
      revision: nextRevision,
      message: `Published revision ${nextRevision}: ${screen.title} (${contract.ops.length} ops, ${contract.actions.length} actions)`,
    });

    return { manifest: nextManifest, screen, contract };
  }

  async appendEvent(
    appId: string,
    event:
      | Omit<Extract<WorkEvent, { type: "user_prompt" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "worker_reasoning" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "worker_text" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "command_start" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "command_output" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "command_end" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "tool_call" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "tool_result" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "op_call" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "op_fallback" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "presenter_status" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "action_run" }>, "id" | "ts">
      | Omit<Extract<WorkEvent, { type: "system" }>, "id" | "ts">,
  ): Promise<WorkEvent> {
    const full = WorkEventSchema.parse({
      ...event,
      id: makeId("evt"),
      ts: new Date().toISOString(),
    });
    await this.transport.appendLine(this.eventsPath(appId), JSON.stringify(full));
    return full;
  }

  async readEventsTail(
    appId: string,
    maxLines = 400,
  ): Promise<{ events: WorkEvent[]; nextOffset: number }> {
    const { lines, byteSize } = await this.transport.readTailLines(
      this.eventsPath(appId),
      maxLines,
    );
    const events: WorkEvent[] = [];
    for (const line of lines) {
      try {
        events.push(WorkEventSchema.parse(JSON.parse(line)));
      } catch {
        // Skip malformed or partial lines cleanly
      }
    }
    return { events, nextOffset: byteSize };
  }

  async readEventsFromOffset(
    appId: string,
    byteOffset: number,
  ): Promise<{ events: WorkEvent[]; nextOffset: number }> {
    const { chunk, nextOffset } = await this.transport.readFromOffset(
      this.eventsPath(appId),
      byteOffset,
    );
    const events: WorkEvent[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(WorkEventSchema.parse(JSON.parse(trimmed)));
      } catch {
        // ignore partial/malformed
      }
    }
    return { events, nextOffset };
  }

  async appendInbox(
    appId: string,
    item: Omit<InboxItem, "id" | "ts">,
  ): Promise<InboxItem> {
    const full = InboxItemSchema.parse({
      ...item,
      id: makeId("inb"),
      ts: new Date().toISOString(),
    });
    await this.transport.appendLine(this.inboxPath(appId), JSON.stringify(full));
    return full;
  }

  async readInboxFromOffset(
    appId: string,
    byteOffset: number,
  ): Promise<{ items: InboxItem[]; nextOffset: number }> {
    const { chunk, nextOffset } = await this.transport.readFromOffset(
      this.inboxPath(appId),
      byteOffset,
    );
    const items: InboxItem[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(InboxItemSchema.parse(JSON.parse(trimmed)));
      } catch {
        // skip
      }
    }
    return { items, nextOffset };
  }

  async readActivity(appId: string): Promise<AppActivityState> {
    const raw = await this.transport.readFile(this.activityPath(appId));
    if (raw === null) return defaultActivityState();
    try {
      return AppActivityStateSchema.parse(JSON.parse(raw));
    } catch {
      return defaultActivityState();
    }
  }

  async updateActivity(
    appId: string,
    updater: (current: AppActivityState) => AppActivityState,
  ): Promise<AppActivityState> {
    return this.withStateLock(`__activity__:${appId}`, async () => {
      const current = await this.readActivity(appId);
      const next = AppActivityStateSchema.parse(updater(current));
      const behindCount = Math.max(0, next.workerEventSeq - next.presenterReviewedSeq);
      const normalized: AppActivityState = {
        ...next,
        unpresentedEventCount: behindCount,
        presentationBehind: behindCount > 0,
      };
      await this.transport.writeFileAtomic(
        this.activityPath(appId),
        JSON.stringify(normalized, null, 2) + "\n",
      );
      return normalized;
    });
  }

  async appendPresenterInbox(
    appId: string,
    text: string,
  ): Promise<PresenterChatMessage> {
    const msg = PresenterChatMessageSchema.parse({
      id: makeId("pinb"),
      ts: new Date().toISOString(),
      role: "user",
      text,
      done: true,
    });
    await this.transport.appendLine(this.presenterInboxPath(appId), JSON.stringify(msg));
    return msg;
  }

  async readPresenterInboxFromOffset(
    appId: string,
    byteOffset: number,
  ): Promise<{ items: PresenterChatMessage[]; nextOffset: number }> {
    const { chunk, nextOffset } = await this.transport.readFromOffset(
      this.presenterInboxPath(appId),
      byteOffset,
    );
    const items: PresenterChatMessage[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(PresenterChatMessageSchema.parse(JSON.parse(trimmed)));
      } catch {
        // skip
      }
    }
    return { items, nextOffset };
  }

  async appendPresenterChat(
    appId: string,
    msg: Omit<PresenterChatMessage, "id" | "ts"> & { id?: string },
  ): Promise<PresenterChatMessage> {
    const full = PresenterChatMessageSchema.parse({
      ...msg,
      id: msg.id ?? makeId("pchat"),
      ts: new Date().toISOString(),
    });
    await this.transport.appendLine(this.presenterChatPath(appId), JSON.stringify(full));
    return full;
  }

  async readPresenterChatTail(
    appId: string,
    maxLines = 200,
  ): Promise<{ messages: PresenterChatMessage[]; nextOffset: number }> {
    const { lines, byteSize } = await this.transport.readTailLines(
      this.presenterChatPath(appId),
      maxLines,
    );
    const messages: PresenterChatMessage[] = [];
    for (const line of lines) {
      try {
        messages.push(PresenterChatMessageSchema.parse(JSON.parse(line)));
      } catch {
        // skip
      }
    }
    return { messages, nextOffset: byteSize };
  }

  async readPresenterChatFromOffset(
    appId: string,
    byteOffset: number,
  ): Promise<{ messages: PresenterChatMessage[]; nextOffset: number }> {
    const { chunk, nextOffset } = await this.transport.readFromOffset(
      this.presenterChatPath(appId),
      byteOffset,
    );
    const messages: PresenterChatMessage[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        messages.push(PresenterChatMessageSchema.parse(JSON.parse(trimmed)));
      } catch {
        // skip
      }
    }
    return { messages, nextOffset };
  }

  async getSnapshot(
    appId: string,
    maxEvents = 400,
    lastGoodRevision?: { screen: Screen; contract: Contract } | null,
  ): Promise<{ snapshot: AppSnapshot; eventsOffset: number; presenterChatOffset: number }> {
    const manifest = await this.readManifest(appId);
    if (!manifest) {
      throw new Error(`App "${appId}" not found`);
    }

    let screen: Screen | null = null;
    let contract: Contract | null = null;
    let revisionError: string | undefined;

    if (manifest.revision > 0) {
      const rev = await this.readRevision(appId, manifest.revision);
      if ("error" in rev) {
        revisionError = rev.error;
        if (lastGoodRevision) {
          screen = lastGoodRevision.screen;
          contract = lastGoodRevision.contract;
        }
      } else {
        screen = rev.screen;
        contract = rev.contract;
      }
    }

    const [state, eventsRes, presenterChatRes, activity, profile, inboxTail] = await Promise.all([
      this.readState(appId),
      this.readEventsTail(appId, maxEvents),
      this.readPresenterChatTail(appId, 200),
      this.readActivity(appId),
      this.readProfile(appId),
      this.transport.readTailLines(this.inboxPath(appId), 200),
    ]);

    return {
      snapshot: {
        manifest,
        screen,
        contract,
        state,
        events: eventsRes.events,
        presenterChat: presenterChatRes.messages,
        activity,
        profile,
        inboxCount: inboxTail.lines.length,
        revisionError,
        fetchedAt: new Date().toISOString(),
      },
      eventsOffset: eventsRes.nextOffset,
      presenterChatOffset: presenterChatRes.nextOffset,
    };
  }

  async executeGuiAction(
    appId: string,
    params: {
      requestId: string;
      revision: number;
      action: string;
      payload?: unknown;
    },
  ): Promise<ActionExecutionResult> {
    assertSafeId(params.action, "action");
    const manifest = await this.readManifest(appId);
    if (!manifest) {
      return {
        requestId: params.requestId,
        appId,
        action: params.action,
        revision: params.revision,
        ok: false,
        message: `App "${appId}" not found`,
      };
    }

    if (manifest.revision !== params.revision) {
      return {
        requestId: params.requestId,
        appId,
        action: params.action,
        revision: params.revision,
        ok: false,
        staleRevision: true,
        message: `Screen updated to revision ${manifest.revision} (action targeted stale revision ${params.revision}). Review the updated view before invoking again.`,
      };
    }

    const rev = await this.readRevision(appId, manifest.revision);
    if ("error" in rev) {
      return {
        requestId: params.requestId,
        appId,
        action: params.action,
        revision: params.revision,
        ok: false,
        message: rev.error,
      };
    }

    const actionDef = rev.contract.actions.find((a) => a.name === params.action);
    if (!actionDef) {
      return {
        requestId: params.requestId,
        appId,
        action: params.action,
        revision: params.revision,
        ok: false,
        message: `Action "${params.action}" is not declared in revision ${manifest.revision}`,
      };
    }

    if (actionDef.kind === "inbox") {
      if (actionDef.alsoPatchState) {
        await this.mutateState(appId, actionDef.alsoPatchState, params.payload);
      }
      const summaryText =
        typeof params.payload === "string"
          ? params.payload
          : `[GUI ${actionDef.name}] ${JSON.stringify(params.payload ?? {})}`;
      await this.appendInbox(appId, {
        kind: actionDef.inboxKind,
        revision: manifest.revision,
        action: actionDef.name,
        text: summaryText,
        payload: params.payload,
      });
      await this.appendEvent(appId, {
        type: "user_prompt",
        text: summaryText,
        source: actionDef.inboxKind === "form_submit" ? "form" : "action",
      });
      return {
        requestId: params.requestId,
        appId,
        action: actionDef.name,
        revision: manifest.revision,
        ok: true,
        message: `Sent to Worker inbox (${actionDef.name})`,
      };
    }

    if (actionDef.kind === "state_patch") {
      await this.mutateState(
        appId,
        {
          stateKey: actionDef.stateKey,
          mutation: actionDef.mutation,
          path: actionDef.path,
          idField: actionDef.idField,
          maxItems: actionDef.maxItems,
        },
        params.payload,
      );
      if (actionDef.notifyInbox) {
        await this.appendInbox(appId, {
          kind: "action_intent",
          revision: manifest.revision,
          action: actionDef.name,
          text: `[GUI state update ${actionDef.name}] ${JSON.stringify(params.payload ?? {})}`,
          payload: params.payload,
        });
      }
      await this.appendEvent(appId, {
        type: "action_run",
        action: actionDef.name,
        revision: manifest.revision,
        ok: true,
        summary: `Updated state/${actionDef.stateKey}.json`,
      });
      return {
        requestId: params.requestId,
        appId,
        action: actionDef.name,
        revision: manifest.revision,
        ok: true,
        message: `Updated ${actionDef.stateKey}`,
      };
    }

    // kind === "shell"
    assertSafeScriptName(actionDef.script);
    const scriptRel = `${this.revDir(appId, manifest.revision)}/actions/${actionDef.script}`;
    const stdinPayload = JSON.stringify(params.payload ?? {});
    const env: Record<string, string> = {
      AOSSH_APP_ID: appId,
      AOSSH_REVISION: String(manifest.revision),
      AOSSH_ACTION: actionDef.name,
      AOSSH_BASE_DIR: this.transport.baseDir,
      AOSSH_APP_DIR: `${this.transport.baseDir}/apps/${appId}`,
      AOSSH_STATE_DIR: `${this.transport.baseDir}/apps/${appId}/state`,
    };
    if (manifest.workspaceCwd) {
      env.AOSSH_WORKSPACE_CWD = manifest.workspaceCwd;
    }

    const res = await this.transport.execScript(scriptRel, {
      stdin: stdinPayload,
      cwd: manifest.workspaceCwd,
      timeoutMs: actionDef.timeoutMs ?? 20_000,
      env,
    });

    const ok = res.exitCode === 0;
    await this.appendEvent(appId, {
      type: "action_run",
      action: actionDef.name,
      revision: manifest.revision,
      ok,
      exitCode: res.exitCode,
      stdout: res.stdout.slice(0, 8000),
      stderr: res.stderr.slice(0, 4000),
      summary: ok
        ? res.stdout.trim().split("\n")[0]?.slice(0, 200) || `Action "${actionDef.name}" succeeded`
        : res.stderr.trim().split("\n")[0]?.slice(0, 200) || `Exited with code ${res.exitCode}`,
    });

    if (actionDef.notifyInbox) {
      await this.appendInbox(appId, {
        kind: "action_intent",
        revision: manifest.revision,
        action: actionDef.name,
        text: `[GUI action ${actionDef.name} exit=${res.exitCode}] ${res.stdout.trim().slice(0, 400)}`,
        payload: {
          input: params.payload,
          exitCode: res.exitCode,
          stdout: res.stdout.slice(0, 2000),
          stderr: res.stderr.slice(0, 1000),
        },
      });
    }

    return {
      requestId: params.requestId,
      appId,
      action: actionDef.name,
      revision: manifest.revision,
      ok,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      message: ok
        ? res.stdout.trim() || `Completed "${actionDef.name}"`
        : res.stderr.trim() || `Action "${actionDef.name}" failed (exit ${res.exitCode})`,
    };
  }
}
