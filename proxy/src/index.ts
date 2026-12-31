import { renderDashboardHtml } from "./dashboard.ts";
import { getModelCatalog } from "./providers.ts";
import {
  AllProvidersExhaustedError,
  getHealthSnapshot,
  routeChatCompletion,
  type RouterOptions,
} from "./router.ts";
import type { ChatCompletionRequest, Env } from "./types.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Title, HTTP-Referer",
};

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  const requiredToken = env.PROXY_AUTH_TOKEN?.trim();
  if (!requiredToken) return true;

  const authHeader = request.headers.get("Authorization") ?? "";
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();

  // Constant-time comparison to avoid timing leaks
  if (provided.length !== requiredToken.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ requiredToken.charCodeAt(i);
  }
  return diff === 0;
}

// Isolate-local per-IP sliding window to prevent single-client abuse of shared free quotas.
const ipWindows = new Map<string, number[]>();

export function resetIpRateLimits(): void {
  ipWindows.clear();
}

function checkIpRateLimit(request: Request, env: Env, nowMs: number): { allowed: boolean; retryAfterSec: number } {
  const limit = Number(env.PROXY_MAX_RPM_PER_IP ?? "0");
  if (!Number.isFinite(limit) || limit <= 0) {
    return { allowed: true, retryAfterSec: 0 };
  }
  const ip =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    "local";

  const cutoff = nowMs - 60_000;
  const recent = (ipWindows.get(ip) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= limit) {
    const oldest = recent[0] ?? nowMs;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000));
    ipWindows.set(ip, recent);
    return { allowed: false, retryAfterSec };
  }
  recent.push(nowMs);
  ipWindows.set(ip, recent);
  return { allowed: true, retryAfterSec: 0 };
}

export function createHandler(options: RouterOptions = {}) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const nowMs = options.now?.() ?? Date.now();

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (
        path === "/dashboard" ||
        (path === "/" && (request.headers.get("Accept") ?? "").includes("text/html"))
      ) {
        if (request.method !== "GET") {
          return jsonResponse({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
        }
        const html = renderDashboardHtml(url.origin, getHealthSnapshot(env, nowMs), getModelCatalog(env));
        return new Response(html, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
          },
        });
      }

      if (path === "/" || path === "/health") {
        if (request.method !== "GET") {
          return jsonResponse({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
        }
        return jsonResponse(getHealthSnapshot(env, nowMs));
      }

      if (path === "/v1/models" || path === "/models") {
        if (request.method !== "GET") {
          return jsonResponse({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
        }
        if (!isAuthorized(request, env)) {
          return jsonResponse(
            { error: { message: "Unauthorized", type: "authentication_error" } },
            401,
          );
        }
        const created = Math.floor(nowMs / 1000);
        const data = getModelCatalog(env).map((m) => ({
          id: m.id,
          object: "model",
          created,
          owned_by: m.ownedBy,
          description: m.description,
          supports_tools: m.supportsTools,
        }));
        return jsonResponse({ object: "list", data });
      }

      const modelDetailMatch = path.match(/^\/(?:v1\/)?models\/([^/]+)$/);
      if (modelDetailMatch) {
        if (request.method !== "GET") {
          return jsonResponse({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
        }
        if (!isAuthorized(request, env)) {
          return jsonResponse(
            { error: { message: "Unauthorized", type: "authentication_error" } },
            401,
          );
        }
        const modelId = decodeURIComponent(modelDetailMatch[1]);
        const entry = getModelCatalog(env).find((m) => m.id === modelId);
        if (!entry) {
          return jsonResponse(
            { error: { message: `Model '${modelId}' not found`, type: "invalid_request_error" } },
            404,
          );
        }
        return jsonResponse({
          id: entry.id,
          object: "model",
          created: Math.floor(nowMs / 1000),
          owned_by: entry.ownedBy,
          description: entry.description,
          supports_tools: entry.supportsTools,
        });
      }

      if (path === "/v1/chat/completions" || path === "/chat/completions") {
        if (request.method !== "POST") {
          return jsonResponse({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
        }
        if (!isAuthorized(request, env)) {
          return jsonResponse(
            { error: { message: "Unauthorized", type: "authentication_error" } },
            401,
          );
        }

        const ipLimit = checkIpRateLimit(request, env, nowMs);
        if (!ipLimit.allowed) {
          return jsonResponse(
            {
              error: {
                message: "Client rate limit exceeded. Please wait before retrying.",
                type: "rate_limit_error",
                code: "client_rate_limited",
              },
            },
            429,
            { "Retry-After": String(ipLimit.retryAfterSec) },
          );
        }

        let payload: ChatCompletionRequest;
        try {
          payload = (await request.json()) as ChatCompletionRequest;
        } catch {
          return jsonResponse(
            { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
            400,
          );
        }

        if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
          return jsonResponse(
            { error: { message: "'messages' must be a non-empty array", type: "invalid_request_error" } },
            400,
          );
        }

        const startMs = Date.now();
        try {
          const result = await routeChatCompletion(payload, env, options);
          const exposeHeaders = (env.EXPOSE_ROUTING_HEADERS ?? "true").toLowerCase() !== "false";

          const outHeaders = new Headers(result.response.headers);
          for (const [k, v] of Object.entries(CORS_HEADERS)) {
            outHeaders.set(k, v);
          }
          // Strip encoding headers so Worker response streaming stays clean
          outHeaders.delete("content-encoding");
          outHeaders.delete("content-length");

          if (exposeHeaders) {
            outHeaders.set("X-Proxy-Provider", result.provider);
            outHeaders.set("X-Proxy-Model", result.model);
            outHeaders.set("X-Proxy-Key-Slot", String(result.keySlot));
            outHeaders.set("X-Proxy-Attempts", String(result.attempts.length + 1));
            outHeaders.set("X-Proxy-Fallback", result.isFallback ? "true" : "false");
            outHeaders.set("X-Proxy-Latency-Ms", String(Math.max(0, Date.now() - startMs)));
          }

          return new Response(result.response.body, {
            status: result.response.status,
            headers: outHeaders,
          });
        } catch (err) {
          if (err instanceof AllProvidersExhaustedError) {
            return jsonResponse(
              {
                error: {
                  message: err.message,
                  type: "rate_limit_error",
                  code: "all_providers_exhausted",
                  attempts: err.attempts,
                },
              },
              429,
              { "Retry-After": "30" },
            );
          }
          return jsonResponse(
            {
              error: {
                message: "Internal proxy error",
                type: "server_error",
              },
            },
            500,
          );
        }
      }

      return jsonResponse(
        { error: { message: `Unknown route: ${path}`, type: "invalid_request_error" } },
        404,
      );
    },
  };
}

export default createHandler();
