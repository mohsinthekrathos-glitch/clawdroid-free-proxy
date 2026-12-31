import type {
  Env,
  ModelAlias,
  ProviderDefinition,
  ProviderId,
  ResolvedProvider,
} from "./types.ts";

export const DEFAULT_AUTO_ORDER: ProviderId[] = [
  "gemini",
  "groq",
  "cerebras",
  "openrouter",
  "github",
  "mistral",
  "pollinations",
];

const PROVIDER_SECRET_PREFIXES: Record<ProviderId, string[]> = {
  gemini: ["GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  github: ["GITHUB_TOKEN", "GITHUB_API_KEY"],
  pollinations: ["POLLINATIONS_API_KEY"],
};

/**
 * Reads multi-key pools from Worker secrets without ever logging values.
 * Supports:
 *   - Plural comma/newline-separated: GEMINI_API_KEYS="key1,key2"
 *   - Single key: GEMINI_API_KEY="key1"
 *   - Indexed keys: GEMINI_API_KEY_1="key1", GEMINI_API_KEY_2="key2", ...
 */
export function extractKeys(env: Env, provider: ProviderId): string[] {
  const seen = new Set<string>();
  const prefixes = PROVIDER_SECRET_PREFIXES[provider];

  const addRaw = (val: unknown) => {
    if (typeof val !== "string") return;
    for (const part of val.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
      }
    }
  };

  for (const prefix of prefixes) {
    addRaw(env[`${prefix}S`]);
    addRaw(env[prefix]);
    for (let i = 1; i <= 20; i++) {
      addRaw(env[`${prefix}_${i}`]);
    }
  }

  return Array.from(seen);
}

export function getProviderDefinitions(env: Env): Record<ProviderId, ProviderDefinition> {
  const geminiModel = env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
  const geminiFallback = env.GEMINI_FALLBACK_MODEL?.trim() || "gemini-3.5-flash-lite";
  const groqModel = env.GROQ_MODEL?.trim() || "openai/gpt-oss-120b";
  const openrouterModel = env.OPENROUTER_MODEL?.trim() || "openrouter/free";
  const cerebrasModel = env.CEREBRAS_MODEL?.trim() || "gpt-oss-120b";
  const mistralModel = env.MISTRAL_MODEL?.trim() || "mistral-small-latest";
  const githubModel = env.GITHUB_MODEL?.trim() || "openai/gpt-4.1-mini";
  const pollinationsModel = env.POLLINATIONS_MODEL?.trim() || "openai";

  return {
    gemini: {
      id: "gemini",
      name: "Google Gemini (AI Studio Free Tier)",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      rpmLimit: 15,
      rpdLimit: 1500,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: geminiModel,
      fallbackModels: geminiFallback !== geminiModel ? [geminiFallback] : [],
    },
    groq: {
      id: "groq",
      name: "Groq Cloud (Free Tier)",
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      rpmLimit: 30,
      rpdLimit: 14400,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: groqModel,
      fallbackModels: ["qwen/qwen3.6-27b", "openai/gpt-oss-20b"],
    },
    openrouter: {
      id: "openrouter",
      name: "OpenRouter (:free Tier)",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      rpmLimit: 20,
      rpdLimit: 200,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: openrouterModel,
      fallbackModels: [],
      extraHeaders: () => ({
        "HTTP-Referer": "https://github.com/KarakuriAgent/clawdroid",
        "X-Title": "ClawDroid Free Proxy",
      }),
    },
    cerebras: {
      id: "cerebras",
      name: "Cerebras Inference (Free Tier)",
      endpoint: "https://api.cerebras.ai/v1/chat/completions",
      rpmLimit: 30,
      rpdLimit: 14400,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: cerebrasModel,
      fallbackModels: ["qwen-3.8-27b"],
    },
    mistral: {
      id: "mistral",
      name: "Mistral AI (Free/Experiment Tier)",
      endpoint: "https://api.mistral.ai/v1/chat/completions",
      rpmLimit: 60,
      rpdLimit: null,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: mistralModel,
      fallbackModels: [],
    },
    github: {
      id: "github",
      name: "GitHub Models (Free Tier)",
      endpoint: "https://models.github.ai/inference/chat/completions",
      rpmLimit: 15,
      rpdLimit: 150,
      requiresAuth: true,
      supportsTools: true,
      defaultModel: githubModel,
      fallbackModels: ["openai/gpt-4o-mini"],
    },
    pollinations: {
      id: "pollinations",
      name: "Pollinations AI (Zero-Auth Fallback)",
      endpoint: "https://gen.pollinations.ai/v1/chat/completions",
      fallbackEndpoints: ["https://text.pollinations.ai/openai"],
      rpmLimit: 10,
      rpdLimit: 500,
      requiresAuth: false,
      supportsTools: true,
      defaultModel: pollinationsModel,
      fallbackModels: [],
    },
  };
}

