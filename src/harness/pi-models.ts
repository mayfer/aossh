import fs from "node:fs";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { Api, Model } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";

export interface PiModelOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKeyFile?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ResolvedPiRuntime {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  label: string;
}

const PROVIDER_ENV_KEYS: Record<string, { env: string; fileEnv: string }> = {
  openrouter: { env: "OPENROUTER_API_KEY", fileEnv: "OPENROUTER_API_KEY_FILE" },
  anthropic: { env: "ANTHROPIC_API_KEY", fileEnv: "ANTHROPIC_API_KEY_FILE" },
  openai: { env: "OPENAI_API_KEY", fileEnv: "OPENAI_API_KEY_FILE" },
  google: { env: "GEMINI_API_KEY", fileEnv: "GEMINI_API_KEY_FILE" },
  gemini: { env: "GEMINI_API_KEY", fileEnv: "GEMINI_API_KEY_FILE" },
};

function readKeyFile(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const trimmed = filePath.trim();
  if (!trimmed || !fs.existsSync(trimmed)) return undefined;
  const val = fs.readFileSync(trimmed, "utf8").trim();
  return val || undefined;
}

function normalizeProvider(raw?: string): string | undefined {
  if (!raw) return undefined;
  const p = raw.trim().toLowerCase();
  if (!p) return undefined;
  if (p === "gemini") return "google";
  return p;
}

export function buildCustomOpenAiCompatibleModel(params: {
  provider: string;
  id: string;
  baseUrl: string;
  isOpenRouter?: boolean;
}): Model<"openai-completions"> {
  return {
    id: params.id,
    name: params.id,
    api: "openai-completions",
    provider: params.provider,
    baseUrl: params.baseUrl.replace(/\/+$/, ""),
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    compat: params.isOpenRouter
      ? {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsReasoningEffort: true,
          thinkingFormat: "openrouter",
          supportsStrictMode: false,
        }
      : {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsStrictMode: false,
        },
  };
}

/**
 * Resolves a Pi AuthStorage + ModelRegistry + concrete Model using:
 * 1. Explicit CLI/env overrides (--provider, --model, --api-key-file, --base-url)
 * 2. Standard environment variables (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY)
 * 3. Existing Pi user credentials (~/.pi/agent/auth.json & ~/.pi/agent/models.json)
 */
