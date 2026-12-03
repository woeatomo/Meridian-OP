// Rebound filter: only enter tokens that have PROVEN they recover after dips.
//
// A single-sided SOL bid-ask position buys the token as it falls and wins when
// price comes back. This filter looks at the pool's 1h candles over the last
// `lookbackHours` (default 7 days) and requires:
//   - at least `minHistoryHours` of data (no data → no entry unless failOpen),
//   - at least `minDips` resolved dips of ≥ dipPct from the running peak,
//   - ≥ minRecoveryRate of those dips recovered ≥ recoverPct of their depth
//     within recoverHours of the trough,
//   - (rejectBreakdown) the latest close is not a new low for the window —
//     that is a downtrend, not a dip.
// Toggle: user-config `reboundFilterEnabled` (Telegram: 📈 Rebound filter).

import { config } from '../config.js';
import { fetchJson } from './rpc.js';
import { normalizeCandles } from './entry-filter.js';

const HOUR = 3_600_000;
const toMs = ts => (ts < 1e12 ? ts * 1000 : ts);
const r2 = n => Math.round(n * 100) / 100;

/**
 * Pure dip/recovery analysis on candles [{ ts, open, close }] (any order, ts s or ms).
 * Returns { dips: [{ peak, trough, depth_pct, recovered, hours }], pending, coverage_h, last, window_low }.
 */
export function analyzeDips(candles, cfg, now = Date.now()) {
  const from = now - cfg.lookbackHours * HOUR;
  const series = (candles || [])
    .map(c => ({ t: toMs(Number(c.ts)), p: Number(c.close) }))
    .filter(c => Number.isFinite(c.t) && c.t >= from && c.t <= now + HOUR && c.p > 0)
    .sort((a, b) => a.t - b.t);
  const out = { dips: [], pending: false, coverage_h: 0, last: null, window_low: null };
  if (series.length < 2) return out;
  out.coverage_h = r2((series[series.length - 1].t - series[0].t) / HOUR);
  out.last = series[series.length - 1].p;
  out.window_low = Math.min(...series.slice(0, -1).map(c => c.p));

  let peak = series[0].p, inDip = false, trough = 0, troughT = 0;
  for (const { t, p } of series) {
    if (!inDip) {
      if (p > peak) peak = p;
      else if (((peak - p) / peak) * 100 >= cfg.dipPct) { inDip = true; trough = p; troughT = t; }
      continue;
    }
    if (p < trough) { trough = p; troughT = t; }
    const target = trough + (cfg.recoverPct / 100) * (peak - trough);
    if (p >= target) {
      out.dips.push({ peak, trough, depth_pct: r2(((peak - trough) / peak) * 100), recovered: true, hours: r2((t - troughT) / HOUR) });
      inDip = false; peak = p;
    } else if (t - troughT > cfg.recoverHours * HOUR) {
      out.dips.push({ peak, trough, depth_pct: r2(((peak - trough) / peak) * 100), recovered: false, hours: null });
      inDip = false; peak = p;
    }
  }
  // A dip still inside its recovery window is undecided — neither proof nor disproof.
  if (inDip) {
    if (now - troughT > cfg.recoverHours * HOUR) out.dips.push({ peak, trough, depth_pct: r2(((peak - trough) / peak) * 100), recovered: false, hours: null });
    else out.pending = true;
  }
  return out;
}

/**
 * Pure decision. Returns { block, reason, dips, recovered, recovery_rate, coverage_h, pending }.
 */
export function assessRebound(candles, cfg = config.reboundFilter, now = Date.now()) {
  const base = { block: false, reason: null, dips: 0, recovered: 0, recovery_rate: null, coverage_h: 0, pending: false };
  if (!cfg?.enabled) return base;
  const a = analyzeDips(candles, cfg, now);
  const recovered = a.dips.filter(d => d.recovered).length;
  const out = { ...base, dips: a.dips.length, recovered, recovery_rate: a.dips.length ? r2(recovered / a.dips.length) : null, coverage_h: a.coverage_h, pending: a.pending };
  const block = reason => ({ ...out, block: true, reason: `rebound filter: ${reason}` });

  if (a.coverage_h < cfg.minHistoryHours) {
    return cfg.failOpen ? out : block(`only ${a.coverage_h}h of history (need ${cfg.minHistoryHours}h)`);
  }
  if (cfg.rejectBreakdown && a.last != null && a.window_low != null && a.last < a.window_low) {
    return block(`price at a new ${cfg.lookbackHours}h low (downtrend, not a dip)`);
  }
  if (a.dips.length < cfg.minDips) return block(`${a.dips.length} resolved dip(s) ≥${cfg.dipPct}% (need ${cfg.minDips})`);
  if (out.recovery_rate < cfg.minRecoveryRate) {
    return block(`${recovered}/${a.dips.length} dips recovered ${cfg.recoverPct}% within ${cfg.recoverHours}h (need ${Math.round(cfg.minRecoveryRate * 100)}%)`);
  }
  return out;
}

const cache = new Map(); // pool → { at, candles }
const CACHE_MS = 10 * 60_000; // 1h candles — a 10-minute cache is plenty

/**
 * 1h candles covering the lookback. Tries explicit range parameters first and
 * falls back to the endpoint's default window; returns null on failure.
 */
export async function fetchHourlyCandles(pool, { lookbackHours = config.reboundFilter.lookbackHours, fetch = fetchJson, now = Date.now() } = {}) {
  const hit = cache.get(pool);
  if (hit && now - hit.at < CACHE_MS) return hit.candles;
  const base = `https://dlmm.datapi.meteora.ag/pools/${pool}/ohlcv?timeframe=1h`;
  const start = Math.floor((now - lookbackHours * HOUR) / 1000), end = Math.floor(now / 1000);
  let candles = null;
  for (const url of [`${base}&start_time=${start}&end_time=${end}`, base]) {
    try {
      const list = normalizeCandles(await fetch(url));
      if (list.length && (!candles || list.length > candles.length)) candles = list;
      if (candles && candles.length >= lookbackHours * 0.5) break;
    } catch { /* try the next form */ }
  }
  cache.set(pool, { at: now, candles });
  return candles;
}

/** Async wrapper used by the scanner and wallet entries. Never throws. */
export async function checkRebound(pool, { getCandles = fetchHourlyCandles, cfg = config.reboundFilter } = {}) {
  if (!pool || !cfg?.enabled) return { block: false, reason: null, recovery_rate: null };
  let candles = null;
  try { candles = await getCandles(pool); } catch { candles = null; }
  return assessRebound(candles, cfg);
}
