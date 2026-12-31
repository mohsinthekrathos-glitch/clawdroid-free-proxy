# Free Multi-Model Proxy Setup Guide (Cloudflare Workers + ClawDroid arm64-v8a)

This guide walks you through deploying the open-source **ClawDroid Free LLM Proxy** on **Cloudflare Workers (Free Tier, no credit card required)** and connecting the **arm64-v8a** Android APK.

## Architecture

```mermaid
graph LR
    App["ClawDroid Android APK (arm64-v8a)<br/>Jetpack Compose + Model Selector"] -- "ws://127.0.0.1:18793" --> Go["Embedded Go Backend<br/>40+ Tools & Agent Loop"]
    Go -- "POST /v1/chat/completions<br/>(no API key in APK)" --> Worker["Cloudflare Worker Proxy<br/>(free-llm-router / Zerogateway)"]
    Worker --> G["Gemini (15 RPM / 1500 RPD)"]
    Worker --> Q["Groq (30 RPM / 14400 RPD)"]
    Worker --> C["Cerebras (30 RPM / 14400 RPD)"]
    Worker --> O["OpenRouter :free (20 RPM / 200 RPD)"]
    Worker --> GH["GitHub Models (15 RPM / 150 RPD)"]
    Worker --> M["Mistral (60 RPM; see caveat)"]
    Worker --> P["Pollinations AI (Zero-Auth Fallback)"]
```

- **Zero secrets in APK**: All provider API keys live encrypted solely as Cloudflare Worker secrets.
- **Auto-failover**: Automatic round-robin key rotation, sliding-window RPM/RPD checks, exponential cooldowns honoring `Retry-After`, HTTP 429/401/402/403/404/5xx cascading across providers, and zero-auth Pollinations AI as the final fallback.
- **Full Agent Support**: Preserves OpenAI `tools`, `tool_choice`, `tool_calls`, and SSE streaming (`stream: true`).

---

## 1. Supported Free-Tier Providers (No Credit Card Required)

