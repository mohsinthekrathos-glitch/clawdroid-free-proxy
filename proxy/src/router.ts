import { getAutoOrder, getModelCatalog, resolveProviders } from "./providers.ts";
import type {
  AttemptRecord,
  ChatCompletionRequest,
  Env,
  KeySlotState,
  KVLike,
  ProviderId,
  ResolvedProvider,
  RouteResult,
} from "./types.ts";

// Isolate-local routing state (persisted across warm Worker invocations).
// Optionally synced with RATE_LIMIT_KV when bound.
const keyStates = new Map<string, KeySlotState>();
const roundRobinCursors = new Map<ProviderId, number>();

export interface RoutingCandidate {
  provider: ProviderId;
  model: string;
}

export interface RouterOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
}

export function resetRouterState(): void {
  keyStates.clear();
  roundRobinCursors.clear();
}

function todayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function slotKey(provider: ProviderId, keyIndex: number): string {
  return `${provider}:${keyIndex}`;
}

function getOrCreateSlot(provider: ProviderId, keyIndex: number, nowMs: number): KeySlotState {
  const id = slotKey(provider, keyIndex);
  const currentDay = todayKey(nowMs);
  let state = keyStates.get(id);
  if (!state) {
    state = {
      rpmTimestamps: [],
      dayKey: currentDay,
      rpdCount: 0,
      cooldownUntil: 0,
      consecutiveRateLimits: 0,
    };
    keyStates.set(id, state);
  }
  if (state.dayKey !== currentDay) {
    state.dayKey = currentDay;
    state.rpdCount = 0;
  }
  // Prune sliding 60-second RPM window
  const cutoff = nowMs - 60_000;
  state.rpmTimestamps = state.rpmTimestamps.filter((ts) => ts > cutoff);
  return state;
}

async function hydrateCooldownFromKV(
  kv: KVLike | undefined,
  provider: ProviderId,
  keyIndex: number,
  state: KeySlotState,
  nowMs: number,
): Promise<void> {
  if (!kv) return;
  try {
    const raw = await kv.get(`cd:${slotKey(provider, keyIndex)}`);
    if (raw) {
      const until = Number(raw);
      if (Number.isFinite(until) && until > nowMs && until > state.cooldownUntil) {
        state.cooldownUntil = until;
      }
    }
  } catch {
    // Non-fatal: continue with isolate-local state
  }
}

async function persistCooldownToKV(
  kv: KVLike | undefined,
  provider: ProviderId,
  keyIndex: number,
  cooldownUntil: number,
  nowMs: number,
): Promise<void> {
  if (!kv) return;
  const ttlSec = Math.max(60, Math.ceil((cooldownUntil - nowMs) / 1000));
  try {
    await kv.put(`cd:${slotKey(provider, keyIndex)}`, String(cooldownUntil), {
      expirationTtl: ttlSec,
    });
  } catch {
    // Non-fatal
  }
}

function parseRetryAfterMs(headerVal: string | null, fallbackSec: number): number {
  if (!headerVal) return fallbackSec * 1000;
  const asSeconds = Number(headerVal.trim());
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(Math.max(asSeconds, 1), 600) * 1000;
  }
  const asDate = Date.parse(headerVal);
  if (Number.isFinite(asDate)) {
    const delta = asDate - Date.now();
    if (delta > 0) return Math.min(delta, 600_000);
  }
  return fallbackSec * 1000;
}

