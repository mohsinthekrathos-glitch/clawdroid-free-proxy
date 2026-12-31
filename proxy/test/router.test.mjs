import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createHandler, resetIpRateLimits } from "../src/index.ts";
import { resetRouterState } from "../src/router.ts";

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeCompletion(content, extra = {}) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1700000000,
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, ...extra },
        finish_reason: extra.tool_calls ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

describe("ClawDroid Free LLM Proxy Worker", () => {
  beforeEach(() => {
    resetRouterState();
    resetIpRateLimits();
  });

  it("exposes /health without leaking any API keys", async () => {
    const handler = createHandler({ now: () => 1_700_000_000_000 });
    const env = {
      GEMINI_API_KEYS: "secret-gem-1,secret-gem-2",
      GROQ_API_KEY: "secret-groq-only",
    };

    const res = await handler.fetch(new Request("https://proxy.example/health"), env);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes("secret-gem-1"));
    assert.ok(!text.includes("secret-gem-2"));
    assert.ok(!text.includes("secret-groq-only"));

    const json = JSON.parse(text);
    assert.equal(json.status, "ok");
    const gemini = json.providers.find((p) => p.id === "gemini");
    assert.equal(gemini.keyCount, 2);
    const poll = json.providers.find((p) => p.id === "pollinations");
    assert.equal(poll.zeroAuth, true);
  });

  it("lists OpenAI-compatible models via /v1/models", async () => {
    const handler = createHandler();
    const res = await handler.fetch(new Request("https://proxy.example/v1/models"), {});
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, "list");
    const ids = json.data.map((m) => m.id);
    assert.ok(ids.includes("auto"));
    assert.ok(ids.includes("gemini-flash"));
    assert.ok(ids.includes("llama-3.3-70b"));
    assert.ok(ids.includes("pollinations"));
  });

  it("rotates round-robin across multiple keys for the same provider", async () => {
    const authHeaders = [];
    const fetchImpl = async (_url, init) => {
      authHeaders.push(init.headers.Authorization);
      return jsonRes(makeCompletion("ok"));
    };

    const handler = createHandler({ fetchImpl, now: () => 1_700_000_000_000 });
    const env = { GEMINI_API_KEYS: "key-a,key-b,key-c" };

    for (let i = 0; i < 4; i++) {
      const res = await handler.fetch(
        new Request("https://proxy.example/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gemini-flash",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
        env,
      );
      assert.equal(res.status, 200);
    }

    assert.deepEqual(authHeaders, [
      "Bearer key-a",
      "Bearer key-b",
      "Bearer key-c",
      "Bearer key-a",
    ]);
  });

  it("fails over on HTTP 429, cools down the limited key, and cascades to next provider", async () => {
    let clock = 1_700_000_000_000;
    const calls = [];
    const fetchImpl = async (url, init) => {
      const auth = init.headers.Authorization ?? "none";
      calls.push({ url, auth });
      if (url.includes("generativelanguage")) {
        return jsonRes({ error: "rate limited" }, 429, { "Retry-After": "120" });
      }
      return jsonRes(makeCompletion("served by groq"));
    };

    const handler = createHandler({ fetchImpl, now: () => clock });
    const env = {
      GEMINI_API_KEY: "gem-1",
      GROQ_API_KEY: "groq-1",
    };

    // First call hits Gemini -> 429 -> fails over to Groq
    const res1 = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      env,
    );
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("X-Proxy-Provider"), "groq");
    assert.equal(res1.headers.get("X-Proxy-Fallback"), "true");
    assert.equal(calls.length, 2);

    // Second call 10s later skips cooled-down Gemini immediately
    clock += 10_000;
    const res2 = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hello again" }],
        }),
      }),
      env,
    );
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("X-Proxy-Provider"), "groq");
    assert.equal(calls.length, 3); // Gemini skipped!
  });

  it("skips Mistral on HTTP 402 Free mode and cascades cleanly", async () => {
    const fetchImpl = async (url) => {
      if (url.includes("api.mistral.ai")) {
        return jsonRes({ code: 2314, message: "Free mode has no API usage" }, 402);
      }
      if (url.includes("gen.pollinations.ai")) {
        return jsonRes(makeCompletion("served by pollinations"));
      }
      return jsonRes({ error: "unexpected" }, 500);
    };

    const handler = createHandler({ fetchImpl });
    const env = { MISTRAL_API_KEY: "mistral-free-key" };

    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "mistral-small",
          messages: [{ role: "user", content: "test" }],
        }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Proxy-Provider"), "pollinations");
    const json = await res.json();
    assert.equal(json.choices[0].message.content, "served by pollinations");
  });

  it("preserves tools and tool_calls for agent loops", async () => {
    let seenTools = null;
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      seenTools = body.tools;
      return jsonRes(
        makeCompletion(null, {
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({ query: "clawdroid" }),
              },
            },
          ],
        }),
      );
    };

    const handler = createHandler({ fetchImpl });
    const tools = [
      {
        type: "function",
        function: {
          name: "web_search",
          description: "Search the web",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    ];

    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "llama-3.3-70b",
          messages: [{ role: "user", content: "search clawdroid" }],
          tools,
        }),
      }),
      { GROQ_API_KEY: "groq-test" },
    );

    assert.equal(res.status, 200);
    assert.deepEqual(seenTools, tools);
    const json = await res.json();
    assert.equal(json.choices[0].message.tool_calls[0].function.name, "web_search");
  });

  it("passes through SSE streams untouched", async () => {
    const sseBody =
      'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    const fetchImpl = async () =>
      new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const handler = createHandler({ fetchImpl });
    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          stream: true,
          messages: [{ role: "user", content: "stream" }],
        }),
      }),
      {},
    );

    assert.equal(res.status, 200);
    assert.ok(res.headers.get("Content-Type").includes("text/event-stream"));
    assert.equal(await res.text(), sseBody);
  });

  it("enforces optional PROXY_AUTH_TOKEN when configured", async () => {
    const fetchImpl = async () => jsonRes(makeCompletion("ok"));
    const handler = createHandler({ fetchImpl });
    const env = { PROXY_AUTH_TOKEN: "my-proxy-token" };

    const denied = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      env,
    );
    assert.equal(denied.status, 401);

    const allowed = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer my-proxy-token",
        },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      env,
    );
    assert.equal(allowed.status, 200);
  });

  it("falls back to legacy Pollinations endpoint on 404 from primary", async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      if (url.includes("gen.pollinations.ai")) {
        return jsonRes({ error: "not found" }, 404);
      }
      return jsonRes(makeCompletion("from legacy pollinations"));
    };

    const handler = createHandler({ fetchImpl });
    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "pollinations",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      {},
    );

    assert.equal(res.status, 200);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].includes("gen.pollinations.ai"));
    assert.ok(urls[1].includes("text.pollinations.ai"));
  });

  it("returns 429 with attempt summary when all providers fail", async () => {
    const fetchImpl = async () => jsonRes({ error: "busy" }, 429);
    const handler = createHandler({ fetchImpl });
    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      { GEMINI_API_KEY: "secret-key-must-not-leak" },
    );
    assert.equal(res.status, 429);
    const text = await res.text();
    assert.ok(!text.includes("secret-key-must-not-leak"));
    const json = JSON.parse(text);
    assert.equal(json.error.code, "all_providers_exhausted");
    assert.ok(json.error.attempts.length >= 2);
  });

  it("persists cooldowns into RATE_LIMIT_KV when bound", async () => {
    const store = new Map();
    const kv = {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => {
        store.set(k, v);
      },
    };
    const fetchImpl = async (url) => {
      if (url.includes("generativelanguage")) {
        return jsonRes({ error: "quota" }, 429, { "Retry-After": "90" });
      }
      return jsonRes(makeCompletion("groq ok"));
    };

    const handler = createHandler({ fetchImpl, now: () => 1_700_000_000_000 });
    const res = await handler.fetch(
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
      { GEMINI_API_KEY: "k1", GROQ_API_KEY: "k2", RATE_LIMIT_KV: kv },
    );
    assert.equal(res.status, 200);
    assert.ok(store.has("cd:gemini:0"));
  });

  it("enforces optional per-IP rate limit and exposes latency header", async () => {
    const fetchImpl = async () => jsonRes(makeCompletion("fast"));
    const handler = createHandler({ fetchImpl, now: () => 1_700_000_000_000 });
    const env = { PROXY_MAX_RPM_PER_IP: "2" };
    const req = () =>
      new Request("https://proxy.example/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "ping" }],
        }),
      });

    const r1 = await handler.fetch(req(), env);
    assert.equal(r1.status, 200);
    assert.ok(r1.headers.get("X-Proxy-Latency-Ms") !== null);

    const r2 = await handler.fetch(req(), env);
    assert.equal(r2.status, 200);

    const r3 = await handler.fetch(req(), env);
    assert.equal(r3.status, 429);
    const body = await r3.json();
    assert.equal(body.error.code, "client_rate_limited");
  });

  it("serves individual model metadata via GET /v1/models/:id", async () => {
    const handler = createHandler();
    const ok = await handler.fetch(
      new Request("https://proxy.example/v1/models/gemini-flash"),
      {},
    );
    assert.equal(ok.status, 200);
    const model = await ok.json();
    assert.equal(model.id, "gemini-flash");
    assert.equal(model.object, "model");
    assert.equal(model.supports_tools, true);

    const missing = await handler.fetch(
      new Request("https://proxy.example/v1/models/does-not-exist"),
      {},
    );
    assert.equal(missing.status, 404);
  });

  it("serves HTML dashboard on /dashboard and browser GET / without leaking keys", async () => {
    const handler = createHandler({ now: () => 1_700_000_000_000 });
    const env = { GEMINI_API_KEYS: "super-secret-dashboard-key" };

    const res = await handler.fetch(
      new Request("https://proxy.example/", {
        headers: { Accept: "text/html,application/xhtml+xml" },
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("Content-Type").includes("text/html"));
    const html = await res.text();
    assert.ok(html.includes("ClawDroid Free LLM Proxy"));
    assert.ok(html.includes("https://proxy.example/v1"));
    assert.ok(!html.includes("super-secret-dashboard-key"));

    const dash = await handler.fetch(new Request("https://proxy.example/dashboard"), env);
    assert.equal(dash.status, 200);
    assert.ok(dash.headers.get("Content-Type").includes("text/html"));
  });
});
