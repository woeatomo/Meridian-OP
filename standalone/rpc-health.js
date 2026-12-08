// RPC and data-API health probe (read-only). Used by Telegram /rpc and
// `node cli.js rpc-health`.
//
// Every configured Solana RPC endpoint gets getHealth + getSlot with a
// latency measurement; slots are compared across endpoints to spot a lagging
// node. Endpoints are shown by role and host only — URLs often carry API keys.

import { config } from "../config.js";

const SLOW_MS = 800;
const VERY_SLOW_MS = 2000;
const SLOT_LAG_WARN = 50; // ~20s behind the freshest endpoint

export const hostOf = url => { try { return new URL(url).host; } catch { return "invalid URL"; } };

/** Distinct RPC URLs with the roles that use them. */
export function rpcEndpoints(cfg = config, env = process.env) {
  const roles = [
    ["default", env.RPC_URL],
    ["monitor", cfg.standalone.monitorRpcUrl],
    ["balance", cfg.standalone.balanceRpcUrl],
    ["fallback", cfg.standalone.fallbackRpcUrl],
    ["pnl", cfg.pnl?.rpcUrl],
  ];
  const byUrl = new Map();
  for (const [role, url] of roles) {
    if (!url) continue;
    const e = byUrl.get(url) ?? { url, host: hostOf(url), roles: [] };
    e.roles.push(role);
    byUrl.set(url, e);
  }
  return [...byUrl.values()];
}

async function rpcCall(url, method, { fetch: f = fetch, timeoutMs }) {
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "getSlot" ? [{ commitment: "confirmed" }] : [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC error ${body.error.code ?? ""}`.trim());
  return body.result;
}

// Error text without the URL (provider errors can echo it, key included).
const safeError = e => (e?.name === "TimeoutError" || e?.name === "AbortError") ? "timeout"
  : /^HTTP \d+$|^RPC error/.test(e?.message ?? "") ? e.message
  : /^[A-Z_]+$/.test(e?.cause?.code ?? "") ? e.cause.code // ENOTFOUND, ECONNREFUSED, ...
  : e?.name === "TypeError" ? "connection failed" : (e?.name || "error");

export async function probeRpc(url, { fetch: f = fetch, timeoutMs = 8000, now = () => performance.now() } = {}) {
  const out = { ok: false, latency_ms: null, slot: null, health: null, error: null };
  try {
    const t0 = now();
    out.slot = Number(await rpcCall(url, "getSlot", { fetch: f, timeoutMs }));
    out.latency_ms = Math.round(now() - t0);
    out.ok = Number.isFinite(out.slot) && out.slot > 0;
    if (!out.ok) out.error = "no slot";
  } catch (e) {
    out.error = safeError(e);
    return out;
  }
  try { out.health = await rpcCall(url, "getHealth", { fetch: f, timeoutMs }); }
  catch (e) { out.health = `n/a (${safeError(e)})`; } // many providers do not expose getHealth
  return out;
}

export async function probeHttp(url, { fetch: f = fetch, timeoutMs = 8000, now = () => performance.now() } = {}) {
  const t0 = now();
  try {
    const res = await f(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    return { ok: res.ok, latency_ms: Math.round(now() - t0), error: res.ok ? null : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, latency_ms: null, error: safeError(e) };
  }
}

export const DATA_APIS = [
  { name: "Meteora discovery", url: "https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1" },
  { name: "Meteora DLMM", url: "https://dlmm.datapi.meteora.ag/pools?page_size=1" },
  { name: "Jupiter data", url: "https://datapi.jup.ag/v1/assets/search?query=So11111111111111111111111111111111111111112" },
];

export function grade(p, maxSlot) {
  if (!p.ok) return "❌";
  const behind = maxSlot != null && p.slot != null ? maxSlot - p.slot : 0;
  if (p.latency_ms >= VERY_SLOW_MS || behind > SLOT_LAG_WARN) return "⚠️";
  if (p.latency_ms >= SLOW_MS) return "🟡";
  return "✅";
}

/** Probe everything in parallel. Returns { endpoints, apis, ws, checked_at }. */
export async function rpcHealthReport({ cfg = config, env = process.env, fetch: f = fetch, apis = DATA_APIS } = {}) {
  const endpoints = rpcEndpoints(cfg, env);
  const [rpc, data] = await Promise.all([
    Promise.all(endpoints.map(e => probeRpc(e.url, { fetch: f }))),
    Promise.all(apis.map(a => probeHttp(a.url, { fetch: f }))),
  ]);
  const slots = rpc.filter(p => p.ok).map(p => p.slot);
  const maxSlot = slots.length ? Math.max(...slots) : null;
  return {
    checked_at: new Date().toISOString(),
    endpoints: endpoints.map((e, i) => ({
      host: e.host, roles: e.roles, ...rpc[i],
      slot_behind: rpc[i].ok && maxSlot != null ? maxSlot - rpc[i].slot : null,
      status: grade(rpc[i], maxSlot),
    })),
    ws: cfg.standalone.monitorWsUrl ? hostOf(cfg.standalone.monitorWsUrl) : null,
    apis: apis.map((a, i) => ({ name: a.name, ...data[i], status: data[i].ok ? (data[i].latency_ms >= VERY_SLOW_MS ? "⚠️" : "✅") : "❌" })),
  };
}

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Telegram HTML. monitorStats = WalletMonitor.stats (optional). */
export function formatRpcHealth(report, monitorStats = null) {
  const lines = ["📡 <b>RPC health</b>", ""];
  if (!report.endpoints.length) lines.push("❌ No RPC configured (RPC_URL)");
  for (const e of report.endpoints) {
    const detail = e.ok
      ? `${e.latency_ms} ms · slot ${e.slot}${e.slot_behind ? ` (−${e.slot_behind})` : ""}${e.health && e.health !== "ok" ? ` · health ${esc(e.health)}` : ""}`
      : `DOWN (${esc(e.error)})`;
    lines.push(`${e.status} <b>${esc(e.host)}</b> [${e.roles.join(", ")}]`, `    ${detail}`);
  }
  if (monitorStats || report.ws) {
    const lag = monitorStats?.lastLagMs != null ? `${(monitorStats.lastLagMs / 1000).toFixed(1)}s` : "n/a";
    lines.push("", `🔌 <b>Monitor stream</b>${report.ws ? ` (${esc(report.ws)})` : ""}`,
      `    lag ${lag} · tx ${monitorStats?.transactions ?? 0} · errors ${monitorStats?.errors ?? 0}`);
  }
  lines.push("", "🌐 <b>Data APIs</b>");
  for (const a of report.apis) lines.push(`${a.status} ${esc(a.name)} — ${a.ok ? `${a.latency_ms} ms` : esc(a.error)}`);
  lines.push("", `<i>✅ &lt;${SLOW_MS}ms · 🟡 slow · ⚠️ &gt;${VERY_SLOW_MS}ms or &gt;${SLOT_LAG_WARN} slots behind · ❌ down</i>`,
    `<i>Checked ${report.checked_at.slice(11, 19)} UTC</i>`);
  return lines.join("\n");
}
