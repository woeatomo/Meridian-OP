/**
 * Rebound score — for a position in loss, how likely is it to recover? (0–100)
 *
 * Mode `reboundMode`: "off" | "log" (default). Log mode only scores, shows the score in the
 * management report and records samples in rebound-log.json (gitignored). It never changes
 * an exit decision. `cli.js rebound` / Telegram `/rebound` show whether high scores actually
 * recovered more often, so the weights can be calibrated before any enforce mode exists.
 *
 * Inputs are the fields position-annotate already sets (dump_confirmed, bins_down_10m,
 * price_change_15m_pct, low_bin_10m, oor_side, wallet_exit_signal) plus the pool's 5m candles
 * (1h trend, volume trend) and the fee yield vs the current loss.
 */
import fs from "fs";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";
import { log } from "../logger.js";
import { priceChangeFromCandles } from "./entry-filter.js";
import { fetchPoolCandles } from "./dump-detector.js";

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

/** Human labels for reason codes (report + Telegram). */
export const REASON_LABELS = {
  dump_active: "dump masih aktif",
  m15_green: "15m sudah hijau",
  m15_red: "15m masih merah",
  m15_dumping: "15m turun tajam",
  bounce: "mantul dari low 10m",
  at_low: "masih di titik terendah",
  h1_crash: "1j turun > 15%",
  h1_drop: "1j turun > 8%",
  h1_up: "1j sudah naik",
  sell_fading: "volume jual mereda",
  sell_growing: "volume jual membesar",
  oor_left: "OOR bawah (tanpa fee)",
  in_range: "masih in range",
  smart_exit: "smart wallet keluar",
  be_fast: "fee tutup rugi < 6 jam",
  be_ok: "fee tutup rugi < 12 jam",
  be_slow: "fee tutup rugi < 24 jam",
  be_none: "fee tak cukup tutup rugi",
  vol_dead: "pool sepi (volume 1j anjlok)",
};

/** Volume of the last 3 candles vs the 9 before them (null when too few candles). */
export function volumeTrend(candles) {
  if (!Array.isArray(candles) || candles.length < 12) return null;
  const v = candles.map((c) => Number(c.volume) || 0);
  const recent = v.slice(-3).reduce((a, b) => a + b, 0) / 3;
  const before = v.slice(-12, -3).reduce((a, b) => a + b, 0) / 9;
  return before > 0 ? recent / before : null;
}

/** Hours of fee income (at the pool's 24h fee/TVL rate) needed to cover the current loss. */
export function hoursToBreakeven(pnlPct, feePerTvl24h) {
  const pnl = num(pnlPct), y = num(feePerTvl24h);
  if (pnl == null || pnl >= 0) return 0;
  if (y == null || y <= 0) return null;
  return Math.abs(pnl) / (y / 24);
}

/**
 * Pure scoring. `p` = annotated position row, `ctx` = { candles }.
 * Returns { score, label, reasons: [codes], features }.
 */
export function scoreRebound(p, ctx = {}) {
  const f = {
    pnl_pct: num(p.pnl_pct),
    dump_confirmed: p.dump_confirmed === true,
    bins_down_10m: num(p.bins_down_10m),
    price_change_15m_pct: num(p.price_change_15m_pct),
    bounce_bins: num(p.active_bin) != null && num(p.low_bin_10m) != null ? Math.max(0, num(p.active_bin) - num(p.low_bin_10m)) : null,
    change_1h_pct: priceChangeFromCandles(ctx.candles, 60),
    vol_ratio: r2(volumeTrend(ctx.candles)),
    in_range: p.in_range === true,
    oor_side: p.oor_side ?? null,
    wallet_exit: p.wallet_exit_signal === true,
    fee_per_tvl_24h: num(p.fee_per_tvl_24h),
    yield_1h_x24: num(p.yield_1h_x24),      // from volume watch, when on
    volume_collapsed: p.volume_collapsed === true,
  };
  // Prefer the last hour's yield (volume watch) over the lagging 24h figure.
  f.hours_to_breakeven = r2(hoursToBreakeven(f.pnl_pct, f.yield_1h_x24 ?? f.fee_per_tvl_24h));

  let s = 50;
  const reasons = [];
  const add = (pts, code) => { s += pts; reasons.push(code); };

  if (f.dump_confirmed) add(-30, "dump_active");
  const m15 = f.price_change_15m_pct;
  if (m15 != null) {
    if (m15 >= 0) add(10, "m15_green");
    else if (m15 <= -5) add(-15, "m15_dumping");
    else if (m15 <= -2) add(-5, "m15_red");
  }
  if (f.bounce_bins != null) {
    if (f.bounce_bins >= 3) add(10, "bounce");
    else if (f.bounce_bins === 0 && (f.bins_down_10m ?? 0) >= 5) add(-10, "at_low");
  }
  const h1 = f.change_1h_pct;
  if (h1 != null) {
    if (h1 <= -15) add(-15, "h1_crash");
    else if (h1 <= -8) add(-8, "h1_drop");
    else if (h1 >= 0) add(5, "h1_up");
  }
  if (f.vol_ratio != null && m15 != null && m15 <= 0) {
    if (f.vol_ratio < 0.6) add(5, "sell_fading");
    else if (f.vol_ratio > 2) add(-10, "sell_growing");
  }
  if (f.volume_collapsed) add(-5, "vol_dead");
  if (f.oor_side === "left") add(-15, "oor_left");
  else if (f.in_range) add(5, "in_range");
  if (f.wallet_exit) add(-25, "smart_exit");
  const be = f.hours_to_breakeven;
  if (f.pnl_pct != null && f.pnl_pct < 0) {
    if (be == null || be > 48) add(-5, "be_none");
    else if (be <= 6) add(15, "be_fast");
    else if (be <= 12) add(10, "be_ok");
    else if (be <= 24) add(3, "be_slow");
  }

  const score = Math.max(0, Math.min(100, Math.round(s)));
  return { score, label: scoreLabel(score), reasons, features: f };
}

