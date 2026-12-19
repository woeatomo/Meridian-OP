// Meridian-OP: paper trading — a virtual wallet (default 2 SOL + 100 USDC) and simulated DLMM positions.
//
// Paper mode forces DRY_RUN, so no transaction is ever signed. Everything else is real: screening,
// pool data, the live active bin (RPC read) and the SOL price. A paper position is valued from the
// pool's real active bin with the DLMM bin math, so PnL, OOR, SL/TP, trailing and the portfolio
// guard react exactly as they would live. Fees are an ESTIMATE (pool fees/TVL × your value × time
// in range × paperFeeMultiplier) — treat paper fee income as indicative, not exact.
//
// State: paper-wallet.json at the repo root (gitignored). Not simulated: reshape (it stays a
// DRY_RUN no-op), relay deploys, manual swap_token.

import fs from "fs";
import { Keypair } from "@solana/web3.js";
import { repoPath } from "../repo-root.js";
import { config } from "../config.js";
import { QUOTES, quoteByMint } from "./quote.js";

const FILE = () => repoPath("paper-wallet.json");
const RENT_SOL = 0.0575;          // position rent, refunded on close
const MAX_FEE_GAP_MIN = 15;       // bot offline longer than this → don't invent fees for the gap

export function isPaper(cfg = config) {
  return process.env.PAPER_TRADING === "true" || cfg?.paper?.enabled === true;
}

function paperCfg(cfg = config) {
  const p = cfg?.paper || {};
  return {
    startSol: Number(p.startSol ?? 2),
    startUsdc: Number(p.startUsdc ?? 100),
    txFeeSol: Number(p.txFeeSol ?? 0.0002),
    swapCostPct: Number(p.swapCostPct ?? 0.5),
    feeMultiplier: Number(p.feeMultiplier ?? 1),
    feeModel: String(p.feeModel ?? "active"),
    feeActiveBins: Math.max(0, Number(p.feeActiveBins ?? 5)),
  };
}

export function loadPaper(cfg = config) {
  try {
    const s = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    if (s && typeof s === "object" && s.positions) return s;
  } catch { /* first run */ }
  const c = paperCfg(cfg);
  return { sol: c.startSol, usdc: c.startUsdc, start: { sol: c.startSol, usdc: c.startUsdc }, started_at: new Date().toISOString(), positions: {}, closed: [], tx_count: 0 };
}

export function savePaper(s) {
  fs.writeFileSync(FILE(), JSON.stringify(s, null, 2));
}

export function resetPaper({ sol, usdc } = {}, cfg = config) {
  const c = paperCfg(cfg);
  const s = { sol: Number(sol ?? c.startSol), usdc: Number(usdc ?? c.startUsdc), positions: {}, closed: [], tx_count: 0, started_at: new Date().toISOString() };
  s.start = { sol: s.sol, usdc: s.usdc };
  savePaper(s);
  return s;
}

// ─── DLMM math (pure) ─────────────────────────────────────────

/** Quote amount per bin for a one-sided quote deposit over [minBin..maxBin] (maxBin = active at deploy). */
/**
 * Per-minute fee rate (fraction of liquidity) from a pool-discovery row over `tfMinutes`.
 * The API field is `fee` (USD over the timeframe); `fee_active_tvl_ratio` is a percent fallback.
 * Uses total TVL first (conservative), active_tvl only when TVL is missing. null if unknown.
 */
export function feeRatePerMinFromPool(d, tfMinutes = 60) {
  if (!d) return null;
  const fee = Number(d.fee ?? d.fees ?? d.fee_usd ?? d.fees_usd);
  const tvl = Number(d.tvl) > 0 ? Number(d.tvl) : Number(d.active_tvl);
  if (Number.isFinite(fee) && fee >= 0 && tvl > 0) return fee / tvl / tfMinutes;
  const ratioPct = Number(d.fee_active_tvl_ratio);
  if (Number.isFinite(ratioPct) && ratioPct >= 0) return ratioPct / 100 / tfMinutes;
  return null;
}

/**
 * v-03: per-minute fee rate relative to the pool's ACTIVE TVL (liquidity around the active bin).
 * `fee_active_tvl_ratio` (percent over the timeframe) first, else fee / active_tvl. null if unknown.
 */
