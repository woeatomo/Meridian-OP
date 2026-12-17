/**
 * Volume watch — log-only detection of a pool going quiet.
 *
 * Mode `volumeWatchMode`: "off" | "log" (default). Never closes or holds anything.
 * Per open position, each management cycle:
 *   - volume collapse: avg 5m-candle volume over the last `volumeRecentMin` (60) vs the
 *     `volumeBaseMin` (240) before it; collapsed when the ratio < `volumeCollapseRatio` (0.3).
 *   - short yield: pool fee / TVL over the last 1h (pool-discovery API, timeframe=1h),
 *     also scaled ×24 so it reads like `fee_per_tvl_24h` (`yield_1h_x24`).
 * Fields are added to the position row (`volume_ratio_1h`, `volume_collapsed`, `yield_1h_pct`,
 * `yield_1h_x24`, `yield_1h_low`) and shown in the management report. Flags are logged per
 * lineage in volume-watch-log.json (gitignored) so `cli.js volwatch` / Telegram `/volwatch`
 * can compare closes that were flagged against closes that never were.
 */
import fs from "fs";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";
import { log } from "../logger.js";
import { fetchPoolCandles } from "./dump-detector.js";

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

export function volumeWatchSettings(cfg = config) {
  const m = cfg.management || {};
  return {
    mode: String(m.volumeWatchMode ?? "log").toLowerCase() === "off" ? "off" : "log",
    collapseRatio: num(m.volumeCollapseRatio) ?? 0.3,
    recentMin: Math.max(15, num(m.volumeRecentMin) ?? 60),
    baseMin: Math.max(30, num(m.volumeBaseMin) ?? 240),
    minFeePerTvl24h: num(m.minFeePerTvl24h),
  };
}

/**
 * Pure. candles = 5m candles old → new ({ volume }).
 * Returns { ratio, recent_avg, base_avg, collapsed } or null when there is too little history
 * (needs the full recent window + at least half of the base window).
 */
export function volumeCollapse(candles, { recentMin = 60, baseMin = 240, collapseRatio = 0.3, candleMin = 5 } = {}) {
  if (!Array.isArray(candles)) return null;
  const nRecent = Math.max(1, Math.round(recentMin / candleMin));
  const nBase = Math.max(1, Math.round(baseMin / candleMin));
  const vols = candles.map((c) => Number(c?.volume)).map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
  if (vols.length < nRecent + Math.ceil(nBase / 2)) return null;
  const recent = vols.slice(-nRecent);
  const base = vols.slice(-(nRecent + nBase), -nRecent);
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const baseAvg = avg(base), recentAvg = avg(recent);
  if (!(baseAvg > 0)) return null;
  const ratio = recentAvg / baseAvg;
  return { ratio: r2(ratio), recent_avg: r2(recentAvg), base_avg: r2(baseAvg), collapsed: ratio < collapseRatio };
}

/** Pure. Pool-discovery row (timeframe=1h) → { yield_1h_pct, yield_1h_x24 } or null. Field is `fee`. */
export function shortYield(row) {
  if (!row) return null;
  const fee = num(row.fee ?? row.fees);
  const tvl = num(row.tvl) > 0 ? num(row.tvl) : num(row.active_tvl);
  if (fee == null || fee < 0 || !(tvl > 0)) return null;
  const pct = (fee / tvl) * 100;
  return { yield_1h_pct: Math.round(pct * 1000) / 1000, yield_1h_x24: r2(pct * 24) };
}

const _yieldCache = new Map(); // pool -> { at, row }
const YIELD_TTL_MS = 5 * 60_000;

