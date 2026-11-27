import { z } from "zod";
import { isSafeId, SAFE_SCRIPT_RE } from "./validation.ts";

export const safeIdSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isSafeId, "Must be a safe identifier (alphanumeric, ., _, -, no '..')");

export const safeScriptSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (s) => SAFE_SCRIPT_RE.test(s) && !s.includes(".."),
    "Must be a single safe script filename",
  );

export const CoordinationModeSchema = z.enum(["async", "sync"]);
export type CoordinationMode = z.infer<typeof CoordinationModeSchema>;

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  appId: safeIdSchema,
  title: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  revision: z.number().int().min(0),
  mode: CoordinationModeSchema.default("async"),
  workspaceCwd: z.string().max(512).optional(),
  presenterNote: z.string().max(600).optional(),
  updatedAt: z.string(),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const BindingRefSchema = z.object({
  $bind: z.string().min(1).max(200),
  fallback: z.unknown().optional(),
});
export type BindingRef = z.infer<typeof BindingRefSchema>;

export const BindableValueSchema = z.union([BindingRefSchema, z.unknown()]);

export const ToneSchema = z.enum([
  "default",
  "primary",
  "secondary",
  "success",
  "warning",
  "danger",
  "info",
]);
export type Tone = z.infer<typeof ToneSchema>;

export const StatusValueSchema = z.enum([
  "idle",
  "running",
  "success",
  "warning",
  "error",
  "waiting",
]);
export type StatusValue = z.infer<typeof StatusValueSchema>;