export function feeActiveRatePerMinFromPool(d, tfMinutes = 60) {
  if (!d) return null;
  const ratioPct = Number(d.fee_active_tvl_ratio);
  if (d.fee_active_tvl_ratio != null && Number.isFinite(ratioPct) && ratioPct >= 0) return ratioPct / 100 / tfMinutes;
  const fee = Number(d.fee ?? d.fees ?? d.fee_usd ?? d.fees_usd);
  const activeTvl = Number(d.active_tvl);
  if (Number.isFinite(fee) && fee >= 0 && activeTvl > 0) return fee / activeTvl / tfMinutes;
  return null;
}

/**
 * v-03: value (quote units) of the position's liquidity in bins within ±`window` of the active bin —
 * the only liquidity that actually earns swap fees. Bid-ask keeps most of its SOL far below the
 * price, so charging the pool-average fee rate on the WHOLE position overstates paper fees. Pure.
 */
export function valueNearActive({ minBin, weights }, activeBin, binStep, window = 5) {
  const s = Number(binStep) / 10000;
  let v = 0;
  weights.forEach((y, i) => {
    const bin = minBin + i;
    if (Math.abs(bin - activeBin) > window) return;
    v += bin < activeBin ? y : y * Math.pow(1 + s, activeBin - bin);
  });
  return v;
}

export function distributeQuote(amount, minBin, maxBin, strategy = "bid_ask") {
  const n = maxBin - minBin + 1;
  const w = [];
  for (let i = 0; i < n; i++) {
    const bin = minBin + i;
    if (strategy === "spot") w.push(1);
    else if (strategy === "curve") w.push(bin - minBin + 1);   // more near the active bin
    else w.push(maxBin - bin + 1);                              // bid_ask: more further below
  }
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => (amount * x) / sum);
}

/**
 * Value (in quote units) of a one-sided quote position when the pool sits at `activeBin`.
 * Bins at/above the active bin have been bought into token at their own price; that token is
 * worth price(active)/price(bin) = (1+s)^(active-bin) of the quote paid. DLMM is path-independent
 * (ignoring fees), so the current bin alone decides the composition.
 */
export function positionValue({ minBin, weights }, activeBin, binStep) {
  const s = Number(binStep) / 10000;
  let quote = 0, token = 0, tokenCost = 0;
  weights.forEach((y, i) => {
    const bin = minBin + i;
    if (bin < activeBin) quote += y;
    else { token += y * Math.pow(1 + s, activeBin - bin); tokenCost += y; }
  });
  return { quote, token_value: token, token_cost: tokenCost, value: quote + token };
}

// ─── Wallet ───────────────────────────────────────────────────

export function paperBalances(solPrice, cfg = config) {
  const s = loadPaper(cfg);
  const solUsd = solPrice != null ? s.sol * solPrice : null;
  const tokens = s.usdc > 0 ? [{ mint: QUOTES.USDC.mint, symbol: "USDC", balance: s.usdc, usd: s.usdc }] : [];
  return {
    wallet: "PAPER", paper: true, sol: s.sol, sol_price: solPrice, sol_usd: solUsd, usdc: s.usdc, tokens,
    total_usd: solUsd != null ? solUsd + s.usdc : null, prices_complete: solUsd != null,
  };
}

function spend(s, symbol, amount) {
  const key = symbol === "SOL" ? "sol" : "usdc";
  if (s[key] + 1e-9 < amount) throw new Error(`Paper wallet: not enough ${symbol} (${s[key].toFixed(4)} < ${amount})`);
  s[key] -= amount;
}
const credit = (s, symbol, amount) => { s[symbol === "SOL" ? "sol" : "usdc"] += amount; };

// ─── Positions ────────────────────────────────────────────────

export function paperOpen({ position: positionAddress = null, pool, pool_name, base_mint, quote_mint, minBin, maxBin, activeBin, binStep, strategy, amount }, cfg = config) {
  const c = paperCfg(cfg);
  const q = quoteByMint(quote_mint) || QUOTES.SOL;
  const s = loadPaper(cfg);
  spend(s, "SOL", RENT_SOL + c.txFeeSol);
  try { spend(s, q.symbol, amount); } catch (e) { credit(s, "SOL", RENT_SOL + c.txFeeSol); throw e; }
  const position = positionAddress || Keypair.generate().publicKey.toString();
  const now = new Date().toISOString();
  s.positions[position] = {
    position, pool, pool_name: pool_name || null, base_mint, quote_mint: q.mint, quote: q.symbol,
    strategy, min_bin: minBin, max_bin: maxBin, deploy_bin: activeBin, bin_step: binStep,
    deposit: amount, weights: distributeQuote(amount, minBin, maxBin, strategy),
    fees_unclaimed: 0, fees_claimed: 0, last_fee_at: now, last_active_bin: activeBin, deployed_at: now,
  };
  s.tx_count++;
  savePaper(s);
  return position;
}