export function resolvePiRuntime(
  role: "worker" | "presenter",
  overrides: PiModelOptions = {},
): ResolvedPiRuntime | null {
  const roleUpper = role.toUpperCase();
  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);

  // Inject any *_API_KEY_FILE env vars into Pi's AuthStorage runtime overrides
  for (const [prov, cfg] of Object.entries(PROVIDER_ENV_KEYS)) {
    const fileKey = readKeyFile(process.env[cfg.fileEnv]);
    if (fileKey) {
      authStorage.setRuntimeApiKey(prov === "gemini" ? "google" : prov, fileKey);
    }
  }

  let provider = normalizeProvider(
    overrides.provider ??
      process.env[`AOSSH_${roleUpper}_PROVIDER`] ??
      process.env.AOSSH_PROVIDER,
  );

  const requestedModel =
    overrides.model ??
    process.env[`AOSSH_${roleUpper}_MODEL`] ??
    process.env.AOSSH_MODEL;

  const baseUrl =
    overrides.baseUrl ??
    process.env.AOSSH_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    (provider === "openrouter" ? process.env.OPENROUTER_BASE_URL : undefined);

  // Auto-detect provider if not explicitly requested
  if (!provider) {
    if (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY_FILE) {
      provider = "openrouter";
    } else if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY_FILE) {
      provider = "anthropic";
    } else if (process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY_FILE || baseUrl) {
      provider = "openai";
    } else if (
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.GEMINI_API_KEY_FILE
    ) {
      provider = "google";
    }
  }

  // Apply explicit --api-key-file to the resolved provider
  const explicitFileKey = readKeyFile(overrides.apiKeyFile);
  if (explicitFileKey) {
    const targetProv = provider ?? "openrouter";
    provider = targetProv;
    authStorage.setRuntimeApiKey(targetProv, explicitFileKey);
  }

  // Fallback for GOOGLE_API_KEY when Pi checks GEMINI_API_KEY
  if (process.env.GOOGLE_API_KEY && !process.env.GEMINI_API_KEY) {
    authStorage.setRuntimeApiKey("google", process.env.GOOGLE_API_KEY);
  }

  // Allow custom local OpenAI-compatible endpoints (Ollama, LM Studio) with dummy key
  if (baseUrl && provider === "openai" && !authStorage.hasAuth("openai")) {
    authStorage.setRuntimeApiKey("openai", "local");
  }

  const thinkingRaw = (
    overrides.thinkingLevel ??
    process.env[`AOSSH_${roleUpper}_THINKING`] ??
    process.env.AOSSH_THINKING ??
    "medium"
  ).toLowerCase() as ThinkingLevel;

  const thinkingLevel: ThinkingLevel = (
    ["off", "minimal", "low", "medium", "high", "xhigh"] as const
  ).includes(thinkingRaw)
    ? thinkingRaw
    : "medium";

  let model: Model<Api> | undefined;

  if (provider) {
    const defaultModelForProvider =
      provider === "openrouter"
        ? (process.env.OPENROUTER_MODEL ?? "google/gemini-4-neon")
        : provider === "anthropic"
          ? (process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514")
          : provider === "google"
            ? (process.env.GEMINI_MODEL ?? "gemini-2.5-flash")
            : (process.env.OPENAI_MODEL ?? "gpt-4.1");

    const modelId = requestedModel ?? defaultModelForProvider;
    const found = modelRegistry.find(provider, modelId);

    if (found && !baseUrl) {
      model = found;
    } else if (provider === "openrouter" || baseUrl) {
      // Only register a dynamic custom model when auth actually exists for this provider
      // (otherwise registerProvider's required apiKey field would falsely mark auth as configured).
      if (!authStorage.hasAuth(provider)) {
        return null;
      }
      const resolvedBase =
        baseUrl ??
        (provider === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : "https://api.openai.com/v1");
      const customModel = buildCustomOpenAiCompatibleModel({
        provider,
        id: modelId,
        baseUrl: resolvedBase,
        isOpenRouter: provider === "openrouter" || resolvedBase.includes("openrouter.ai"),
      });
      const fallbackEnvName = PROVIDER_ENV_KEYS[provider]?.env ?? "OPENAI_API_KEY";
      modelRegistry.registerProvider(provider, {
        baseUrl: customModel.baseUrl,
        api: "openai-completions",
        apiKey: fallbackEnvName,
        headers:
          provider === "openrouter"
            ? { "HTTP-Referer": "https://aossh.local", "X-Title": "aossh" }
            : undefined,
        models: [
          {
            id: customModel.id,
            name: customModel.name,
            reasoning: customModel.reasoning,
            input: customModel.input,
            cost: customModel.cost,
            contextWindow: customModel.contextWindow,
            maxTokens: customModel.maxTokens,
            compat: customModel.compat,
          },
        ],
      });
      model = modelRegistry.find(provider, modelId) ?? customModel;
    } else {
      // Try finding across all available models if exact ID wasn't in provider
      model =
        modelRegistry.getAvailable().find((m) => m.provider === provider && m.id === modelId) ??
        modelRegistry.getAvailable().find((m) => m.provider === provider);
    }
  } else {
    // Zero-config fallback: reuse whatever provider/model the user already logged into Pi with!
    const available = modelRegistry.getAvailable();
    if (requestedModel) {
      model = available.find(
        (m) => m.id === requestedModel || `${m.provider}/${m.id}` === requestedModel,
      );
    }
    if (!model) {
      model = available[0];
    }
  }

  if (!model || !modelRegistry.hasConfiguredAuth(model)) {
    return null;
  }

  return {
    authStorage,
    modelRegistry,
    model,
    thinkingLevel,
    label: `${model.provider}/${model.id}`,
  };
}

export function hasAnyPiAuth(overrides?: PiModelOptions): boolean {
  return resolvePiRuntime("worker", overrides) !== null;
}