/** Pool-discovery row for the last hour. Cached 5 min (1 min after a miss). Never throws. */
export async function fetchPool1h(pool, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const hit = _yieldCache.get(pool);
  if (hit && now - hit.at < YIELD_TTL_MS) return hit.row;
  let row = null;
  try {
    const url = `https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${pool}`)}&timeframe=1h`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    row = res.ok ? (await res.json())?.data?.[0] ?? null : null;
  } catch { /* miss */ }
  _yieldCache.set(pool, { at: row ? now : now - YIELD_TTL_MS + 60_000, row });
  return row;
}

/** Pure: fold candles + 1h row into position fields. */
export function assessVolume(p, { candles, poolRow, settings = volumeWatchSettings() } = {}) {
  const v = volumeCollapse(candles, settings);
  const y = shortYield(poolRow);
  const out = {
    volume_ratio_1h: v?.ratio ?? null,
    volume_collapsed: v ? v.collapsed : null,
    yield_1h_pct: y?.yield_1h_pct ?? null,
    yield_1h_x24: y?.yield_1h_x24 ?? null,
    yield_1h_low: null,
  };
  if (y && settings.minFeePerTvl24h != null) out.yield_1h_low = y.yield_1h_x24 < settings.minFeePerTvl24h;
  const flags = [];
  if (out.volume_collapsed) flags.push("volume_collapse");
  if (out.yield_1h_low) flags.push("yield_1h_low");
  out.volume_flags = flags;
  return out;
}

// ─── Log store ─────────────────────────────────────────────────────
const MAX_ENTRIES = 400;
function loadLog(file) {
  try { const d = JSON.parse(fs.readFileSync(file, "utf8")); if (d?.entries) return d; } catch { /* new */ }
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

let _startedFile = null;
/** Stamp `started_at` once per log file, so older closes are not counted as "never flagged". */
export function ensureStarted(file = repoPath("volume-watch-log.json"), now = Date.now()) {
  if (_startedFile === file) return;
  const d = loadLog(file);
  if (!d.started_at) { d.started_at = new Date(now).toISOString(); saveLog(file, d); }
  _startedFile = file;
}

/** Record flags for a lineage: first time each flag fired + PnL at that moment. Writes only on change. */
export function recordFlags({ key, position, pair, pnl, flags }, { file = repoPath("volume-watch-log.json"), now = Date.now() } = {}) {
  if (!key || !flags?.length) return false;
  const d = loadLog(file);
  const e = d.entries[key] || (d.entries[key] = { key, pair, flags: {} });
  let changed = false;
  for (const f of flags) {
    if (!e.flags[f]) { e.flags[f] = { first_at: new Date(now).toISOString(), pnl_at_flag: r2(num(pnl)), count: 0 }; changed = true; }
    e.flags[f].count++;
  }
  e.position = position; e.pair = pair || e.pair; e.last_seen = new Date(now).toISOString();
  saveLog(file, d);
  return changed;
}

/**
 * Assess one position (cached candles + cached 1h pool row), mutate the row with the fields,
 * and log flags. Never throws; returns the assessment or null when off/failed.
 */
export async function watchVolume(p, tracked, { getCandles = fetchPoolCandles, getPoolRow = fetchPool1h, file = repoPath("volume-watch-log.json"), now = Date.now(), settings = volumeWatchSettings() } = {}) {
  if (settings.mode === "off" || !p?.pool) return null;
  try {
    ensureStarted(file, now);
    const [candles, poolRow] = await Promise.all([
      getCandles(p.pool).catch(() => null),
      getPoolRow(p.pool).catch(() => null),
    ]);
    const a = assessVolume(p, { candles, poolRow, settings });
    Object.assign(p, a);
    const key = tracked?.lineage?.root_position || p.position;
    recordFlags({ key, position: p.position, pair: p.pair, pnl: p.pnl_pct, flags: a.volume_flags }, { file, now });
    return a;
  } catch (e) {
    log("volwatch_warn", `volume watch failed for ${p.pair ?? String(p.position).slice(0, 8)}: ${e.message}`);
    return null;
  }
}

/** One short line for the management report, or "" when nothing is known. */
export function formatVolumeLine(a) {
  if (!a) return "";
  const parts = [];
  if (a.volume_ratio_1h != null) parts.push(`Vol 1j ${Math.round(a.volume_ratio_1h * 100)}% dari rata² 4j${a.volume_collapsed ? " ⚠️ anjlok" : ""}`);
  if (a.yield_1h_x24 != null) parts.push(`Yield 1j×24 ${a.yield_1h_x24}%${a.yield_1h_low ? " ⚠️ rendah" : ""}`);
  return parts.length ? `📊 ${parts.join(" · ")}` : "";
}

// ─── Report ────────────────────────────────────────────────────────
const FLAG_LABELS = { volume_collapse: "volume anjlok", yield_1h_low: "yield 1j rendah" };

/** Closes (lessons.json performance) split by whether each flag fired during the lineage. */
export function buildVolumeReport({ logFile = repoPath("volume-watch-log.json"), lessonsFile = repoPath("lessons.json"), paper = process.env.PAPER_TRADING === "true", since = null } = {}) {
  const d = loadLog(logFile);
  let perf = [];
  try { perf = JSON.parse(fs.readFileSync(lessonsFile, "utf8"))?.performance || []; } catch { /* none */ }
  perf = perf.filter((r) => (paper ? r.paper === true : r.paper !== true));
  // Only closes the watch could have seen: from when it first ran (or `since`).
  const watchStart = since ?? d.started_at ?? null;
  const closes = perf.filter((r) => !watchStart || String(r.recorded_at) >= watchStart);
  const entryFor = (r) => d.entries[r.lineage_root] || d.entries[r.position] || null;
  const pnlOf = (r) => num(r.pnl_pct_own ?? r.pnl_pct);
  const stat = (rows, after = null) => {
    const p = rows.map(pnlOf).filter((x) => x != null);
    return {
      n: rows.length,
      winPct: p.length ? (p.filter((x) => x > 0).length / p.length) * 100 : null,
      avgPnl: p.length ? p.reduce((a, b) => a + b, 0) / p.length : null,
      avgAfter: after?.length ? after.reduce((a, b) => a + b, 0) / after.length : null,
    };
  };
  const flags = Object.keys(FLAG_LABELS).map((flag) => {
    const hit = [], miss = [], after = [];
    for (const r of closes) {
      const f = entryFor(r)?.flags?.[flag];
      if (f) {
        hit.push(r);
        const fin = pnlOf(r);
        if (fin != null && f.pnl_at_flag != null) after.push(fin - f.pnl_at_flag);
      } else miss.push(r);
    }
    return { flag, label: FLAG_LABELS[flag], flagged: stat(hit, after), notFlagged: stat(miss) };
  });
  return { closes: closes.length, watchStart, flags, openFlagged: Object.values(d.entries).filter((e) => !perf.some((r) => r.lineage_root === e.key || r.position === e.position)).length };
}

export function formatVolumeReport(rep = buildVolumeReport()) {
  const pct = (v) => (v == null ? "–" : `${v.toFixed(0)}%`);
  const sg = (v) => (v == null ? "–" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);
  const lines = ["Volume watch — log mode", `${rep.closes} close sejak watch aktif${rep.openFlagged ? ` · ${rep.openFlagged} posisi ber-flag masih open` : ""}`];
  if (!rep.closes) {
    lines.push("Belum ada close untuk dibandingkan.");
    return lines.join("\n");
  }
  for (const f of rep.flags) {
    lines.push("", `${f.label}:`);
    lines.push(`  kena flag:   ${f.flagged.n} close · win ${pct(f.flagged.winPct)} · PnL rata² ${sg(f.flagged.avgPnl)}${f.flagged.avgAfter != null ? ` · setelah flag ${sg(f.flagged.avgAfter)}` : ""}`);
    lines.push(`  tanpa flag:  ${f.notFlagged.n} close · win ${pct(f.notFlagged.winPct)} · PnL rata² ${sg(f.notFlagged.avgPnl)}`);
  }
  lines.push("", "\"setelah flag\" = PnL saat close dikurangi PnL saat flag pertama muncul (negatif = makin rugi setelah flag).");
  if (rep.closes < 30) lines.push(`Catatan: baru ${rep.closes} close — tunggu ≥ 30 sebelum menyimpulkan.`);
  return lines.join("\n");
}