/**
 * Advance one paper position to `activeBin` (accruing estimated fees since the last tick) and
 * return its snapshot in quote units. feeRatePerMin = pool fees / TVL per minute (fraction).
 */
export function tickPosition(p, activeBin, feeRatePerMin, cfg = config, now = Date.now(), activeFeeRatePerMin = null) {
  const c = paperCfg(cfg);
  const inRange = activeBin >= p.min_bin && activeBin <= p.max_bin;
  const v = positionValue({ minBin: p.min_bin, weights: p.weights }, activeBin, p.bin_step);
  const dtMin = Math.min(MAX_FEE_GAP_MIN, Math.max(0, (now - new Date(p.last_fee_at).getTime()) / 60000));
  if (inRange) {
    // v-03 "active" model: only liquidity near the active bin earns, at the pool's fee/active-TVL rate.
    // Falls back to the old whole-position model when the active rate is unknown or feeModel = "position".
    const useActive = c.feeModel === "active" && Number.isFinite(activeFeeRatePerMin) && activeFeeRatePerMin >= 0;
    const rate = useActive ? activeFeeRatePerMin : feeRatePerMin;
    const earning = useActive ? valueNearActive({ minBin: p.min_bin, weights: p.weights }, activeBin, p.bin_step, c.feeActiveBins) : v.value;
    if (Number.isFinite(rate) && rate > 0) p.fees_unclaimed += earning * rate * dtMin * c.feeMultiplier;
  }
  p.last_fee_at = new Date(now).toISOString();
  p.last_active_bin = activeBin;
  const pnl = v.value + (p.withdrawn || 0) + p.fees_unclaimed + p.fees_claimed - p.deposit;
  return { ...v, in_range: inRange, pnl, pnl_pct: p.deposit > 0 ? (pnl / p.deposit) * 100 : 0 };
}

/** Convert a quote amount to { usd, sol }. */
function toUsdSol(amount, quote, solPrice) {
  if (quote === "SOL") return { usd: solPrice != null ? amount * solPrice : null, sol: amount };
  return { usd: amount, sol: solPrice ? amount / solPrice : null };
}
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);
const r6 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e6) / 1e6);

/**
 * Build getMyPositions()-shaped rows for every open paper position.
 * deps: { getActiveBinId(pool), getFeeRatePerMin(pool), solPrice, tracked(addr), minutesOOR(addr) }
 */
export async function paperPositionRows(deps, cfg = config) {
  const s = loadPaper(cfg);
  const rows = [];
  for (const p of Object.values(s.positions)) {
    let active = p.last_active_bin;
    try { active = await deps.getActiveBinId(p.pool); } catch { /* keep last known bin */ }
    let rate = null;
    try { rate = await deps.getFeeRatePerMin(p.pool); } catch { /* no fees this tick */ }
    let activeRate = null;
    try { activeRate = deps.getActiveFeeRatePerMin ? await deps.getActiveFeeRatePerMin(p.pool) : null; } catch { /* old model */ }
    const t = tickPosition(p, active, rate, cfg, Date.now(), activeRate);
    const val = toUsdSol(t.value, p.quote, deps.solPrice);
    const pnl = toUsdSol(t.pnl, p.quote, deps.solPrice);
    const feesAll = toUsdSol(p.fees_unclaimed + p.fees_claimed, p.quote, deps.solPrice);
    const feesUnc = toUsdSol(p.fees_unclaimed, p.quote, deps.solPrice);
    const tracked = deps.tracked?.(p.position);
    const solMode = !!cfg.management?.solMode;
    rows.push({
      position: p.position, pool: p.pool, pair: tracked?.pool_name || p.pool_name || p.pool.slice(0, 8),
      base_mint: p.base_mint, quote_mint: p.quote_mint, quote: p.quote, paper: true,
      lower_bin: p.min_bin, upper_bin: p.max_bin, active_bin: active, in_range: t.in_range,
      unclaimed_fees_usd: r4(solMode ? feesUnc.sol : feesUnc.usd),
      unclaimed_fees_true_usd: r4(feesUnc.usd),
      total_value_usd: r4(solMode ? val.sol : val.usd),
      total_value_true_usd: r4(val.usd),
      total_value_sol: r6(val.sol),
      collected_fees_usd: r4(solMode ? feesAll.sol : feesAll.usd),
      collected_fees_true_usd: r4(feesAll.usd),
      pnl_usd: r4(solMode ? pnl.sol : pnl.usd),
      pnl_true_usd: r4(pnl.usd),
      pnl_sol: r6(pnl.sol),
      pnl_pct: Math.round(t.pnl_pct * 100) / 100,
      pnl_pct_derived: Math.round(t.pnl_pct * 100) / 100,
      pnl_pct_diff: 0,
      pnl_pct_suspicious: false,
      fee_per_tvl_24h: rate != null ? Math.round(rate * 1440 * 10000) / 100 : null,
      age_minutes: Math.floor((Date.now() - new Date(p.deployed_at).getTime()) / 60000),
      minutes_out_of_range: deps.minutesOOR?.(p.position) ?? 0,
      instruction: tracked?.instruction ?? null,
    });
  }
  savePaper(s);
  return rows;
}

