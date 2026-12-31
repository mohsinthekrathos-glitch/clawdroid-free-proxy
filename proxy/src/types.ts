export type ProviderId =
  | "gemini"
  | "groq"
  | "openrouter"
  | "cerebras"
  | "mistral"
  | "github"
  | "pollinations";

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
}

export interface Env {
  // Multi-key or single-key secrets (configure ONLY via `wrangler secret put`)
  GEMINI_API_KEY?: string;
  GEMINI_API_KEYS?: string;
  GROQ_API_KEY?: string;
  GROQ_API_KEYS?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_API_KEYS?: string;
  CEREBRAS_API_KEY?: string;
  CEREBRAS_API_KEYS?: string;
  MISTRAL_API_KEY?: string;
  MISTRAL_API_KEYS?: string;
  GITHUB_TOKEN?: string;
  GITHUB_TOKENS?: string;
  GITHUB_API_KEY?: string;
  GITHUB_API_KEYS?: string;
  POLLINATIONS_API_KEY?: string;
  POLLINATIONS_API_KEYS?: string;

  // Optional proxy bearer token for private deployments
  PROXY_AUTH_TOKEN?: string;

  // Optional model overrides (non-secret vars in wrangler.toml)
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GROQ_MODEL?: string;
  OPENROUTER_MODEL?: string;
  CEREBRAS_MODEL?: string;
  MISTRAL_MODEL?: string;
  GITHUB_MODEL?: string;
  POLLINATIONS_MODEL?: string;
  AUTO_PROVIDER_ORDER?: string;

  // Optional tuning vars
  DEFAULT_RATE_LIMIT_COOLDOWN_SEC?: string;
  AUTH_ERROR_COOLDOWN_SEC?: string;
  TRANSIENT_ERROR_COOLDOWN_SEC?: string;
  PROXY_MAX_RPM_PER_IP?: string;
  EXPOSE_ROUTING_HEADERS?: string;

  // Optional KV namespace for cross-isolate rate limit & cooldown tracking
  RATE_LIMIT_KV?: KVLike;

  // Allow indexed secrets like GEMINI_API_KEY_1 .. GEMINI_API_KEY_10
  [key: string]: unknown;
}

export interface ProviderDefinition {
  id: ProviderId;
  name: string;
  endpoint: string;
  fallbackEndpoints?: string[];
  rpmLimit: number;
  rpdLimit: number | null; // null = uncapped
  requiresAuth: boolean;
  supportsTools: boolean;
  defaultModel: string;
  fallbackModels?: string[];
  extraHeaders?: (origin?: string) => Record<string, string>;
}

export interface ResolvedProvider extends ProviderDefinition {
  keys: string[]; // empty string [""] represents zero-auth mode
}

export interface ModelAlias {
  id: string;
  ownedBy: string;
  description: string;
  supportsTools: boolean;
  routes: Array<{ provider: ProviderId; model?: string }>;
}

export interface ChatCompletionRequest {
  model?: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: unknown;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  [key: string]: unknown;
}

export interface KeySlotState {
  rpmTimestamps: number[];
  dayKey: string;
  rpdCount: number;
  cooldownUntil: number;
  consecutiveRateLimits: number;
  lastErrorStatus?: number;
  lastErrorAt?: number;
}

export interface AttemptRecord {
  provider: ProviderId;
  model: string;
  keySlot: number;
  status: number;
  reason: string;
}

export interface RouteResult {
  response: Response;
  provider: ProviderId;
  model: string;
  keySlot: number;
  attempts: AttemptRecord[];
  isFallback: boolean;
}