function parseEnvSeconds(val: string | undefined, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildCandidates(
  requestedModel: string | undefined,
  providers: Map<ProviderId, ResolvedProvider>,
  env: Env,
): RoutingCandidate[] {
  const raw = (requestedModel || "auto").trim();
  const normalized = raw.includes("/") ? raw : raw.toLowerCase();
  const catalog = getModelCatalog(env);
  const autoOrder = getAutoOrder(env);
  const candidates: RoutingCandidate[] = [];
  const seen = new Set<string>();

  const pushUnique = (provider: ProviderId, model?: string) => {
    const resolved = providers.get(provider);
    if (!resolved) return;
    const chosenModel = model || resolved.defaultModel;
    const dedupeKey = `${provider}::${chosenModel}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      candidates.push({ provider, model: chosenModel });
    }
  };

  // 1. Exact alias match (e.g. "auto", "gemini-flash", "llama-3.3-70b")
  const alias = catalog.find(
    (entry) => entry.id.toLowerCase() === raw.toLowerCase(),
  );
  if (alias) {
    for (const route of alias.routes) {
      pushUnique(route.provider, route.model);
    }
  } else {
    // 2. Direct provider prefix match (e.g. "gemini/gemini-3.8-flash", "groq/openai/gpt-oss-120b")
    const slashIdx = raw.indexOf("/");
    if (slashIdx > 0) {
      const prefix = raw.slice(0, slashIdx).toLowerCase() as ProviderId;
      const modelId = raw.slice(slashIdx + 1);
      if (providers.has(prefix) && modelId) {
        pushUnique(prefix, modelId);
      }
    } else if (normalized.startsWith("gemini")) {
      pushUnique("gemini", raw);
    } else if (normalized.startsWith("mistral") || normalized.startsWith("codestral")) {
      pushUnique("mistral", raw);
    } else if (normalized.endsWith(":free")) {
      pushUnique("openrouter", raw);
    } else if (normalized.includes("gpt-oss")) {
      pushUnique("groq", raw.includes("/") ? raw : `openai/${raw}`);
      pushUnique("cerebras", raw.replace(/^openai\//, ""));
    }
  }

  // 3. Always cascade across remaining configured providers (ending with Pollinations zero-auth)
  for (const providerId of autoOrder) {
    const resolved = providers.get(providerId);
    if (!resolved) continue;
    pushUnique(providerId, resolved.defaultModel);
    for (const fb of resolved.fallbackModels ?? []) {
      pushUnique(providerId, fb);
    }
  }

  return candidates;
}

/**
 * Returns rotated key indices for a provider, advancing the round-robin cursor
 * so load spreads evenly across all configured free-tier keys.
 */
function nextKeyOrder(provider: ProviderId, keyCount: number): number[] {
  if (keyCount <= 1) return [0];
  const start = (roundRobinCursors.get(provider) ?? 0) % keyCount;
  roundRobinCursors.set(provider, (start + 1) % keyCount);
  const order: number[] = [];
  for (let i = 0; i < keyCount; i++) {
    order.push((start + i) % keyCount);
  }
  return order;
}

function sanitizeErrorReason(status: number, bodyText: string): string {
  const snippet = bodyText
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .slice(0, 160);
  if (status === 429) return "rate_limited";
  if (status === 402) return "billing_required";
  if (status === 401 || status === 403) return "auth_rejected";
  if (status === 404) return "model_not_found";
  if (status >= 500) return `upstream_${status}`;
  return snippet || `http_${status}`;
}

async function applyCooldown(
  env: Env,
  provider: ProviderId,
  keyIndex: number,
  state: KeySlotState,
  status: number,
  retryAfterHeader: string | null,
  nowMs: number,
): Promise<void> {
  const rateLimitBaseSec = parseEnvSeconds(env.DEFAULT_RATE_LIMIT_COOLDOWN_SEC, 60);
  const authCooldownSec = parseEnvSeconds(env.AUTH_ERROR_COOLDOWN_SEC, 3600);
  const transientCooldownSec = parseEnvSeconds(env.TRANSIENT_ERROR_COOLDOWN_SEC, 30);

  let durationMs: number;
  if (status === 429) {
    state.consecutiveRateLimits += 1;
    const backoffSec = Math.min(
      rateLimitBaseSec * 2 ** Math.min(state.consecutiveRateLimits - 1, 3),
      300,
    );
    durationMs = parseRetryAfterMs(retryAfterHeader, backoffSec);
  } else if (status === 401 || status === 402 || status === 403) {
    // Long cooldown for invalid/exhausted/credit-gated keys (e.g., Mistral Free mode 402)
    durationMs = authCooldownSec * 1000;
  } else {
    durationMs = transientCooldownSec * 1000;
  }

  state.cooldownUntil = nowMs + durationMs;
  state.lastErrorStatus = status;
  state.lastErrorAt = nowMs;
  await persistCooldownToKV(env.RATE_LIMIT_KV, provider, keyIndex, state.cooldownUntil, nowMs);
}

export async function routeChatCompletion(
  payload: ChatCompletionRequest,
  env: Env,
  options: RouterOptions = {},
): Promise<RouteResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const nowFn = options.now ?? (() => Date.now());
  const timeoutMs = options.requestTimeoutMs ?? 45_000;
  const providers = resolveProviders(env);
  const candidates = buildCandidates(payload.model, providers, env);
  const attempts: AttemptRecord[] = [];
  const primaryProvider = candidates[0]?.provider;

  for (const candidate of candidates) {
    const provider = providers.get(candidate.provider);
    if (!provider) continue;

    const keyOrder = nextKeyOrder(provider.id, provider.keys.length);
    for (const keyIndex of keyOrder) {
      const nowMs = nowFn();
      const state = getOrCreateSlot(provider.id, keyIndex, nowMs);
      await hydrateCooldownFromKV(env.RATE_LIMIT_KV, provider.id, keyIndex, state, nowMs);

      if (state.cooldownUntil > nowMs) {
        attempts.push({
          provider: provider.id,
          model: candidate.model,
          keySlot: keyIndex,
          status: 429,
          reason: "cooldown_active",
        });
        continue;
      }

      if (state.rpmTimestamps.length >= provider.rpmLimit) {
        attempts.push({
          provider: provider.id,
          model: candidate.model,
          keySlot: keyIndex,
          status: 429,
          reason: "local_rpm_limit",
        });
        continue;
      }

      if (provider.rpdLimit !== null && state.rpdCount >= provider.rpdLimit) {
        attempts.push({
          provider: provider.id,
          model: candidate.model,
          keySlot: keyIndex,
          status: 429,
          reason: "local_rpd_limit",
        });
        continue;
      }

      const apiKey = provider.keys[keyIndex];
      const endpoints = [provider.endpoint, ...(provider.fallbackEndpoints ?? [])];

      let modelNotFound = false;
      for (const endpoint of endpoints) {
        // Reserve local quota slot before dispatching request
        state.rpmTimestamps.push(nowMs);
        state.rpdCount += 1;

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(provider.extraHeaders?.() ?? {}),
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const upstreamBody: Record<string, unknown> = {
          ...payload,
          model: candidate.model,
        };

        // Some providers reject empty tools arrays
        if (Array.isArray(upstreamBody.tools) && upstreamBody.tools.length === 0) {
          delete upstreamBody.tools;
          delete upstreamBody.tool_choice;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const upstreamRes = await fetchFn(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(upstreamBody),
            signal: controller.signal,
          });
          clearTimeout(timer);

          if (upstreamRes.ok) {
            state.consecutiveRateLimits = 0;
            const isFallback =
              provider.id !== primaryProvider || attempts.length > 0;
            return {
              response: upstreamRes,
              provider: provider.id,
              model: candidate.model,
              keySlot: keyIndex,
              attempts,
              isFallback,
            };
          }

          const errText = await upstreamRes.text().catch(() => "");
          const status = upstreamRes.status;
          attempts.push({
            provider: provider.id,
            model: candidate.model,
            keySlot: keyIndex,
            status,
            reason: sanitizeErrorReason(status, errText),
          });

          if (status === 404) {
            // Try fallback endpoint (e.g., legacy Pollinations) or next model without cooling the key
            modelNotFound = true;
            continue;
          }

          await applyCooldown(
            env,
            provider.id,
            keyIndex,
            state,
            status,
            upstreamRes.headers.get("retry-after"),
            nowFn(),
          );
          // Break endpoint loop and move to next key / provider
          break;
        } catch (err) {
          clearTimeout(timer);
          const message = err instanceof Error ? err.name : "network_error";
          attempts.push({
            provider: provider.id,
            model: candidate.model,
            keySlot: keyIndex,
            status: 503,
            reason: message === "AbortError" ? "timeout" : "network_error",
          });
          // Short transient cooldown only if no backup endpoint remains
          if (endpoint === endpoints[endpoints.length - 1]) {
            await applyCooldown(env, provider.id, keyIndex, state, 503, null, nowFn());
          }
        }
      }

      // If the model itself returned 404 on this provider, don't retry the same missing model on other keys
      if (modelNotFound) {
        break;
      }
    }
  }

  throw new AllProvidersExhaustedError(attempts);
}

export class AllProvidersExhaustedError extends Error {
  readonly attempts: AttemptRecord[];

  constructor(attempts: AttemptRecord[]) {
    super("All configured free-tier LLM providers are exhausted or unavailable.");
    this.name = "AllProvidersExhaustedError";
    this.attempts = attempts;
  }
}

export function getHealthSnapshot(env: Env, nowMs: number = Date.now()) {
  const providers = resolveProviders(env);
  const summary = Array.from(providers.values()).map((p) => {
    const slots = p.keys.map((_, idx) => {
      const s = getOrCreateSlot(p.id, idx, nowMs);
      return {
        slot: idx,
        rpmUsed: s.rpmTimestamps.length,
        rpmLimit: p.rpmLimit,
        rpdUsed: s.rpdCount,
        rpdLimit: p.rpdLimit,
        coolingDown: s.cooldownUntil > nowMs,
        cooldownRemainingSec:
          s.cooldownUntil > nowMs ? Math.ceil((s.cooldownUntil - nowMs) / 1000) : 0,
      };
    });
    return {
      id: p.id,
      name: p.name,
      keyCount: p.requiresAuth ? p.keys.length : 0,
      zeroAuth: !p.requiresAuth,
      defaultModel: p.defaultModel,
      supportsTools: p.supportsTools,
      slots,
    };
  });

  return {
    status: "ok",
    timestamp: new Date(nowMs).toISOString(),
    kvBacked: Boolean(env.RATE_LIMIT_KV),
    authRequired: Boolean(env.PROXY_AUTH_TOKEN?.trim()),
    providers: summary,
  };
}
