import fs from "node:fs";

export type ProviderKind = "anthropic" | "openai" | "openrouter" | "gemini";

export interface LlmToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type LlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      reasoning?: string;
      reasoningDetails?: unknown[];
      toolCalls?: LlmToolCall[];
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName: string;
      content: string;
    };

export interface LlmStreamCallbacks {
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
}

export interface LlmTurnResult {
  text: string;
  reasoning: string;
  reasoningDetails?: unknown[];
  toolCalls: LlmToolCall[];
  stopReason?: string;
}

export interface LlmConfig {
  provider: ProviderKind;
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
}

function readSecretEnvOrFile(
  envName: string,
  fileEnvName: string,
  explicitFile?: string,
): string | undefined {
  const direct = process.env[envName]?.trim();
  if (direct) return direct;
  const filePath = explicitFile ?? process.env[fileEnvName]?.trim();
  if (filePath && fs.existsSync(filePath)) {
    const val = fs.readFileSync(filePath, "utf8").trim();
    if (val) return val;
  }
  return undefined;
}

export function detectLlmConfig(
  role: "worker" | "presenter",
  overrides?: {
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    apiKeyFile?: string;
  },
): LlmConfig | null {
  const roleUpper = role.toUpperCase();
  const requestedProvider = (
    overrides?.provider ??
    process.env[`AOSSH_${roleUpper}_PROVIDER`] ??
    process.env.AOSSH_PROVIDER ??
    ""
  )
    .toLowerCase()
    .trim();

  const openrouterKey = readSecretEnvOrFile(
    "OPENROUTER_API_KEY",
    "OPENROUTER_API_KEY_FILE",
    requestedProvider === "openrouter" ? overrides?.apiKeyFile : undefined,
  );
  const anthropicKey = readSecretEnvOrFile(
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_API_KEY_FILE",
    requestedProvider === "anthropic" ? overrides?.apiKeyFile : undefined,
  );
  const openaiKey = readSecretEnvOrFile(
    "OPENAI_API_KEY",
    "OPENAI_API_KEY_FILE",
    requestedProvider === "openai" ? overrides?.apiKeyFile : undefined,
  );
  const geminiKey =
    readSecretEnvOrFile(
      "GEMINI_API_KEY",
      "GEMINI_API_KEY_FILE",
      requestedProvider === "gemini" ? overrides?.apiKeyFile : undefined,
    ) ?? readSecretEnvOrFile("GOOGLE_API_KEY", "GOOGLE_API_KEY_FILE");

  const openaiBaseUrl =
    overrides?.baseUrl ?? process.env.AOSSH_BASE_URL ?? process.env.OPENAI_BASE_URL;

  const pickModel = (fallback: string): string =>
    overrides?.model ??
    process.env[`AOSSH_${roleUpper}_MODEL`] ??
    process.env.AOSSH_MODEL ??
    fallback;

  if (requestedProvider === "openrouter" || (!requestedProvider && openrouterKey)) {
    const key = openrouterKey ?? readSecretEnvOrFile("OPENROUTER_API_KEY", "OPENROUTER_API_KEY_FILE", overrides?.apiKeyFile);
    if (!key) return null;
    return {
      provider: "openrouter",
      apiKey: key,
      model: pickModel(process.env.OPENROUTER_MODEL ?? "google/gemini-4-neon"),
      baseUrl: (
        overrides?.baseUrl ??
        process.env.OPENROUTER_BASE_URL ??
        "https://openrouter.ai/api/v1"
      ).replace(/\/+$/, ""),
    };
  }

  if (requestedProvider === "anthropic" || (!requestedProvider && anthropicKey)) {
    if (!anthropicKey) return null;
    return {
      provider: "anthropic",
      apiKey: anthropicKey,
      model: pickModel(process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514"),
      baseUrl: overrides?.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    };
  }

  if (
    requestedProvider === "openai" ||
    (!requestedProvider && (openaiKey || openaiBaseUrl))
  ) {
    return {
      provider: "openai",
      apiKey: openaiKey ?? "local",
      model: pickModel(process.env.OPENAI_MODEL ?? "gpt-4.1"),
      baseUrl: (openaiBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
    };
  }

  if (requestedProvider === "gemini" || (!requestedProvider && geminiKey)) {
    if (!geminiKey) return null;
    return {
      provider: "gemini",
      apiKey: geminiKey,
      model: pickModel(process.env.GEMINI_MODEL ?? "gemini-2.5-flash"),
      baseUrl:
        overrides?.baseUrl ??
        process.env.GEMINI_BASE_URL ??
        "https://generativelanguage.googleapis.com/v1beta",
    };
  }

  return null;
}

export async function runLlmTurn(
  config: LlmConfig,
  messages: LlmMessage[],
  tools: LlmToolDef[],
  callbacks: LlmStreamCallbacks = {},
  signal?: AbortSignal,
): Promise<LlmTurnResult> {
  switch (config.provider) {
    case "anthropic":
      return callAnthropic(config, messages, tools, callbacks, signal);
    case "openai":
    case "openrouter":
      return callOpenAiCompatible(config, messages, tools, callbacks, signal);
    case "gemini":
      return callGemini(config, messages, tools, callbacks, signal);
  }
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join("\n") };
            dataLines = [];
            currentEvent = undefined;
          }
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}