/** Claim: unclaimed fees → wallet (quote). */
export function paperClaim(position, cfg = config) {
  const c = paperCfg(cfg);
  const s = loadPaper(cfg);
  const p = s.positions[position];
  if (!p) return null;
  const amt = p.fees_unclaimed;
  credit(s, p.quote, amt);
  spend(s, "SOL", c.txFeeSol);
  p.fees_claimed += amt; p.fees_unclaimed = 0; s.tx_count++;
  savePaper(s);
  return { claimed: amt, quote: p.quote };
}

/**
 * Withdraw `bps` of the position (10000 = close). Token is sold back to the quote at
 * swapCostPct; fees are claimed. Returns the quote received and, on close, the final snapshot.
 */
export function paperWithdraw(position, bps, cfg = config) {
  const c = paperCfg(cfg);
  const s = loadPaper(cfg);
  const p = s.positions[position];
  if (!p) return null;
  const f = Math.min(1, Math.max(0, bps / 10000));
  const v = positionValue({ minBin: p.min_bin, weights: p.weights }, p.last_active_bin, p.bin_step);
  const quoteOut = v.quote * f + v.token_value * f * (1 - c.swapCostPct / 100);
  const fees = p.fees_unclaimed;
  credit(s, p.quote, quoteOut + fees);
  spend(s, "SOL", c.txFeeSol * (v.token_value > 0 ? 2 : 1));
  p.fees_claimed += fees; p.fees_unclaimed = 0;
  p.withdrawn = (p.withdrawn || 0) + quoteOut;
  s.tx_count++;
  let closed = null;
  if (f >= 1) {
    credit(s, "SOL", RENT_SOL);
    const pnl = p.withdrawn + p.fees_claimed - p.deposit; // everything that came back minus what went in
    closed = {
      position, pool: p.pool, pool_name: p.pool_name, quote: p.quote, deposit: p.deposit,
      final_value: p.withdrawn, fees: p.fees_claimed,
      pnl, pnl_pct: p.deposit > 0 ? (pnl / p.deposit) * 100 : 0, closed_at: new Date().toISOString(),
    };
    s.closed.push(closed);
    if (s.closed.length > 500) s.closed = s.closed.slice(-500);
    delete s.positions[position];
  } else {
    p.weights = p.weights.map((y) => y * (1 - f));
  }
  savePaper(s);
  return { quote_received: quoteOut + fees, quote: p.quote, closed };
}

/**
 * Paper mode shares state.json / lessons.json with whatever runs in this folder. Real open
 * positions would be marked closed by the paper position sync, so refuse to start next to them.
 */
export function paperIsolationError() {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(repoPath("state.json"), "utf8")); } catch { return null; }
  const paper = loadPaper().positions;
  const real = Object.values(st?.positions || {}).filter((p) => p && !p.closed && !paper[p.position]);
  if (!real.length) return null;
  return `Paper trading refused: state.json has ${real.length} open REAL position(s) (${real.map((p) => p.pool_name || String(p.position).slice(0, 8)).join(", ")}). ` +
    `Run paper mode in a separate copy of the bot (its own folder), or close/clear those first.`;
}

export function isPaperPosition(position) {
  return !!loadPaper().positions[position];
}

export function paperSummary(solPrice, cfg = config) {
  const s = loadPaper(cfg);
  const wins = s.closed.filter((x) => x.pnl > 0).length;
  return {
    sol: s.sol, usdc: s.usdc, start: s.start, started_at: s.started_at,
    open: Object.keys(s.positions).length, closed: s.closed.length, wins,
    realized: s.closed.reduce((acc, x) => { acc[x.quote] = (acc[x.quote] || 0) + x.pnl; return acc; }, {}),
    sol_price: solPrice ?? null,
  };
}