export function resolveProviders(env: Env): Map<ProviderId, ResolvedProvider> {
  const defs = getProviderDefinitions(env);
  const resolved = new Map<ProviderId, ResolvedProvider>();

  for (const [id, def] of Object.entries(defs) as Array<[ProviderId, ProviderDefinition]>) {
    const keys = extractKeys(env, id);
    if (keys.length > 0) {
      resolved.set(id, { ...def, keys });
    } else if (!def.requiresAuth) {
      // Zero-auth fallback provider (Pollinations AI)
      resolved.set(id, { ...def, keys: [""] });
    }
  }

  return resolved;
}

export function getAutoOrder(env: Env): ProviderId[] {
  const raw = env.AUTO_PROVIDER_ORDER?.trim();
  if (!raw) return DEFAULT_AUTO_ORDER;

  const valid = new Set<ProviderId>(DEFAULT_AUTO_ORDER);
  const parsed: ProviderId[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    const id = token.trim().toLowerCase() as ProviderId;
    if (valid.has(id) && !parsed.includes(id)) {
      parsed.push(id);
    }
  }
  // Ensure every known provider stays reachable as a fallback tail
  for (const id of DEFAULT_AUTO_ORDER) {
    if (!parsed.includes(id)) parsed.push(id);
  }
  return parsed;
}

export function getModelCatalog(env: Env): ModelAlias[] {
  const defs = getProviderDefinitions(env);
  const autoOrder = getAutoOrder(env);

  return [
    {
      id: "auto",
      ownedBy: "clawdroid-proxy",
      description:
        "Smart auto-router across all configured free-tier providers with 429 failover and zero-auth Pollinations fallback.",
      supportsTools: true,
      routes: autoOrder.map((provider) => ({ provider })),
    },
    {
      id: "gemini-flash",
      ownedBy: "google",
      description: `Google Gemini Flash (${defs.gemini.defaultModel}) with fallback to alternate free providers.`,
      supportsTools: true,
      routes: [
        { provider: "gemini", model: defs.gemini.defaultModel },
        ...(defs.gemini.fallbackModels ?? []).map((model) => ({
          provider: "gemini" as ProviderId,
          model,
        })),
      ],
    },
    {
      id: "llama-3.3-70b",
      ownedBy: "meta",
      description:
        "Routes Llama 3.3 70B requests to fast open-weight replacements (Groq/Cerebras GPT-OSS 120B, OpenRouter free pool) with failover.",
      supportsTools: true,
      routes: [
        { provider: "cerebras", model: defs.cerebras.defaultModel },
        { provider: "groq", model: defs.groq.defaultModel },
        { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free" },
        { provider: "openrouter", model: defs.openrouter.defaultModel },
      ],
    },
    {
      id: "gpt-oss-120b",
      ownedBy: "openai-oss",
      description: "OpenAI GPT-OSS 120B via Cerebras / Groq ultra-fast free endpoints.",
      supportsTools: true,
      routes: [
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "cerebras", model: "gpt-oss-120b" },
      ],
    },
    {
      id: "qwen-3.6-27b",
      ownedBy: "qwen",
      description: "Qwen 3.6 27B via Groq / Cerebras free endpoints.",
      supportsTools: true,
      routes: [
        { provider: "groq", model: "qwen/qwen3.6-27b" },
        { provider: "cerebras", model: "qwen-3.8-27b" },
      ],
    },
    {
      id: "gpt-4.1-mini",
      ownedBy: "github-models",
      description: "GPT-4.1 Mini via GitHub Models free tier (15 RPM / 150 RPD).",
      supportsTools: true,
      routes: [
        { provider: "github", model: "openai/gpt-4.1-mini" },
        { provider: "github", model: "openai/gpt-4o-mini" },
      ],
    },
    {
      id: "openrouter-free",
      ownedBy: "openrouter",
      description: "OpenRouter dynamic :free pool (20 RPM / 200 RPD).",
      supportsTools: true,
      routes: [{ provider: "openrouter", model: defs.openrouter.defaultModel }],
    },
    {
      id: "mistral-small",
      ownedBy: "mistral",
      description: `Mistral Small (${defs.mistral.defaultModel}) — skips cleanly if account has no API credits (HTTP 402).`,
      supportsTools: true,
      routes: [{ provider: "mistral", model: defs.mistral.defaultModel }],
    },
    {
      id: "pollinations",
      ownedBy: "pollinations",
      description: "Zero-auth fallback via Pollinations AI (10 RPM / 500 RPD).",
      supportsTools: true,
      routes: [{ provider: "pollinations", model: defs.pollinations.defaultModel }],
    },
  ];
}