export const scoreLabel = (score) => (score >= 65 ? "tinggi" : score >= 40 ? "sedang" : "rendah");
export const formatReasons = (codes, max = 4) => codes.slice(0, max).map((c) => REASON_LABELS[c] || c).join(", ");

// ─── Log store (rebound-log.json) ───────────────────────────────────
const MAX_SAMPLES = 60;
const MAX_ENTRIES = 400;

export function reboundSettings(cfg = config) {
  const m = cfg.management || {};
  const mode = String(m.reboundMode ?? "log").toLowerCase();
  return {
    mode: mode === "off" ? "off" : "log",
    minLossPct: Math.abs(num(m.reboundMinLossPct) ?? 1),
    sampleEveryMin: Math.max(1, num(m.reboundSampleMin) ?? 5),
  };
}

function loadLog(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    if (d && typeof d.entries === "object") return d;
  } catch { /* new file */ }
  return { version: 1, entries: {} };
}
function saveLog(file, d) {
  const keys = Object.keys(d.entries);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => String(d.entries[a].last_seen).localeCompare(String(d.entries[b].last_seen)))
      .slice(0, keys.length - MAX_ENTRIES).forEach((k) => delete d.entries[k]);
  }
  fs.writeFileSync(file, JSON.stringify(d));
}

/**
 * Record one management tick for a position. Pure except for the file.
 * - pnl ≥ 0: marks every open sample of that lineage as recovered.
 * - pnl ≤ −minLossPct: adds a sample (throttled) with score + features.
 * `key` = lineage root (reshapes keep one history) or the position address.
 */
export function observeRebound({ key, position, pool, pair, pnl, result }, { file = repoPath("rebound-log.json"), now = Date.now(), settings = reboundSettings() } = {}) {
  if (pnl == null || !Number.isFinite(pnl) || !key) return false;
  const d = loadLog(file);
  const e = d.entries[key];
  const iso = new Date(now).toISOString();
  let changed = false;
  if (pnl >= 0) {
    if (e) {
      for (const smp of e.samples) if (!smp.recovered_at) { smp.recovered_at = iso; changed = true; }
      if (changed) { e.last_seen = iso; e.position = position; }
    }
  } else if (pnl <= -settings.minLossPct && result) {
    const entry = e || (d.entries[key] = { key, pool, pair, first_loss_at: iso, min_pnl: pnl, samples: [] });
    entry.position = position;
    entry.pair = pair || entry.pair;
    entry.last_seen = iso;
    entry.min_pnl = Math.min(entry.min_pnl ?? pnl, pnl);
    const last = entry.samples[entry.samples.length - 1];
    if (entry.samples.length < MAX_SAMPLES && (!last || now - new Date(last.ts).getTime() >= settings.sampleEveryMin * 60_000 - 5_000)) {
      entry.samples.push({ ts: iso, pnl: r2(pnl), score: result.score, reasons: result.reasons, features: result.features });
    }
    changed = true;
  }
  if (changed) saveLog(file, d);
  return changed;
}

/** Score a position (fetching cached 5m candles only when it is in loss) and record it. Never throws. */
export async function scoreAndRecord(p, tracked, { getCandles = fetchPoolCandles, file, now = Date.now(), settings = reboundSettings() } = {}) {
  if (settings.mode === "off") return null;
  try {
    const pnl = num(p.pnl_pct);
    if (pnl == null) return null;
    let result = null;
    if (pnl <= -settings.minLossPct) {
      const candles = await getCandles(p.pool).catch(() => null);
      result = scoreRebound(p, { candles });
    }
    const key = tracked?.lineage?.root_position || p.position;
    observeRebound({ key, position: p.position, pool: p.pool, pair: p.pair, pnl, result }, { file, now, settings });
    return result;
  } catch (e) {
    log("rebound_warn", `score failed for ${p.pair ?? String(p.position).slice(0, 8)}: ${e.message}`);
    return null;
  }
}