| Provider | Endpoint | Target Free Limits | Where to Get Free Key | Late-2026 Notes |
| --- | --- | --- | --- | --- |
| **Gemini** | `generativelanguage.googleapis.com/v1beta/openai/chat/completions` | 15 RPM / 1500 RPD | [Google AI Studio](https://aistudio.google.com/apikey) | Default: `gemini-3.8-flash` (fallback `gemini-3.5-flash-lite`; `gemini-2.0-flash` was retired Jun 2026) |
| **Groq** | `api.groq.com/openai/v1/chat/completions` | 30 RPM / 14400 RPD | [Groq Console](https://console.groq.com/keys) | Default: `openai/gpt-oss-120b` (fallback `qwen/qwen3.6-27b`, `openai/gpt-oss-20b`; legacy Llama 3.3 70B Versatile was deprecated Jun 2026) |
| **OpenRouter** | `openrouter.ai/api/v1/chat/completions` | 20 RPM / 200 RPD | [OpenRouter Keys](https://openrouter.ai/keys) | Default: `openrouter/free` (auto-routes to healthy `:free` models) |
| **Cerebras** | `api.cerebras.ai/v1/chat/completions` | 30 RPM / 14400 RPD | [Cerebras Cloud](https://cloud.cerebras.ai/) | Default: `gpt-oss-120b` (override via `CEREBRAS_MODEL` if your account catalog differs) |
| **Mistral** | `api.mistral.ai/v1/chat/completions` | 60 RPM (uncapped RPD config) | [Mistral Studio](https://console.mistral.ai/) | **Caveat (Dec 2026):** Mistral Free mode may return HTTP 402 (code 2314) without prepaid credits; the router detects 402, puts Mistral in cooldown, and seamlessly cascades to the next provider |
| **GitHub Models** | `models.github.ai/inference/chat/completions` | 15 RPM / 150 RPD | GitHub PAT with `models:read` | Default: `openai/gpt-4.1-mini` (fallback `openai/gpt-4o-mini`) |
| **Pollinations AI** | `gen.pollinations.ai/v1/chat/completions` | 10 RPM / 500 RPD | None required (**zero-auth**) | Automatic last-resort fallback even with zero secrets configured; also tries legacy `text.pollinations.ai/openai` on HTTP 404 |

> **Note:** Free-tier limits and model IDs change frequently. Every upstream default model ID can be overridden in `proxy/wrangler.toml` under `[vars]` without editing code.

---

## 2. Deploy the Cloudflare Worker (Free Tier)

### Prerequisites
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up) (no credit card required for Workers Free Tier: 100,000 requests/day)
- Node.js 22+ installed locally

### Step-by-Step

```bash
cd proxy
npm install
npm test          # Verify routing, rotation, cooldowns, failover, tool-calls
npx wrangler login
npx wrangler deploy
```

Wrangler will print your live endpoint, for example:
```text
https://clawdroid-free-proxy.<your-subdomain>.workers.dev
```
Your OpenAI-compatible `base_url` is:
```text
https://clawdroid-free-proxy.<your-subdomain>.workers.dev/v1
```

---

## 3. Add Free API Keys as Encrypted Worker Secrets

**Never** put API keys in `wrangler.toml`, `git`, or the Android APK. Store them only with `wrangler secret put`:

### Single key per provider
```bash
cd proxy
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put CEREBRAS_API_KEY
npx wrangler secret put MISTRAL_API_KEY
npx wrangler secret put GITHUB_TOKEN
```

### Multi-key rotation (recommended for higher free throughput)
Pass comma-separated keys under the plural secret name (or indexed names `*_1`, `*_2`, ..., `*_20`):
```bash
npx wrangler secret put GEMINI_API_KEYS      # e.g. key1,key2,key3
npx wrangler secret put GROQ_API_KEYS        # e.g. gsk_1,gsk_2
npx wrangler secret put OPENROUTER_API_KEYS
npx wrangler secret put CEREBRAS_API_KEYS
npx wrangler secret put MISTRAL_API_KEYS
npx wrangler secret put GITHUB_TOKENS
```

### Optional hardening & distributed cooldowns
1. **Per-IP rate limiting** (enabled by default in `wrangler.toml` at `PROXY_MAX_RPM_PER_IP = "20"`). Set to `"0"` to disable.
2. **Optional bearer auth** (for private personal proxies only):
   ```bash
   npx wrangler secret put PROXY_AUTH_TOKEN
   ```
   Leave unset for free public access.
3. **Optional KV-backed cooldown tracking** (free tier allows 100k reads / 1k writes per day):
   ```bash
   npx wrangler kv namespace create RATE_LIMIT_KV
   ```
   Uncomment the `[[kv_namespaces]]` block in `proxy/wrangler.toml` with the returned namespace `id`, then re-run `npx wrangler deploy`.

---

## 4. Verify the Proxy Endpoints

Open `https://clawdroid-free-proxy.<your-subdomain>.workers.dev/` (or `/dashboard`) in any browser to view the built-in **Status Dashboard & Live Test Playground** (provider pool, RPM/RPD counters, copyable Base URL, and one-click prompt tester — zero secrets exposed).

```bash
PROXY_URL="https://clawdroid-free-proxy.<your-subdomain>.workers.dev"

# Health snapshot (shows provider counts & cooldowns; never leaks keys)
curl "$PROXY_URL/health"

# List OpenAI-compatible models
curl "$PROXY_URL/v1/models"

# Test chat completion
curl "$PROXY_URL/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Say hello in one sentence."}]
  }'
```

Response headers include routing diagnostics (never secrets):
- `X-Proxy-Provider`: Which upstream handled the call (`gemini`, `groq`, etc.)
- `X-Proxy-Model`: Exact upstream model ID used
- `X-Proxy-Key-Slot`: Zero-based rotated key index
- `X-Proxy-Attempts`: Total attempts including failovers
- `X-Proxy-Fallback`: `true` if failover occurred
- `X-Proxy-Latency-Ms`: Proxy turnaround time in milliseconds

---

## 5. Build the arm64-v8a Android APK

### Option A: Automated GitHub Actions Build (Recommended)
The workflow [`.github/workflows/build-arm64-apk.yml`](../.github/workflows/build-arm64-apk.yml) runs on every push to `main`, PR, and manual `workflow_dispatch`:
1. Tests the Cloudflare Worker proxy (`npm test`).
2. Builds the embedded Go backend for 64-bit ARM (`make build-android-arm64`).
3. Sets up JDK 17, Android SDK, and Gradle.
4. Runs `cd android && ./gradlew :app:assembleEmbeddedRelease -PtargetAbi=arm64-v8a` (note: avoids `-Pandroid.injected.build.abi` because AGP treats it as an IDE Run build and injects `android:testOnly="true"`, which prevents normal sideloading).
5. Verifies `testOnly` is absent, verifies APK signature (v1/v2/v3), and uploads the `clawdroid-arm64-v8a-apk` artifact.

> **Signing:** If you configure `ANDROID_KEYSTORE_BASE64`, `ANDROID_STORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` as GitHub repository secrets, the APK is signed with your release key. Without those secrets, it automatically falls back to debug signing (with v1/v2/v3 schemes enabled) so any fork can build immediately.

### Option B: Build Locally
```bash
# 1. Build embedded Go backend for arm64-v8a
make build-android-arm64

# 2. Build installable arm64-v8a release APK (NO testOnly flag)
cd android && ./gradlew :app:assembleEmbeddedRelease -PtargetAbi=arm64-v8a
```

### Pointing the App at Your Worker URL
You can set your deployed Worker endpoint in any of 3 ways:
1. **In the app (Setup Wizard Step 2):** Paste `https://<your-worker>.workers.dev/v1`, tap **Test Proxy**, pick a model preset (`auto`, `gemini-flash`, `llama-3.3-70b`, etc.), and leave **API Key** empty for public access.
2. **In-app Settings (`Backend Config → LLM`):** Update `Base URL` anytime; use the quick **Model Selector pill** in the Chat top bar to switch models on the fly.
3. **Environment variable / rebuild default:** Set `CLAWDROID_LLM_BASE_URL` or update `DefaultProxyBaseURL` in `pkg/config/config.go` and `DEFAULT_PROXY_BASE_URL` in `android/app/src/main/java/io/clawdroid/setup/SetupViewModel.kt`.

---

## 6. Optional: Automated Worker Deploys via GitHub Actions

[`.github/workflows/deploy-worker.yml`](../.github/workflows/deploy-worker.yml) runs `npm test` on every `proxy/**` change and deploys automatically when you add these two GitHub repository secrets:
- `CLOUDFLARE_API_TOKEN` (with **Edit Cloudflare Workers** template)
- `CLOUDFLARE_ACCOUNT_ID` (from your Cloudflare dashboard sidebar)

---

## 7. Security & Privacy Notes
- Prompts are forwarded to whichever third-party free-tier provider handles the request. Do **not** send passwords, secrets, or sensitive personal data through free public endpoints.
- Never commit API keys, keystores, or `keystore.properties` to git.
- This repository is distributed under the **MIT License** (see [`LICENSE`](../LICENSE)).
