import type { ModelAlias } from "./types.ts";

interface HealthProviderSlot {
  slot: number;
  rpmUsed: number;
  rpmLimit: number;
  rpdUsed: number;
  rpdLimit: number | null;
  coolingDown: boolean;
  cooldownRemainingSec: number;
}

interface HealthProvider {
  id: string;
  name: string;
  keyCount: number;
  zeroAuth: boolean;
  defaultModel: string;
  supportsTools: boolean;
  slots: HealthProviderSlot[];
}

interface HealthSnapshot {
  status: string;
  timestamp: string;
  kvBacked: boolean;
  authRequired: boolean;
  providers: HealthProvider[];
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Renders a self-contained dark status dashboard when the Worker root URL is
 * visited from a browser. Never embeds or exposes API keys.
 */
export function renderDashboardHtml(
  origin: string,
  health: HealthSnapshot,
  models: ModelAlias[],
): string {
  const baseUrl = `${origin}/v1`;
  const providerRows = health.providers
    .map((p) => {
      const coolingCount = p.slots.filter((s) => s.coolingDown).length;
      const badgeClass =
        coolingCount === p.slots.length && p.slots.length > 0
          ? "badge-warn"
          : "badge-ok";
      const badgeText =
        coolingCount === p.slots.length && p.slots.length > 0
          ? "Cooling down"
          : p.zeroAuth
            ? "Zero-Auth Ready"
            : `${p.keyCount} key${p.keyCount === 1 ? "" : "s"} active`;
      const rpmUsed = p.slots.reduce((sum, s) => sum + s.rpmUsed, 0);
      const rpmTotal = p.slots.reduce((sum, s) => sum + s.rpmLimit, 0);
      const rpdUsed = p.slots.reduce((sum, s) => sum + s.rpdUsed, 0);
      const rpdTotal = p.slots.every((s) => s.rpdLimit !== null)
        ? p.slots.reduce((sum, s) => sum + (s.rpdLimit ?? 0), 0)
        : null;
      return `
      <tr>
        <td>
          <strong>${esc(p.name)}</strong><br/>
          <span class="muted">${esc(p.defaultModel)}</span>
        </td>
        <td><span class="badge ${badgeClass}">${esc(badgeText)}</span></td>
        <td class="mono">${rpmUsed} / ${rpmTotal}</td>
        <td class="mono">${rpdUsed} / ${rpdTotal ?? "uncapped"}</td>
      </tr>`;
    })
    .join("");

  const modelChips = models
    .map(
      (m) => `
      <div class="model-card">
        <div class="model-id">${esc(m.id)}</div>
        <div class="muted small">${esc(m.description)}</div>
      </div>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>ClawDroid Free LLM Proxy</title>
  <style>
    :root {
      --bg: #070b12;
      --card: rgba(255,255,255,0.04);
      --border: rgba(255,255,255,0.10);
      --cyan: #22d3ee;
      --purple: #a78bfa;
      --text: #eef2ff;
      --muted: #94a3b8;
      --ok: #34d399;
      --warn: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background:
        radial-gradient(circle at 15% 10%, rgba(34,211,238,0.10), transparent 45%),
        radial-gradient(circle at 85% 90%, rgba(167,139,250,0.10), transparent 45%),
        var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding: 28px 18px 48px;
    }
    .wrap { max-width: 960px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; align-items: center; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 1.55rem; letter-spacing: -0.02em; }
    .pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 12px; border-radius: 999px;
      border: 1px solid rgba(34,211,238,0.35); background: rgba(34,211,238,0.10);
      color: var(--cyan); font-size: 0.82rem; font-weight: 600;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 14px; padding: 16px; margin-bottom: 16px;
      backdrop-filter: blur(8px);
    }
    .label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; }
    .val { font-size: 1.3rem; font-weight: 700; margin-top: 4px; }
    .muted { color: var(--muted); font-size: 0.84rem; }
    .small { font-size: 0.78rem; margin-top: 4px; line-height: 1.4; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86rem; }
    .copy-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 8px; }
    code.url {
      flex: 1; min-width: 220px; padding: 10px 12px; border-radius: 10px;
      background: rgba(0,0,0,0.4); border: 1px solid var(--border); color: var(--cyan);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86rem;
      overflow-x: auto;
    }
    button {
      cursor: pointer; border: none; border-radius: 10px; padding: 10px 14px;
      background: var(--cyan); color: #051019; font-weight: 700; font-size: 0.86rem;
    }
    button.secondary {
      background: transparent; color: var(--text); border: 1px solid var(--border);
    }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); font-size: 0.9rem; }
    th { color: var(--muted); font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.05em; }
    .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 0.74rem; font-weight: 600; }
    .badge-ok { background: rgba(52,211,153,0.14); color: var(--ok); border: 1px solid rgba(52,211,153,0.35); }
    .badge-warn { background: rgba(251,191,36,0.14); color: var(--warn); border: 1px solid rgba(251,191,36,0.35); }
    .models { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-top: 10px; }
    .model-card { padding: 12px; border-radius: 10px; border: 1px solid var(--border); background: rgba(0,0,0,0.22); }
    .model-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; color: var(--cyan); font-size: 0.9rem; }
    .test-box { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    select, input {
      background: rgba(0,0,0,0.4); color: var(--text); border: 1px solid var(--border);
      border-radius: 10px; padding: 10px 12px; font-size: 0.9rem;
    }
    input { flex: 1; min-width: 200px; }
    pre {
      background: rgba(0,0,0,0.42); border: 1px solid var(--border); border-radius: 10px;
      padding: 12px; white-space: pre-wrap; word-break: break-word; font-size: 0.84rem;
      min-height: 44px; margin-top: 10px; color: #dbeafe;
    }
    footer { text-align: center; margin-top: 24px; color: var(--muted); font-size: 0.78rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>ClawDroid Free LLM Proxy</h1>
        <div class="muted">OpenAI-compatible multi-provider gateway · Zero API keys in Android APK</div>
      </div>
      <span class="pill">● Operational</span>
    </header>

    <div class="grid">
      <div class="card">
        <div class="label">Active Providers</div>
        <div class="val">${health.providers.length}</div>
      </div>
      <div class="card">
        <div class="label">Models Exposed</div>
        <div class="val">${models.length}</div>
      </div>
      <div class="card">
        <div class="label">Auth Mode</div>
        <div class="val">${health.authRequired ? "Bearer Token" : "Public Free"}</div>
      </div>
      <div class="card">
        <div class="label">Cooldown Store</div>
        <div class="val">${health.kvBacked ? "Workers KV" : "Isolate Memory"}</div>
      </div>
    </div>

    <div class="card">
      <div class="label">ClawDroid Android App Base URL</div>
      <div class="copy-row">
        <code class="url" id="baseUrl">${esc(baseUrl)}</code>
        <button id="copyBtn" type="button">Copy URL</button>
        <a href="/health" target="_blank" rel="noreferrer"><button class="secondary" type="button">JSON Health</button></a>
      </div>
      <div class="small muted">Paste this into Setup Step 2 or Backend Config → LLM → Base URL. Leave API Key empty unless PROXY_AUTH_TOKEN is enabled.</div>
    </div>

    <div class="card">
      <div class="label">Provider Pool (Server-Side Secrets Only)</div>
      <table>
        <thead>
          <tr><th>Provider</th><th>Status</th><th>RPM (Window)</th><th>RPD (UTC)</th></tr>
        </thead>
        <tbody>${providerRows}</tbody>
      </table>
    </div>

    <div class="card">
      <div class="label">Model Aliases</div>
      <div class="models">${modelChips}</div>
    </div>

    <div class="card">
      <div class="label">Live Playground Test</div>
      <div class="test-box">
        <select id="modelSelect">
          ${models.map((m) => `<option value="${esc(m.id)}">${esc(m.id)}</option>`).join("")}
        </select>
        <input id="promptInput" type="text" value="Say hello from ClawDroid free proxy in one short sentence."/>
        <button id="sendBtn" type="button">Send Test</button>
      </div>
      <pre id="resultBox">Click "Send Test" to verify /v1/chat/completions and see routing headers.</pre>
    </div>

    <footer>ClawDroid Free Multi-Model Proxy · MIT License · Secrets remain encrypted in Cloudflare Worker environment</footer>
  </div>

  <script>
    document.getElementById("copyBtn").addEventListener("click", async () => {
      const text = document.getElementById("baseUrl").textContent;
      await navigator.clipboard.writeText(text);
      const btn = document.getElementById("copyBtn");
      btn.textContent = "Copied!";
      setTimeout(() => (btn.textContent = "Copy URL"), 1400);
    });

    document.getElementById("sendBtn").addEventListener("click", async () => {
      const box = document.getElementById("resultBox");
      const model = document.getElementById("modelSelect").value;
      const content = document.getElementById("promptInput").value.trim();
      box.textContent = "Sending request…";
      try {
        const res = await fetch("/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content }] }),
        });
        const meta = [
          "HTTP " + res.status,
          "provider=" + (res.headers.get("X-Proxy-Provider") || "-"),
          "model=" + (res.headers.get("X-Proxy-Model") || "-"),
          "fallback=" + (res.headers.get("X-Proxy-Fallback") || "-"),
          "latency=" + (res.headers.get("X-Proxy-Latency-Ms") || "-") + "ms",
        ].join(" · ");
        const data = await res.json();
        const reply = data?.choices?.[0]?.message?.content || data?.error?.message || JSON.stringify(data, null, 2);
        box.textContent = meta + "\\n\\n" + reply;
      } catch (err) {
        box.textContent = "Error: " + (err?.message || String(err));
      }
    });
  </script>
</body>
</html>`;
}