// ─── Report ─────────────────────────────────────────────────────────
const BUCKETS = [["tinggi (65–100)", 65, 101], ["sedang (40–64)", 40, 65], ["rendah (0–39)", 0, 40]];

/**
 * Join samples with closes (lessons.json performance) and summarise per score bucket.
 * A sample is "pulih" when the lineage later reached PnL ≥ 0; "gagal" when the lineage was
 * closed without that. Still-open lineages that haven't recovered are "pending".
 */
export function buildReboundReport({ logFile = repoPath("rebound-log.json"), lessonsFile = repoPath("lessons.json"), paper = process.env.PAPER_TRADING === "true" } = {}) {
  const d = loadLog(logFile);
  let perf = [];
  try { perf = JSON.parse(fs.readFileSync(lessonsFile, "utf8"))?.performance || []; } catch { /* none yet */ }
  perf = perf.filter((r) => (paper ? r.paper === true : r.paper !== true));
  const closeByKey = new Map();
  for (const r of perf) {
    for (const k of [r.lineage_root, r.position]) if (k) closeByKey.set(k, r);
  }

  const rows = BUCKETS.map(([name]) => ({ name, samples: 0, recovered: 0, failed: 0, pending: 0, lineages: new Set(), finalPnl: [] }));
  const reasonStats = new Map(); // code -> { n, recovered, failed }
  let entries = 0, totalSamples = 0;
  for (const e of Object.values(d.entries)) {
    if (!e.samples?.length) continue;
    entries++;
    const close = closeByKey.get(e.key) || closeByKey.get(e.position);
    const finalPnl = close ? num(close.pnl_pct_own ?? close.pnl_pct) : null;
    for (const s of e.samples) {
      totalSamples++;
      const b = rows[BUCKETS.findIndex(([, lo, hi]) => s.score >= lo && s.score < hi)];
      const outcome = s.recovered_at ? "recovered" : close ? "failed" : "pending";
      b.samples++; b[outcome]++; b.lineages.add(e.key);
      if (finalPnl != null && outcome !== "pending") b.finalPnl.push(finalPnl);
      for (const c of s.reasons || []) {
        const r = reasonStats.get(c) || { n: 0, recovered: 0, failed: 0 };
        r.n++; if (outcome !== "pending") r[outcome]++;
        reasonStats.set(c, r);
      }
    }
  }
  return {
    entries, totalSamples,
    buckets: rows.map((r) => {
      const decided = r.recovered + r.failed;
      return {
        name: r.name, samples: r.samples, lineages: r.lineages.size, recovered: r.recovered, failed: r.failed, pending: r.pending,
        recoveredPct: decided ? (r.recovered / decided) * 100 : null,
        avgFinalPnl: r.finalPnl.length ? r.finalPnl.reduce((a, b) => a + b, 0) / r.finalPnl.length : null,
      };
    }),
    reasons: [...reasonStats.entries()].map(([code, r]) => ({ code, label: REASON_LABELS[code] || code, n: r.n, decided: r.recovered + r.failed, recoveredPct: r.recovered + r.failed ? (r.recovered / (r.recovered + r.failed)) * 100 : null }))
      .sort((a, b) => b.n - a.n),
  };
}

export function formatReboundReport(rep = buildReboundReport(), { html = false } = {}) {
  const b = (s) => (html ? `<b>${s}</b>` : s);
  const pct = (v) => (v == null ? "–" : `${v.toFixed(0)}%`);
  const lines = [b("Rebound score — log mode"), `${rep.entries} posisi pernah minus · ${rep.totalSamples} sampel`];
  if (!rep.totalSamples) {
    lines.push("Belum ada data. Sampel dicatat setiap cycle management saat posisi minus.");
    return lines.join("\n");
  }
  lines.push("", b("Per skor (pulih = sempat kembali ke PnL ≥ 0)"));
  for (const r of rep.buckets) {
    lines.push(`${r.name}: ${r.samples} sampel/${r.lineages} posisi · pulih ${pct(r.recoveredPct)} (${r.recovered}/${r.recovered + r.failed})` +
      `${r.pending ? ` · ${r.pending} pending` : ""}${r.avgFinalPnl != null ? ` · close rata² ${r.avgFinalPnl >= 0 ? "+" : ""}${r.avgFinalPnl.toFixed(1)}%` : ""}`);
  }
  const decided = rep.buckets.reduce((a, r) => a + r.recovered + r.failed, 0);
  if (rep.reasons.length) {
    lines.push("", b("Per sinyal"));
    for (const r of rep.reasons.slice(0, 18)) lines.push(`${r.label}: ${r.n} · pulih ${pct(r.recoveredPct)}${r.decided < r.n ? ` (${r.decided} selesai)` : ""}`);
  }
  if (decided < 30) lines.push("", `Catatan: baru ${decided} sampel yang sudah ada hasilnya — tunggu ≥ 30 sebelum menyimpulkan.`);
  return lines.join("\n");
}
