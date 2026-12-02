// Entry filter: refuse to buy into a token that is falling right now.
//
// A single-sided SOL position below the price buys the token as it falls.
// Entering while the price is already sliding (1h ≤ −maxDrop1hPct) or while
// 5m candles show a live dump is the fastest way to a stop loss.
//
// Toggle: user-config `entryFilterEnabled` (Telegram: 📉 Entry filter).
// Fail-open: missing/short candle data never blocks an entry.

import { config } from '../config.js';
import { fetchJson } from './rpc.js';

const round2 = n => Math.round(n * 100) / 100;
const pct = (from, to) => (from > 0 && Number.isFinite(to) ? round2(((to - from) / from) * 100) : null);

/** Normalize an OHLCV response of uncertain shape → [{ ts, open, close, volume }] sorted old → new. */
export function normalizeCandles(raw) {
  const arr = Array.isArray(raw) ? raw
    : Array.isArray(raw?.data) ? raw.data
    : Array.isArray(raw?.candles) ? raw.candles
    : Array.isArray(raw?.ohlcv) ? raw.ohlcv
    : Array.isArray(raw?.data?.items) ? raw.data.items
    : [];
  return arr.map(c => Array.isArray(c)
    ? { ts: Number(c[0]), open: Number(c[1]), close: Number(c[4]), volume: Number(c[5]) }
    : {
        ts: Number(c.timestamp ?? c.time ?? c.t ?? c.unixTime ?? 0),
        open: Number(c.open ?? c.o),
        close: Number(c.close ?? c.c),
        volume: Number(c.volume ?? c.v ?? c.volume_usd ?? c.volumeUsd ?? 0),
      })
    .filter(c => Number.isFinite(c.open) && Number.isFinite(c.close))
    .sort((a, b) => a.ts - b.ts);
}

/** Price change over the last `minutes`, from the first candle's open to the latest close. */
export function priceChangeFromCandles(candles, minutes, candleMin = 5) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const n = Math.max(1, Math.round(minutes / candleMin));
  const window = candles.slice(-n);
  if (window.length < Math.min(n, 2)) return null;
  return pct(window[0].open, window[window.length - 1].close);
}

/** Last `count` candles all red with average volume > volumeMult × the earlier average. */
export function redCandleSignal(candles, { count = 3, volumeMult = 2 } = {}) {
  if (!Array.isArray(candles) || candles.length < count + 1) return false;
  const lastN = candles.slice(-count);
  if (!lastN.every(c => c.close < c.open)) return false;
  const prior = candles.slice(0, -count).map(c => c.volume).filter(v => Number.isFinite(v) && v >= 0);
  if (!prior.length) return false;
  const avgPrior = prior.reduce((a, b) => a + b, 0) / prior.length;
  const avgRecent = lastN.reduce((a, c) => a + (Number.isFinite(c.volume) ? c.volume : 0), 0) / count;
  return avgPrior > 0 && avgRecent > volumeMult * avgPrior;
}

/**
 * Pure decision. Returns { block, reason, price_change_1h_pct, price_change_15m_pct, red_candles }.
 */
export function assessEntry(candles, cfg = config.entryFilter) {
  const out = { block: false, reason: null, price_change_1h_pct: null, price_change_15m_pct: null, red_candles: false };
  if (!cfg?.enabled) return out;
  if (!Array.isArray(candles) || candles.length < 4) return out; // fail-open: no data
  out.price_change_1h_pct = priceChangeFromCandles(candles, 60);
  out.price_change_15m_pct = priceChangeFromCandles(candles, 15);
  out.red_candles = redCandleSignal(candles, { count: cfg.dumpRedCandles ?? 3, volumeMult: cfg.dumpVolumeMult ?? 2 });

  const maxDrop1h = Number(cfg.maxDrop1hPct ?? 10);
  if (maxDrop1h > 0 && out.price_change_1h_pct != null && out.price_change_1h_pct <= -maxDrop1h) {
    out.block = true;
    out.reason = `entry filter: price ${out.price_change_1h_pct}% in 1h (limit -${maxDrop1h}%)`;
    return out;
  }
  if (cfg.blockOnDump !== false) {
    const drop15 = Number(cfg.dumpPriceDropPct ?? 5);
    const fast = out.price_change_15m_pct != null && out.price_change_15m_pct <= -drop15;
    if (fast && out.red_candles) {
      out.block = true;
      out.reason = `entry filter: dump in progress (${out.price_change_15m_pct}% in 15m + heavy red candles)`;
    } else if (fast && out.price_change_15m_pct <= -2 * drop15) {
      out.block = true;
      out.reason = `entry filter: dump in progress (${out.price_change_15m_pct}% in 15m)`;
    }
  }
  return out;
}

const candleCache = new Map(); // pool -> { at, candles }
const CANDLE_TTL_MS = 60_000;

/** 5m candles for a pool (60s cache). Returns null on any failure. */
export async function fetchPoolCandles(pool, { fetch = fetchJson, now = Date.now() } = {}) {
  const hit = candleCache.get(pool);
  if (hit && now - hit.at < CANDLE_TTL_MS) return hit.candles;
  let candles = null;
  try {
    candles = normalizeCandles(await fetch(`https://dlmm.datapi.meteora.ag/pools/${pool}/ohlcv?timeframe=5m`));
  } catch { candles = null; }
  candleCache.set(pool, { at: now, candles });
  return candles;
}

/** Async wrapper used by the scanner and the pre-entry recheck. Never throws (fail-open). */
export async function checkEntry(pool, { getCandles = fetchPoolCandles, cfg = config.entryFilter } = {}) {
  if (!pool || !cfg?.enabled) return { block: false, reason: null };
  try {
    return assessEntry(await getCandles(pool), cfg);
  } catch {
    return { block: false, reason: null };
  }
}