export const FormFieldSchema = z.object({
  name: safeIdSchema,
  label: z.string().min(1).max(120),
  type: z.enum(["text", "textarea", "number", "select", "checkbox", "radio"]),
  placeholder: z.string().max(200).optional(),
  helpText: z.string().max(300).optional(),
  required: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z
    .array(
      z.union([
        z.string(),
        z.object({ label: z.string(), value: z.string() }),
      ]),
    )
    .optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export type FormField = z.infer<typeof FormFieldSchema>;

export const TableColumnSchema = z.object({
  key: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  align: z.enum(["left", "center", "right"]).optional(),
  kind: z.enum(["text", "code", "badge", "number"]).optional(),
});
export type TableColumn = z.infer<typeof TableColumnSchema>;

export const RowActionSchema = z.object({
  label: z.string().min(1).max(60),
  action: safeIdSchema,
  tone: ToneSchema.optional(),
  confirm: z.string().max(300).optional(),
  payloadKey: z.string().max(100).optional(),
});
export type RowAction = z.infer<typeof RowActionSchema>;

export const ActionButtonItemSchema = z.object({
  label: z.string().min(1).max(80),
  action: safeIdSchema,
  tone: ToneSchema.optional(),
  confirm: z.string().max(300).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  disabledData: z.string().max(200).optional(),
});
export type ActionButtonItem = z.infer<typeof ActionButtonItemSchema>;

export type ScreenNode =
  | {
      type: "section";
      id?: string;
      title?: string;
      description?: string;
      collapsible?: boolean;
      defaultCollapsed?: boolean;
      children: ScreenNode[];
    }
  | {
      type: "row";
      id?: string;
      gap?: "sm" | "md" | "lg";
      children: ScreenNode[];
    }
  | {
      type: "grid";
      id?: string;
      columns?: 1 | 2 | 3 | 4;
      gap?: "sm" | "md" | "lg";
      children: ScreenNode[];
    }
  | {
      type: "tabs";
      id?: string;
      defaultTab?: string;
      tabs: Array<{
        id: string;
        label: string;
        badge?: unknown;
        children: ScreenNode[];
      }>;
    }
  | {
      type: "status";
      id?: string;
      label?: string;
      data?: string;
      state?: unknown;
      detail?: unknown;
      badge?: unknown;
    }
  | {
      type: "metric";
      id?: string;
      label: string;
      data?: string;
      value?: unknown;
      unit?: string;
      delta?: unknown;
      trend?: "up" | "down" | "neutral";
      tone?: Tone;
    }
  | {
      type: "progress";
      id?: string;
      label?: string;
      data?: string;
      current?: unknown;
      total?: unknown;
      status?: unknown;
      detail?: unknown;
    }
  | {
      type: "checklist";
      id?: string;
      label?: string;
      data: string;
      emptyText?: string;
      toggleAction?: string;
    }
  | {
      type: "table";
      id?: string;
      label?: string;
      data: string;
      columns: TableColumn[];
      emptyText?: string;
      rowActions?: RowAction[];
    }
  | {
      type: "form";
      id?: string;
      label?: string;
      description?: string;
      action: string;
      submitLabel?: string;
      resetOnSubmit?: boolean;
      data?: string;
      fields: FormField[];
    }
  | {
      type: "action";
      id?: string;
      label: string;
      action: string;
      description?: string;
      tone?: Tone;
      confirm?: string;
      payload?: Record<string, unknown>;
      disabledData?: string;
    }
  | {
      type: "action_bar";
      id?: string;
      label?: string;
      actions: ActionButtonItem[];
    }
  | {
      type: "log";
      id?: string;
      label?: string;
      data?: string;
      source?: "state" | "events";
      maxLines?: number;
    }
  | {
      type: "markdown";
      id?: string;
      label?: string;
      data?: string;
      content?: unknown;
    }
  | {
      type: "brief";
      id?: string;
      label?: string;
      data?: string;
      headline?: unknown;
      status?: unknown;
      bullets?: unknown;
      nextStep?: unknown;
    }
  | {
      type: "triage_list";
      id?: string;
      label?: string;
      category?: "critical" | "security" | "spec" | "bug" | "finding" | "general";
      data: string;
      emptyText?: string;
      respondAction?: string;
    }
  | {
      type: "decision_list";
      id?: string;
      label?: string;
      data: string;
      emptyText?: string;
      respondAction?: string;
    }
  | {
      type: "blast_radius";
      id?: string;
      label?: string;
      data: string;
      emptyText?: string;
      respondAction?: string;
    };

export const ScreenNodeSchema: z.ZodType<ScreenNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("section"),
      id: z.string().max(64).optional(),
      title: z.string().max(120).optional(),
      description: z.string().max(400).optional(),
      collapsible: z.boolean().optional(),
      defaultCollapsed: z.boolean().optional(),
      children: z.array(ScreenNodeSchema),
    }),
    z.object({
      type: z.literal("row"),
      id: z.string().max(64).optional(),
      gap: z.enum(["sm", "md", "lg"]).optional(),
      children: z.array(ScreenNodeSchema),
    }),
    z.object({
      type: z.literal("grid"),
      id: z.string().max(64).optional(),
      columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
      gap: z.enum(["sm", "md", "lg"]).optional(),
      children: z.array(ScreenNodeSchema),
    }),
    z.object({
      type: z.literal("tabs"),
      id: z.string().max(64).optional(),
      defaultTab: z.string().max(64).optional(),
      tabs: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            label: z.string().min(1).max(80),
            badge: BindableValueSchema.optional(),
            children: z.array(ScreenNodeSchema),
          }),
        )
        .min(1),
    }),
    z.object({
      type: z.literal("status"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().max(200).optional(),
      state: BindableValueSchema.optional(),
      detail: BindableValueSchema.optional(),
      badge: BindableValueSchema.optional(),
    }),
    z.object({
      type: z.literal("metric"),
      id: z.string().max(64).optional(),
      label: z.string().min(1).max(120),
      data: z.string().max(200).optional(),
      value: BindableValueSchema.optional(),
      unit: z.string().max(32).optional(),
      delta: BindableValueSchema.optional(),
      trend: z.enum(["up", "down", "neutral"]).optional(),
      tone: ToneSchema.optional(),
    }),
    z.object({
      type: z.literal("progress"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().max(200).optional(),
      current: BindableValueSchema.optional(),
      total: BindableValueSchema.optional(),
      status: BindableValueSchema.optional(),
      detail: BindableValueSchema.optional(),
    }),
    z.object({
      type: z.literal("checklist"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().min(1).max(200),
      emptyText: z.string().max(200).optional(),
      toggleAction: safeIdSchema.optional(),
    }),
    z.object({
      type: z.literal("table"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().min(1).max(200),
      columns: z.array(TableColumnSchema).min(1),
      emptyText: z.string().max(200).optional(),
      rowActions: z.array(RowActionSchema).optional(),
    }),
    z.object({
      type: z.literal("form"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      description: z.string().max(400).optional(),
      action: safeIdSchema,
      submitLabel: z.string().max(60).optional(),
      resetOnSubmit: z.boolean().optional(),
      data: z.string().max(200).optional(),
      fields: z.array(FormFieldSchema).min(1),
    }),
    z.object({
      type: z.literal("action"),
      id: z.string().max(64).optional(),
      label: z.string().min(1).max(80),
      action: safeIdSchema,
      description: z.string().max(300).optional(),
      tone: ToneSchema.optional(),
      confirm: z.string().max(300).optional(),
      payload: z.record(z.string(), z.unknown()).optional(),
      disabledData: z.string().max(200).optional(),
    }),
    z.object({
      type: z.literal("action_bar"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      actions: z.array(ActionButtonItemSchema).min(1),
    }),
    z.object({
      type: z.literal("log"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().max(200).optional(),
      source: z.enum(["state", "events"]).optional(),
      maxLines: z.number().int().min(10).max(2000).optional(),
    }),
    z.object({
      type: z.literal("markdown"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().max(200).optional(),
      content: BindableValueSchema.optional(),
    }),
    z.object({
      type: z.literal("brief"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().max(200).optional(),
      headline: BindableValueSchema.optional(),
      status: BindableValueSchema.optional(),
      bullets: BindableValueSchema.optional(),
      nextStep: BindableValueSchema.optional(),
    }),
    z.object({
      type: z.literal("triage_list"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      category: z
        .enum(["critical", "security", "spec", "bug", "finding", "general"])
        .optional(),
      data: z.string().min(1).max(200),
      emptyText: z.string().max(200).optional(),
      respondAction: safeIdSchema.optional(),
    }),
    z.object({
      type: z.literal("decision_list"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().min(1).max(200),
      emptyText: z.string().max(200).optional(),
      respondAction: safeIdSchema.optional(),
    }),
    z.object({
      type: z.literal("blast_radius"),
      id: z.string().max(64).optional(),
      label: z.string().max(120).optional(),
      data: z.string().min(1).max(200),
      emptyText: z.string().max(200).optional(),
      respondAction: safeIdSchema.optional(),
    }),
  ]),
);

export const ScreenSchema = z.object({
  schemaVersion: z.literal(1),
  title: z.string().min(1).max(120),
  subtitle: z.string().max(300).optional(),
  stateKeys: z.array(safeIdSchema).default([]),
  components: z.array(ScreenNodeSchema),
});
export type Screen = z.infer<typeof ScreenSchema>;

export const StateMutationKindSchema = z.enum([
  "set",
  "merge",
  "set_path",
  "upsert_item",
  "append_item",
  "remove_item",
  "append_log",
  "increment",
]);
export type StateMutationKind = z.infer<typeof StateMutationKindSchema>;

export const ArgFieldSchema = z.object({
  type: z.enum(["string", "number", "boolean", "object", "array", "any"]),
  required: z.boolean().optional(),
  description: z.string().max(300).optional(),
  enum: z.array(z.string()).optional(),
});
export type ArgFieldSpec = z.infer<typeof ArgFieldSchema>;

export const StateMutationSpecSchema = z.object({
  stateKey: safeIdSchema,
  mutation: StateMutationKindSchema,
  path: z.string().max(200).optional(),
  idField: z.string().max(64).optional(),
  maxItems: z.number().int().min(1).max(2000).optional(),
});
export type StateMutationSpec = z.infer<typeof StateMutationSpecSchema>;

export const PresenterOpSchema = z.discriminatedUnion("kind", [
  z.object({
    name: safeIdSchema,
    aliases: z.array(safeIdSchema).optional(),
    description: z.string().min(1).max(400),
    argsSchema: z.record(z.string(), ArgFieldSchema).optional(),
    kind: z.literal("state"),
    stateKey: safeIdSchema,
    mutation: StateMutationKindSchema,
    path: z.string().max(200).optional(),
    idField: z.string().max(64).optional(),
    maxItems: z.number().int().min(1).max(2000).optional(),
  }),
  z.object({
    name: safeIdSchema,
    aliases: z.array(safeIdSchema).optional(),
    description: z.string().min(1).max(400),
    argsSchema: z.record(z.string(), ArgFieldSchema).optional(),
    kind: z.literal("shell"),
    script: safeScriptSchema,
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
  }),
]);
export type PresenterOp = z.infer<typeof PresenterOpSchema>;

export const GuiActionSchema = z.discriminatedUnion("kind", [
  z.object({
    name: safeIdSchema,
    description: z.string().max(400).optional(),
    confirm: z.string().max(300).optional(),
    kind: z.literal("shell"),
    script: safeScriptSchema,
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
    notifyInbox: z.boolean().optional(),
  }),
  z.object({
    name: safeIdSchema,
    description: z.string().max(400).optional(),
    confirm: z.string().max(300).optional(),
    kind: z.literal("inbox"),
    inboxKind: z.enum(["prompt", "form_submit", "action_intent"]).default("action_intent"),
    alsoPatchState: StateMutationSpecSchema.optional(),
  }),
  z.object({
    name: safeIdSchema,
    description: z.string().max(400).optional(),
    confirm: z.string().max(300).optional(),
    kind: z.literal("state_patch"),
    stateKey: safeIdSchema,
    mutation: StateMutationKindSchema,
    path: z.string().max(200).optional(),
    idField: z.string().max(64).optional(),
    maxItems: z.number().int().min(1).max(2000).optional(),
    notifyInbox: z.boolean().optional(),
  }),
]);
export type GuiAction = z.infer<typeof GuiActionSchema>;

export const ContractSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(1),
  summary: z.string().min(1).max(1000),
  ops: z.array(PresenterOpSchema).default([]),
  actions: z.array(GuiActionSchema).default([]),
});
export type Contract = z.infer<typeof ContractSchema>;

const EventBase = {
  id: z.string().min(1),
  ts: z.string(),
};

export const WorkEventSchema = z.discriminatedUnion("type", [
  z.object({
    ...EventBase,
    type: z.literal("user_prompt"),
    text: z.string(),
    source: z.enum(["chat", "form", "action"]).default("chat"),
  }),
  z.object({
    ...EventBase,
    type: z.literal("worker_reasoning"),
    streamId: z.string(),
    text: z.string(),
    done: z.boolean().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("worker_text"),
    streamId: z.string(),
    text: z.string(),
    done: z.boolean().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("command_start"),
    commandId: z.string(),
    command: z.string(),
    cwd: z.string().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("command_output"),
    commandId: z.string(),
    stream: z.enum(["stdout", "stderr"]),
    chunk: z.string(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("command_end"),
    commandId: z.string(),
    exitCode: z.number().int(),
    durationMs: z.number().min(0),
  }),
  z.object({
    ...EventBase,
    type: z.literal("tool_call"),
    tool: z.string(),
    argsSummary: z.string(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("tool_result"),
    tool: z.string(),
    ok: z.boolean(),
    summary: z.string(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("op_call"),
    op: z.string(),
    revision: z.number().int(),
    args: z.unknown(),
    ok: z.boolean(),
    summary: z.string().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("op_fallback"),
    op: z.string(),
    fromRevision: z.number().int().optional(),
    activeRevision: z.number().int(),
    args: z.unknown(),
    reason: z.string(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("presenter_status"),
    phase: z.enum(["idle", "thinking", "publishing", "synced", "error"]),
    message: z.string(),
    revision: z.number().int().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("action_run"),
    action: z.string(),
    revision: z.number().int(),
    ok: z.boolean(),
    exitCode: z.number().int().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    summary: z.string().optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("system"),
    level: z.enum(["info", "warn", "error"]),
    message: z.string(),
  }),
]);
export type WorkEvent = z.infer<typeof WorkEventSchema>;

export const InboxItemSchema = z.object({
  id: z.string().min(1),
  ts: z.string(),
  kind: z.enum(["prompt", "form_submit", "action_intent"]),
  revision: z.number().int().min(0),
  action: z.string().optional(),
  text: z.string().optional(),
  payload: z.unknown().optional(),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const PresenterChatMessageSchema = z.object({
  id: z.string().min(1),
  ts: z.string(),
  role: z.enum(["user", "presenter"]),
  text: z.string(),
  revision: z.number().int().min(0).optional(),
  done: z.boolean().optional(),
});
export type PresenterChatMessage = z.infer<typeof PresenterChatMessageSchema>;

export const AgentUsageStatsSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  totalTokens: z.number().int().min(0).default(0),
  costUsd: z.number().min(0).default(0),
  contextPercent: z.number().min(0).max(100).optional(),
});
export type AgentUsageStats = z.infer<typeof AgentUsageStatsSchema>;

export const AppActivityStateSchema = z.object({
  worker: z.object({
    status: z.enum(["idle", "working", "waiting_sync", "error"]).default("idle"),
    detail: z.string().optional(),
    updatedAt: z.string(),
    stats: AgentUsageStatsSchema.optional(),
  }),
  presenter: z.object({
    status: z.enum(["idle", "working", "publishing", "done", "error"]).default("idle"),
    detail: z.string().optional(),
    updatedAt: z.string(),
    lastRevision: z.number().int().min(0).optional(),
    stats: AgentUsageStatsSchema.optional(),
  }),
  workerEventSeq: z.number().int().min(0).default(0),
  presenterReviewedSeq: z.number().int().min(0).default(0),
  presentationBehind: z.boolean().default(false),
  unpresentedEventCount: z.number().int().min(0).default(0),
});
export type AppActivityState = z.infer<typeof AppActivityStateSchema>;

export function defaultActivityState(): AppActivityState {
  const now = new Date().toISOString();
  return {
    worker: { status: "idle", detail: "Ready for prompt", updatedAt: now },
    presenter: { status: "idle", detail: "Waiting for work stream", updatedAt: now },
    workerEventSeq: 0,
    presenterReviewedSeq: 0,
    presentationBehind: false,
    unpresentedEventCount: 0,
  };
}

export const EarnedLensSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.string().min(1).max(40),
  title: z.string().min(1).max(120),
  reason: z.string().min(1).max(300),
  addedAtRev: z.number().int().min(0).default(1),
});
export type EarnedLens = z.infer<typeof EarnedLensSchema>;

export const AttentionProfileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  workspaceCwd: z.string().max(512).optional(),
  userSignals: z.array(z.string().max(300)).default([]),
  dismissedPatterns: z.array(z.string().max(300)).default([]),
  earnedLenses: z.array(EarnedLensSchema).default([]),
  projectTemplateSummary: z.string().max(600).optional(),
  updatedAt: z.string(),
});
export type AttentionProfile = z.infer<typeof AttentionProfileSchema>;

export function defaultAttentionProfile(workspaceCwd?: string): AttentionProfile {
  return {
    schemaVersion: 1,
    workspaceCwd,
    userSignals: [],
    dismissedPatterns: [],
    earnedLenses: [],
    updatedAt: new Date().toISOString(),
  };
}

export const TargetedResponseSchema = z.object({
  id: z.string().min(1).max(120),
  aspect: z.string().min(1).max(80),
  title: z.string().min(1).max(200),
  choice: z.string().max(200).optional(),
  choiceLabel: z.string().max(200).optional(),
  note: z.string().max(2000).optional(),
  stateKey: safeIdSchema.optional(),
});
export type TargetedResponse = z.infer<typeof TargetedResponseSchema>;

export interface AppSummary {
  appId: string;
  title: string;
  description?: string;
  revision: number;
  mode: CoordinationMode;
  updatedAt: string;
  presenterNote?: string;
}

export interface AppSnapshot {
  manifest: Manifest;
  screen: Screen | null;
  contract: Contract | null;
  state: Record<string, unknown>;
  events: WorkEvent[];
  presenterChat: PresenterChatMessage[];
  activity: AppActivityState;
  profile: AttentionProfile;
  inboxCount: number;
  revisionError?: string;
  fetchedAt: string;
}

export interface ActionExecutionResult {
  requestId: string;
  appId: string;
  action: string;
  revision: number;
  ok: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  message?: string;
  staleRevision?: boolean;
}

export type BridgeClientMessage =
  | { type: "list_apps" }
  | { type: "select_app"; appId: string }
  | {
      type: "create_app";
      requestId: string;
      appId?: string;
      title: string;
      mode?: CoordinationMode;
      workspaceCwd?: string;
      initialPrompt?: string;
    }
  | { type: "send_prompt"; requestId: string; appId: string; text: string }
  | { type: "send_presenter_prompt"; requestId: string; appId: string; text: string }
  | {
      type: "send_targeted_responses";
      requestId: string;
      appId: string;
      responses: TargetedResponse[];
      note?: string;
    }
  | {
      type: "save_project_template";
      requestId: string;
      appId: string;
    }
  | {
      type: "invoke_action";
      requestId: string;
      appId: string;
      revision: number;
      action: string;
      payload?: unknown;
    }
  | { type: "set_mode"; requestId: string; appId: string; mode: CoordinationMode }
  | { type: "trigger_presenter_sync"; requestId: string; appId: string }
  | {
      type: "abort_agent";
      requestId: string;
      appId: string;
      target: "worker" | "presenter";
    }
  | { type: "ping" };

export type BridgeServerMessage =
  | {
      type: "hello";
      targetLabel: string;
      transportKind: "ssh" | "local";
      connected: boolean;
      agentAttached: boolean;
      agentProvider?: string;
      defaultAppId?: string;
    }
  | { type: "connection_status"; connected: boolean; detail?: string }
  | { type: "apps_list"; apps: AppSummary[] }
  | { type: "app_snapshot"; snapshot: AppSnapshot }
  | { type: "events_append"; appId: string; events: WorkEvent[] }
  | { type: "presenter_chat_append"; appId: string; messages: PresenterChatMessage[] }
  | { type: "activity_update"; appId: string; activity: AppActivityState }
  | { type: "profile_update"; appId: string; profile: AttentionProfile }
  | { type: "state_update"; appId: string; state: Record<string, unknown> }
  | { type: "action_result"; result: ActionExecutionResult }
  | {
      type: "request_ack";
      requestId: string;
      ok: boolean;
      error?: string;
      appId?: string;
    }
  | { type: "pong" };