function safeJsonParse(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { _raw: trimmed };
  }
}

async function callAnthropic(
  config: LlmConfig,
  messages: LlmMessage[],
  tools: LlmToolDef[],
  callbacks: LlmStreamCallbacks,
  signal?: AbortSignal,
): Promise<LlmTurnResult> {
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const apiMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      apiMessages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.arguments,
        });
      }
      if (blocks.length > 0) {
        apiMessages.push({ role: "assistant", content: blocks });
      }
    } else if (m.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
      };
      const prev = apiMessages[apiMessages.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(block);
      } else {
        apiMessages.push({ role: "user", content: [block] });
      }
    }
  }

  const url = `${(config.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`;
  const resp = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: config.maxTokens ?? 8192,
      stream: true,
      ...(systemText ? { system: systemText } : {}),
      messages: apiMessages,
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    }),
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Anthropic API error (${resp.status}): ${errText.slice(0, 600)}`);
  }

  let text = "";
  let reasoning = "";
  let stopReason: string | undefined;
  const activeTools = new Map<number, { id: string; name: string; jsonBuf: string }>();

  for await (const evt of parseSseStream(resp.body)) {
    if (!evt.data || evt.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = payload.type;
    if (type === "content_block_start") {
      const idx = Number(payload.index ?? 0);
      const block = payload.content_block as Record<string, unknown> | undefined;
      if (block?.type === "tool_use") {
        activeTools.set(idx, {
          id: String(block.id ?? `tool_${idx}`),
          name: String(block.name ?? ""),
          jsonBuf: "",
        });
      }
    } else if (type === "content_block_delta") {
      const idx = Number(payload.index ?? 0);
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        text += delta.text;
        callbacks.onTextDelta?.(delta.text);
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        reasoning += delta.thinking;
        callbacks.onReasoningDelta?.(delta.thinking);
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const entry = activeTools.get(idx);
        if (entry) entry.jsonBuf += delta.partial_json;
      }
    } else if (type === "message_delta") {
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === "string") stopReason = delta.stop_reason;
    }
  }

  const toolCalls: LlmToolCall[] = Array.from(activeTools.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      arguments: safeJsonParse(entry.jsonBuf),
    }));

  return { text, reasoning, toolCalls, stopReason };
}

function mergeReasoningDetail(list: unknown[], item: Record<string, unknown>): void {
  const idx = typeof item.index === "number" ? item.index : undefined;
  const type = typeof item.type === "string" ? item.type : undefined;

  if (idx !== undefined) {
    const existing = list.find(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as Record<string, unknown>).index === idx &&
        (entry as Record<string, unknown>).type === type,
    ) as Record<string, unknown> | undefined;

    if (existing) {
      if (typeof item.text === "string") {
        existing.text = `${typeof existing.text === "string" ? existing.text : ""}${item.text}`;
      }
      if (typeof item.summary === "string") {
        existing.summary = `${typeof existing.summary === "string" ? existing.summary : ""}${item.summary}`;
      }
      if (typeof item.data === "string") {
        existing.data = item.data;
      }
      if (typeof item.signature === "string") {
        existing.signature = item.signature;
      }
      if (typeof item.id === "string") {
        existing.id = item.id;
      }
      return;
    }
  }
  list.push({ ...item });
}

async function callOpenAiCompatible(
  config: LlmConfig,
  messages: LlmMessage[],
  tools: LlmToolDef[],
  callbacks: LlmStreamCallbacks,
  signal?: AbortSignal,
): Promise<LlmTurnResult> {
  const apiMessages = messages.map((m) => {
    if (m.role === "assistant") {
      return {
        role: "assistant",
        content: m.content || null,
        ...(m.reasoningDetails && m.reasoningDetails.length > 0
          ? { reasoning_details: m.reasoningDetails }
          : {}),
        ...(m.toolCalls && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments),
                },
              })),
            }
          : {}),
      };
    }
    if (m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.toolCallId,
        content: m.content,
      };
    }
    return { role: m.role, content: m.content };
  });

  const defaultBase =
    config.provider === "openrouter"
      ? "https://openrouter.ai/api/v1"
      : "https://api.openai.com/v1";
  const url = `${(config.baseUrl ?? defaultBase).replace(/\/+$/, "")}/chat/completions`;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${config.apiKey}`,
  };
  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://aossh.local";
    headers["X-Title"] = "aossh";
  }

  const resp = await fetch(url, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify({
      model: config.model,
      stream: true,
      messages: apiMessages,
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    }),
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => "");
    const label = config.provider === "openrouter" ? "OpenRouter" : "OpenAI";
    throw new Error(`${label} API error (${resp.status}): ${errText.slice(0, 600)}`);
  }

  let text = "";
  let reasoning = "";
  const reasoningDetails: unknown[] = [];
  let stopReason: string | undefined;
  const toolAcc = new Map<number, { id: string; name: string; argBuf: string }>();

  for await (const evt of parseSseStream(resp.body)) {
    if (!evt.data || evt.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.error && typeof payload.error === "object") {
      const errObj = payload.error as Record<string, unknown>;
      throw new Error(`Stream error: ${String(errObj.message ?? JSON.stringify(errObj))}`);
    }
    const choices = payload.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === "string") {
      stopReason = choice.finish_reason;
    }
    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta) continue;

    // Collect OpenRouter reasoning_details for multi-turn tool continuity (e.g., Gemini thought signatures)
    let detailReasoningText = "";
    if (Array.isArray(delta.reasoning_details)) {
      for (const rawItem of delta.reasoning_details) {
        if (typeof rawItem === "object" && rawItem !== null) {
          const item = rawItem as Record<string, unknown>;
          mergeReasoningDetail(reasoningDetails, item);
          if (typeof item.text === "string" && item.text.length > 0) {
            detailReasoningText += item.text;
          } else if (typeof item.summary === "string" && item.summary.length > 0) {
            detailReasoningText += item.summary;
          }
        }
      }
    }

    const directReasoning =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";

    const reasoningChunk = directReasoning || detailReasoningText;
    if (reasoningChunk) {
      reasoning += reasoningChunk;
      callbacks.onReasoningDelta?.(reasoningChunk);
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      text += delta.content;
      callbacks.onTextDelta?.(delta.content);
    }

    const tcDeltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
    if (tcDeltas) {
      for (const tc of tcDeltas) {
        const idx = Number(tc.index ?? 0);
        const existing = toolAcc.get(idx) ?? {
          id: `call_${idx}`,
          name: "",
          argBuf: "",
        };
        if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
        const fn = tc.function as Record<string, unknown> | undefined;
        if (typeof fn?.name === "string") existing.name += fn.name;
        if (typeof fn?.arguments === "string") existing.argBuf += fn.arguments;
        toolAcc.set(idx, existing);
      }
    }
  }

  const toolCalls: LlmToolCall[] = Array.from(toolAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      arguments: safeJsonParse(entry.argBuf),
    }));

  return {
    text,
    reasoning,
    reasoningDetails: reasoningDetails.length > 0 ? reasoningDetails : undefined,
    toolCalls,
    stopReason,
  };
}

async function callGemini(
  config: LlmConfig,
  messages: LlmMessage[],
  tools: LlmToolDef[],
  callbacks: LlmStreamCallbacks,
  signal?: AbortSignal,
): Promise<LlmTurnResult> {
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      const parts: unknown[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const respPart = {
        functionResponse: {
          name: m.toolName,
          response: { output: m.content },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push(respPart);
      } else {
        contents.push({ role: "user", parts: [respPart] });
      }
    }
  }

  const base = (
    config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");
  const url = `${base}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.apiKey)}`;

  const resp = await fetch(url, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      ...(tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: sanitizeGeminiSchema(t.parameters),
                })),
              },
            ],
          }
        : {}),
    }),
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Gemini API error (${resp.status}): ${errText.slice(0, 600)}`);
  }

  let text = "";
  let reasoning = "";
  const toolCalls: LlmToolCall[] = [];
  let stopReason: string | undefined;

  for await (const evt of parseSseStream(resp.body)) {
    if (!evt.data || evt.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    const cand = candidates?.[0];
    if (!cand) continue;
    if (typeof cand.finishReason === "string") stopReason = cand.finishReason;
    const content = cand.content as { parts?: Array<Record<string, unknown>> } | undefined;
    for (const part of content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.length > 0) {
        if (part.thought === true) {
          reasoning += part.text;
          callbacks.onReasoningDelta?.(part.text);
        } else {
          text += part.text;
          callbacks.onTextDelta?.(part.text);
        }
      }
      if (part.functionCall && typeof part.functionCall === "object") {
        const fc = part.functionCall as Record<string, unknown>;
        toolCalls.push({
          id: `gem_${Date.now().toString(36)}_${toolCalls.length}`,
          name: String(fc.name ?? ""),
          arguments:
            typeof fc.args === "object" && fc.args !== null
              ? (fc.args as Record<string, unknown>)
              : {},
        });
      }
    }
  }

  return { text, reasoning, toolCalls, stopReason };
}

function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        typeof item === "object" && item !== null
          ? sanitizeGeminiSchema(item as Record<string, unknown>)
          : item,
      );
    } else if (typeof v === "object" && v !== null) {
      out[k] = sanitizeGeminiSchema(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
